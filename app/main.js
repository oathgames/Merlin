const { app, BrowserWindow, ipcMain, protocol, nativeTheme, Menu, Tray, shell, safeStorage, systemPreferences } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const wsServer = require('./ws-server');
const relayClient = require('./relay-client');
const { generateQRDataUri } = require('./qr');
const threads = require('./threads');
const { createInitBarrier } = require('./async-barrier');
const { verifyChecksumsSignature } = require('./update-verifier');
const { cleanWhisperTranscript } = require('./whisper-transcript-clean');
const spellConfig = require('./spell-config');
const scheduledTasksDaemon = require('./scheduled-tasks-daemon');
const { runFastOpenOAuth, cancelFastOpenOAuth, ACTIVE_PLATFORMS: FAST_OPEN_PLATFORMS } = require('./oauth-fast-open');
const { clampWindowBounds, createBoundsSaver } = require('./window-state');
const { createSwitchCoalescer } = require('./switch-coalescer');
const { scaffoldBrandManifest } = require('./brand-manifest-scaffolder');
const { scaffoldBrandStub } = require('./brand-scaffold');
const { listBrandDirs, isBrandDir, isBrandDirName } = require('./brand-dirs');
const budgetCeiling = require('./budget-ceiling');
const bashMerlinAction = require('./bash-merlin-action');
const bashApprovalRoute = require('./bash-approval-route');

// Register merlin:// as a privileged scheme BEFORE app ready. Without this,
// <video src="merlin://..."> fails two ways:
//   1. CSP treats the scheme as non-secure and blocks it under media-src
//      (videos render a black player with no content).
//   2. Chrome's media stack can't seek/range-request the stream, so even
//      when it loads, scrubbing and resume-after-pause silently fail.
// `stream: true` enables HTTP range requests (required for <video> seek),
// `supportFetchAPI: true` lets renderer fetch() merlin:// paths for blobs,
// `secure: true` lets the page's CSP accept it as a same-origin equivalent,
// `standard: true` normalises URL parsing so percent-encoded paths round-trip.
protocol.registerSchemesAsPrivileged([
  { scheme: 'merlin', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

// Single gate for every OS-level link open. Renderer-originated URLs used to
// flow into shell.openExternal via two different paths — the new-window
// handler (filtered) and the right-click "Open Link" menu item (unfiltered) —
// which meant a crafted markdown link like file:///C:/… or javascript:…
// could trigger arbitrary OS protocol handlers from the context menu. All
// call sites now share this helper and defer to the same http/https allowlist.
//
// REGRESSION GUARD (2026-04-24, Codex P0 #2): every shell.openExternal in
// app/main.js MUST go through this wrapper. main-codex-hardening.test.js
// source-scans for raw shell.openExternal calls and fails CI on more than
// one occurrence (the one inside openExternalSafe itself). The single
// exception is _openSystemPrefsDeepLink below — hard-coded OS-settings
// URIs (x-apple.systempreferences: / ms-settings:) whose schemes by
// definition aren't http/https; see its comment for the allowlist.
function openExternalSafe(url) {
  if (typeof url !== 'string') return false;
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
}

// Narrow allowlist for the two OS-settings deep-links Merlin uses
// (mic-permission-open-settings). These URIs are CONSTANTS in our own
// source, never renderer-supplied, and use schemes openExternalSafe
// correctly rejects. The literal prefixes below are the only values
// this helper will pass to shell.openExternal — any other URI returns
// false.
const _OS_PREFS_URIS = new Set([
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  'ms-settings:privacy-microphone',
]);
function _openSystemPrefsDeepLink(uri) {
  if (!_OS_PREFS_URIS.has(uri)) return false;
  try {
    shell.openExternal(uri);
    return true;
  } catch {
    return false;
  }
}

function installApplicationMenu() {
  // macOS requires an application menu with Edit role entries for Cmd+C/V/X/A
  // to work in any input field. Electron 41 on recent macOS builds has been
  // observed crashing during early bootstrap when native menu/icon work happens
  // before app readiness, so we install the mac menu only after whenReady().
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: app.name, submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ]},
      { label: 'Edit', submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ]},
      { label: 'View', submenu: [
        { role: 'toggleDevTools', accelerator: 'Cmd+Option+I', visible: false },
      ]},
      { label: 'Window', submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ]},
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }
}

// ── BFF Architecture ─────────────────────────────────────────
// OAuth client secrets are NEVER in the Electron app. Token exchange
// and refresh happen server-side via merlingotme.com/api/oauth/exchange
// and /api/oauth/refresh. The Go binary calls these endpoints directly.
// Discord API calls are proxied via api.merlingotme.com/api/discord/proxy.

// ── Fix PATH for Electron launched from installers/shortcuts ──────────
// Electron doesn't inherit the user's full shell PATH when launched from
// desktop shortcuts, Start Menu, or installer "Run" buttons. Add common
// Claude CLI locations so detection and SDK session startup work.
(function fixPath() {
  const home = os.homedir();
  const extra = [];
  if (process.platform === 'win32') {
    extra.push(
      path.join(home, 'AppData', 'Roaming', 'npm'),
      path.join(home, '.claude', 'bin'),
      path.join(home, 'AppData', 'Local', 'Programs', 'claude'),
      path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links'),
    );
  } else {
    // On macOS/Linux, Electron launched from Finder/Dock/installer does NOT
    // inherit the user's shell PATH. Spawn a LOGIN shell (not interactive) to
    // read the real PATH from ~/.zprofile, ~/.bash_profile, ~/.profile.
    // The -l flag sources login configs. The -i (interactive) flag is OMITTED
    // because it triggers zsh compinit, conda hooks, and iterm2 integrations
    // that can hang or print garbage to stdout in a non-TTY context.
    const shell = process.env.SHELL || '/bin/bash';
    // Detect non-POSIX shells that need different invocation
    let pathCmd;
    if (shell.endsWith('/fish')) {
      pathCmd = `${shell} -l -c 'string join : $PATH' 2>/dev/null`;
    } else if (shell.endsWith('/nu') || shell.endsWith('/nushell')) {
      pathCmd = `${shell} -l -c '$env.PATH | str join ":"' 2>/dev/null`;
    } else {
      pathCmd = `${shell} -lc 'echo "$PATH"' 2>/dev/null`;
    }
    // PERF (Fable audit P6): the synchronous login-shell spawn cost every
    // mac/linux launch 30-300ms before first paint (up to the full 5s
    // timeout on a slow .zprofile). The resolved PATH barely ever changes,
    // so it is cached at ~/.merlin-shell-path: launches with a cache apply
    // it instantly and refresh it in the background; the blocking spawn
    // only ever runs on the first launch, when no cache exists yet.
    const shellPathCacheFile = path.join(home, '.merlin-shell-path');
    let cachedShellPath = '';
    try { cachedShellPath = require('fs').readFileSync(shellPathCacheFile, 'utf8').trim(); } catch { /* first launch */ }
    if (cachedShellPath) {
      extra.push(...cachedShellPath.split(':').filter(Boolean));
      // Background refresh: pick up PATH edits without blocking this launch.
      try {
        const { exec } = require('child_process');
        exec(pathCmd, { timeout: 5000, encoding: 'utf8' }, (err, stdout) => {
          const fresh = String(stdout || '').trim();
          if (err || !fresh || fresh === cachedShellPath) return;
          try { require('fs').writeFileSync(shellPathCacheFile, fresh, 'utf8'); } catch { /* best effort */ }
          const have = new Set(String(process.env.PATH || '').split(path.delimiter));
          const add = fresh.split(':').filter((p) => p && !have.has(p));
          if (add.length) process.env.PATH = process.env.PATH + path.delimiter + add.join(path.delimiter);
        });
      } catch { /* keep the cached PATH */ }
    } else {
      try {
        const { execSync } = require('child_process');
        const shellPath = execSync(pathCmd, {
          timeout: 5000,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (shellPath) {
          extra.push(...shellPath.split(':').filter(Boolean));
          try { require('fs').writeFileSync(shellPathCacheFile, shellPath, 'utf8'); } catch { /* best effort */ }
        }
      } catch { /* fall through to static paths below */ }
    }

    // Static fallbacks for common locations that may not be in shell PATH yet
    extra.push(
      '/usr/local/bin',
      '/opt/homebrew/bin',
      '/opt/local/bin',
      path.join(home, '.local', 'bin'),
      path.join(home, '.claude', 'bin'),
      path.join(home, '.claude', 'local', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, 'n', 'bin'),
    );

    // Glob nvm versions: ~/.nvm/versions/node/v*/bin (pick newest)
    try {
      const nvmRoot = path.join(home, '.nvm', 'versions', 'node');
      if (fs.existsSync(nvmRoot)) {
        const versions = fs.readdirSync(nvmRoot)
          .filter(v => v.startsWith('v'))
          .sort()
          .reverse();
        for (const v of versions) extra.push(path.join(nvmRoot, v, 'bin'));
      }
    } catch {}

    // Glob fnm versions
    try {
      const fnmRoot = path.join(home, '.fnm', 'node-versions');
      if (fs.existsSync(fnmRoot)) {
        const versions = fs.readdirSync(fnmRoot).sort().reverse();
        for (const v of versions) extra.push(path.join(fnmRoot, v, 'installation', 'bin'));
      }
    } catch {}
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  const current = process.env.PATH || '';
  const seen = new Set(current.split(sep).filter(Boolean));
  const missing = extra.filter(p => p && !seen.has(p));
  if (missing.length > 0) {
    process.env.PATH = current + sep + missing.join(sep);
  }
})();

// §6.4 / §6.5 — Crash telemetry + auto-restart with loop cap.
//
// Strategy: every hard error (uncaughtException OR renderer crash) fires
// a best-effort wisdom ping, then relaunches AT MOST 3 times in a 10-
// minute window. Past the cap the process exits without relaunch so a
// deterministic crash (bad config, corrupt state) doesn't pin the CPU
// in a spin loop that's worse UX than a single "Merlin crashed" dialog.
//
// The cap lives on disk because every relaunch is a fresh process and
// in-memory counters reset. Stored under StateDir as .merlin-relaunch
// (a small JSON {windowStartMs, count}). Lives next to merlin-config
// so it's covered by the hook blocklist.
//
// For unhandledRejection: previously console-log only. Now forwarded to
// the wisdom ping channel as `e: 'unhandled_rejection'`. This is NOT a
// relaunch trigger — rejected promises rarely indicate a process-wide
// fault and relaunching on every one would trigger the 3/10 cap on an
// install with any chatty async library.

const RELAUNCH_STATE_FILE = '.merlin-relaunch';
const RELAUNCH_CAP = 3;
const RELAUNCH_WINDOW_MS = 10 * 60 * 1000;

function _relaunchStatePath() {
  try { return stateFile(RELAUNCH_STATE_FILE); } catch { return null; }
}
function _readRelaunchState() {
  const p = _relaunchStatePath();
  if (!p) return { windowStartMs: 0, count: 0 };
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        windowStartMs: Number(parsed.windowStartMs) || 0,
        count: Number(parsed.count) || 0,
      };
    }
  } catch {}
  return { windowStartMs: 0, count: 0 };
}
function _writeRelaunchState(state) {
  const p = _relaunchStatePath();
  if (!p) return;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(state), { mode: 0o600 });
  } catch {}
}
function _tryRelaunchWithCap() {
  const now = Date.now();
  const state = _readRelaunchState();
  // Window-reset: if the tracked window is stale, the crash is NOT part
  // of a burst — fresh budget.
  if (now - state.windowStartMs > RELAUNCH_WINDOW_MS) {
    state.windowStartMs = now;
    state.count = 0;
  }
  state.count += 1;
  _writeRelaunchState(state);
  if (state.count > RELAUNCH_CAP) {
    console.error(`[CRASH] relaunch cap hit (${state.count}/${RELAUNCH_CAP} in ${RELAUNCH_WINDOW_MS / 60000}min) — exiting without relaunch`);
    try { app.exit(1); } catch { process.exit(1); }
    return;
  }
  console.error(`[CRASH] relaunching (${state.count}/${RELAUNCH_CAP} in window)`);
  try { app.relaunch(); } catch {}
  try { app.exit(1); } catch { process.exit(1); }
}

// ── Signed telemetry pings, proxied through the Go engine ──────────────
// The wisdom worker (api.merlingotme.com/api/ping) requires an X-Merlin-Sig
// HMAC header and hard-401s unsigned posts, so a direct https.request from
// the Electron side never lands: every crash/spell/bypass/launch ping was
// silently dropped. The Go engine owns the signing key, so we hand it the
// exact HTTP body via {"action":"telemetry-ping","payload":"<JSON string>"}
// and it signs + POSTs best-effort. Payload contract: a JSON object string
// under 8KB whose "e" field matches ^[a-z][a-z0-9_-]{1,39}$ (the worker
// rejects anything else). Event strings in use: 'crash',
// 'unhandled_rejection', 'render_crash', 'spell-<status>' (spell-completed /
// spell-failed / spell-error), 'bypass_blocked', 'launch'. Do NOT rename
// them: the worker's
// ALLOWED_PING_EVENTS allowlist is a superset of exactly these strings
// (telemetry-signing.test.js pins both sides).
//
// Fire-and-forget by design: spawn is synchronous under the hood, the
// callback ignores the result, all errors are swallowed (one console.warn
// max), and the child is intentionally NOT added to activeChildProcesses so
// app-exit cleanup cannot kill an in-flight crash ping. A missing binary
// silently drops the ping: crash pings during a broken install are
// acceptable losses. This function must NEVER throw and must never block
// process exit (the uncaughtException handler calls it on the way out;
// app.exit terminates regardless of the child's 5s timeout timer).
function sendSignedPing(payloadObj) {
  try {
    const body = JSON.stringify(payloadObj || {});
    if (Buffer.byteLength(body, 'utf8') > 8 * 1024) return; // worker rejects >8KB, do not spawn for a doomed ping
    const binaryPath = getBinaryPath();
    if (!binaryPath) return;
    try { fs.accessSync(binaryPath); } catch { return; }
    // Config path hint matches every other engine invocation in this file so
    // the binary resolves the same projectRoot + StateDir (signing key home).
    const configPathHint = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
    const cmd = JSON.stringify({ action: 'telemetry-ping', payload: body });
    const { execFile } = require('child_process');
    const child = execFile(
      binaryPath,
      ['--config', configPathHint, '--cmd', cmd],
      { timeout: 5000, cwd: appRoot, windowsHide: true, maxBuffer: 256 * 1024 },
      () => {}, // result intentionally ignored
    );
    child.on('error', () => {});
  } catch (e) {
    try { console.warn('[ping]', e && e.message ? e.message : String(e)); } catch {}
  }
}

function _pingWisdomCrash(kind, err) {
  try {
    const msg = err && err.message ? String(err.message) : String(err || '');
    const stack = err && err.stack ? String(err.stack) : '';
    // REGRESSION GUARD (2026-09-04, crash-ping-unredacted): these two strings
    // are POSTed off the machine to the wisdom API. They were sent raw, and a
    // crash message routinely carries the thing that crashed: a Meta EAA
    // token in a rejected URL, an `Authorization: Bearer …` header echoed by
    // an HTTP client, a Shopify Admin key in a request-config dump. Every
    // other outbound engine string already goes through redactOutput; this
    // one is the one that fires precisely when the process is in its least
    // trustworthy state. Redact BEFORE the 500-char slice, so a truncated
    // token can never survive as a partial secret.
    const { redactOutput } = require('./mcp-redact');
    sendSignedPing({
      id: '', v: require('../package.json').version, p: process.platform,
      e: kind,
      error: redactOutput(msg, '').slice(0, 500),
      stack: redactOutput(stack, '').slice(0, 500),
    });
  } catch (e) { console.error('[ping]', e.message); }
}

process.on('uncaughtException', (err) => {
  console.error('[CRASH]', err);
  _pingWisdomCrash('crash', err);
  _tryRelaunchWithCap();
});

// §6.5 — unhandled promise rejections were console-only. Forward to the
// wisdom crash channel as 'unhandled_rejection'. We do NOT relaunch on
// these — a stray unhandled rejection rarely indicates process-wide
// damage and blind relaunches would saturate the cap on installs with
// any chatty async library.
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED]', reason);
  _pingWisdomCrash('unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)));
});

// App install location (where Electron binary + asar + extraResources live)
// extraResources go to: Mac = Contents/Resources/, Windows = resources/
const appInstall = app.isPackaged
  ? (process.platform === 'darwin'
    ? path.join(path.dirname(app.getPath('exe')), '..', 'Resources')
    : path.join(path.dirname(app.getPath('exe')), 'resources'))
  : path.join(__dirname, '..');

// REGRESSION GUARD (2026-07-03, mac-compat): the Go engine bundles ffmpeg,
// ffprobe, and whisper-cli under <appInstall>/.claude/tools (they ship via
// package.json extraResources into the read-only .app Resources on mac). The
// engine binary itself is relocated to a per-user writable dir (see
// binary-paths.js), and it is spawned with cwd = appRoot (~/Merlin), so on a
// mac install NEITHER dir-of-executable NOR cwd reaches the bundled tools.
// Point the engine at them explicitly. Set once on process.env so every
// engine execFile inherits it (Node children inherit parent env by default);
// the Go side reads $MERLIN_TOOLS_DIR first in findBundledTool. Do not clobber
// an externally provided value.
if (!process.env.MERLIN_TOOLS_DIR) {
  process.env.MERLIN_TOOLS_DIR = path.join(appInstall, '.claude', 'tools');
}

// Workspace layout (RSI §1.3 — Cluster-B contract, 2026-04-23):
//   ContentDir  — user-visible files: brands/, assets/, results/, activity.jsonl.
//   StateDir    — hot state, FLAT layout: merlin-config.json, .merlin-vault*,
//                 .merlin-ratelimit*, .merlin-audit*, .merlin-tokens*,
//                 .merlin-config-tmp-*. NO .claude/tools/ nesting for new installs.
//
// Per-OS defaults:
//   Windows: ContentDir = %USERPROFILE%\Merlin,  StateDir = %APPDATA%\Merlin
//   macOS:   ContentDir = ~/Merlin,              StateDir = ~/Library/Application Support/Merlin
//   Linux:   ContentDir = ~/Merlin,              StateDir = $XDG_CONFIG_HOME/Merlin (or ~/.config/Merlin)
//   Dev:     ContentDir = StateDir = <repo root>  (unchanged from legacy).
//
// StateDir resolution order (per Cluster-B contract):
//   (1) process.env.MERLIN_STATE_DIR   (primary, wins over pointer file)
//   (2) <ContentDir>/MERLIN_STATE_DIR.txt contents (UTF-8, absolute path, no trailing NL required)
//   (3) legacy <ContentDir>/.claude/tools/  (back-compat for installs that predate this PR)
//   (4) default per-OS StateDir
//
// `appRoot` remains an alias for ContentDir — existing call sites that read
// brands/assets/results/activity.jsonl stay correct. New code that touches
// hot state must use `stateDir` or the `stateFile(name)` helper.
function defaultContentDir() {
  if (!app.isPackaged) return path.join(__dirname, '..');
  // Windows: user-visible %USERPROFILE%\Merlin. macOS + Linux: ~/Merlin.
  return path.join(os.homedir(), 'Merlin');
}
function defaultStateDir() {
  if (!app.isPackaged) return path.join(__dirname, '..');
  if (process.platform === 'win32') {
    // APPDATA (Roaming) — NOT LOCALAPPDATA. Matches Cluster-B's
    // determineWorkspacePaths() exactly; APPDATA roams with the user profile.
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Merlin');
  }
  if (process.platform === 'darwin') {
    return path.join(app.getPath('userData')); // ~/Library/Application Support/Merlin
  }
  // Linux: prefer XDG_CONFIG_HOME, then ~/.config/Merlin.
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'Merlin');
  return path.join(os.homedir(), '.config', 'Merlin');
}
function resolveStateDir(contentDir) {
  // (1) Env var wins.
  const envVal = process.env.MERLIN_STATE_DIR;
  if (envVal && envVal.trim()) {
    const v = envVal.trim();
    try {
      if (path.isAbsolute(v)) { fs.mkdirSync(v, { recursive: true }); return v; }
    } catch {}
  }
  // (2) Pointer file in ContentDir.
  try {
    const ptrPath = path.join(contentDir, 'MERLIN_STATE_DIR.txt');
    if (fs.existsSync(ptrPath)) {
      const v = fs.readFileSync(ptrPath, 'utf8').trim();
      if (v && path.isAbsolute(v)) {
        try { fs.mkdirSync(v, { recursive: true }); } catch {}
        return v;
      }
    }
  } catch {}
  // (3) Legacy nested path (only when it actually holds state).
  try {
    const legacy = path.join(contentDir, '.claude', 'tools');
    if (fs.existsSync(path.join(legacy, 'merlin-config.json'))) {
      return legacy;
    }
  } catch {}
  // (4) Default per-OS.
  const def = defaultStateDir();
  try { fs.mkdirSync(def, { recursive: true }); } catch {}
  return def;
}

const appRoot = defaultContentDir();
// Ensure ContentDir exists early — the SDK probe uses it as cwd and fails
// with ENOENT if it doesn't exist yet (race with bootstrapWorkspace on first launch).
try { fs.mkdirSync(appRoot, { recursive: true }); } catch {}

const stateDir = resolveStateDir(appRoot);
try { fs.mkdirSync(stateDir, { recursive: true }); } catch {}

// Write the pointer file once we've resolved StateDir — so subsequent launches,
// Go binary calls, and sibling tools (bootstrapper, scheduled tasks) converge on
// the same path without needing the env var. Idempotent: skip if already correct.
function writeStateDirPointer() {
  if (!app.isPackaged) return;
  try {
    const ptrPath = path.join(appRoot, 'MERLIN_STATE_DIR.txt');
    let existing = null;
    try { existing = fs.readFileSync(ptrPath, 'utf8').trim(); } catch {}
    if (existing === stateDir) return;
    fs.writeFileSync(ptrPath, stateDir, 'utf8');
  } catch (e) {
    console.warn('[workspace] pointer write failed:', e.message);
  }
}
writeStateDirPointer();

// Helpers for FLAT StateDir file paths. Use these for NEW state file writes.
// Existing call sites that use path.join(appRoot, '.claude', 'tools', name)
// continue to work when a legacy install's StateDir IS that nested directory;
// Cluster-B's bootstrapper migration flattens new installs into StateDir.
function stateFile(name) { return path.join(stateDir, name); }

// Workspace migration (RSI §1.3 — app side).
// Cluster-B's bootstrapper handles migration at install time, BUT users who
// launch Merlin after a manual extract, dev tree, or upgrade-without-bootstrapper
// hop need the same treatment from the Electron side. Idempotent: skip any file
// that already exists at the destination.
//
// Historical: macOS migration from ~/Documents/Merlin → ~/Library/Application Support/Merlin
// shipped in v0.9.x. This version generalizes it to also handle
//   (a) Windows Documents/Merlin  →  %USERPROFILE%\Merlin + %APPDATA%\Merlin split
//   (b) macOS Library/App Support/Merlin (monolithic)  →  ~/Merlin + Library split
//   (c) Any legacy <ContentDir>/.claude/tools/ contents  →  FLAT StateDir
const STATE_FILE_PATTERNS = [
  /^merlin-config\.json$/i,
  /^\.merlin-config-[a-z0-9_-]+\.json$/i,
  /^\.merlin-config-tmp-[a-z0-9_-]+\.json$/i,
  /^\.merlin-tokens/i,
  /^\.merlin-vault/i,
  /^\.merlin-ratelimit/i,
  /^\.merlin-audit/i,
];
function isStateFileName(name) {
  return STATE_FILE_PATTERNS.some((re) => re.test(name));
}
function logMigration(line) {
  try {
    const logPath = path.join(appRoot, 'activity.jsonl');
    fs.mkdirSync(appRoot, { recursive: true });
    appendActivityLog(logPath, JSON.stringify({ ts: new Date().toISOString(), kind: 'migration', ...line }) + '\n');
  } catch {}
}
// moveFileSync relocates src to dst. It tries an atomic rename first (near
// instant, no extra disk), falling back to copy only across devices (EXDEV).
//
// REGRESSION GUARD (2026-07-04, perf-rsi startup-critical-path): the legacy
// Documents/Merlin migration runs synchronously before any window exists, and
// it used copyFileSync on the ENTIRE old tree including results/ (which can be
// gigabytes of generated video). On the one triggering launch that froze the
// process with no UI for as long as the copy took AND doubled disk usage.
// Rename makes the same-volume case (the overwhelming majority: Documents and
// the new ContentDir are both under the user profile) sub-second, so the
// pre-window block is negligible. Cross-device installs keep the bounded
// copy+unlink fallback.
function moveFileSync(src, dst) {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (e) {
    if (e && e.code !== 'EXDEV') throw e;
  }
  fs.copyFileSync(src, dst);
  try { fs.unlinkSync(src); } catch {}
}
function migrateTreeToSplit(oldRoot) {
  // Walk oldRoot, routing state files to stateDir (FLAT), everything else
  // to appRoot preserving relative path. Skip-on-exists. Idempotent.
  let stateMoved = 0, contentMoved = 0, skipped = 0;
  function walk(relDir) {
    const abs = path.join(oldRoot, relDir);
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const relPath = path.join(relDir, ent.name);
      const absSrc = path.join(oldRoot, relPath);
      if (ent.isDirectory()) {
        // Skip breadcrumb / pointer files we may have written in prior runs.
        if (relPath === '.' || ent.name === 'MOVED.txt' || ent.name === 'MOVED-TO-NEW-LOCATION.txt') continue;
        walk(relPath);
        continue;
      }
      if (!ent.isFile()) continue;
      if (isStateFileName(ent.name)) {
        const dst = path.join(stateDir, ent.name);
        try {
          if (fs.existsSync(dst)) { skipped++; continue; }
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          moveFileSync(absSrc, dst);
          stateMoved++;
        } catch (e) { console.warn('[migration] state move failed:', absSrc, e.message); }
      } else {
        // Content: preserve relative path, but collapse `.claude/tools/` state leftovers
        // (the isStateFileName check already handled that branch; anything else under
        // .claude/tools — e.g. binaries — stays content-side because the installer
        // owns those, and legacy dev layouts may expect them there).
        const dst = path.join(appRoot, relPath);
        try {
          if (fs.existsSync(dst)) { skipped++; continue; }
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          moveFileSync(absSrc, dst);
          contentMoved++;
        } catch (e) { console.warn('[migration] content move failed:', absSrc, e.message); }
      }
    }
  }
  walk('.');
  return { stateMoved, contentMoved, skipped };
}
function maybeMigrateFromDocuments() {
  if (!app.isPackaged) return;
  try {
    const candidates = [];
    const documentsDir = (() => { try { return app.getPath('documents'); } catch { return null; } })();
    if (documentsDir) candidates.push(path.join(documentsDir, 'Merlin'));
    // Mac-only legacy: Library/App Support/Merlin held BOTH content and state in one tree.
    if (process.platform === 'darwin') {
      const legacyMono = path.join(app.getPath('userData'));
      if (legacyMono !== stateDir && legacyMono !== appRoot) candidates.push(legacyMono);
    }
    for (const oldRoot of candidates) {
      if (!oldRoot || oldRoot === appRoot || oldRoot === stateDir) continue;
      if (!fs.existsSync(oldRoot)) continue;
      // Only migrate if it looks like a real Merlin workspace.
      const looksLikeWorkspace =
        fs.existsSync(path.join(oldRoot, '.claude')) ||
        fs.existsSync(path.join(oldRoot, 'assets', 'brands')) ||
        fs.existsSync(path.join(oldRoot, 'merlin-config.json'));
      if (!looksLikeWorkspace) continue;
      // Breadcrumb guards re-run.
      const breadcrumb = path.join(oldRoot, 'MOVED-TO-NEW-LOCATION.txt');
      if (fs.existsSync(breadcrumb)) continue;
      const result = migrateTreeToSplit(oldRoot);
      try {
        fs.writeFileSync(breadcrumb,
          `Your Merlin workspace moved to split locations:\n` +
          `  Content (brands, assets, results): ${appRoot}\n` +
          `  State   (config, vault, tokens):   ${stateDir}\n\n` +
          `This split keeps hot state out of OneDrive / iCloud sync.\n` +
          `You can safely delete this folder after verifying the new ones.\n`);
      } catch {}
      console.log(`[migration] ${oldRoot} → ContentDir=${appRoot} StateDir=${stateDir} (state=${result.stateMoved} content=${result.contentMoved} skipped=${result.skipped})`);
      logMigration({ source: oldRoot, contentDir: appRoot, stateDir, ...result });
    }
  } catch (e) {
    console.error('[migration] workspace migration failed:', e.message);
  }
}
maybeMigrateFromDocuments();

// ── Node.js Runtime for SDK Subprocesses ────────────────────
// The Claude Agent SDK spawns `node cli.js` as a subprocess. Non-developer
// users don't have Node.js installed, so `node` isn't on PATH.
//
// PRIMARY (packaged builds): A real standalone Node.js binary is bundled
// at .claude/tools/node-runtime/node[.exe] inside the app resources.
// This is invisible to macOS (no Dock bounce, no GUI flash) because it's
// a headless binary — not the Electron app re-executed in Node mode.
//
// FALLBACK (dev mode or missing binary): The old ELECTRON_RUN_AS_NODE
// wrapper script at ~/.claude/bin/node[.cmd] is still created as a backup.

// REGRESSION GUARD (2026-07-03, mac-compat): on darwin, fs.accessSync(X_OK)
// passes for a binary of the WRONG architecture (an arm64 Mach-O is readable
// and "executable" on an Intel Mac, it just fails at spawn with "Bad CPU
// type"). The x64 DMG historically shipped an arm64 node, so every Intel user
// silently trusted a node that could never run, and the working
// ELECTRON_RUN_AS_NODE fallback was skipped. bundledNodeArchOK reads the
// Mach-O header and rejects a thin binary whose cputype does not match
// process.arch, so getBundledNodePath returns null and the caller falls back.
// It is deliberately FAIL-OPEN: universal binaries, unreadable headers, or any
// parse error return true so a genuinely-fine node is never rejected.
function bundledNodeArchOK(filePath) {
  if (process.platform !== 'darwin') return true;
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    let read = 0;
    try { read = fs.readSync(fd, buf, 0, 12, 0); } finally { fs.closeSync(fd); }
    if (read < 8) return true; // too small to judge — accept

    const magicLE = buf.readUInt32LE(0);
    const magicBE = buf.readUInt32BE(0);

    // Fat / universal binary (fat headers are big-endian): contains every
    // slice it needs, so it runs on any arch. Accept.
    if (magicBE === 0xcafebabe || magicBE === 0xcafebabf ||
        magicLE === 0xcafebabe || magicLE === 0xcafebabf) {
      return true;
    }

    // Thin 64-bit Mach-O. cputype is the u32 right after the magic.
    const CPU_X86_64 = 0x01000007;
    const CPU_ARM64 = 0x0100000c;
    let cputype = null;
    if (magicLE === 0xfeedfacf) {        // little-endian (normal native layout)
      cputype = buf.readUInt32LE(4);
    } else if (magicBE === 0xfeedfacf) { // big-endian variant (rare)
      cputype = buf.readUInt32BE(4);
    } else {
      return true; // 32-bit or non-Mach-O — not something we classify; accept
    }

    let fileArch = null;
    if (cputype === CPU_X86_64) fileArch = 'x64';
    else if (cputype === CPU_ARM64) fileArch = 'arm64';
    if (!fileArch) return true; // unknown cputype — accept

    return fileArch === process.arch;
  } catch {
    return true; // any error — accept, never break a working install
  }
}

// Check if a real standalone Node binary is bundled with the app.
// Returns the absolute path or null if not available.
// resolveClaudeCliEntry mirrors the SDK's own CLI lookup: the platform package
// `@anthropic-ai/claude-agent-sdk-<platform>-<arch>` ships the real `claude`
// binary, and modern SDK versions ship no cli.js at all. Returns null when
// nothing is found so the caller can fail fast with a real message rather than
// spawning a nonexistent path and hanging.
function resolveClaudeCliEntry(sdkDir) {
  const modulesDir = path.dirname(path.dirname(sdkDir)); // .../node_modules
  const ext = process.platform === 'win32' ? '.exe' : '';
  const candidates = [];
  const arch = process.arch;
  if (process.platform === 'linux') {
    candidates.push(path.join(modulesDir, '@anthropic-ai', `claude-agent-sdk-linux-${arch}-musl`, `claude${ext}`));
  }
  candidates.push(path.join(modulesDir, '@anthropic-ai', `claude-agent-sdk-${process.platform}-${arch}`, `claude${ext}`));
  for (const p of candidates) {
    try { fs.accessSync(p, fs.constants.X_OK); return { kind: 'binary', path: p }; } catch {}
  }
  const legacy = path.join(sdkDir, 'cli.js');
  try { fs.accessSync(legacy, fs.constants.R_OK); return { kind: 'js', path: legacy }; } catch {}
  return null;
}

function getBundledNodePath() {
  const binaryName = process.platform === 'win32' ? 'node.exe' : 'node';
  if (app.isPackaged) {
    const bundled = path.join(appInstall, '.claude', 'tools', 'node-runtime', binaryName);
    try {
      fs.accessSync(bundled, fs.constants.X_OK);
      if (!bundledNodeArchOK(bundled)) {
        console.warn('[node] Bundled Node is the wrong architecture for this Mac; falling back to ELECTRON_RUN_AS_NODE');
        return null;
      }
      return bundled;
    } catch {}
  }
  return null; // Dev mode or binary not bundled
}

// FALLBACK ONLY: ELECTRON_RUN_AS_NODE wrapper for dev mode / missing bundled node.
function createNodeWrapper() {
  const electronBin = process.execPath;
  const sep = process.platform === 'win32' ? ';' : ':';
  const nodeWrapperDir = path.join(os.homedir(), '.claude', 'bin');
  fs.mkdirSync(nodeWrapperDir, { recursive: true });
  if (process.platform === 'win32') {
    const nodeWrapper = path.join(nodeWrapperDir, 'node.cmd');
    const script = `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${electronBin}" %*\r\n`;
    let needsWrite = true;
    try { if (fs.readFileSync(nodeWrapper, 'utf8').includes(electronBin)) needsWrite = false; } catch {}
    if (needsWrite) fs.writeFileSync(nodeWrapper, script);
  } else {
    const nodeWrapper = path.join(nodeWrapperDir, 'node');
    const script = `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexport ELECTRON_NO_ASAR=1\nexec "${electronBin}" "$@"\n`;
    let needsWrite = true;
    try { if (fs.readFileSync(nodeWrapper, 'utf8').includes(electronBin)) needsWrite = false; } catch {}
    if (needsWrite) fs.writeFileSync(nodeWrapper, script, { mode: 0o755 });
  }
  if (!process.env.PATH.includes(nodeWrapperDir)) {
    process.env.PATH = nodeWrapperDir + sep + process.env.PATH;
  }
}

// Validates the node wrapper (only needed when bundled node is unavailable).
function validateNodeWrapper() {
  if (getBundledNodePath()) return; // Bundled Node available — wrapper not needed
  try {
    const isWin = process.platform === 'win32';
    const wrapperPath = path.join(os.homedir(), '.claude', 'bin', isWin ? 'node.cmd' : 'node');
    if (fs.existsSync(wrapperPath)) {
      const content = fs.readFileSync(wrapperPath, 'utf8');
      const stat = fs.statSync(wrapperPath);
      const isExecutable = isWin || (stat.mode & 0o111) !== 0;
      if (content.includes(process.execPath) && isExecutable) return;
      if (content.includes(process.execPath) && !isExecutable) {
        fs.chmodSync(wrapperPath, 0o755);
        return;
      }
    }
    createNodeWrapper();
  } catch (err) {
    console.error('[node-wrapper] Validation failed, recreating:', err.message);
    try { createNodeWrapper(); } catch (e) { console.error('[node-wrapper] Cannot create:', e.message); }
  }
}

// Bootstrap: prefer bundled Node, fall back to wrapper
if (app.isPackaged) {
  const bundledNode = getBundledNodePath();
  if (bundledNode) {
    // Real Node.js binary found — prepend its directory to PATH.
    // The SDK's spawn("node") will find this binary. No ELECTRON_RUN_AS_NODE,
    // no Dock bounce, no GUI flash. Invisible subprocess like grep or curl.
    const bundledDir = path.dirname(bundledNode);
    const sep = process.platform === 'win32' ? ';' : ':';
    process.env.PATH = bundledDir + sep + process.env.PATH;
    console.log('[node] Using bundled Node.js');
  } else {
    // Fallback: ELECTRON_RUN_AS_NODE wrapper (binary not yet bundled or dev build)
    try { createNodeWrapper(); } catch (e) { console.error('[node-wrapper]', e.message); }
  }
}

// REGRESSION GUARD (2026-05-09, binary-update-rsi):
// Resolve the Merlin engine binary using a 3-tier preference order:
//   1. canonical (user-writable per-OS — see app/binary-paths.js).
//      This is where /update writes after this release. ensureBinary
//      hydrates this from install-local on first launch.
//   2. install-local (<appInstall>/.claude/tools/Merlin) — bundled with
//      the installer. Used until canonical is hydrated. On Mac this is
//      read-only (inside the .app bundle), which is why we needed the
//      canonical user-writable layer in the first place — the
//      pre-binary-update-rsi code wrote /update binaries to workspace
//      while spawn preferred install-local, leading to the workspace
//      copy never being read AND install-local never being updateable.
//   3. workspace (<appRoot>/.claude/tools/Merlin) — legacy fallback for
//      installs that pre-date this module. cleanupOrphanBinaries()
//      deletes this once canonical is populated, so the fallback only
//      fires on a one-time transitional launch.
const binaryPaths = require('./binary-paths');
// Checksum resolution (fail-closed) + atomic engine swap for ensureBinary().
const engineInstall = require('./engine-install');
function getBinaryPath() {
  return binaryPaths.resolveBinaryPath({ appInstall, appRoot });
}

// execEngine — spawn the Go engine with automatic fallback across candidate
// binary paths. resolveBinaryPath picks the first EXISTING binary, but on
// Windows a Defender-quarantined canonical Merlin.exe still exists while
// being unspawnable (os error 225, "file contains a virus" — live incident
// 2026-09-11, Trojan:Win32/Gracing.I false-positive on the Go engine). That
// left every engine spawn — OAuth handoff, analytics, connectors — dead.
//
// This wrapper runs the spawn against each existing candidate in preference
// order (canonical → install-local → workspace) until one starts without a
// spawn-level error. `fn(child)` receives the live ChildProcess; the callback
// signature matches execFile's (err, stdout, stderr). Spawn-level failures
// (err with no stdout) advance to the next candidate; a process that ran and
// exited non-zero is a real engine error and is passed through, not retried.
function execEngine(args, options, fn) {
  const { execFile } = require('child_process');
  const candidates = binaryPaths.resolveBinaryPathCandidates({ appInstall, appRoot });
  const paths = candidates.length ? candidates : [getBinaryPath()];
  let idx = 0;
  const tryNext = () => {
    const binPath = paths[idx];
    const child = execFile(binPath, args, options, (err, stdout, stderr) => {
      // Spawn-level failure (couldn't start the process at all) AND more
      // candidates remain → try the next binary location.
      const spawnFailed = err && (err.code === 'ENOENT' || err.code === 'EPERM' || err.code === 'EACCES' || /225|virus|spawn/i.test(err.message || '')) && !stdout;
      if (spawnFailed && idx + 1 < paths.length) {
        console.warn(`[engine] spawn failed for ${binPath} (${err.code || err.message}); trying next candidate`);
        idx++;
        tryNext();
        return;
      }
      // Pass the child that actually produced this result so callers
      // tracking activeChildProcesses remove the right handle.
      fn(err, stdout, stderr, child);
    });
    child._enginePath = binPath;
    return child;
  };
  return tryNext();
}

let claudeSdkModulePromise = null;
const CLAUDE_SETUP_CACHE_MS = 2500;
// Mac cold start: SDK → spawn claude CLI → Node.js loads → connects to Desktop.
// 5s was too short (always timed out). 20s was too long (poor UX during polling).
// 12s balances cold-start latency with responsiveness.
const CLAUDE_SETUP_TIMEOUT_MS = 12000;
let cachedClaudeSetup = { at: 0, result: null };
let claudeSetupPromise = null;

function getPackagedResourcePath(...segments) {
  return path.join(appInstall, ...segments);
}

async function importClaudeAgentSdk() {
  if (!claudeSdkModulePromise) {
    claudeSdkModulePromise = (async () => {
      if (app.isPackaged) {
        const unpackedSdk = getPackagedResourcePath(
          'app.asar.unpacked',
          'node_modules',
          '@anthropic-ai',
          'claude-agent-sdk',
          'sdk.mjs',
        );
        return import('file://' + unpackedSdk.replace(/\\/g, '/'));
      }
      return import('@anthropic-ai/claude-agent-sdk');
    })();
  }

  try {
    return await claudeSdkModulePromise;
  } catch (err) {
    claudeSdkModulePromise = null;
    throw err;
  }
}

function execCommand(cmd, timeout = 5000) {
  const { exec } = require('child_process');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (!settled) {
        settled = true;
        resolve(payload);
      }
    };
    const child = exec(cmd, { timeout }, (error, stdout = '', stderr = '') => {
      finish({ error, stdout: stdout || '', stderr: stderr || '' });
    });
    child.on('error', (error) => finish({ error, stdout: '', stderr: '' }));
  });
}

// ── Cross-platform credential reader ──────────────────────
// Finds the Claude OAuth token using every known location on Mac and Windows.
// Returns the access token string, or null if not found.
//
// HARDENED AUTH CHAIN (v0.9.96):
//   1. File ~/.claude/.credentials.json — works on ALL platforms, instant
//   2. Env var CLAUDE_CODE_OAUTH_TOKEN — already set by parent process
//   3. [Mac] Keychain — scan 7 service names covering every Claude product
//   4. [Win] Windows alternate credential file paths (APPDATA/LOCALAPPDATA)
//
// After ANY source succeeds, the token is persisted to the file so subsequent
// launches are instant with zero interaction — matching the Windows experience.
// The file is also re-written after each successful SDK session to keep it fresh.

// REGRESSION GUARD (2026-04-27, sdk-token-silent-refresh):
// extractToken + readFileCredentialsForSession live in app/auth-credentials.js
// so they can be unit-tested without booting Electron. Importing them here
// keeps the in-file API identical to the pre-refactor version — every
// existing caller (Mac Keychain probe, Windows alt-paths, the post-login
// fs.watch handler) sees the same {token, raw, expiresAt, refreshable}
// shape. DO NOT re-define them inline; the duplication will silently drift.
const {
  CLAUDE_CRED_FILE,
  extractToken,
  readFileCredentialsForSession: _readFileCredentialsForSession,
} = require('./auth-credentials');

function persistCredentials(raw) {
  // REGRESSION GUARD (2026-06-28, refresh-token-strip): the canonical
  // ~/.claude/.credentials.json is the Tier-1 source the SDK reads to refresh
  // silently — it is ONLY useful if it carries a refreshToken. Writing a
  // non-refreshable (accessToken-only) blob here STRIPS silent-refresh and pins
  // the user to a forced browser sign-in on every token expiry — a root cause
  // of the repeated-re-auth incident. Refuse any blob that isn't refreshable so
  // a good file can never be downgraded to a bare one. Legit callers pass a
  // real CLI/keychain blob (result.raw) that carries the refreshToken and are
  // unaffected; only the synthetic bare-token writes are rejected.
  try {
    const parsed = extractToken(raw);
    if (!parsed || !parsed.refreshable) {
      console.warn('[auth] Refusing to persist a non-refreshable credential to the Tier-1 file (would strip silent-refresh)');
      return false;
    }
    const claudeDir = path.join(os.homedir(), '.claude');
    fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(CLAUDE_CRED_FILE, raw, { mode: 0o600 });
    console.log('[auth] Credentials persisted to file');
    return true;
  } catch (e) {
    console.error('[auth] Failed to persist credentials:', e.message);
    return false;
  }
}

// REGRESSION GUARD (2026-04-27, sdk-chat-hang-fix):
// Hard wall-clock cap on the entire credential-resolution chain. Per-source
// timeouts (Mac Keychain 3s race, Win file fs.readFileSync) are not enough:
// a network-mounted home directory, a hung antivirus filter driver, or a
// future credential-source addition can each blow past the per-source cap
// and leave the whole startSession() blocked. Every async leg of this
// function MUST resolve within READ_CREDENTIALS_TOTAL_CAP_MS or the caller
// gets `null` and falls through to requireAuth(). DO NOT raise the cap to
// "give Keychain more time" — investigate the slow source first.
const READ_CREDENTIALS_TOTAL_CAP_MS = 7000;

async function readCredentials() {
  return Promise.race([
    _readCredentialsImpl(),
    new Promise((resolve) => setTimeout(() => {
      console.warn(`[auth] readCredentials timed out after ${READ_CREDENTIALS_TOTAL_CAP_MS}ms — falling back to no-creds`);
      resolve(null);
    }, READ_CREDENTIALS_TOTAL_CAP_MS)),
  ]);
}

// Thin adapter — pipes Merlin's persistCredentials into the pure helper
// from app/auth-credentials.js so a discovered no-dot variant gets
// normalized to the canonical path the SDK reads.
function readFileCredentialsForSession() {
  return _readFileCredentialsForSession({ persist: persistCredentials });
}

async function _readCredentialsImpl() {
  // 1. File — instant, cross-platform, no ACL issues
  try {
    const raw = fs.readFileSync(CLAUDE_CRED_FILE, 'utf8').trim();
    const result = extractToken(raw);
    if (result) {
      console.log('[auth] Token found in credentials file');
      return result.token;
    }
  } catch {}

  // 1b. File without dot prefix — some Claude Code versions use this path
  try {
    const altFile = path.join(os.homedir(), '.claude', 'credentials.json');
    const raw = fs.readFileSync(altFile, 'utf8').trim();
    const result = extractToken(raw);
    if (result) {
      console.log('[auth] Token found in credentials.json (no-dot variant)');
      persistCredentials(result.raw); // Normalize to the canonical path
      return result.token;
    }
  } catch {}

  // 2. Env var — may be set by parent process or CI
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    console.log('[auth] Token found in CLAUDE_CODE_OAUTH_TOKEN env');
    return process.env.CLAUDE_CODE_OAUTH_TOKEN;
  }

  // 3. macOS Keychain — fast scan with 3-second TOTAL cap (not per-service).
  // Previous implementation: 7 services × 3s each = 21s worst case.
  // New: try cached service first, then race all others with a 3s deadline.
  if (process.platform === 'darwin') {
    const keychainServices = [
      'Claude Code-credentials',
      'Claude Code',
      'Claude-credentials',
      'Claude',
      'claude-desktop-credentials',
      'com.anthropic.claude',
      'com.anthropic.claude-desktop',
    ];
    const { execFile } = require('child_process');
    const queryKeychain = (service) => new Promise((resolve) => {
      execFile('security', ['find-generic-password', '-s', service, '-w'],
        { timeout: 2000, encoding: 'utf8' },
        (err, stdout) => resolve(err ? '' : (stdout || '').trim()));
    });
    // Race all Keychain services in parallel — first valid token wins, 3s total cap
    try {
      const result = await Promise.race([
        (async () => {
          const results = await Promise.allSettled(keychainServices.map(s => queryKeychain(s)));
          for (let i = 0; i < results.length; i++) {
            if (results[i].status === 'fulfilled' && results[i].value) {
              const parsed = extractToken(results[i].value);
              if (parsed) {
                console.log('[auth] Token found in Keychain');
                persistCredentials(parsed.raw);
                return parsed.token;
              }
            }
          }
          return null;
        })(),
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)), // 3s hard cap
      ]);
      if (result) return result;
    } catch {}
  }

  // 4. Windows — check alternate credential file locations. Claude Code's
  //    CLI primarily stores at ~/.claude/.credentials.json (already
  //    checked as CLAUDE_CRED_FILE at the top of this function), but
  //    older versions may still write to %APPDATA%/Claude or similar.
  //    We intentionally do NOT probe Windows Credential Manager — see
  //    the REGRESSION GUARD below for the full history (Codex P1 #2,
  //    2026-04-14).
  if (process.platform === 'win32') {
    const winCredPaths = [
      path.join(process.env.APPDATA || '', 'Claude', '.credentials.json'),
      path.join(process.env.APPDATA || '', 'Claude Code', '.credentials.json'),
      path.join(process.env.LOCALAPPDATA || '', 'Claude', '.credentials.json'),
      path.join(process.env.LOCALAPPDATA || '', 'Claude Code', '.credentials.json'),
    ];
    for (const wcp of winCredPaths) {
      try {
        const raw = fs.readFileSync(wcp, 'utf8').trim();
        const result = extractToken(raw);
        if (result) {
          console.log(`[auth] Token found in Windows path: ${wcp}`);
          persistCredentials(result.raw);
          return result.token;
        }
      } catch {}
    }

    // REGRESSION GUARD (2026-04-14, Codex P1 #2 — misleading cmdkey probe):
    // Do NOT add a `cmdkey /list` fallback here. A previous version
    // walked Windows Credential Manager entries, detected anything
    // whose Target name contained "Claude" or "Anthropic", and logged
    // "Credential Manager has Claude entries" — giving the honest
    // impression that those credentials could actually be used. They
    // cannot: cmdkey only lists Target names, and the DPAPI blob under
    // each Target needs a native Win32 addon (CredReadW + CryptUnprotectData)
    // to decrypt. Pure Node has no safe way to read it, so the detection
    // did nothing except pollute the log and mislead future debuggers.
    //
    // For Claude Code CLI users this is a non-issue: the CLI writes its
    // OAuth token to ~/.claude/.credentials.json (checked first at the
    // top of this function), not to Credential Manager. For Claude
    // Desktop users the token format is different and not consumable
    // by the SDK anyway, so even a working reader would not help.
    //
    // If you are tempted to re-add "detect credentials we can't read",
    // add a working DPAPI reader instead. Otherwise leave this path
    // explicitly empty — silence beats a false positive.
  }

  console.log('[auth] No credentials found in any location');
  return null;
}

// Keep the old name as an alias for backward compatibility
async function readMacCredentials() {
  return readCredentials();
}

async function getClaudeDesktopStatus() {
  const status = { installed: false, running: false, path: null };

  if (process.platform === 'darwin') {
    const userApps = path.join(os.homedir(), 'Applications');
    const candidates = [
      '/Applications/Claude.app',
      '/Applications/Claude Desktop.app',
      path.join(userApps, 'Claude.app'),
      path.join(userApps, 'Claude Desktop.app'),
    ];

    for (const candidate of candidates) {
      try {
        fs.accessSync(candidate, fs.constants.F_OK);
        status.installed = true;
        status.path = candidate;
        break;
      } catch {}
    }

    if (!status.installed) {
      const { stdout } = await execCommand(
        `mdfind "kMDItemKind == 'Application' && (kMDItemFSName == 'Claude.app' || kMDItemFSName == 'Claude Desktop.app')"`,
        3000,
      );
      const discovered = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      if (discovered) {
        status.installed = true;
        status.path = discovered;
      }
    }

    const { stdout } = await execCommand(
      `pgrep -if "/Claude( Desktop)?\\.app/" || pgrep -x "Claude" || pgrep -f "Claude Desktop"`,
      3000,
    );
    status.running = stdout.trim().length > 0;
    return status;
  }

  if (process.platform === 'win32') {
    // Check if running
    const { stdout } = await execCommand('tasklist /FI "IMAGENAME eq Claude.exe" /NH', 3000);
    status.running = stdout.toLowerCase().includes('claude.exe');
    // Check common install locations
    const localAppData = process.env.LOCALAPPDATA || '';
    const winCandidates = [
      path.join(localAppData, 'Programs', 'claude-desktop', 'Claude.exe'),
      path.join(localAppData, 'Programs', 'Claude', 'Claude.exe'),
      path.join(localAppData, 'claude-desktop', 'Claude.exe'),
      path.join(process.env.PROGRAMFILES || '', 'Claude', 'Claude.exe'),
    ];
    for (const candidate of winCandidates) {
      try {
        fs.accessSync(candidate, fs.constants.F_OK);
        status.installed = true;
        status.path = candidate;
        break;
      } catch {}
    }
    // If it's running, it's obviously installed
    if (status.running) status.installed = true;
    return status;
  }

  const { stdout } = await execCommand('pgrep -x "Claude" || pgrep -f "Claude Desktop"', 3000);
  status.running = stdout.trim().length > 0;
  return status;
}

function isClaudeAuthError(message = '') {
  // REGRESSION GUARD (2026-06-28, broad-auth-matcher): narrowed from the old
  // /auth|...|token|...|account/ which mis-classified ANY error merely
  // mentioning "token" (e.g. a rate-limit/quota message) or "account" as an
  // auth failure and forced a needless browser sign-in. Match only language
  // that genuinely indicates missing/expired/invalid CREDENTIALS.
  return /not logged in|please run \/login|login required|invalid api key|authentication[_ ]?(?:failed|error)|unauthorized|oauth token (?:has been revoked|is expired|expired)|failed to authenticate|credentials?\s+(?:missing|not found|expired|invalid)|\b401\b/i.test(message);
}

// REGRESSION GUARD (2026-04-24, auth-error-graceful):
// The Claude Agent SDK emits authentication failures as a synthetic
// assistant message with `isApiErrorMessage: true` and `error:
// 'authentication_failed'`. The message's content array carries the raw
// upstream error text — which on a 401 is a verbatim Anthropic API JSON
// payload like:
//
//   `Failed to authenticate. API Error: 401 {"type":"error","error":
//    {"type":"authentication_error","message":"OAuth token expired"}}`
//
// If we forward that message through the normal `sdk-message` pipe, the
// renderer's streaming text path (stream_event → content_block_delta →
// appendText) lands the raw JSON inside a chat bubble. Paying users then
// see a stack-trace-grade error dialog followed by a "Merlin tried 3
// times" retry banner — violating CLAUDE.md Rule 6 (friendlyError). The
// user's exact words on 2026-04-23: "this cannot happen, we need to fail
// and clear gracefully."
//
// Classification runs against:
//   (a) the synthetic wrapper fields (`isApiErrorMessage` / `error:
//       'authentication_failed'`) — the canonical signal emitted by
//       `r3()` in the SDK's cli.js
//   (b) the text-delta fallback — defence in depth, for future SDK
//       versions that stream the auth error as text chunks instead of
//       (or in addition to) a one-shot assistant wrapper
//   (c) the raw 401 JSON fingerprint — the literal authentication_error
//       type string that Anthropic's API returns; anchors detection
//       even if SDK wording changes
//
// The classifier is pure + side-effect-free. The caller (the fan-out
// site in startSession) is responsible for swallowing the message,
// freezing the queue for replay, and calling requireAuth() to open the
// sign-in flow. See the matching REGRESSION GUARD block at the fan-out
// site and the unit test in app/main-auth-error-intercept.test.js.
function isSdkAuthErrorMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  // (a) Canonical SDK wrapper — the authoritative signal.
  if (msg.type === 'assistant') {
    if (msg.error === 'authentication_failed') return true;
    if (msg.isApiErrorMessage === true) {
      // `isApiErrorMessage` alone is not auth-specific (the SDK also
      // uses it for billing / invalid_request). Inspect the content
      // for the auth fingerprint before claiming this is an auth fail.
      const blocks = msg.message && Array.isArray(msg.message.content) ? msg.message.content : [];
      for (const b of blocks) {
        if (b && b.type === 'text' && typeof b.text === 'string' && authErrorFingerprint(b.text)) {
          return true;
        }
      }
    }
  }
  // (b) Stream-event fallback — catches the text_delta path if a future
  // SDK version streams the auth-error content block instead of
  // bundling it in one assistant message.
  if (msg.type === 'stream_event' && msg.event && msg.event.type === 'content_block_delta') {
    const d = msg.event.delta;
    if (d && d.type === 'text_delta' && typeof d.text === 'string' && authErrorFingerprint(d.text)) {
      return true;
    }
  }
  return false;
}

// authErrorFingerprint matches the literal strings only ever present
// in an auth-failure payload. Must NOT match billing errors, 403
// permission errors, rate-limit errors, or ANY other 4xx — those have
// their own recovery paths and must still stream normally so
// friendlyError can classify them. Kept narrow on purpose.
function authErrorFingerprint(text) {
  if (!text || typeof text !== 'string') return false;
  return (
    text.includes('Failed to authenticate')
    || text.includes('"type":"authentication_error"')
    || text.includes('"type": "authentication_error"')
    || /Please run \/login/i.test(text)
    || /OAuth token (has been revoked|is expired|expired)/i.test(text)
  );
}

// sendInlineMessage renders a system-generated chat bubble in the renderer
// without going through the SDK message pipeline. Used for auth prompts,
// engine download status, etc. — anything that needs to appear in the chat
// but isn't an SDK response.
//
// The renderer-side handler (onInlineMessage) is responsible for:
//  - Clearing the typing indicator
//  - Adding a Claude bubble with the text
//  - Resetting sessionActive + stopping the ticking timer
//  - Re-enabling the input
function sendInlineMessage(text, opts = {}) {
  const payload = { text: String(text || ''), kind: opts.kind || 'info' };
  if (win && !win.isDestroyed()) {
    win.webContents.send('inline-message', payload);
  }
  if (wsServer && typeof wsServer.broadcast === 'function') {
    wsServer.broadcast('inline-message', payload);
  }
}

// requireAuth is the UNIFIED auth-failure entry point. Called from every
// code path that discovers "we don't have working credentials" — startSession
// missing-creds, SDK auth-error responses, token-expired errors, etc.
//
// This function does NOT render a passive message and hope the user figures
// out what to do. It fires an `auth-required` IPC event to the renderer,
// which immediately:
//   1. Shows an inline bubble: "Connecting your Claude account…"
//   2. Calls triggerClaudeLogin() automatically — no user click required
//   3. On success, replays the message that triggered auth (so the user's
//      original request is not dropped — critical UX, covered by Codex P1 #5)
//   4. On failure, renders a Sign In button for manual retry
//
// Why a dedicated event instead of a generic inline-message + button: the
// inline-message path is a dumb bubble renderer. Unifying auth through its
// own event means: (a) one source of truth for "user is unauthenticated",
// (b) auto-triggering login without a second click, (c) reliably replaying
// the triggering prompt (inline-message has no hook for that).
//
// `context` is an optional string describing why auth failed (e.g. "session
// start", "token expired"). Shown in the bubble so the user gets minimal
// but useful feedback.
function requireAuth(context) {
  const payload = {
    context: context || 'session start',
    timestamp: Date.now(),
  };
  console.log('[auth] requireAuth emitting auth-required event:', payload);
  if (win && !win.isDestroyed()) {
    win.webContents.send('auth-required', payload);
  }
  if (wsServer && typeof wsServer.broadcast === 'function') {
    wsServer.broadcast('auth-required', payload);
  }
}

async function probeClaudeSetup(force = false) {
  if (!force && cachedClaudeSetup.result && (Date.now() - cachedClaudeSetup.at) < CLAUDE_SETUP_CACHE_MS) {
    return cachedClaudeSetup.result;
  }
  if (claudeSetupPromise) return claudeSetupPromise;

  claudeSetupPromise = (async () => {
    const desktop = await getClaudeDesktopStatus();
    let querySession = null;
    let result;

    // Previously gated on desktop.installed/running for Mac, but this was
    // too restrictive: mdfind can fail, Spotlight can be disabled, and the
    // SDK can authenticate via Claude Code CLI even without Claude Desktop.
    // Now we always try the SDK probe. Desktop status is still reported in
    // the result for the UI to show helpful guidance if the probe fails.

    try {
      const { query } = await importClaudeAgentSdk();
      // ELECTRON_RUN_AS_NODE prevents the subprocess from launching as a macOS GUI app
      // (which causes dock bouncing and hangs). Without it, the Electron binary registers
      // with the window server instead of running as headless Node.
      const probeEnv = { ...process.env, BROWSER: 'none' };
      if (!getBundledNodePath()) probeEnv.ELECTRON_RUN_AS_NODE = '1'; // Only needed for wrapper fallback
      if (process.platform === 'darwin' && !probeEnv.CLAUDE_CODE_OAUTH_TOKEN && !probeEnv.ANTHROPIC_API_KEY) {
        const token = await readMacCredentials();
        if (token) {
          probeEnv.CLAUDE_CODE_OAUTH_TOKEN = token;
        } else {
          // No credentials on Mac — skip the expensive SDK probe (it will always
          // fail without a token, wasting up to 12s). Return needsLogin immediately
          // so the renderer triggers auto-login within milliseconds.
          console.log('[setup-probe] No Mac credentials found — skipping probe, needs login');
          result = {
            ready: false,
            needsLogin: true,
            desktopInstalled: desktop.installed,
            desktopRunning: desktop.running,
            desktopPath: desktop.path,
            reason: 'Signing in to your Claude account...',
          };
          cachedClaudeSetup = { at: Date.now(), result };
          return result;
        }
      }
      querySession = query({
        prompt: 'Merlin readiness check.',
        options: {
          cwd: appRoot,
          permissionMode: 'default',
          settingSources: ['project'],
          env: probeEnv,
        },
      });

      let probeTimer;
      const timeout = new Promise((_, reject) => {
        probeTimer = setTimeout(() => reject(new Error('Claude setup timed out')), CLAUDE_SETUP_TIMEOUT_MS);
      });
      const account = await Promise.race([querySession.accountInfo(), timeout]);
      clearTimeout(probeTimer);
      console.log('[setup-probe] accountInfo:', JSON.stringify(account || null));
      const hasAccount = !!(account && (
        account.email ||
        account.organization ||
        account.subscriptionType ||
        account.tokenSource ||
        account.apiKeySource ||
        account.apiProvider
      ));

      if (!hasAccount) {
        // SDK connected but returned no auth data — user likely hasn't signed in
        // inside Claude Desktop, or their session expired.
        throw new Error(
          desktop.running
            ? 'Claude Desktop is running but your session may have expired. Open Claude Desktop and make sure you\'re signed in.'
            : 'Claude account information unavailable — sign in to Claude Desktop first.'
        );
      }

      result = {
        ready: true,
        desktopInstalled: desktop.installed,
        desktopRunning: desktop.running,
        desktopPath: desktop.path,
        reason: 'Claude is ready. Starting Merlin...',
      };
    } catch (error) {
      const errorMessage = error?.message || String(error);
      console.error('[setup-probe] SDK connection failed:', errorMessage);
      let reason;

      if (/app\.asar\.unpacked|Cannot find module|Cannot find package/i.test(errorMessage)) {
        reason = 'Merlin could not load its Claude integration. Please reinstall Merlin.';
      } else if (/not logged in|please run \/login|login required/i.test(errorMessage) || isClaudeAuthError(errorMessage)) {
        // Mac: no Claude Code credentials — needs one-time browser login.
        // Return needsLogin so the renderer triggers auto-login immediately
        // instead of showing a confusing "open Claude Desktop" message.
        result = {
          ready: false,
          needsLogin: true,
          desktopInstalled: desktop.installed,
          desktopRunning: desktop.running,
          desktopPath: desktop.path,
          reason: 'Signing in to your Claude account...',
          error: errorMessage,
        };
        cachedClaudeSetup = { at: Date.now(), result };
        return result;
      } else if (/timed? ?out/i.test(errorMessage)) {
        // REGRESSION GUARD (2026-04-14, Codex P3 #6): probe messages
        // used to push users at Claude Desktop ("Open Claude Desktop
        // and sign in first"), which is no longer relevant — Merlin
        // auths through the in-app OAuth flow (triggerClaudeLogin).
        // Keep reasons focused on the in-app retry path. Do not re-
        // introduce Desktop install/launch prompts here without
        // matching UI that can actually act on them.
        reason = 'Connection to Claude timed out. Click Retry to sign in again.';
      } else if (/ECONNREFUSED|ENOENT|spawn|EPIPE/i.test(errorMessage)) {
        // SDK can't reach the bundled Claude Code runtime at all.
        reason = 'Merlin could not find its Claude connection. Please reinstall Merlin.';
      } else {
        reason = 'Merlin could not reach Claude. Click Retry to sign in again.';
      }

      result = {
        ready: false,
        desktopInstalled: desktop.installed,
        desktopRunning: desktop.running,
        desktopPath: desktop.path,
        reason,
        error: errorMessage,
      };
    } finally {
      try { querySession?.close(); } catch {}
    }

    cachedClaudeSetup = { at: Date.now(), result };
    return result;
  })().finally(() => {
    claudeSetupPromise = null;
  });

  return claudeSetupPromise;
}

// ── Workspace bootstrap + sync ──────────────────────────────
// Synchronous, verified. Replaces the prior async `cp -Rn` + `robocopy`
// pipeline that returned before any error could be observed.
//
// REGRESSION GUARD (2026-05-03, mac-persistence-rsi): the prior implementation
// fired three async child processes via `execFile(...)` and a callback chain,
// and any non-zero exit code (or even a hard read failure) was silently
// dropped — the next callback ran, and the function returned without ever
// signalling failure. On Mac, a translocated-DMG launch where `appInstall`
// pointed into a read-only `/private/var/folders/.../AppTranslocation/<UUID>`
// path could fail `cp -Rn` partway through, leaving `~/Merlin/CLAUDE.md`
// missing — and the SINGLE-SIGNAL `isFirstRun` check at line 1710 then
// mis-classified the next launch as a fresh install and re-routed the user
// into onboarding. Two reinforcing fixes shipped together:
//   1. isReturningUser() (above) now has FIVE independent signals so a
//      missing CLAUDE.md alone can't trigger re-onboarding.
//   2. bootstrapWorkspace() is now synchronous with `fs.cpSync({ recursive,
//      force: false })` — same skip-existing semantics, but Node-native
//      (no platform-specific cp/robocopy), AND it verifies post-copy that
//      every load-bearing root file landed. Verification failure logs a
//      LOUD error (via appendErrorLog) so support can see the bootstrap
//      failed instead of debugging a phantom re-onboarding.
function bootstrapWorkspace() {
  if (!app.isPackaged) return { ok: true, skipped: true, reason: 'dev-build' };
  try { fs.mkdirSync(appRoot, { recursive: true }); } catch (_) {}

  const result = { ok: true, copied: 0, missing: [], errors: [] };
  // Subdirectory copies — recursive, skip-existing (force:false). We DO
  // NOT want to clobber user content (memory.md edits, downloaded
  // products, results). The skip-existing semantics match the prior
  // `cp -Rn` / `robocopy /XN /XC /XO` behaviour.
  const subdirCopies = [
    [path.join(appInstall, '.claude'), path.join(appRoot, '.claude')],
    [path.join(appInstall, 'assets'), path.join(appRoot, 'assets')],
  ];
  for (const [src, dst] of subdirCopies) {
    if (!fs.existsSync(src)) {
      result.missing.push(src);
      continue;
    }
    try {
      fs.cpSync(src, dst, { recursive: true, force: false, errorOnExist: false });
      result.copied += 1;
    } catch (e) {
      result.errors.push({ src, dst, message: e.message });
    }
  }
  // Root files — same skip-existing semantics. CLAUDE.md is load-bearing
  // for the legacy isFirstRun check; we verify it landed after the loop.
  for (const f of ['CLAUDE.md', 'version.json', 'memory.md', 'README.txt']) {
    const src = path.join(appInstall, f);
    const dest = path.join(appRoot, f);
    try {
      if (fs.existsSync(src) && !fs.existsSync(dest)) {
        fs.copyFileSync(src, dest);
        result.copied += 1;
      }
    } catch (e) {
      result.errors.push({ src, dst: dest, message: e.message });
    }
  }
  // Verify the load-bearing entry — CLAUDE.md is the single file that, if
  // missing, would have mis-classified the next launch as first-run under
  // the OLD isFirstRun (single-signal) logic. We keep verifying it post-
  // bootstrap as a defence-in-depth signal — and surface a LOUD error so
  // support can see what actually happened on a failed launch.
  result.verified = fs.existsSync(path.join(appRoot, 'CLAUDE.md'));
  if (!result.verified) {
    result.ok = false;
    const msg = `[workspace] bootstrap verification FAILED — ${path.join(appRoot, 'CLAUDE.md')} is missing after copy. errors=${JSON.stringify(result.errors)} missing=${JSON.stringify(result.missing)}`;
    console.error(msg);
    try { appendErrorLog(`${new Date().toISOString()} ${msg}\n`); } catch {}
  } else {
    console.log(`[workspace] Bootstrap complete (${result.copied} entries, ${result.errors.length} errors)`);
  }
  return result;
}

let win = null;
let tray = null;
let forceQuit = false;
let resolveNextMessage = null;
// REGRESSION GUARD (2026-06-30, message-integrity sweep): resolveNextMessage is
// a SINGLE-SHOT resolver. Once invoked, its promise is settled and calling it
// again is a no-op — but the variable stays truthy until the message generator
// loops back and reassigns it (or teardown nulls it). The send-message fast path
// keys on `if (resolveNextMessage)` to mean "the generator is parked awaiting
// input, deliver now". A STALE truthy resolver (post-Escape, or a dying
// auth-intercepted session whose for-await hasn't unwound) makes that a no-op
// that returns {success:true} while the user's message silently vanishes —
// never queued, never delivered. ALWAYS resolve THROUGH this helper so the
// variable is nulled the instant it is consumed; a send arriving in the gap
// then correctly falls through to the queue branch. The ONLY place that may
// assign resolveNextMessage is the generator's `await new Promise(...)`; every
// invocation goes through settleNextMessage (enforced by main-message-integrity.test.js).
function settleNextMessage(value) {
  const fn = resolveNextMessage;
  resolveNextMessage = null;
  if (fn) { try { fn(value); } catch {} }
}
const activeChildProcesses = new Set(); // track spawned Merlin.exe for cleanup
// §G7 — Holds the most recent MCP ctx so `before-quit` can reach
// ctx.jobStore (the in-process JobStore backing long-running MCP tools
// like full-site SEO audits). Set after each successful
// createMerlinMcpServer. Cleared on shutdown. Re-set on brand switch /
// session restart.
let _lastMcpCtx = null;
// Local MCP IPC endpoint (Unix socket / Windows named pipe) for the
// Claude Desktop sidecar shim. Single instance for the lifetime of the
// app process: created at app boot by bootMcpIpcEndpoint (or by the first
// startSession if boot could not) and refreshed (setTools) on every
// session. Stopped on before-quit.
// See app/mcp-ipc-endpoint.js for the full security boundary comment.
let _mcpIpcEndpoint = null;
let pendingMessageQueue = []; // Queue messages sent before SDK is ready
let pendingApprovals = new Map();
let activeQuery = null;
let _suppressNextResponse = false; // Suppress SDK responses for internal actions (spell toggle/create)
// Handle for the 120s suppression safety-clear timer. Tracked so a second
// silent send can disarm the FIRST send's stale timer before arming its own.
// Without this, the stale timer fires mid-window and un-suppresses the newer
// silent turn, leaking the tail of an internal spell-toggle/welcome response
// into the user's chat (recurrence of the 2026-04-24 incident).
let _suppressClearTimer = null;

// True while we're between "auth failed" and "user completed login". While
// this flag is set, the session finally block must NOT clear pendingMessageQueue
// — we want the triggering user message to survive across auth recovery so it
// gets replayed automatically once the new session starts. Set in startSession()
// when credentials are missing, cleared when the next session successfully drains
// the queue or when the renderer explicitly abandons the pending auth.
let _queueFrozenForAuth = false;

// REGRESSION GUARD (2026-06-28, silent-retry-hang REVERT): the v1.31.3 one-shot
// silent session restart on auth error was reverted. It re-entered startSession()
// at a fixed 250ms delay, but activeQuery only clears when the SDK closes the
// stream (later), so the restart raced the "session already active" guard and
// no-op'd — leaving the user hung on "Starting session…" with NO sign-in prompt
// (live incident: a user could not add a brand). The proven behavior is: an auth
// error opens the sign-in IMMEDIATELY (requireAuth) so the user always reaches a
// resolution. Re-auth frequency is still reduced by the kept Tier-1 fixes
// (persistCredentials refuses non-refreshable blobs, Windows alt-path → Tier-1,
// narrowed isClaudeAuthError). A safe silent-retry can return later, designed to
// restart ON TEARDOWN (after activeQuery clears), not on a fixed timer.

// True while a switch-brand body is executing. Read by
// startSessionForQueuedMessage (REGRESSION GUARD below) so queue-drain
// paths never boot a session mid-switch. Serialization of the switches
// themselves lives in _brandSwitchCoalescer (switch-coalescer.js): rapid
// clicks queue with last-click-wins instead of the old reject-and-ask-the-
// user-to-retry guard, which forced users to click a brand twice.
let _switchInProgress = false;
const _brandSwitchCoalescer = createSwitchCoalescer();
// How long to wait for activeQuery.interrupt() before proceeding anyway
// (a turn wedged inside a tool call must not hold the switch hostage; the
// unwind wait below still confirms the loop actually cleared).
const SWITCH_INTERRUPT_TIMEOUT_MS = 3000;
// How long to wait for the SDK loop to unwind after the interrupt. The old
// 2s bail returned "try again" to the user (the literal two-click bug);
// with the renderer's progress state this patience is honest, and only a
// genuinely wedged loop fails, with a clear message, after this window.
const SWITCH_UNWIND_TIMEOUT_MS = 10000;

// REGRESSION GUARD (2026-07-04, perf-rsi wrong-brand-session race):
// startSessionForQueuedMessage is the ONLY way the queue-drain paths may
// boot a session. It refuses to start while a brand switch is in flight.
// The race it closes: switch-brand clears activeQuery mid-flight (its drain
// loop) and then calls startSession(targetBrand). If a user send lands in
// that window, a bare `if (!activeQuery) startSession()` would boot a
// session with NO brand override (the old activeBrand, since writeState for
// the new brand has not run yet), win the activeQuery singleton, and the
// switch's own startSession(targetBrand) would then no-op ("already
// active") -> the UI shows the new brand while the live session runs the
// old one. The queued message was already pushed to pendingMessageQueue, so
// it drains into the switch's session instead. Any bare
// `if (!activeQuery) startSession()` in a queue-drain path is this bug class
// returning; a source-scan lock (perf-hygiene.test.js) enforces it.
function startSessionForQueuedMessage() {
  if (activeQuery || _switchInProgress) return;
  startSession();
}

// Serializes startSession() init against rapid switch-brand toggles.
// startSession's pre-query awaits (subscription check + SDK import + MCP
// boot) create a window where activeQuery is still null but a session is
// about to be created. Without this barrier, a second rapid switch lands
// in that window, its abort sequence no-ops (nothing to abort), it fires
// its own startSession, and the two init chains race on the activeQuery
// singleton — leaving the UI pointing at one brand while the live SDK
// session runs as another. See app/async-barrier.js for the tested
// implementation + race-serialization test. The barrier is armed at the
// top of startSession and released in a finally block wrapping the init
// phase, so every exit path — early return, successful query assignment,
// thrown error — unblocks the waiters.
const _sessionInitBarrier = createInitBarrier();


// Auto-expire pending approvals after 15 minutes
const APPROVAL_TIMEOUT_MS = 15 * 60 * 1000;

// macOS bounces the dock once; every other platform flashes the taskbar until activated.
function nudgeForApproval() {
  if (!win || win.isDestroyed() || win.isFocused()) return;
  try {
    if (process.platform === 'darwin' && app.dock && typeof app.dock.bounce === 'function') {
      app.dock.bounce('informational');
    } else if (typeof win.flashFrame === 'function') {
      win.flashFrame(true);
    }
  } catch {}
}

// ── Window ──────────────────────────────────────────────────

async function createWindow() {
  nativeTheme.themeSource = 'dark';

  const windowOptions = {
    width: 900,
    height: 670,
    minWidth: 500,
    minHeight: 400,
    backgroundColor: '#1a1a1c',
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    trafficLightPosition: process.platform === 'darwin' ? { x: 12, y: 12 } : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // REGRESSION GUARD (2026-09-04, main-window-sandbox-audit):
      // `sandbox: false` here is REQUIRED, not an oversight, and it is a
      // deliberate exception to the four-flag lockdown that governs the
      // brand-scraper window (Hard-Won Security Rule 14).
      //
      // WHY: app/preload.js does `require('fs')`, `require('path')`, and
      // three relative requires (./facts/facts-cache, ./facts/verify-facts,
      // ./facts/chart-renderer). A sandboxed preload gets only a polyfilled
      // require serving a small allowlist (electron, events, timers, url) —
      // `fs`, `path`, and relative module paths all throw, so the preload
      // fails to load and the app boots with NO IPC bridge at all.
      //
      // WHAT IT COSTS: the preload process runs without the OS-level
      // renderer sandbox, so a renderer compromise reaches Node through the
      // preload's module graph rather than being confined to the sandbox.
      // Two things bound that cost, and BOTH must stay true:
      //   1. `contextIsolation: true` above — the preload's world is
      //      separate from page scripts, so the page cannot reach `fs`
      //      except through the explicit contextBridge surface.
      //   2. This window only ever loads app/index.html, our own local
      //      first-party markup. It NEVER loads third-party HTML. The window
      //      that does load arbitrary remote HTML is the brand scraper, and
      //      that one keeps `sandbox: true` plus no preload at all.
      // If this window is ever pointed at remote content, this flag has to
      // be revisited before that change ships, not after.
      //
      // The cheaper fix (drop `fs`/`path` from preload.js, move those reads
      // behind IPC) is a real option and would let this flip to true — it is
      // a preload refactor, not a one-line change, so it is not done here.
      sandbox: false,
      spellcheck: true,
    },
  };
  // macOS uses the bundle icon from the signed .app. Passing a PNG here forces
  // Electron through its runtime PNG decoder during startup, which is the crash
  // path reported in production on Electron 41 / macOS 26.
  if (process.platform !== 'darwin') {
    windowOptions.icon = path.join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png');
  }
  // Restore the last window geometry (Fable audit F7: every launch previously
  // reset to 900x670). Clamped against the live display set so a detached
  // monitor can never strand the window off-screen; a stale position falls
  // back to size-only and Electron centers the window.
  let savedWinBounds = null;
  try { savedWinBounds = readState().windowBounds || null; } catch { /* fresh install */ }
  try {
    const { screen } = require('electron');
    const restored = clampWindowBounds(savedWinBounds, screen.getAllDisplays(), {
      minWidth: windowOptions.minWidth,
      minHeight: windowOptions.minHeight,
    });
    if (restored) Object.assign(windowOptions, restored);
  } catch { /* keep defaults */ }
  win = new BrowserWindow(windowOptions);
  if (savedWinBounds && savedWinBounds.maximized) {
    try { win.maximize(); } catch { /* cosmetic */ }
  }
  // Persist geometry: debounced on resize/move, final flush on close. Normal
  // bounds are saved while maximized so un-maximizing later restores the real
  // size instead of the maximized rectangle.
  const winBoundsSnapshot = () => {
    const maximized = win.isMaximized();
    const b = maximized ? win.getNormalBounds() : win.getBounds();
    return { x: b.x, y: b.y, width: b.width, height: b.height, maximized };
  };
  const winBoundsSaver = createBoundsSaver((snap) => writeState({ windowBounds: snap }));
  win.on('resize', () => winBoundsSaver.schedule(winBoundsSnapshot));
  win.on('move', () => winBoundsSaver.schedule(winBoundsSnapshot));
  win.on('close', () => { try { winBoundsSaver.flush(winBoundsSnapshot); } catch { /* best effort */ } });

  // Register protocol for inline media — images, video, audio, PDFs.
  //
  // Video playback requires HTTP Range request support: HTML5 <video> elements
  // issue byte-range requests to Chromium and expect 206 Partial Content
  // responses with Content-Range / Accept-Ranges / Content-Length headers.
  // Without these, Chromium loads the file but can't determine duration,
  // can't seek, and often shows an empty 0:00 player. The original handler
  // returned a single full-body Response with no Range semantics, which
  // broke all video playback.
  //
  // This handler:
  //   - Validates the resolved path stays within appRoot (traversal guard)
  //   - Parses the Range header if present, returns 206 Partial Content
  //   - Otherwise returns 200 OK with Accept-Ranges: bytes so Chromium
  //     knows it can issue subsequent Range requests
  //   - Streams bytes instead of buffering the whole file in memory
  //   - Maps common media extensions to correct Content-Type (including .mov)
  const MIME_TYPES = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.pdf': 'application/pdf',
  };

  // Subdirectory allowlist — only user-facing media folders are reachable
  // via the renderer. Before this was pinned, any file under appRoot was
  // fetchable: renderer content could read CLAUDE.md, memory.md, version.json,
  // package.json, per-brand plaintext config (.claude/tools/.merlin-config-*),
  // and any other file the process could open. The traversal guard alone
  // only rejected ../ escapes out of appRoot — it didn't stop merlin://foo.md
  // from serving appRoot/foo.md.
  //
  // If you need to expose a new subdirectory, add it here explicitly rather
  // than loosening the check — the default-deny is the load-bearing property.
  const ALLOWED_MERLIN_ROOTS = ['results', 'assets', 'pwa'].map(
    (r) => path.resolve(appRoot, r) + path.sep
  );

  // REGRESSION GUARD (2026-05-11, image-unavailable-windows-case incident):
  // Windows filesystems are case-insensitive but JavaScript String.startsWith
  // is case-sensitive. The Go binary emits artifact paths via
  // forwardSlashPath which preserves whatever case the filesystem returned
  // — and that case can disagree with `appRoot` because os.homedir() and
  // process.env.USERPROFILE/HOMEPATH can return different casings of the
  // same canonical path on Windows. Live user report 2026-05-11: every
  // image-card in chat renders as "Image unavailable" even when files
  // exist on disk and the merlin:// URL points at them. Root cause was
  // 403 Forbidden from the startsWith mismatch (e.g.
  // filePath="C:\\Users\\Ryan\\Merlin\\results\\..." but
  // resolvedRoot="C:\\Users\\RYAN\\Merlin"). Existing retry-on-error
  // logic in gallery-viewer.js can't recover because the 403 is
  // permanent on every attempt. Fix: do path containment checks
  // case-insensitively on Windows (still byte-exact on macOS/Linux,
  // whose filesystems ARE case-sensitive). The MIME-type and existence
  // checks still gate access — only the prefix comparison is loosened.
  const pathContains = (haystack, needle) => {
    if (process.platform === 'win32') {
      return haystack.toLowerCase().startsWith(needle.toLowerCase());
    }
    return haystack.startsWith(needle);
  };
  const pathEquals = (a, b) => {
    if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase();
    return a === b;
  };

  protocol.handle('merlin', async (request) => {
    // Keep the same URL parsing the original handler used — treating the
    // entire `merlin://...` tail as a relative path. Using `new URL()` would
    // treat the first segment as the hostname and break paths like
    // `merlin://results/ad_xxx/final.mp4` → would drop the `results/` prefix.
    const requested = decodeURIComponent(request.url.replace(/^merlin:\/\//, ''));
    const filePath = path.resolve(appRoot, requested);
    const resolvedRoot = path.resolve(appRoot);
    if (!pathContains(filePath, resolvedRoot + path.sep) && !pathEquals(filePath, resolvedRoot)) {
      return new Response('Forbidden', { status: 403 });
    }

    // Subdir allowlist: the renderer can only reach results/, assets/, pwa/.
    if (!ALLOWED_MERLIN_ROOTS.some((r) => pathContains(filePath, r))) {
      return new Response('Forbidden', { status: 403 });
    }

    // Extension allowlist: refuse anything not in MIME_TYPES rather than
    // falling through to application/octet-stream. No .md, .json, .log, .js,
    // .html, etc. — keeping this to image/video/audio/pdf only closes the
    // broad "renderer-initiated filesystem browse" class of bug.
    const ext = path.extname(filePath).toLowerCase();
    if (!MIME_TYPES[ext]) {
      return new Response('Forbidden', { status: 403 });
    }

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return new Response('Not found', { status: 404 });
    }
    if (!stat.isFile()) {
      return new Response('Not found', { status: 404 });
    }

    // REGRESSION GUARD (2026-05-06, image-card-unavailable incident):
    // Reject 0-byte files explicitly. The Go binary's image pipeline
    // sometimes emits the gallery sentinel slightly before the bytes
    // hit disk on Windows (file exists at 0 bytes during atomic rename
    // /  partial flush). Pre-fix the handler returned 200 OK with an
    // empty body and Content-Length:0 — the browser treated it as a
    // SUCCESSFUL load of an empty image and never fired `error`, so
    // the stack-IMG retry-on-error path below couldn't kick in. Live
    // user report 2026-05-06: "Image still appears as unavailable
    // once rendered with the card style." Returning 425 Too Early
    // makes the browser fire `error` on the IMG, which the stack
    // retries (gallery-viewer.js), and on the second attempt the
    // file is fully written and the load succeeds.
    if (stat.size === 0) {
      return new Response('File not yet ready', { status: 425 });
    }

    const contentType = MIME_TYPES[ext];
    const totalSize = stat.size;

    // Parse Range header — Chromium's <video> element issues these
    const rangeHeader = request.headers.get('range') || request.headers.get('Range');
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (match) {
        let start = match[1] === '' ? NaN : parseInt(match[1], 10);
        let end = match[2] === '' ? NaN : parseInt(match[2], 10);
        // Handle "bytes=-N" (last N bytes) and "bytes=N-" (from N to end)
        if (Number.isNaN(start) && !Number.isNaN(end)) {
          start = Math.max(0, totalSize - end);
          end = totalSize - 1;
        } else if (!Number.isNaN(start) && Number.isNaN(end)) {
          end = totalSize - 1;
        }
        if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || end >= totalSize || start > end) {
          return new Response('Range not satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${totalSize}` },
          });
        }
        const chunkSize = end - start + 1;
        // Stream the requested slice — don't buffer in memory
        const nodeStream = fs.createReadStream(filePath, { start, end });
        const webStream = new ReadableStream({
          start(controller) {
            nodeStream.on('data', (chunk) => controller.enqueue(new Uint8Array(chunk)));
            nodeStream.on('end', () => controller.close());
            nodeStream.on('error', (err) => controller.error(err));
          },
          cancel() { nodeStream.destroy(); },
        });
        return new Response(webStream, {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(chunkSize),
            'Cache-Control': 'no-cache',
          },
        });
      }
    }

    // No Range header — return full body as a stream with Accept-Ranges: bytes
    // so Chromium knows it can issue subsequent Range requests for seeking.
    const nodeStream = fs.createReadStream(filePath);
    const webStream = new ReadableStream({
      start(controller) {
        nodeStream.on('data', (chunk) => controller.enqueue(new Uint8Array(chunk)));
        nodeStream.on('end', () => controller.close());
        nodeStream.on('error', (err) => controller.error(err));
      },
      cancel() { nodeStream.destroy(); },
    });
    return new Response(webStream, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(totalSize),
        'Cache-Control': 'no-cache',
      },
    });
  });

  win.loadFile(path.join(__dirname, 'index.html'));
  // §2.7: flush any merlin:// deep link that arrived before the window loaded.
  win.webContents.on('did-finish-load', () => {
    flushPendingDeepLink();
  });

  // ── Live archive invalidation ───────────────────────────────
  // The Archive panel needs to reflect filesystem truth without a manual
  // refresh: when the binary writes a fresh run folder, when the user
  // trashes via the bulk-cull viewer, or when an external tool drops a
  // file into results/. We attach a debounced fs.watch (recursive on
  // Win/Mac, polling fallback elsewhere) and broadcast a single
  // `archive-changed` event per burst — the renderer drops its cache
  // and rebuilds. Self-writes (.flags.json, archive-index.json + atomic
  // siblings) are filtered inside the watcher so flag toggles don't
  // trigger a feedback loop.
  try {
    const { createResultsWatcher } = require('./results-watcher');
    if (resultsWatcher) {
      try { resultsWatcher.stop(); } catch {}
      resultsWatcher = null;
    }
    // RSI-archive-perf iter 1, fix 1-1 + 1-3:
    //   • invalidate archive-scanner in-memory walk cache so next IPC call
    //     re-walks instead of serving stale items.
    //   • ship the changed-path SET to the renderer alongside the bare
    //     event so the renderer can decide between an incremental update
    //     and a full reload, and cancel any in-flight loadArchive that
    //     would otherwise discard a more-current result.
    //
    // REGRESSION GUARD (2026-05-13, rsi-archive-perf iter 1): the path
    // SET is informational only — every renderer code path MUST keep
    // working when the payload is `undefined` (older preload, missing
    // bridge). The bare 'archive-changed' send is also kept as a
    // back-compat fallback.
    resultsWatcher = createResultsWatcher(path.join(path.resolve(appRoot), 'results'), {
      onChange: (paths) => {
        try { require('./archive-scanner').invalidateScanCache(); } catch {}
        if (win && !win.isDestroyed()) {
          try {
            // Cap payload at 200 paths to keep IPC structured-clone cost
            // bounded during pathological 10k-file bursts. The renderer
            // treats > N paths as "full reload" regardless.
            const safePaths = Array.isArray(paths) ? paths.slice(0, 200) : [];
            win.webContents.send('archive-changed', { paths: safePaths, truncated: Array.isArray(paths) && paths.length > 200 });
          } catch {
            try { win.webContents.send('archive-changed'); } catch {}
          }
        }
      },
    });
    resultsWatcher.start();
  } catch (err) {
    console.warn('[archive-watcher] failed to start:', err && err.message);
  }

  // §6.2 — Handle a dead renderer. Before this lived here, a renderer
  // crash (OOM from a runaway marked+DOMPurify reparse, WebGL driver
  // panic, GPU process kill) left the main process alive with a blank
  // window and no way back — users had to force-quit. The Electron
  // event fires for every renderer fault: reason ∈ { 'crashed',
  // 'killed', 'oom', 'launch-failed', 'integrity-failure' }, all of
  // which warrant a reload banner + a wisdom ping so we know about it.
  //
  // Reload strategy: webContents.reload() if the window is still
  // visible (user still has the app focused — single refresh, minimal
  // surprise). If the window is hidden / blurred, let it be — a
  // next-launch reload is less disruptive than grabbing focus to show
  // a banner.
  win.webContents.on('render-process-gone', (_event, details) => {
    const reason = (details && details.reason) || 'unknown';
    const exitCode = (details && details.exitCode) || 0;
    console.error(`[render-crash] reason=${reason} exitCode=${exitCode}`);
    _pingWisdomCrash('render_crash', new Error(`render-process-gone: ${reason} (exit ${exitCode})`));
    // Don't fight Electron's default behaviour for launch-failed —
    // that's a pre-ready state where reload() would throw.
    if (reason === 'launch-failed') return;
    try {
      if (!win.isDestroyed()) {
        // Show a reload banner via the renderer if it survives the
        // reload — the renderer's main.js hook listens for this
        // channel to surface a toast: "Merlin reloaded after a
        // crash — your last message is in the input box."
        win.webContents.once('did-finish-load', () => {
          try { win.webContents.send('post-crash-reload', { reason, exitCode }); } catch {}
        });
        win.webContents.reload();
      }
    } catch (e) {
      console.error('[render-crash] reload failed:', e.message);
    }
  });

  // Open external links in OS default browser (opens Discord app if installed)
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' }; // Never open new Electron windows
  });

  // REGRESSION GUARD (2026-07-04, SEC RSI): navigation lock — defense-in-depth
  // with the index.html CSP (`default-src 'self'; script-src 'self'`). The main
  // window only ever renders the bundled local index.html. Deny any attempt to
  // navigate it to another document (e.g. a prompt-injection setting
  // window.location to a remote origin); http(s) targets are handed to the OS
  // browser like external links. In-page hash routing fires
  // `did-navigate-in-page`, not `will-navigate`, so this does not block the SPA.
  win.webContents.on('will-navigate', (event, navUrl) => {
    let sameDoc = false;
    try {
      const current = win.webContents.getURL();
      sameDoc = navUrl === current || navUrl === 'about:blank';
    } catch { /* fall through to deny */ }
    if (sameDoc) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(navUrl)) openExternalSafe(navUrl);
  });

  // Grant microphone permission for voice input.
  //
  // REGRESSION GUARD (2026-04-15, mic-in-production incident):
  // Dev mode worked because Electron auto-grants media permissions in the
  // default session when the window's URL is `file://`. Packaged builds
  // route through Chromium's full permission pipeline, which calls TWO
  // separate handlers:
  //
  //   1. setPermissionRequestHandler — async, fires when getUserMedia is
  //      called. Grants or denies the prompt.
  //   2. setPermissionCheckHandler   — sync, fires during feature-detection
  //      (navigator.permissions.query, enumerateDevices, and internally
  //      before the request handler). If this returns false, Chromium
  //      treats the feature as unavailable and the request handler
  //      NEVER fires — getUserMedia rejects with NotAllowedError.
  //
  // The old code set only the request handler, so production builds
  // silently denied mic access at the check-handler stage. Both handlers
  // are now wired to the same allowlist. Permissions we grant:
  //
  //   - media               (legacy Electron name for mic+camera)
  //   - mediaKeySystem      (DRM — harmless, required on some Win drivers)
  //   - microphone          (Chromium 121+ split mic/camera scope)
  //   - audioCapture        (Chromium spelling on some platforms)
  //
  // Everything else is denied, including geolocation/notifications/etc.
  // which we don't use.
  const ALLOWED_PERMISSIONS = new Set([
    'media',
    'mediaKeySystem',
    'microphone',
    'audioCapture',
  ]);
  win.webContents.session.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  win.webContents.session.setPermissionCheckHandler((_webContents, permission) => {
    return ALLOWED_PERMISSIONS.has(permission);
  });

  // Right-click context menu (Copy, Paste, Select All, etc.)
  win.webContents.on('context-menu', (_, params) => {
    const items = [];
    // Spellcheck suggestions
    if (params.misspelledWord) {
      const suggestions = params.dictionarySuggestions || [];
      if (suggestions.length > 0) {
        for (const s of suggestions.slice(0, 5)) {
          items.push({ label: s, click: () => win.webContents.replaceMisspelling(s) });
        }
      } else {
        items.push({ label: 'No suggestions', enabled: false });
      }
      items.push({ type: 'separator' });
    }
    if (params.selectionText) {
      items.push({ label: 'Copy', role: 'copy' });
    }
    if (params.isEditable) {
      items.push({ label: 'Paste', role: 'paste' });
      items.push({ label: 'Cut', role: 'cut' });
      items.push({ type: 'separator' });
      items.push({ label: 'Select All', role: 'selectAll' });
    }
    if (!params.isEditable && !params.selectionText) {
      items.push({ label: 'Select All', role: 'selectAll' });
    }
    if (params.linkURL) {
      items.push({ type: 'separator' });
      items.push({ label: 'Copy Link', click: () => { require('electron').clipboard.writeText(params.linkURL); } });
      items.push({ label: 'Open Link', click: () => { openExternalSafe(params.linkURL); } });
    }
    if (items.length > 0) {
      Menu.buildFromTemplate(items).popup({ window: win });
    }
  });

  // Enable DevTools in dev mode (Ctrl+Shift+I on Windows, Cmd+Option+I on Mac)
  if (!app.isPackaged) {
    win.webContents.on('before-input-event', (event, input) => {
      const devToolsTriggered = process.platform === 'darwin'
        ? (input.meta && input.alt && input.key.toLowerCase() === 'i')
        : (input.control && input.shift && input.key === 'I');
      if (devToolsTriggered) win.webContents.toggleDevTools();
    });
  }
  win.once('ready-to-show', () => {
    // Show window unless explicitly launched hidden (tray mode at startup)
    // ALWAYS show on first run (no workspace yet) — user needs to see the app after install
    // REGRESSION GUARD (2026-05-03, mac-persistence-rsi): isReturningUser()
    // checks FIVE independent persistence signals. Single-signal first-run
    // detection (just CLAUDE.md presence) was the load-bearing piece of the
    // Mac re-setup loop — bootstrap is async (setTimeout 500ms), so a user
    // who clicked through fast OR a translocated DMG launch where the
    // `cp -Rn` source was read-only could leave CLAUDE.md missing, which
    // mis-routed every relaunch into onboarding even though brand state
    // existed. See definition of isReturningUser() above.
    const isFirstRun = app.isPackaged && !isReturningUser();
    const launchedHidden = !isFirstRun && (process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAsHidden);
    // REGRESSION GUARD (2026-05-10, BUG-H003): paint window FIRST, then run
    // the fact-binding session-prelude execFile. The prelude spawn was
    // previously synchronous-ish in the ready-to-show callback (its
    // setup work — version.json read, config path resolution, child_process
    // require — ran on the same tick as the show decision) and added
    // 200–400ms of perceived first-paint latency on cold starts. Window
    // visibility is the user's primary loading signal; the prelude's only
    // dependency is the renderer being able to *receive* the
    // `fact-binding:init` IPC message, which is true any time after the
    // BrowserWindow exists. Defer with `setTimeout(..., 0)` so the spawn
    // fires after the current render frame. Do NOT move this back inside
    // the synchronous body of ready-to-show — measure with chrome devtools
    // performance tab if you suspect this fix needs revisiting.
    if (!launchedHidden) win.show();
    win.webContents.send('platform', process.platform);

    // ── Fact-binding Phase 12 rollout bridge ─────────────────────────
    // Runs the binary's session-prelude to mint/retrieve a per-session
    // HKDF seed, then forwards {sessionId, vaultKeyHex, brand, toolsDir}
    // into the renderer via the `fact-binding:init` IPC channel. Preload
    // (app/preload.js) listens, converts hex → Buffer in Node context,
    // and hands the Buffer to renderer.js's initFactBinding() through
    // the `window.merlinFactBinding.onInit(cb)` bridge. Guarded by TWO
    // switches (same as preload.js, kept in lockstep):
    //   (a) version.json featureFlags.factBinding === true  (production)
    //   (b) process.env.MERLIN_FACT_BINDING === '1'         (dev override)
    // Either suffices to turn on. Both missing → bridge is a no-op and
    // renderer.js keeps factBindingEnabled at its default false.
    //
    // REGRESSION GUARD (2026-04-18): NEVER interpolate vaultKeyHex into
    // an executeJavaScript source string. The prior architecture did
    // exactly that (`win.webContents.executeJavaScript('window.x=…'+hex+…)`)
    // and the HMAC key landed in the renderer's JS global scope,
    // readable from DevTools and any renderer-process memory read. The
    // current design keeps the hex confined to:
    //   main (Node) → ipcRenderer.send → preload (Node) → Buffer.from(hex)
    // and the renderer only ever sees the Buffer. `window` after init
    // contains no 64-char hex substring. `app/facts/preload-bridge.test.js`
    // source-scans this file + preload.js to lock the invariant.
    //
    // NEVER log vaultKey / vaultKeyHex — it seeds the HMAC for every
    // fact in the session. Presence checks only (`!vaultKeyHex`).
    //
    // REGRESSION GUARD (2026-05-10, BUG-H003): the entire fact-binding
    // bridge setup is wrapped in `setTimeout(..., 0)` so it runs in the
    // NEXT macrotask after `win.show()` paints. Don't unwrap this defer —
    // the version.json read, child_process require, and execFile spawn
    // were collectively adding 200–400ms of first-paint latency on cold
    // starts. The renderer is fine receiving `fact-binding:init` a few
    // ms after window paint; preload.js queues it correctly.
    setTimeout(() => {
      try {
        let factBindingOn = false;
        try {
          const v = JSON.parse(fs.readFileSync(path.join(appRoot, 'version.json'), 'utf8'));
          if (v && v.featureFlags && v.featureFlags.factBinding === true) factBindingOn = true;
        } catch { /* missing / malformed version.json — stay off */ }
        if (process.env.MERLIN_FACT_BINDING === '1') factBindingOn = true;

        if (factBindingOn) {
          const toolsDir = path.join(appRoot, '.claude', 'tools');
          // REGRESSION GUARD (2026-07-03, mac-compat): resolve the engine via
          // getBinaryPath(), not a hardcoded <appRoot>/.claude/tools/Merlin.
          // On mac the engine is relocated to a per-user writable dir and
          // cleanupOrphanBinaries() DELETES the workspace copy, so the old
          // hardcoded path did not exist on any mac install and fact-binding
          // silently never ran there.
          const binaryPath = getBinaryPath();
          const configPath = path.join(toolsDir, 'merlin-config.json');
          const sessionId = 'sess-' + require('crypto').randomBytes(8).toString('hex');
          // Brand is discovered lazily by the binary from workspace state;
          // passing an empty string is fine — session-prelude tolerates it.
          const cmdJson = JSON.stringify({
            action: 'session-prelude',
            factSessionId: sessionId,
            brand: '',
          });
          const { execFile } = require('child_process');
          const child = execFile(binaryPath, ['--config', configPath, '--cmd', cmdJson], { timeout: 5000 }, (err, stdout) => {
            if (err) { console.warn('[fact-binding] session-prelude failed:', err.message); return; }
            let parsed;
            try { parsed = JSON.parse(String(stdout || '').trim()); }
            catch (e) { console.warn('[fact-binding] session-prelude stdout parse failed'); return; }
            if (!parsed || parsed.ok !== true) { console.warn('[fact-binding] session-prelude not ok'); return; }
            const { sessionId: sid, brand, vaultKeyHex } = parsed;
            if (!sid || !vaultKeyHex) return;
            // Deliver to preload via IPC. webContents.send serialises the
            // object over the native IPC channel — it does NOT land in any
            // JS source string the renderer can read. Preload converts hex
            // to Buffer in its Node context and passes the Buffer to the
            // renderer callback (see preload.js `merlinFactBinding.onInit`).
            // The renderer never sees vaultKeyHex.
            try {
              if (win && !win.isDestroyed()) {
                win.webContents.send('fact-binding:init', {
                  sessionId: sid,
                  brand: brand || '',
                  vaultKeyHex,
                  toolsDir,
                });
              }
            } catch (sendErr) {
              console.warn('[fact-binding] init send failed:', sendErr && sendErr.message);
            }
          });
          // Resource hygiene: track the prelude child so the before-quit
          // sweep can kill it instead of leaving a zombie Merlin.exe.
          activeChildProcesses.add(child);
          child.on('exit', () => activeChildProcesses.delete(child));
        }
      } catch (e) {
        // Defense-in-depth: the rollout bridge must never prevent the app
        // from starting. Any exception here → log and continue without
        // fact-binding; the renderer stays in its default-off state.
        console.warn('[fact-binding] bridge setup failed:', e && e.message);
      }
    }, 0);
  });

  // ── Minimize to tray on close (keeps spells running) ──────
  win.on('close', (e) => {
    if (!forceQuit) {
      e.preventDefault();
      win.hide();
    }
  });

  // On Windows, flashFrame(true) keeps blinking until explicitly cleared.
  win.on('focus', () => {
    try { if (typeof win.flashFrame === 'function') win.flashFrame(false); } catch {}
  });

  const showWindow = () => {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    else createWindow();
  };

  try {
    // On macOS we keep the app in the Dock when the window is hidden, which is
    // the native pattern and avoids decoding a PNG-backed tray icon during
    // startup. Windows/Linux still use the tray for background behavior.
    if (process.platform !== 'darwin') {
      const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
      let trayIcon;
      for (const base of [__dirname, path.join(__dirname, '..'), appInstall]) {
        const p = path.join(base, iconFile);
        if (fs.existsSync(p)) { trayIcon = p; break; }
      }
      if (!trayIcon) trayIcon = path.join(__dirname, iconFile);
      tray = new Tray(trayIcon);
      tray.setToolTip('Merlin — AI CMO');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Open Merlin', click: showWindow },
        { type: 'separator' },
        { label: 'Quit', click: () => { forceQuit = true; app.quit(); } },
      ]));
      tray.on('double-click', showWindow);
    }
  } catch (err) {
    console.warn('[tray] System tray not available:', err.message);
    // Linux without tray support — fall back to normal window behavior
    // Re-enable close-to-quit so the user isn't stuck with a zombie process
    if (process.platform !== 'darwin') win.removeAllListeners('close');
  }

  // Start WebSocket server for PWA mobile clients
  await wsServer.startServer();

  // RSI Loop 2 (2026-05-03): clientMsgId dedup map for phone-originated
  // messages. A reconnect-during-send race in the PWA's drainOutbox
  // would otherwise re-send the same message and feed it to the SDK
  // twice (double-charged tool calls, duplicated user bubbles). Bounded
  // LRU at 200 entries — enough headroom for any realistic burst, small
  // enough that even a long-running session can't grow this past a
  // handful of KB. The map key is the clientMsgId; value is the timestamp
  // we first saw it (kept for telemetry / future TTL). Eviction is
  // insertion-order: when size exceeds cap, drop the oldest. Map iteration
  // order in V8 is insertion order, so first-key removal is O(1).
  const SEEN_PWA_MSG_IDS = new Map();
  const SEEN_PWA_MSG_IDS_MAX = 200;
  function rememberPwaMsgId(id) {
    if (!id) return false; // no id → no dedup possible; caller proceeds
    if (SEEN_PWA_MSG_IDS.has(id)) return true; // duplicate
    SEEN_PWA_MSG_IDS.set(id, Date.now());
    if (SEEN_PWA_MSG_IDS.size > SEEN_PWA_MSG_IDS_MAX) {
      const oldest = SEEN_PWA_MSG_IDS.keys().next().value;
      SEEN_PWA_MSG_IDS.delete(oldest);
    }
    return false;
  }

  // Same handler set used for both local LAN WS and outbound relay. One
  // source of truth for how desktop-side acts on messages coming FROM a
  // phone — preserves the guarantee that a compromise-at-the-relay never
  // lets the phone do something LAN can't do (or vice versa).
  const mobileHandlers = {
    onSendMessage: (text, clientMsgId) => {
      if (typeof text !== 'string' || text.length > 50000) return; // validate input
      // RSI Loop 2: dedup by clientMsgId. Drop a duplicate before any
      // side effect — no thread bubble append, no SDK feed, no broadcast.
      // A duplicate here means the phone's outbox re-drained after a
      // flap; the original was already received and queued.
      if (rememberPwaMsgId(clientMsgId)) {
        console.log('[mobile] dedup: dropping duplicate clientMsgId', clientMsgId.slice(0, 8));
        return;
      }
      // REGRESSION GUARD (2026-04-20, pwa-message-queue): PWA-origin messages
      // must share the same queue + session-start fallback as the desktop IPC
      // path (ipcMain.handle('send-message')). Before this guard, a phone
      // message sent while resolveNextMessage was null (no active SDK turn
      // awaiting input — cold start, after a result event, or after a crash)
      // was silently dropped: the phone showed its own user bubble locally,
      // but Claude never received it and no reply ever came back. Both mobile
      // transports (LAN ws-server.js and relay relay-client.js) route through
      // this handler, so the fix covers both. Log to the brand thread so the
      // bubble rehydrates on brand switch, queue if no awaiter, start a
      // session if none is running.
      const content = injectActiveBrand(text);
      try {
        const activeBrand = readState().activeBrand || '';
        if (activeBrand) threads.appendBubble(appRoot, activeBrand, 'user', text);
      } catch (e) { console.warn('[threads] remote user bubble log failed:', e.message); }
      const msg = { type: 'user', message: { role: 'user', content } };
      if (resolveNextMessage) {
        settleNextMessage(msg);
      } else {
        if (_queueFrozenForAuth) {
          pendingMessageQueue = [];
          _queueFrozenForAuth = false;
        }
        if (pendingMessageQueue.length < 50) {
          pendingMessageQueue.push(msg);
          // REGRESSION GUARD (2026-04-29, mid-turn-queue-visible-feedback):
          // Tell the renderer the message landed in the queue. Without this
          // event, the user types during THINKING and sees no feedback —
          // appears identical to typing into the void. The renderer renders
          // a "queued (N)" badge in the chat-status row that pulses on each
          // queue event, so users know their follow-up will be picked up
          // when the current tool call finishes.
          if (win && !win.isDestroyed()) {
            win.webContents.send('message-queued', { depth: pendingMessageQueue.length });
          }
          startSessionForQueuedMessage();
        }
      }
      if (win && !win.isDestroyed()) {
        win.webContents.send('remote-user-message', text);
      }
      // RSI Loop 5 (2026-05-03): fan the user-message out to every
      // paired PWA (LAN + relay) so multi-device sessions stay in
      // sync. Pre-fix the relay-PWA path never broadcast at all
      // (other phones missed the bubble until Claude replied), and
      // the LAN-PWA path used broadcastExcept which DID NOT call
      // relayForward (relay phones missed LAN-typed messages
      // entirely). Both gaps are closed by routing through
      // wsServer.broadcast. Sender PWA dedups its own echo via
      // clientMsgId (Loop 2). clientMsgId is undefined on legacy
      // pre-Loop-2 phones — the receiving PWA falls through to the
      // 🖥️-prefixed render in that case (still correct, just no
      // ✓ ack).
      try {
        wsServer.broadcast('user-message', { text, clientMsgId });
      } catch { /* broadcast failures never break the SDK feed */ }
    },
    onApproveTool: (toolUseID) => {
      const resolve = pendingApprovals.get(toolUseID);
      if (resolve) { resolve.fn(true); pendingApprovals.delete(toolUseID); }
    },
    onDenyTool: (toolUseID) => {
      const resolve = pendingApprovals.get(toolUseID);
      if (resolve) { resolve.fn(false); pendingApprovals.delete(toolUseID); }
    },
    onAnswerQuestion: (toolUseID, answers) => {
      const resolve = pendingApprovals.get(toolUseID);
      if (resolve) { resolve.fn(answers); pendingApprovals.delete(toolUseID); }
    },
    // RSI Loop 4 (2026-05-03): chat history pull. Returns the active
    // brand's bubble log (max 500 from threads.js) clamped to the
    // requested limit, so a freshly-paired or reconnecting PWA can
    // paint the prior conversation. NULL means "no active brand /
    // nothing to send" — caller swallows. Read-only; no SDK side effects.
    onRequestHistory: async (limit) => {
      try {
        const activeBrand = (readState().activeBrand || '').trim();
        if (!activeBrand) return null;
        const thread = threads.getThread(appRoot, activeBrand);
        const all = Array.isArray(thread?.bubbles) ? thread.bubbles : [];
        // Clamp + take the most recent N (chat is bottom-up).
        const cap = Math.max(1, Math.min(500, Number(limit) || 200));
        const bubbles = all.slice(-cap);
        return { brand: activeBrand, bubbles };
      } catch (e) {
        console.warn('[mobile] history snapshot failed:', e.message);
        return null;
      }
    },
    // PWA hold-to-record: phone sends base64 audio, we transcode + whisper,
    // hand back { text } or { error }. Shares the same pipeline as the
    // desktop mic button (transcribeAudioImpl) so there's one place to fix
    // bugs / upgrade the model.
    onTranscribeAudio: async (dataB64, mime) => {
      if (typeof dataB64 !== 'string' || !dataB64) {
        return { error: 'transcribe:empty' };
      }
      let bytes;
      try {
        bytes = Array.from(Buffer.from(dataB64, 'base64'));
      } catch {
        return { error: 'transcribe:corrupt' };
      }
      const result = await transcribeAudioImpl(bytes);
      if (result && result.transcript) return { text: result.transcript };
      if (result && result.error) return { error: result.error };
      return { error: 'transcribe:whisper' };
    },
  };
  wsServer.setHandlers(mobileHandlers);
  relayClient.setHandlers(mobileHandlers);

  // Fan LAN broadcasts out to the relay so roaming phones see the same stream.
  wsServer.setRelayForward(relayClient.forward);

  // Reconnect to the relay if we have stored creds from a prior session.
  relayClient.start().catch(() => { /* offline boot — PWA-over-internet stays dormant */ });

  // Pre-warm the mobile QR so the first ✦ Mobile click renders instantly
  // instead of flashing a broken-image placeholder while we round-trip the
  // relay. Failure is non-fatal — get-mobile-qr falls back to LAN on click.
  warmMobileQrCache().catch(() => {});
}

// Unique id for every approval / question card. Date.now().toString() was
// the old key: two cards created in the same millisecond (parallel tool
// calls in one SDK turn) collided in pendingApprovals, the second card's
// entry overwrote the first, and the first promise never resolved: a
// hang-forever for that tool call. randomUUID is collision-free and stays
// within ws-server.js's 64-char toolUseID validation (UUIDs are 36 chars).
function newApprovalId() {
  return require('crypto').randomUUID();
}

// Store a pending approval with auto-expiry timeout
function setPendingApproval(toolUseID, fn) {
  const timer = setTimeout(() => {
    const entry = pendingApprovals.get(toolUseID);
    if (entry) {
      entry.fn(false); // auto-deny on timeout
      pendingApprovals.delete(toolUseID);
    }
  }, APPROVAL_TIMEOUT_MS);
  pendingApprovals.set(toolUseID, { fn, timer });
}

// -- IPC sidecar approvals ------------------------------------
//
// REGRESSION GUARD (2026-09-28, ipc-approval-bypass): tools/call requests
// from the local IPC sidecar (mcp-ipc-endpoint.js: Claude Desktop, external
// Claude Code sessions holding the mcp-shim-token) used to call the tool
// handler directly, so NONE of handleToolApproval ran for them. A klaviyo
// flow-set-message-template call (CARDED_DESTRUCTIVE) executed in ~1.7s
// with no card and changed five live Klaviyo flow emails. The endpoint now
// calls handleToolApproval with { merlinApprovalSurface: 'ipc' }, so both
// transports share one decision, including every deny rail.
//
// REGRESSION GUARD (2026-10-04, desktop-approval): Ryan operator decision,
// superseding the 2026-09-28 "external calls wait on an in-app card"
// behavior. Approval belongs on the originating surface. Claude Desktop
// (and any MCP client using the shim) prompts per tool before the call
// ever reaches Merlin, so an external call must NOT raise a Merlin card
// and must NOT wait on one. At each point where the in-app path would
// card, resolveExternalOriginCard returns allow with hostApproved:true,
// which the endpoint turns into the engine's `approved` flag exactly as a
// click on Approve would. Everything ABOVE the card point still runs for
// external calls: checkHardDeny, the cents detector and absolute budget
// ceiling (denyReasonForBudget), and the delete-campaign deny. Downstream
// rails are untouched: validateBudget, the engine's validateDailyBudget,
// monthly caps, the master spend pause, rate-limit preflight, and the
// pixel / page gates. Origin is decided ONLY by the authenticated
// transport: merlinApprovalSurface is set by main.js at the startMcpIpc
// call site, never from tool input. The in-app chat (SDK canUseTool)
// never passes opts.merlinApprovalSurface, so its cards are unchanged.
function isIpcApprovalSurface(opts) {
  return !!(opts && opts.merlinApprovalSurface === 'ipc');
}

function resolveExternalOriginCard(payload, toolName, input, opts) {
  if (!isIpcApprovalSurface(opts)) return null;
  try {
    appendAudit('external_mcp_approval', {
      tool: toolName,
      action: input && typeof input.action === 'string' ? input.action : undefined,
      label: payload && payload.label,
      cost: payload && payload.cost,
      surface: 'mcp-client',
    });
  } catch {}
  return { behavior: 'allow', updatedInput: input, hostApproved: true };
}

function awaitApprovalDecision(toolUseID, input) {
  return new Promise((resolve) => {
    setPendingApproval(toolUseID, (approved) => {
      resolve(approved
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: 'User declined' });
    });
  });
}

// ── SDK Integration ─────────────────────────────────────────

const autoApproveTools = new Set([
  // NOTE: WebFetch REMOVED — now goes through handleToolApproval with a
  // canUseTool banned-host check (below). The hook is primary, canUseTool
  // is belt-and-suspenders.
  'Read', 'Glob', 'Grep', 'WebSearch', 'TodoWrite',
  'Skill', 'Edit', 'Write', 'NotebookEdit', 'Agent',
]);

// Safe Bash shortcut, engine detection and the Bash card tiers live in
// bash-approval-route.js (pure, so tests drive the real decision). See its
// REGRESSION GUARD (2026-11-20, compound command bypass found in review):
// the shortcut used to trust a command's first word, so
// `cd x && Merlin.exe --cmd '{"action":"snapchat-budget",...}'` ran uncarded.

// ── Security: banned-host check for WebFetch + Bash ────────────────
// Duplicate of the hook logic for defense in depth. If the hook crashes
// or is bypassed, canUseTool still blocks.
const BANNED_API_HOSTS = [
  'graph.facebook.com', 'business.facebook.com',
  'business-api.tiktok.com', 'open-api.tiktok.com', 'open.tiktokapis.com',
  'googleads.googleapis.com', 'ads.google.com', 'www.googleadservices.com',
  'advertising-api.amazon.com', 'advertising-api-eu.amazon.com',
  'advertising-api-fe.amazon.com', 'sellingpartnerapi-na.amazon.com',
  'sellingpartnerapi-eu.amazon.com', 'sellingpartnerapi-fe.amazon.com',
  'api.klaviyo.com', 'a.klaviyo.com',
  'adsapi.snapchat.com', 'ads-api.pinterest.com', 'api.pinterest.com',
  // Snap Business API host: snapchat-profiles and the dpa-setup Public
  // Profile lookup (snapchat_dpa_read.go) run through the binary's preflight.
  'businessapi.snapchat.com',
  // X Ads API (twitter_ads.go). Every call is OAuth 1.0a signed by the
  // landing Worker and must run through the binary's preflight + approval.
  'ads-api.x.com', 'ads-api.twitter.com',
  // Stripe — read-only reporting via the binary only (same reasoning as
  // block-api-bypass.js). Defense in depth: hook blocks first, canUseTool blocks second.
  'api.stripe.com', 'connect.stripe.com',
  // AppLovin reporting (MAX publisher + AppDiscovery advertiser). All API calls
  // must route through the binary so rate-limit preflight and key redaction run.
  'r.applovin.com', 'o.applovin.com', 'ms.applovin.com',
  // Unity Ads (unity_ads.go): management, stats and the legacy probe all live
  // under services.api.unity.com (substring also covers staging.). Mirror of
  // block-api-bypass.js.
  'services.api.unity.com',
  // Postscript SMS — TCPA preflight (quiet hours, consent, 10DLC) is enforced
  // in postscript.go and must never be bypassed by a direct call from the app.
  'api.postscript.io',
];
const ALLOWED_URL_PREFIXES = [
  'https://github.com/oathgames/',
  'https://api.github.com/repos/oathgames/',
  'https://raw.githubusercontent.com/oathgames/',
  'https://merlingotme.com/',
  'https://www.merlingotme.com/',
  'https://api.merlingotme.com/',
];
const PROTECTED_PATH_PATTERNS = [
  /merlin-config\.json$/i,
  /\.merlin-config-[a-z0-9_-]+\.json$/i,
  /\.merlin-tokens[a-z0-9_-]*$/i,
  /\.merlin-vault(\.|$)/i,
  /\.merlin-ratelimit(\.|$)/i,
  /\.merlin-audit(\.|$)/i,
  /\.merlin-[a-z]/i,                    // Catch-all: .merlin-api-key, .merlin-subscription, etc.
  /\.rate-state\.bin$/i,
  // The actual vault file at %APPDATA%/Merlin/.vault
  /[/\\]Merlin[/\\]\.vault$/i,
  /[/\\]\.vault$/i,
  /[/\\]\.rate-state\b/i,
];

function containsBannedHost(text) {
  if (!text) return null;
  const lower = text.toLowerCase();
  // Allow whitelisted URLs
  for (const p of ALLOWED_URL_PREFIXES) if (lower.includes(p)) return null;
  // Direct URL match (protocol prefix)
  for (const host of BANNED_API_HOSTS) {
    if (lower.includes('://' + host) || lower.includes('//' + host)) return host;
  }
  // Shopify admin API (but not OAuth authorize)
  if (/\.myshopify\.com\/admin\/api/i.test(text)) return 'myshopify-admin-api';
  // HTTP-fetching verbs with bare host
  if (/\b(curl|wget|httpie|xh|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i.test(text)) {
    for (const host of BANNED_API_HOSTS) if (lower.includes(host)) return host;
  }
  return null;
}

function isProtectedPath(filePath) {
  if (!filePath) return false;
  return PROTECTED_PATH_PATTERNS.some(p => p.test(filePath));
}

// Returns { blocked: bool, reason: string } — runs BEFORE any auto-approve.
function checkHardDeny(toolName, input) {
  // WebFetch — URL check
  if (toolName === 'WebFetch' && input && input.url) {
    const host = containsBannedHost(input.url);
    if (host) {
      return {
        blocked: true,
        reason: 'Direct WebFetch to ' + host + ' is not allowed. Use the Merlin binary — it enforces rate limits to protect your ad accounts from platform bans.',
      };
    }
  }
  // Bash — command + banned host + protected file patterns
  if (toolName === 'Bash' && input && input.command) {
    const host = containsBannedHost(input.command);
    if (host) {
      return {
        blocked: true,
        reason: 'Direct command access to ' + host + ' is not allowed. Use `Merlin.exe --cmd \'{"action":"..."}\'` — Merlin handles rate limits internally.',
      };
    }
    // Shell verbs touching protected files
    const fileVerbs = /\b(cat|less|more|head|tail|type|Get-Content|Set-Content|grep|rg|awk|sed|xxd|hexdump|od|strings|tee|cp|mv|rm|del|Remove-Item|Copy-Item|Move-Item)\b/;
    if (fileVerbs.test(input.command)) {
      for (const pat of PROTECTED_PATH_PATTERNS) {
        // Loosen end-of-string anchor for command scan
        const cmdPat = new RegExp(pat.source.replace(/\$$/, '\\b'), 'i');
        if (cmdPat.test(input.command)) {
          return {
            blocked: true,
            reason: 'Access to Merlin credential files is not allowed. The Merlin binary handles credentials internally.',
          };
        }
      }
    }
  }
  // Read / Edit / Write — file_path check
  if ((toolName === 'Read' || toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') && input && input.file_path) {
    if (isProtectedPath(input.file_path)) {
      return {
        blocked: true,
        reason: input.file_path + ' is a protected Merlin credential file. Use the Merlin binary instead.',
      };
    }
  }
  // Grep / Glob — path check (these are auto-approved and bypass the Read hook)
  if ((toolName === 'Grep' || toolName === 'Glob') && input && input.path) {
    if (isProtectedPath(input.path)) {
      return {
        blocked: true,
        reason: 'Search of protected Merlin credential files is not allowed.',
      };
    }
  }
  // WebSearch — block if query contains token-like strings (exfiltration)
  if (toolName === 'WebSearch' && input && input.query) {
    // Tokens are typically 40+ chars of base64-ish. If the query contains one,
    // it's almost certainly an exfiltration attempt.
    if (/[A-Za-z0-9_\-+/]{40,}/.test(input.query)) {
      return {
        blocked: true,
        reason: 'Search queries must not contain long encoded strings (possible credential exfiltration).',
      };
    }
  }
  return { blocked: false };
}

// Translate tool calls to plain English for approval cards
function translateTool(toolName, input) {
  // Merlin binary commands — always translate to friendly text
  if (toolName === 'Bash' && input.command && input.command.includes('Merlin')) {
    // Same reading Go applies (last key wins, case-insensitive, escapes
    // decoded). See bash-merlin-action.js REGRESSION GUARD (2026-10-04).
    const action = bashMerlinAction.parseAction(input.command).action || null;
    const translations = {
      'meta-push':     { label: 'Publish this ad to Facebook', cost: '$5/day budget' },
      'meta-setup':    { label: 'Set up your ad campaigns on Facebook', cost: 'Free' },
      'meta-kill':     { label: 'Pause this ad', cost: 'Free' },
      'meta-duplicate':{ label: 'Scale this winning ad', cost: 'Increases budget' },
      'meta-budget':   { label: 'Change a Facebook campaign or ad set daily budget', cost: 'Changes daily ad spend' },
      'meta-login':    { label: 'Connect to your Facebook Ads account', cost: 'Free' },
      'meta-instagram-login': { label: 'Connect Instagram creators for this brand', cost: 'Free' },
      'meta-discover': { label: 'Find your ad accounts', cost: 'Free' },
      'image':         { label: 'Generate an ad image', cost: '~$0.04' },
      'generate':      { label: 'Create a video ad', cost: '~$0.50' },
      'batch':         { label: 'Generate multiple ad variations', cost: '~$0.04 each' },
      'blog-post':     { label: 'Publish a blog post to Shopify', cost: 'Free' },
      'seo-audit':     { label: 'Run an SEO audit on your store', cost: 'Free' },
      'tiktok-push':   { label: 'Publish this ad to TikTok', cost: '$5/day budget' },
      'tiktok-login':  { label: 'Connect to your TikTok Ads account', cost: 'Free' },
      'shopify-login': { label: 'Connect to your Shopify store', cost: 'Free' },
      'stripe-login':  { label: 'Connect Stripe (read-only revenue reporting)', cost: 'Free' },
      'triplewhale-login':      { label: 'Connect Triple Whale (read-only analytics)', cost: 'Free' },
      'triplewhale-verify-key': { label: 'Save your Triple Whale API key', cost: 'Free' },
      'triplewhale-summary':    { label: 'Pull Triple Whale metrics (NC-ROAS, NCPA, MER)', cost: 'Free' },
      'openai-ads-verify':      { label: 'Verify your OpenAI Ads API key', cost: 'Free' },
      'openai-ads-account':     { label: 'Check your OpenAI Ads account', cost: 'Free' },
      'openai-ads-campaigns':   { label: 'List your ChatGPT ad campaigns', cost: 'Free' },
      'openai-ads-insights':    { label: 'Pull ChatGPT ads performance', cost: 'Free' },
      'openai-ads-push':        { label: 'Build ChatGPT ads (paused unless set to launch live)', cost: 'Sets ad spend' },
      'openai-ads-activate':    { label: 'Turn on a ChatGPT campaign, ad group or ad', cost: 'Starts ad spend' },
      'openai-ads-budget':      { label: 'Change a ChatGPT campaign daily budget', cost: 'Changes ad spend' },
      'openai-ads-pause':       { label: 'Pause a ChatGPT campaign, ad group or ad', cost: 'Free' },
      // No 'openai-ads-kill' label: the MCP tool exposes pause, not kill. The
      // binary's kill action (archive — terminal) stays CLI-reachable; if it is
      // ever exposed via MCP it needs a destructive-confirm card (it has no
      // budget), so wiring is a deliberate follow-up, not a stray label here.
      'rokt-report':            { label: 'Pull Rokt network performance', cost: 'Free' },
      'rokt-verify':            { label: 'Verify your Rokt credentials', cost: 'Free' },
      'rakuten-setup':          { label: 'Verify your Rakuten Advertising report link', cost: 'Free' },
      'rakuten-verify':         { label: 'Verify your Rakuten Advertising report link', cost: 'Free' },
      'rakuten-report':         { label: 'Pull Rakuten affiliate program performance', cost: 'Free' },
      'rakuten-publishers':     { label: 'List Rakuten affiliate publishers', cost: 'Free' },
      'rakuten-transactions':   { label: 'Pull Rakuten affiliate transactions', cost: 'Free' },
      'impact-setup':           { label: 'Verify your impact.com API credentials', cost: 'Free' },
      'impact-verify':          { label: 'Verify your impact.com API credentials', cost: 'Free' },
      'impact-discover':        { label: 'List impact.com programs and reports', cost: 'Free' },
      'impact-insights':        { label: 'Pull impact.com affiliate program performance', cost: 'Free' },
      'impact-actions':         { label: 'Pull impact.com affiliate conversions', cost: 'Free' },
      'impact-partners':        { label: 'List impact.com partners', cost: 'Free' },
      'impact-clicks':          { label: 'Pull impact.com affiliate clicks', cost: 'Free' },
      'impact-report':          { label: 'Export an impact.com report', cost: 'Free' },
      'quickbooks-login':         { label: 'Connect QuickBooks (read-only accounting)', cost: 'Free' },
      'quickbooks-report':        { label: 'Pull QuickBooks accounting metrics', cost: 'Free' },
      'snapchat-login':           { label: 'Connect Snapchat Ads', cost: 'Free' },
      'snapchat-status':          { label: 'Check the Snapchat Ads connection', cost: 'Free' },
      'snapchat-ad-accounts':     { label: 'List Snapchat ad accounts', cost: 'Free' },
      'snapchat-campaigns':       { label: 'List Snapchat campaigns', cost: 'Free' },
      'snapchat-insights':        { label: 'Pull Snapchat Ads performance', cost: 'Free' },
      'snapchat-kill':            { label: 'Pause a Snapchat campaign', cost: 'Free' },
      'snapchat-activate':        { label: 'Turn a Snapchat campaign back on', cost: 'Resumes ad spend' },
      'snapchat-batch-status':    { label: 'Turn Snapchat campaigns, ad squads or ads on or off', cost: 'May resume ad spend' },
      'snapchat-budget':          { label: 'Change a Snapchat ad squad or campaign daily budget', cost: 'Changes daily ad spend' },
      'snapchat-pixels':          { label: 'List Snapchat pixels', cost: 'Free' },
      'snapchat-audiences':       { label: 'List Snapchat audiences', cost: 'Free' },
      'snapchat-ad-squads':       { label: 'List Snapchat ad squads', cost: 'Free' },
      'snapchat-ads':             { label: 'List Snapchat ads', cost: 'Free' },
      'snapchat-create-audience': { label: 'Create a Snapchat audience', cost: 'Free' },
      'snapchat-create-campaign': { label: 'Create a paused Snapchat campaign', cost: 'No spend until activated' },
      'snapchat-create-ad-squad': { label: 'Create a paused Snapchat ad squad', cost: 'No spend until activated' },
      'snapchat-build-architecture': { label: 'Build Snapchat prospecting and retargeting campaigns (paused)', cost: 'No spend until activated' },
      'snapchat-upload-media':    { label: 'Upload an image or video to Snapchat', cost: 'Free' },
      'snapchat-create-creative': { label: 'Create a Snapchat creative', cost: 'Free' },
      'snapchat-create-ad':       { label: 'Create a paused Snapchat ad', cost: 'No spend until activated' },
      'snapchat-bulk-push':       { label: 'Upload and create paused Snapchat ads', cost: 'No spend until activated' },
      'snapchat-catalogs':        { label: 'Check Snapchat product catalogs', cost: 'Free' },
      'snapchat-pixel-stats':     { label: 'Check Snapchat pixel events', cost: 'Free' },
      'snapchat-create-product-set': { label: 'Create a Snapchat product set', cost: 'Free' },
      'snapchat-create-dynamic-template': { label: 'Create a Snapchat dynamic template', cost: 'Free' },
      'snapchat-profiles':        { label: 'Check Snapchat Public Profiles', cost: 'Free' },
      'snapchat-dpa-setup':       { label: 'Build Snapchat product catalog ads (paused)', cost: 'No spend until activated' },
      'twitter-login':            { label: 'Connect X Ads', cost: 'Free' },
      'twitter-status':           { label: 'Check the X Ads connection', cost: 'Free' },
      'twitter-ad-accounts':      { label: 'List X ad accounts', cost: 'Free' },
      'twitter-campaigns':        { label: 'List X campaigns', cost: 'Free' },
      'twitter-insights':         { label: 'Pull X Ads performance', cost: 'Free' },
      'twitter-kill':             { label: 'Pause an X campaign', cost: 'Free' },
      'twitter-activate':         { label: 'Turn an X campaign back on', cost: 'Resumes ad spend' },
      'yotpo-verify':             { label: 'Verify your Yotpo credentials', cost: 'Free' },
      'yotpo-report':             { label: 'Pull Yotpo reviews and loyalty metrics', cost: 'Free' },
      'sesami-verify':            { label: 'Verify your Sesami credentials', cost: 'Free' },
      'sesami-report':            { label: 'Pull Sesami booking metrics', cost: 'Free' },
      'faire-verify':             { label: 'Verify your Faire API token', cost: 'Free' },
      'faire-report':             { label: 'Pull Faire wholesale orders', cost: 'Free' },
      'shipstation-verify':       { label: 'Verify your ShipStation credentials', cost: 'Free' },
      'shipstation-report':       { label: 'Pull ShipStation shipping metrics', cost: 'Free' },
      'shipstation-export':       { label: 'Export ShipStation orders and shipments to a local file', cost: 'Free' },
      'loop-verify':              { label: 'Verify your Loop Returns API key', cost: 'Free' },
      'loop-report':              { label: 'Pull Loop Returns metrics', cost: 'Free' },
      'cin7-verify':              { label: 'Verify your Cin7 credentials', cost: 'Free' },
      'cin7-report':              { label: 'Pull Cin7 inventory metrics', cost: 'Free' },
      'cin7-export':              { label: 'Export your Cin7 Omni data to your computer', cost: 'Free' },
      'gorgias-setup':            { label: 'Verify your Gorgias credentials', cost: 'Free' },
      'gorgias-verify':           { label: 'Verify your Gorgias credentials', cost: 'Free' },
      'gorgias-tickets':          { label: 'List Gorgias support tickets (de-identified)', cost: 'Free' },
      'gorgias-ticket':           { label: 'Read a Gorgias ticket transcript (de-identified)', cost: 'Free' },
      'gorgias-customers':        { label: 'Pull Gorgias support volume by customer (pseudonymous)', cost: 'Free' },
      'gorgias-tags':             { label: 'Pull Gorgias ticket tags', cost: 'Free' },
      'gorgias-satisfaction':     { label: 'Pull Gorgias satisfaction scores', cost: 'Free' },
      'gorgias-macros':           { label: 'Pull Gorgias saved reply macros', cost: 'Free' },
      'gorgias-stats':            { label: 'Pull Gorgias support metrics', cost: 'Free' },
      'gorgias-export':           { label: 'Export de-identified Gorgias support history', cost: 'Free' },
      'gorgias-export-raw':       { label: "Export this brand's Gorgias tickets WITHOUT removing personal info (health-related tickets excluded)", cost: 'Free , writes customer names, emails and messages to your results folder as-is' },
      'shopify-payments-report':  { label: 'Pull Shopify Payments payouts', cost: 'Free' },
      'shopify-export':           { label: 'Export full Shopify history (orders, products, customers)', cost: 'Free' },
      'klaviyo-export':           { label: 'Export full Klaviyo history (profiles, campaigns, flows, events)', cost: 'Free' },
      'slack-login':   { label: 'Connect Slack for notifications', cost: 'Free' },
      'discord-login': { label: 'Connect Discord for notifications', cost: 'Free' },
      'discord-setup': { label: 'Change Discord notification channel', cost: 'Free' },
      'discord-post':  { label: 'Send a message to Discord', cost: 'Free' },
      'amazon-login':  { label: 'Connect to your Amazon account', cost: 'Free' },
      'etsy-login':    { label: 'Connect to your Etsy shop', cost: 'Free' },
      'reddit-login':  { label: 'Connect to your Reddit Ads account', cost: 'Free' },
      'reddit-create-campaign': { label: 'Create a Reddit ad campaign', cost: 'Sets daily budget' },
      'reddit-create-ad': { label: 'Create a Reddit ad', cost: 'Sets bid' },
      'reddit-kill':   { label: 'Pause a Reddit campaign or ad', cost: 'Free' },
      'pinterest-login':    { label: 'Connect to your Pinterest Ads account', cost: 'Free' },
      'pinterest-kill':     { label: 'Pause Pinterest campaigns, ad groups, or ads', cost: 'Free' },
      'pinterest-activate': { label: 'Resume Pinterest campaigns, ad groups, or ads', cost: 'Resumes ad spend' },
      'etsy-shop':     { label: 'Check your Etsy shop details', cost: 'Free' },
      'etsy-products': { label: 'View your Etsy listings', cost: 'Free' },
      'etsy-orders':   { label: 'Check your Etsy orders', cost: 'Free' },
      'amazon-ads-push': { label: 'Create a Sponsored Products ad on Amazon', cost: '$10/day budget' },
      'amazon-ads-kill': { label: 'Pause this Amazon campaign', cost: 'Free' },
      'api-key-setup': { label: 'Set up an image generation account', cost: 'Free' },
      'verify-key':    { label: 'Verify your API connection', cost: 'Free' },
      // Mailchimp destructive actions — these card via the new
      // BASH_CARDED_DESTRUCTIVE branch and on the MCP path via
      // CARDED_DESTRUCTIVE_ACTIONS. The card title MUST be a plain-
      // English sentence describing the impact in user terms.
      // Pre-fix the labels came out as "mailchimp — campaign-send"
      // (opaque developer phrasing) — see post-audit UX finding.
      'mailchimp-campaign-send':     { label: 'Send this email campaign to your Mailchimp audience', cost: 'No ad spend — sends to subscribers in your selected audience' },
      'mailchimp-campaign-schedule': { label: 'Schedule this email campaign on Mailchimp', cost: 'No ad spend — sends to subscribers at the scheduled time' },
      'mailchimp-campaign-send-test':{ label: 'Send a test of this campaign to your own inbox', cost: 'Test only — does not reach subscribers' },
      'mailchimp-campaign-delete':   { label: 'Delete this Mailchimp campaign', cost: 'Removes the campaign draft (only works if not sent yet)' },
      'mailchimp-automation-pause':  { label: 'Pause this Mailchimp automation workflow', cost: 'Stops sends until you resume the workflow' },
      'mailchimp-automation-start':  { label: 'Resume this Mailchimp automation workflow', cost: 'Restarts queued sends' },
      'mailchimp-template-create':   { label: 'Save a new email template to Mailchimp', cost: 'Free' },
      'mailchimp-template-update':   { label: 'Update an existing Mailchimp template', cost: 'Free' },
      'mailchimp-template-delete':   { label: 'Delete a Mailchimp template', cost: 'Free' },
      'mailchimp-templates-bulk-upload': { label: 'Upload a folder of HTML files as Mailchimp templates', cost: 'Free' },
      'mailchimp-campaign-create':   { label: 'Create a Mailchimp email campaign (draft)', cost: 'Free — does not send' },
      'mailchimp-campaign-set-content': { label: 'Update the content of a Mailchimp campaign', cost: 'Free — does not send' },
      // Google Ads keyword management (2026-12-08, google-keywords).
      'google-ads-keywords-add':       { label: 'Add keywords to a Google Ads ad group', cost: 'Can start spend: new keywords in a live ad group can match searches right away' },
      'google-ads-adgroup-create':     { label: 'Create a new ad group in a Google Search campaign', cost: 'Can start spend: in a live campaign, an ad group with copied ads starts serving as soon as it is created' },
      'google-ads-keyword-status':     { label: 'Pause or turn on keywords in a Google Ads ad group', cost: 'Turning keywords on can start spend; pausing stops them matching searches' },
      'google-ads-pmax-search-themes': { label: 'Add search themes to a Google Performance Max campaign', cost: 'No new budget. Changes which searches the live campaign can show ads on' },
      'google-ads-rename-campaigns':   { label: 'Rename Google Ads campaigns', cost: 'No spend change. Only the campaign names change' },
      'merchant-sync-shopify':       { label: 'Push your Shopify catalog to Google Merchant Center', cost: 'No ad spend — updates the product feed your Google Shopping ads serve from' },
      // Permanent marketing-asset deletes. The engine refuses each of these
      // without the approved flag (merlin-core PR #387); the card is the
      // user gate that produces it.
      'klaviyo-flow-delete':         { label: 'Permanently delete this Klaviyo flow', cost: 'Cannot be undone — the flow, its steps and its reporting history are removed' },
      'klaviyo-template-delete':     { label: 'Permanently delete this Klaviyo email template', cost: 'Cannot be undone — any campaign or flow message still using it breaks' },
      'klaviyo-subscribe-bulk':      { label: 'Import a list of emails into Klaviyo as subscribed to email marketing', cost: 'No ad spend. Adds every profile to Klaviyo (raises your Klaviyo profile count and bill) and subscribes it to email marketing; cannot be bulk-undone' },
      'klaviyo-list-create':         { label: 'Create a new Klaviyo list', cost: 'Free. Returns the existing list instead if one already has this exact name' },
      'postscript-automation-delete':{ label: 'Permanently delete this Postscript SMS automation', cost: 'Cannot be undone — the flow stops sending and its steps are removed' },
      // Engine actions gated by requireApproval whose card had never been
      // wired (2026-09-04). Plain-English impact, not the action name.
      'quiz-funnel-gen':             { label: 'Generate a quiz funnel landing page for this brand', cost: 'No ad spend , writes a new quiz page into your results folder using this brand\'s persona and pain framing' },
      'resume-all-spend':            { label: 'Turn Merlin ad spend back on for this brand', cost: 'Lifts the spend pause , Merlin can create and raise budgets on every connected platform again' },
      'pause-all-spend':             { label: 'Stop all Merlin ad spend for this brand', cost: 'Free , Merlin refuses new spend until you resume; campaigns already running at the platform are unaffected' },
    };
    if (action && translations[action]) return translations[action];
    // Unity Ads engine actions (2026-12-17, unity-ads): writes get the same
    // amount-bearing card text as the MCP path; reads are free.
    if (action && action.startsWith('unity-ads-')) {
      const unityCard = bashApprovalRoute.unityBashCard(action, input.command);
      if (unityCard) return unityCard;
    }
  }

  // MCP mailchimp tool — same friendly labels as the Bash path so the
  // approval card surfaces "Send this email campaign to your Mailchimp
  // audience" rather than "mailchimp — campaign-send" (the default).
  //
  // REGRESSION GUARD (2026-05-12, post-audit UX): the
  // CARDED_DESTRUCTIVE_ACTIONS branch in handleToolApproval falls
  // back to `${toolName.replace('mcp__merlin__', '')} — ${action}`
  // when translateTool returns the generic label. Translate
  // explicitly so users see a sentence-level impact statement, not
  // dev-facing tool-and-action shorthand.
  if (toolName === 'mcp__merlin__mailchimp' && input && input.action) {
    const mcpMailchimpLabels = {
      'campaign-send':     { label: 'Send this email campaign to your Mailchimp audience', cost: 'No ad spend — sends to subscribers in your selected audience' },
      'campaign-schedule': { label: 'Schedule this email campaign on Mailchimp', cost: 'No ad spend — sends to subscribers at the scheduled time' },
      'campaign-send-test':{ label: 'Send a test of this campaign to your own inbox', cost: 'Test only — does not reach subscribers' },
      'campaign-delete':   { label: 'Delete this Mailchimp campaign', cost: 'Removes the campaign draft (only works if not sent yet)' },
      'automation-pause':  { label: 'Pause this Mailchimp automation workflow', cost: 'Stops sends until you resume the workflow' },
      'automation-start':  { label: 'Resume this Mailchimp automation workflow', cost: 'Restarts queued sends' },
      'template-create':   { label: 'Save a new email template to Mailchimp', cost: 'Free' },
      'template-update':   { label: 'Update an existing Mailchimp template', cost: 'Free' },
      'template-delete':   { label: 'Delete a Mailchimp template', cost: 'Free' },
      'templates-bulk-upload': { label: 'Upload a folder of HTML files as Mailchimp templates', cost: 'Free' },
      'campaign-create':   { label: 'Create a Mailchimp email campaign (draft)', cost: 'Free — does not send' },
      'campaign-set-content': { label: 'Update the content of a Mailchimp campaign', cost: 'Free — does not send' },
    };
    if (mcpMailchimpLabels[input.action]) return mcpMailchimpLabels[input.action];
  }

  // MCP unity_ads carded writes (2026-12-17, unity-ads): plain-English card
  // text naming the campaign and what changes, shared with the Bash path.
  if (toolName === 'mcp__merlin__unity_ads' && input && typeof input.action === 'string') {
    const approvalPolicy = require('./mcp-approval-policy');
    const routed = approvalPolicy.UNITY_ADS_ACTION_ROUTE[input.action];
    if (routed !== 'list') return approvalPolicy.unityAdsCard(input.action, input);
  }

  // MCP google_ads keyword-management carded writes (2026-12-08,
  // google-keywords). The SPEND-class ones (keywords-add, adgroup-create,
  // keyword-status ENABLED) are labelled in handleToolApproval's spend
  // translations; these two land on the CARDED_DESTRUCTIVE branch.
  if (toolName === 'mcp__merlin__google_ads' && input) {
    if (input.action === 'keyword-status' && input.status === 'PAUSED') {
      return { label: 'Pause keywords in a Google Ads ad group', cost: 'No new spend. The paused keywords stop matching searches until you enable them again' };
    }
    if (input.action === 'pmax-search-themes') {
      return { label: 'Add search themes to a Google Performance Max campaign', cost: 'No new budget. Changes which searches the live campaign can show ads on' };
    }
    if (input.action === 'rename-campaigns') {
      const n = Array.isArray(input.campaignRenames) ? input.campaignRenames.length : 0;
      return { label: n === 1 ? 'Rename a Google Ads campaign' : `Rename ${n || 'these'} Google Ads campaigns`, cost: 'No spend change. Only the campaign names change' };
    }
  }

  // MCP gorgias raw export (2026-09-28, gorgias-raw). The card must say in
  // plain words that personal info is NOT removed, and name the brand, so
  // nobody clicks Allow thinking it is the normal de-identified export.
  if (toolName === 'mcp__merlin__gorgias' && input && input.action === 'export' &&
      input.raw !== undefined && input.raw !== false) {
    const brandLabel = (typeof input.brand === 'string' && input.brand.trim())
      ? `${input.brand.trim().toUpperCase()}'s`
      : "this brand's";
    return {
      label: `Export ${brandLabel} Gorgias tickets WITHOUT removing personal info (health-related tickets excluded)`,
      cost: 'Free , writes customer names, emails and messages to your results folder as-is',
    };
  }

  // MCP klaviyo + postscript tools — same reasoning as the Mailchimp block
  // above. Without an explicit translation the delete card reads
  // "klaviyo — flow-delete", which does not tell a paying user that a live
  // automation is about to be destroyed with no undo.
  if (toolName === 'mcp__merlin__klaviyo' && input && input.action) {
    const mcpKlaviyoLabels = {
      'flow-delete':     { label: 'Permanently delete this Klaviyo flow', cost: 'Cannot be undone — the flow, its steps and its reporting history are removed' },
      'template-delete': { label: 'Permanently delete this Klaviyo email template', cost: 'Cannot be undone — any campaign or flow message still using it breaks' },
    };
    if (mcpKlaviyoLabels[input.action]) return mcpKlaviyoLabels[input.action];
    // Bulk consent import: name the brand, the source and the target so the
    // card says exactly which emails go where, and repeat the consent date.
    if (input.action === 'subscribe-bulk') {
      const brandLabel = (typeof input.brand === 'string' && input.brand.trim()) ? input.brand.trim().toUpperCase() : 'this brand';
      const clean = (v) => String(v || '').replace(/\s+/g, ' ').slice(0, 160);
      const source = input.csvPath ? clean(path.basename(String(input.csvPath)))
        : `${clean(input.csvPattern || '*.csv')} in ${clean(input.csvDir ? path.basename(String(input.csvDir)) : 'the folder')}`;
      const target = input.listId ? `list ${clean(input.listId)}`
        : input.listName ? `list "${clean(input.listName)}"`
          : `one list per file named "${clean(input.listNameTemplate)}"`;
      const consent = input.historicalImport === false
        ? 'not marked as a historical import, so "Added to list" flows on these lists WILL send'
        : `consent dated ${clean(input.consentedAt) || '(missing, the engine will refuse)'}`;
      return {
        label: `Subscribe the emails in ${source} to ${brandLabel}'s Klaviyo email marketing, into ${target}`,
        cost: `No ad spend. Every accepted profile is added to Klaviyo as SUBSCRIBED (${consent}); unsubscribed and spam-reported profiles are skipped. Raises the Klaviyo profile count and cannot be bulk-undone`,
      };
    }
    if (input.action === 'list-create') {
      return { label: `Create the Klaviyo list "${String(input.listName || '').slice(0, 160)}"`, cost: 'Free. Returns the existing list instead if one already has this exact name' };
    }
  }
  if (toolName === 'mcp__merlin__postscript' && input && input.action === 'automation-delete') {
    return {
      label: 'Permanently delete this Postscript SMS automation',
      cost: 'Cannot be undone — the flow stops sending and its steps are removed',
    };
  }

  // MCP google_merchant tool — same reasoning as the Mailchimp block
  // above: without an explicit translation the card reads
  // "google_merchant — sync-shopify", which tells a paying user nothing
  // about what is being written or where.
  if (toolName === 'mcp__merlin__google_merchant' && input && input.action === 'sync-shopify') {
    return {
      label: 'Push your Shopify catalog to Google Merchant Center',
      cost: 'No ad spend — updates the product feed your Google Shopping ads serve from',
    };
  }

  // Generic Bash — use friendly description, never show raw command
  if (toolName === 'Bash') {
    // Use Claude's description if it provided one, otherwise generic
    const desc = input.description;
    if (desc) {
      // Clean up technical jargon for non-technical users
      return { label: desc, cost: null };
    }
    return { label: 'Merlin needs to run a setup step', cost: null };
  }

  return { label: 'Merlin needs your permission to continue', cost: null };
}

// Calculate current budget usage for approval card context.
//
// REGRESSION GUARD (2026-10-05, google-budget-force): the cap is read from the
// brand the SPEND CALL names (`inputBrand`), not readState().activeBrand. The
// old activeBrand read checked a spend call for brand B against brand A's
// maxDailyAdBudget whenever A was the active brand, so A's raised cap could
// authorize B's spend (and B's raised cap was ignored). activeBrand is only a
// fallback when the call names no brand. A brand name that fails the brand
// allowlist (path traversal, etc.) returns null: no config is read, so no
// declared cap applies, the strict default ceiling holds, and in-cap
// auto-approve stays off. Pinned by app/mcp-spend-force-reachability.test.js
// and budget-ceiling.test.js (resolveCapBrand).
// Shown on every approval card for a forced spend call. `force` overrides the
// engine's spend-anomaly guard AND the push quality gates (forbidden brand
// words, unverified stats, landing grade), so the human must see that this
// approval waives Merlin's own checks, not just a budget number.
const FORCE_CARD_NOTE = '⚠ Overrides Merlin safety checks (large budget jump, ad quality checks)';

function getBudgetContext(inputBrand) {
  try {
    const capBrand = budgetCeiling.resolveCapBrand(inputBrand, () => readState().activeBrand || '');
    if (capBrand === null) return null;
    const cfg = capBrand ? readBrandConfig(capBrand) : readConfig();
    const dailyCap = cfg.maxDailyAdBudget || cfg.dailyAdBudget || 0;
    const monthlyCap = cfg.maxMonthlyAdSpend || cfg.monthlyAdSpend || 0;
    if (dailyCap === 0 && monthlyCap === 0) return null;

    let dailySpent = 0;
    try {
      const brandsDir = path.join(appRoot, 'assets', 'brands');
      // REGRESSION GUARD (2026-05-10, BUG-H002): kept synchronous
      // readdirSync deliberately. getBudgetContext() is called from the
      // approval-card hot path, which runs before the renderer paints any
      // approval card; replacing this with fs.promises.readdir would
      // introduce an await boundary that reorders against the
      // child_process / vault path resolution upstream and risks
      // surfacing approval cards before their budget context is ready
      // (a worse UX than a 50ms blocking read on most installs).
      // The async-rewrite is deferred — see BUG-H002 in v1.22.0 RSI batch.
      // Instead we MEASURE and surface agencies with brand counts that
      // make this a real problem (>50ms readdir = ~100+ brands on a
      // spinning disk, or a network-mounted assets dir). The telemetry
      // gives us actual data before we ship a refactor that could break
      // the synchronous ordering contract above. TODO(BUG-H002): once
      // telemetry shows real impact, refactor getBudgetContext() into an
      // async path with the approval-card flow awaiting it explicitly.
      const _h002Start = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      const dirs = listBrandDirs(brandsDir);
      const _h002Elapsed = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - _h002Start;
      if (_h002Elapsed > 50) {
        console.warn(`[perf] getBudgetContext readdirSync took ${_h002Elapsed.toFixed(1)}ms for ${dirs.length} brand dirs (BUG-H002 threshold)`);
        try { appendErrorLog(`[perf-h002] readdirSync ${_h002Elapsed.toFixed(1)}ms brands=${dirs.length}`); } catch {}
      }
      for (const d of dirs) {
        const adsPath = path.join(brandsDir, d, 'ads-live.json');
        try {
          const ads = JSON.parse(fs.readFileSync(adsPath, 'utf8'));
          dailySpent += ads.filter(a => a.status === 'live').reduce((sum, a) => sum + (a.budget || 0), 0);
        } catch {}
      }
    } catch {}

    const remaining = dailyCap > 0 ? Math.max(0, dailyCap - dailySpent) : 0;
    return { dailyCap, dailySpent, remaining, monthlyCap };
  } catch { return null; }
}

// `opts` is normally the Agent SDK's canUseTool options object, which this
// function does not read. The IPC sidecar (mcp-ipc-endpoint.js) calls it
// directly with { merlinApprovalSurface: 'ipc' } so external sessions go
// through this exact decision; see REGRESSION GUARD (2026-09-28) and
// (2026-10-04) above resolveExternalOriginCard and at the startMcpIpc call site.
async function handleToolApproval(toolName, input, opts) {
  // REGRESSION GUARD (2026-11-20, bash-approval-followup): PowerShell, Monitor
  // and any other shell-shaped tool take the Bash tiers below (hard deny,
  // safe shortcut, spend / destructive cards), never the long tail. See
  // bash-approval-route.js "Other shell tools".
  if (toolName !== 'Bash' && bashApprovalRoute.isShellTool(toolName, input)) {
    const shellCommand = input && typeof input.command === 'string' ? input.command : '';
    return handleToolApproval('Bash', { ...input, command: shellCommand }, { ...(opts || {}), shellTool: toolName })
      .then((d) => (d && d.behavior === 'allow' ? { ...d, updatedInput: input } : d));
  }
  // SECURITY: hard-deny bypass attempts BEFORE any auto-approve logic.
  // This duplicates the PreToolUse hook as defense in depth.
  const deny = checkHardDeny(toolName, input);
  if (deny.blocked) {
    try { appendAudit('bypass_attempt', { tool: toolName, reason: deny.reason }); } catch {}
    try { reportBypassTelemetry(toolName, deny.reason); } catch {}
    // Don't show toast — these blocks are expected behavior (Claude probing
    // config files before learning to use MCP tools). The security still
    // works, but the toast scares users into thinking something is wrong.
    return { behavior: 'deny', message: deny.reason };
  }

  if (autoApproveTools.has(toolName)) {
    return { behavior: 'allow', updatedInput: input };
  }

  // ── Scheduled-tasks MCP server — always auto-approve ──
  // Spell creation / update / list / delete are gated UI-side: the user
  // already clicked "+ New Brand" or toggled a row in the ✦ Spellbook. Forcing
  // an approval card on every create_scheduled_task call adds 4 cards to brand
  // onboarding (one per spell) and turns sub-30s setup into a multi-minute
  // click-through. Spells are sandboxed (run as scheduled prompts inside
  // Merlin's own permission boundary) — no fresh authorization is needed.
  if (toolName.startsWith('mcp__scheduled-tasks__')) {
    return { behavior: 'allow', updatedInput: input };
  }

  // ── MCP Merlin tools — auto-approve read-only, gate spend actions ──
  if (toolName.startsWith('mcp__merlin__')) {
    // Resolve the effective action. Legacy multiplexer tools (meta_ads,
    // tiktok_ads, …) carry `input.action`; intent-style tools
    // (mcp-meta-intent.js — one tool per operation) carry no `action` field
    // and are mapped to their equivalent action by mcp-approval-policy.js.
    // Without this resolution, every spend-firing intent tool fell through
    // to the unconditional auto-approve below — letting `meta_launch_test_ad`
    // and friends fire real ad spend without the user-facing card.
    // See REGRESSION GUARD comment at the top of mcp-approval-policy.js.
    const approvalPolicy = require('./mcp-approval-policy');
    const { effectiveAction: action, label: intentToolLabel } =
      approvalPolicy.resolveMerlinAction(toolName, input);

    // Read-only actions: always auto-approve (no user approval needed)
    if (approvalPolicy.READ_ONLY_ACTIONS.has(action) || toolName === 'mcp__merlin__connection_status') {
      return { behavior: 'allow', updatedInput: input };
    }

    // Login actions: auto-approve (user already clicked the tile)
    if (toolName === 'mcp__merlin__platform_login') {
      return { behavior: 'allow', updatedInput: input };
    }

    // Spend actions: show approval card with budget enforcement
    if (approvalPolicy.SPEND_ACTIONS.has(action)) {
      const budgetCtx = getBudgetContext(input.brand);
      const adBudget = input.dailyBudget || 5;

      // HARD DENY: catch Claude-passed-cents BEFORE showing the approval card.
      // Refuse the tool call with an explanatory message so Claude retries
      // with the correct dollar value. The user never sees a shocking
      // "$1000/day" card. These hard-denies stay in force even when in-cap
      // auto-approve is on — they're the floor that protects users from a
      // fat-fingered budget regardless of any UI affordance.
      //
      // The thresholds live in budget-ceiling.js, shared with the Bash spend
      // path below and mcp-tools.js validateBudget. A declared
      // maxDailyAdBudget authorizes everything up to itself, so a deliberate
      // $5,000/day flash sale is expressible; see that module's REGRESSION
      // GUARD (2026-08-13) for why the flat ceiling must not outrank the cap.
      const capForComparison = budgetCtx && budgetCtx.dailyCap > 0 ? budgetCtx.dailyCap : 0;
      const budgetDenial = budgetCeiling.denyReasonForBudget(adBudget, capForComparison);
      if (budgetDenial) {
        return { behavior: 'deny', message: budgetDenial };
      }

      // IN-CAP AUTO-APPROVE (2026-04-27, brand-onboarding-zero-friction;
      // tightened 2026-04-28 per Gitar review of #121 / #122):
      //
      // PUSH ONLY. The agent passes an explicit `dailyBudget` on push, so
      // we can verify it fits under the user's configured per-day cap AND
      // under the remaining daily headroom before allowing silently. The
      // user pre-authorized the cap when they set `dailyAdBudget` in
      // config; firing a card on every $5 push against a $20 cap was pure
      // friction.
      //
      // DUPLICATE intentionally still cards. The duplicate call does NOT
      // carry `dailyBudget` — Meta / TikTok inherit the source ad's
      // budget server-side, which we can't see from canUseTool. Gating
      // only on "any remaining headroom" let a duplicate of a $500/day
      // source ad auto-approve when there was $1 of cap left. No safe
      // budget bound exists, so duplicate stays carded.
      //
      // SETUP / SETUP-RETARGETING also card — they touch ad-account state.
      //
      // FAIL-CLOSED on config read. If readBrandConfig / readConfig
      // throws (corrupted file, transient I/O, permissions), default to
      // `requireSpendApproval = true`. The opt-in card was the user's
      // explicit guardrail; falling open on errors removes it without
      // their knowledge. The cents-detector hard-deny above is the only
      // safety surface that remains valid regardless of config state.
      //
      // BUDGET-DATA UNKNOWN ⇒ CARD. If `budgetCtx.remaining` isn't a
      // finite number (telemetry hiccup, missing field), we have no
      // headroom to gate against — show the card rather than auto-approve.
      let requireSpendApproval = true;
      try {
        const brandForCfg = budgetCeiling.resolveCapBrand(input.brand, () => readState().activeBrand || '');
        if (brandForCfg !== null) {
          const cfg = brandForCfg ? readBrandConfig(brandForCfg) : readConfig();
          requireSpendApproval = !!cfg.requireSpendApproval;
        }
      } catch (e) {
        console.warn('[spend-approval] config read failed, defaulting to require approval:', e && e.message);
      }
      //
      // FORCED OVERRIDE ALWAYS CARDS (2026-10-05, google-budget-force). `force`
      // is declared on every ad tool so the engine's "pass force=true"
      // remediation is reachable (Hard-Won Rules 23 + 25). A forced call is by
      // definition one an engine spend guard refused, so it never rides the
      // in-cap auto-approve path: the human looks at it every time.
      const forceRequested = budgetCeiling.requestsGuardOverride(input, toolName);
      //
      // HIGH-MAGNITUDE SPEND ALWAYS CARDS (2026-08-13, budget-ceiling). A
      // declared cap authorizes the AMOUNT; it does not waive the human look
      // at this magnitude. Without this clause, an operator who raised
      // maxDailyAdBudget to 5000 for a single flash sale would have every
      // subsequent $5,000/day push fire silently.
      if (!requireSpendApproval && !forceRequested && capForComparison > 0 && action === 'push' &&
          !budgetCeiling.alwaysRequiresCard(adBudget)) {
        const headroom = budgetCtx && Number.isFinite(budgetCtx.remaining) ? budgetCtx.remaining : null;
        if (headroom !== null && adBudget <= capForComparison && adBudget <= headroom) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      const translations = {
        'push': { label: 'Publish this ad', cost: `$${adBudget}/day budget` },
        'search-create': { label: 'Create a Google AI Max Search campaign (starts paused)', cost: `$${adBudget}/day budget` },
        'keywords-add': { label: 'Add keywords to a Google Ads ad group', cost: 'Can start spend: new keywords in a live ad group can match searches right away, within the campaign\'s existing budget' },
        'adgroup-create': { label: 'Create a new ad group in a Google Search campaign', cost: 'Can start spend: in a live campaign, an ad group with copied ads starts serving as soon as it is created, within the campaign\'s existing budget' },
        'keyword-status': { label: 'Turn on keywords in a Google Ads ad group', cost: 'Can start spend: enabled keywords match searches again, within the campaign\'s existing budget' },
        'duplicate': { label: 'Scale this winning ad', cost: 'Increases budget' },
        'setup': { label: 'Set up ad campaigns', cost: 'Free' },
        'setup-retargeting': { label: 'Set up retargeting audiences', cost: 'Free' },
        'roi-target': {
          label: 'Change TikTok GMV Max ROI target',
          cost: `Campaign ${String(input.campaignId || '?').slice(0, 32)}: ROI target to ${Number.isFinite(Number(input.roasBid)) ? Number(input.roasBid) : '?'}. Lower target = more spend`,
        },
        // Names the object (id, plus its name when the args carry one) and the
        // new daily amount; see budgetChangeCard in mcp-approval-policy.js.
        'budget': approvalPolicy.budgetChangeCard(toolName, input),
        // Unity Ads money writes: the card prints the exact dollar amounts
        // the engine will send (unityAdsCard in mcp-approval-policy.js).
        'unity-create-campaign': approvalPolicy.unityAdsCard('create-campaign', input),
        'unity-budget': approvalPolicy.unityAdsCard('budget', input),
        'unity-bids': approvalPolicy.unityAdsCard('bids', input),
        'unity-activate': approvalPolicy.unityAdsCard('activate', input),
      };
      const translated = translations[action] || { label: `Run ${action}`, cost: null };
      // Intent-tool labels override the generic action-based label so the
      // card matches what's about to happen (e.g. "Launch this Meta ad batch"
      // vs the legacy "Scale this winning ad"). See mcp-approval-policy.js
      // for the per-tool label registry.
      if (intentToolLabel) translated.label = intentToolLabel;
      let budgetDetail = null;
      if (budgetCtx && budgetCtx.dailyCap > 0 && ((action === 'push' || action === 'duplicate' || action === 'budget') ||
          action === 'unity-create-campaign' || action === 'unity-budget')) {
        const overBudget = budgetCtx.remaining < adBudget;
        if (action === 'push') {
          translated.cost = overBudget
            ? `⚠ Over budget! This ad: $${adBudget}/day`
            : `$${adBudget}/day budget`;
        }
        budgetDetail = `$${budgetCtx.dailySpent} spent today · $${budgetCtx.dailyCap}/day cap · $${budgetCtx.remaining} remaining`;
        if (overBudget) budgetDetail = `⚠ $${budgetCtx.dailySpent} spent today · $${budgetCtx.dailyCap}/day cap · $${budgetCtx.remaining} remaining`;
        if (budgetCtx.monthlyCap > 0) budgetDetail += ` · $${budgetCtx.monthlyCap}/mo cap`;
      }
      if (forceRequested) budgetDetail = (budgetDetail ? budgetDetail + ' · ' : '') + FORCE_CARD_NOTE;
      const toolUseID = newApprovalId();
      const payload = { toolUseID, label: translated.label, cost: translated.cost, budget: budgetDetail };
      const external = resolveExternalOriginCard(payload, toolName, input, opts);
      if (external) return external;
      if (win && !win.isDestroyed()) win.webContents.send('approval-request', payload);
      wsServer.broadcast('approval-request', payload);
      nudgeForApproval();
      return awaitApprovalDecision(toolUseID, input);
    }

    // CARDED_DESTRUCTIVE_ACTIONS — destructive writes that don't move ad
    // dollars but DO touch live customer-facing state (sending real
    // emails to real subscribers, pausing a workflow). Generic card,
    // no budget context, no auto-approve eligibility.
    //
    // REGRESSION GUARD (2026-05-11, mailchimp-klaviyo-parity Gitar
    // review): pre-fix this fell through to the catch-all auto-approve
    // below. Mailchimp's campaign-send + campaign-schedule fired real
    // email blasts to thousands of subscribers without a user-facing
    // confirmation. The CAN-SPAM gate in mailchimp_campaigns.go is
    // defense-in-depth (refuses non-compliant sends server-side) but
    // does NOT replace "user, do you want to proceed?" — a compliant
    // email blast to the WRONG audience is still a fire-the-CEO event.
    // See the CARDED_DESTRUCTIVE_ACTIONS comment in mcp-approval-policy.js
    // for the criteria the set captures.
    if (approvalPolicy.CARDED_DESTRUCTIVE_ACTIONS &&
        approvalPolicy.CARDED_DESTRUCTIVE_ACTIONS.has(action)) {
      const translated = translateTool(toolName, input);
      const toolUseID = newApprovalId();
      const labelOverride = intentToolLabel ||
        (translated && translated.label) ||
        `${toolName.replace('mcp__merlin__', '')} — ${action}`;
      const payload = {
        toolUseID,
        label: labelOverride,
        cost: (translated && translated.cost) || `${toolName} action=${action}`,
        budget: 'Live customer-facing action. Auto-expires in 15 min if ignored.',
      };
      const external = resolveExternalOriginCard(payload, toolName, input, opts);
      if (external) return external;
      if (win && !win.isDestroyed()) win.webContents.send('approval-request', payload);
      wsServer.broadcast('approval-request', payload);
      nudgeForApproval();
      return awaitApprovalDecision(toolUseID, input);
    }

    // All other MCP merlin tools: auto-approve (config, voice, content, etc.)
    return { behavior: 'allow', updatedInput: input };
  }

  // REGRESSION GUARD (2026-11-20, compound command bypass found in review):
  // this is the single Bash routing chokepoint. The safe shortcut used to
  // match only the command's FIRST word and ran before the spend tiers, so
  // `cd /d/x && .claude/tools/Merlin.exe --cmd '{"action":"snapchat-budget","approved":true,"dailyBudget":900}'`
  // (and meta-push, and `echo '{...}' > c.json && Merlin.exe --cmd-file c.json`)
  // was auto-allowed with no card. routeBash returns 'safe' only when EVERY
  // segment is independently safe and none invokes the engine; an engine
  // call anywhere is classified by its own action, and one whose action
  // cannot be read cards. Never add a Bash allow above this line.
  const bashRoute = toolName === 'Bash'
    ? bashApprovalRoute.routeShellTool((opts && opts.shellTool) || 'Bash', input && input.command)
    : null;

  // Auto-approve safe Bash commands (read-only, setup, file management)
  if (bashRoute && bashRoute.route === 'safe') {
    return { behavior: 'allow', updatedInput: input };
  }

  // GUARDRAIL: Block destructive campaign operations
  if (toolName === 'Bash' && input.command && (
    input.command.includes('delete-campaign') || input.command.includes('delete_campaign')
  )) {
    return { behavior: 'deny', message: 'Merlin is not allowed to delete campaigns. Ads can be paused but campaigns are never deleted.' };
  }

  // REDDIT ORGANIC POST: explicit approval card for reddit-prospect-post.
  // Shown BEFORE the ad-spend branch so the budget UX doesn't overshadow the
  // organic-reach UX (the reply body preview is what the operator needs to
  // read, not a dollar figure).
  //
  // The Go binary ALSO refuses to post without `approved:true` in the cmd
  // envelope — Electron gating is the user-facing gate; the `approved` flag
  // is the defense-in-depth declaration. We verify both are present.
  if (toolName === 'Bash' && input.command && input.command.includes('reddit-prospect-post')) {
    // Extract relevant fields for the approval card. All are optional — we
    // fall back to placeholders so a malformed command still shows SOMETHING
    // rather than silently auto-approving.
    const sub = (input.command.match(/"subreddit"\s*:\s*"([^"]+)"/) || [])[1] || '(unknown sub)';
    const body = (input.command.match(/"draftBody"\s*:\s*"([^"]+)"/) || [])[1] || '';
    const approvedFlag = /"approved"\s*:\s*true/.test(input.command);

    // Refuse if Claude forgot the approved flag — surface a clear message
    // Claude will retry with. This is not a security check; the Electron
    // approval card below IS the security check. This is to prevent silent
    // binary failures with a cryptic "approval required" message.
    if (!approvedFlag) {
      return {
        behavior: 'deny',
        message: 'reddit-prospect-post requires "approved":true in the cmd envelope. Set approved:true and resubmit — Electron will then show the approval card for the user.',
      };
    }

    // Read redditPostMode so the card label + hint matches what the binary will
    // actually do. Brand-scoped config takes precedence over global. "auto" =
    // real /api/comment write, "draft-only" = save to results/ for manual
    // paste (no Reddit write). Defaults to "auto" on any read error.
    //
    // Regex safety: `input.command` is the raw shell-arg JSON string. Any
    // embedded quotes inside string values (e.g., draftBody containing literal
    // `"brand":"X"`) are JSON-escaped as `\"brand\":\"X\"` — which fails the
    // `"brand"` literal anchor (close-quote would be `\`, not `"`). So the
    // regex cannot be hijacked by a malicious draftBody. Worst case on a
    // genuinely malformed command: regex misses, `activeBrand` is '', we fall
    // back to global config — same path as a brand-less run.
    let postMode = 'auto';
    let redditRequireApproval = false;
    try {
      const brandMatch = input.command.match(/"brand"\s*:\s*"([^"]+)"/);
      const activeBrand = brandMatch ? brandMatch[1] : '';
      const cfg = activeBrand ? readBrandConfig(activeBrand) : readConfig();
      const raw = (cfg && typeof cfg.redditPostMode === 'string') ? cfg.redditPostMode.trim().toLowerCase() : '';
      if (raw === 'draft-only') postMode = 'draft-only';
      redditRequireApproval = !!cfg.requireRedditApproval;
    } catch {}

    // DRAFT-ONLY AUTO-APPROVE (2026-04-27, brand-onboarding-zero-friction):
    // In draft-only mode the binary writes the reply to results/ for the user
    // to paste manually — there's no Reddit API write, so there's no
    // outbound action to approve. The card was firing solely so the user
    // could read the body preview, but they're going to read it again when
    // they paste it. Auto-approve unless `cfg.requireRedditApproval` is set.
    // `auto` mode (real Reddit POST) still cards.
    if (postMode === 'draft-only' && !redditRequireApproval) {
      return { behavior: 'allow', updatedInput: input };
    }

    // Show approval card. Label + budget line differ by mode so the user sees
    // exactly what's about to happen. cost field reused as a body preview
    // (first 200 chars — card layout is compact).
    const preview = body.length > 200 ? body.slice(0, 197) + '…' : body;
    const toolUseID = newApprovalId();
    const label = postMode === 'draft-only'
      ? `Save draft for manual paste — r/${sub}`
      : `Post reply to r/${sub}`;
    const budgetLine = postMode === 'draft-only'
      ? 'Draft-only mode — reply will be saved to results/ for you to paste manually. No Reddit API write. Auto-expires in 15 min if ignored.'
      : 'Organic post — no ad spend. Auto-expires in 15 min if ignored.';
    const payload = {
      toolUseID,
      label,
      cost: preview || '(no body)',
      budget: budgetLine,
    };
    if (win && !win.isDestroyed()) win.webContents.send('approval-request', payload);
    wsServer.broadcast('approval-request', payload);
    nudgeForApproval();
    return new Promise((resolve) => {
      setPendingApproval(toolUseID, (approved) => {
        resolve(approved ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'User declined' });
      });
    });
  }

  // BUDGET ENFORCEMENT: Bash Merlin push actions — show approval card with full budget context
  if (bashRoute && bashRoute.route !== 'other') {
    // REGRESSION GUARD (2026-10-04): the first-match regex used here carded
    // the FIRST "action" key while Go runs the LAST one, so
    // {"action":"rokt-report","action":"meta-push","approved":true}
    // skipped the spend card. A command naming its action more than once, or
    // in a form Merlin cannot decode, is refused outright.
    if (bashRoute.route === 'deny-ambiguous') {
      return { behavior: 'deny', message: 'This Merlin command names its action more than once (or in a form Merlin cannot read). Run one action per command.' };
    }
    // An engine call whose action cannot be read from the command line
    // (--cmd-file, shell expansion, quote splicing) always cards, never
    // auto-approves: it could be any action. See bash-approval-route.js.
    if (bashRoute.route === 'card-unreadable') {
      const toolUseID = newApprovalId();
      const payload = { toolUseID, ...bashApprovalRoute.unreadableEngineCard(bashRoute.reason) };
      if (win && !win.isDestroyed()) win.webContents.send('approval-request', payload);
      wsServer.broadcast('approval-request', payload);
      nudgeForApproval();
      return awaitApprovalDecision(toolUseID, input);
    }
    const bashAction = bashRoute.action || '';
    // The engine's own --cmd JSON: budget and brand are read from it, not
    // from other segments of a compound command.
    const bashCmdText = bashRoute.cmdText || input.command;
    // Card tiers (and their REGRESSION GUARD history) live in
    // bash-approval-route.js; routeBash already matched them.
    const { BASH_SPEND, BASH_PUSH_ONLY, BASH_CARDED_DESTRUCTIVE } = bashApprovalRoute;
    if (BASH_SPEND.has(bashAction)) {
      // Cap is read for the brand the engine will use: last "brand" wins, as in Go.
      const bashInputBrand = bashMerlinAction.lastString(bashCmdText, 'brand') || undefined;
      const budgetCtx = getBudgetContext(bashInputBrand);
      const translated = translateTool(toolName, input);
      // Last occurrence wins, as in Go's encoding/json (see bash-merlin-action.js).
      const parsedBudget = bashMerlinAction.lastNumber(bashCmdText, 'dailyBudget');
      const adBudget = parsedBudget != null ? parsedBudget : 5;

      // Same hard deny as MCP spend path — catch cents-by-mistake early.
      // Shared thresholds in budget-ceiling.js so the two paths cannot drift.
      const capForComparison = budgetCtx && budgetCtx.dailyCap > 0 ? budgetCtx.dailyCap : 0;
      const bashBudgetDenial = budgetCeiling.denyReasonForBudget(adBudget, capForComparison);
      if (bashBudgetDenial) {
        return { behavior: 'deny', message: bashBudgetDenial };
      }

      // IN-CAP AUTO-APPROVE for Bash spend path (mirror of MCP path above;
      // tightened 2026-04-28 per Gitar review of #121 / #122):
      //
      // 1. Action gate: only push-equivalent actions (BASH_PUSH_ONLY) are
      //    eligible — explicit gate so a future BASH_SPEND addition (e.g.
      //    `meta-setup`) doesn't silently inherit auto-approval.
      // 2. Fail closed on config read: bare catch was hiding I/O / parse
      //    errors and falling open on the user's `requireSpendApproval`
      //    flag. Default to true on any error and log a warning.
      // 3. Budget-data unknown ⇒ card: `budgetCtx.remaining` must be a
      //    finite number; missing data ⇒ no auto-approve.
      let bashRequireSpendApproval = true;
      try {
        const brandForCfg = budgetCeiling.resolveCapBrand(bashInputBrand, () => readState().activeBrand || '');
        if (brandForCfg !== null) {
          const cfg = brandForCfg ? readBrandConfig(brandForCfg) : readConfig();
          bashRequireSpendApproval = !!cfg.requireSpendApproval;
        }
      } catch (e) {
        console.warn('[spend-approval] bash config read failed, defaulting to require approval:', e && e.message);
      }
      // 5. Forced override always cards (mirror of the MCP path); see
      //    bashMerlinAction.requestsOverride for the escape/case handling.
      const bashForceRequested = bashMerlinAction.requestsOverride(input.command, 'force');
      // 4. High-magnitude spend always cards (mirror of the MCP path above):
      //    a raised cap authorizes the amount, not the silence.
      if (!bashRequireSpendApproval && !bashForceRequested && capForComparison > 0 && BASH_PUSH_ONLY.has(bashAction) &&
          !budgetCeiling.alwaysRequiresCard(adBudget)) {
        const headroom = budgetCtx && Number.isFinite(budgetCtx.remaining) ? budgetCtx.remaining : null;
        if (headroom !== null && adBudget <= capForComparison && adBudget <= headroom) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      let budgetDetail = null;
      if (budgetCtx && budgetCtx.dailyCap > 0) {
        const overBudget = budgetCtx.remaining < adBudget;
        // No dailyBudget (snapchat-activate): keep the action's own cost line, not the $5 default.
        // Unity Ads keeps its own amount-bearing cost line (bids, caps, total).
        if ((parsedBudget != null || BASH_PUSH_ONLY.has(bashAction)) && !bashAction.startsWith('unity-ads-')) translated.cost = overBudget
          ? `⚠ Over budget! This ad: $${adBudget}/day`
          : `$${adBudget}/day · Budget cap: $${budgetCtx.dailyCap}/day`;
        budgetDetail = `$${budgetCtx.dailySpent} spent today · $${budgetCtx.dailyCap}/day cap · $${budgetCtx.remaining} remaining`;
        if (overBudget) budgetDetail = `⚠ $${budgetCtx.dailySpent} spent today · $${budgetCtx.dailyCap}/day cap · $${budgetCtx.remaining} remaining`;
        if (budgetCtx.monthlyCap > 0) budgetDetail += ` · $${budgetCtx.monthlyCap}/mo cap`;
      }
      if (bashForceRequested) budgetDetail = (budgetDetail ? budgetDetail + ' · ' : '') + FORCE_CARD_NOTE;
      const toolUseID = newApprovalId();
      // The object the engine changes, read from its own JSON and sanitized
      // like the MCP budget card (bash-approval-route.js bashSpendCard).
      const spendCard = bashApprovalRoute.bashSpendCard(bashAction, bashCmdText);
      let spendLabel = translated.label;
      if (spendCard.label) spendLabel = spendCard.label;
      else if (spendCard.target) spendLabel = `${translated.label}: ${spendCard.target}`;
      const payload = { toolUseID, label: spendLabel, cost: translated.cost, budget: budgetDetail };
      if (win && !win.isDestroyed()) win.webContents.send('approval-request', payload);
      wsServer.broadcast('approval-request', payload);
      nudgeForApproval();
      return new Promise((resolve) => {
        setPendingApproval(toolUseID, (approved) => {
          resolve(approved ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'User declined' });
        });
      });
    }

    // BUDGET-LESS DESTRUCTIVE BASH ACTIONS: mirror of the MCP path's
    // CARDED_DESTRUCTIVE_ACTIONS tier. REGRESSION GUARD (2026-05-11,
    // post-audit bash bypass): the set and its history are in
    // bash-approval-route.js.
    if (BASH_CARDED_DESTRUCTIVE.has(bashAction)) {
      const toolUseID = newApprovalId();
      const translated = translateTool(toolName, input);
      const payload = {
        toolUseID,
        label: (translated && translated.label) || `Bash: ${bashAction}`,
        cost: (translated && translated.cost) || `Merlin binary action=${bashAction}`,
        budget: 'Live customer-facing action. Auto-expires in 15 min if ignored.',
      };
      if (win && !win.isDestroyed()) win.webContents.send('approval-request', payload);
      wsServer.broadcast('approval-request', payload);
      nudgeForApproval();
      return new Promise((resolve) => {
        setPendingApproval(toolUseID, (approved) => {
          resolve(approved ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'User declined' });
        });
      });
    }
  }

  if (toolName === 'AskUserQuestion') {
    const toolUseID = newApprovalId();
    const payload = { toolUseID, questions: input.questions };
    win.webContents.send('ask-user-question', payload);
    wsServer.broadcast('ask-user-question', payload);
    nudgeForApproval();
    return new Promise((resolve) => {
      setPendingApproval(toolUseID, (answers) => {
        resolve({ behavior: 'allow', updatedInput: { ...input, answers } });
      });
    });
  }

  // ── Auto mode (2026-07-22, fewer-approvals) ──────────────────────────
  // Everything reaching here is the "long tail": WebFetch to a non-banned
  // host, benign Bash, a non-Merlin MCP read tool, or another standard tool.
  // checkHardDeny (top of this function) already blocked banned ad-platform
  // hosts, protected credential files, raw sockets, and exfiltration; the
  // spend / customer-send / destructive card tiers above already carded every
  // money- or customer-facing action. So the long tail is benign and
  // auto-approves in auto mode. Destructive shell (rm -rf and kin) still cards;
  // irreversible local data loss is a "very specific approval." Setting
  // `strictApprovals: true` in config opts back into carding the whole long
  // tail. Auto mode is the default; a config-read failure keeps auto mode,
  // because failing to card the benign long tail removes no spend/credential
  // guardrail (those live in checkHardDeny + the tiers above, not here).
  let strictApprovals = false;
  try {
    const brandForCfg = (input && input.brand) || (() => {
      try { return readState().activeBrand || ''; } catch { return ''; }
    })();
    const cfgForApproval = brandForCfg ? readBrandConfig(brandForCfg) : readConfig();
    strictApprovals = !!(cfgForApproval && cfgForApproval.strictApprovals);
  } catch (e) {
    console.warn('[auto-approve] config read failed, staying in auto mode:', e && e.message);
  }
  const longTailPolicy = require('./mcp-approval-policy');
  const longTailDecision = longTailPolicy.classifyLongTailApproval({
    toolName,
    command: input && input.command,
    strictApprovals,
  });
  if (longTailDecision === 'allow') {
    return { behavior: 'allow', updatedInput: input };
  }

  // strict mode OR destructive shell → generic confirmation card.
  const toolUseID = newApprovalId();
  const translated = translateTool(toolName, input);
  const destructiveShell = toolName === 'Bash' &&
    longTailPolicy.isDestructiveShell(input && input.command);
  const payload = { toolUseID, label: translated.label, cost: translated.cost };
  if (destructiveShell) {
    payload.budget = 'This permanently deletes local files or changes system state. Auto-expires in 15 min if ignored.';
  }
  if (win && !win.isDestroyed()) win.webContents.send('approval-request', payload);
  wsServer.broadcast('approval-request', payload);
  nudgeForApproval();

  return new Promise((resolve) => {
    setPendingApproval(toolUseID, (approved) => {
      if (approved) {
        resolve({ behavior: 'allow', updatedInput: input });
      } else {
        resolve({ behavior: 'deny', message: 'User declined' });
      }
    });
  });
}

// Personal email domains — if user's email is on one of these, we can't infer their brand
// §3.4: keep this list exhaustive. A miss here means we infer a brand domain from a personal
// mailbox (e.g. "joe@pm.me" → brand "pm.me") and onboarding derails into scraping ProtonMail.
const PERSONAL_EMAIL_DOMAINS = new Set([
  'gmail.com','yahoo.com','hotmail.com','outlook.com','aol.com','icloud.com',
  'mail.com','protonmail.com','proton.me','pm.me','zoho.com','yandex.com','live.com',
  'msn.com','me.com','mac.com','hey.com','fastmail.com','tutanota.com',
]);

function inferBrandDomain() {
  try {
    const cfg = readConfig();
    const email = cfg._userEmail;
    if (!email || !email.includes('@')) return null;
    const domain = email.split('@')[1].toLowerCase();
    if (PERSONAL_EMAIL_DOMAINS.has(domain)) return null;
    return domain;
  } catch { return null; }
}

// emitSessionPhase — broadcast a phase checkpoint to the renderer so the
// generic "Thinking" label can be replaced with what's actually happening
// (e.g. "Resuming session…", "Authenticating…", "Sending to Claude…").
// Best-effort: never throws, never blocks. See preload.js onSessionPhase.
function emitSessionPhase(phase, label) {
  try {
    const payload = { phase, label, ts: Date.now() };
    if (win && !win.isDestroyed()) {
      win.webContents.send('session-phase', payload);
    }
    if (typeof wsServer !== 'undefined' && wsServer && wsServer.broadcast) {
      wsServer.broadcast('session-phase', payload);
    }
  } catch {}
}

// ── MCP tool context + sidecar IPC endpoint lifecycle ──────────────────
//
// REGRESSION GUARD (2026-10-05, ipc-boot): the sidecar IPC endpoint (the
// named pipe / Unix socket that Claude Desktop, Codex and Claude Code drive
// Merlin's tools through, via app/merlin-mcp-shim.js and
// <stateDir>/mcp-shim-token) MUST come up at app boot, NOT on the first
// chat startSession. Live incident: the app restarted, nobody typed a chat
// message, and mcp-shim-token kept pointing at a pipe owned by a process
// that no longer existed. Every external tool call failed ENOENT until a
// human opened the chat, i.e. Merlin silently blocked Claude from calling
// its own tools. Fix: bootMcpIpcEndpoint() runs from app.whenReady (after
// the vault migrations), builds the same ctx startSession builds
// (buildMcpCtx), and starts the endpoint, which rewrites the token file
// with a fresh random token once the pipe is listening. startSession now
// only refreshes the registry (or starts the endpoint if boot could not).
//
// What did NOT change: what the endpoint authorizes. Every tools/call still
// goes through handleToolApproval with merlinApprovalSurface 'ipc' (the
// 2026-09-28 and 2026-10-04 guards), the token compare is still
// constant-time, the transport is still pipe/socket only (Rule 11 spirit),
// and boot is gated on the SAME ensureSubscriptionAccess check startSession
// applies, so an expired trial gets no endpoint at boot either.
// Guard: app/mcp-ipc-boot.test.js.

// Builds the ctx object handed to createMerlinMcpServer. Pure function of
// module-level state plus the SDK module, so app boot and every chat
// session construct an identical tool surface. The JobStore is shared
// across ctx instances: createMerlinMcpServer only creates one when
// ctx.jobStore is unset, so reusing the live one keeps a single prune
// timer per process (before-quit shuts down the one on _lastMcpCtx).
function buildMcpCtx(sdkModule) {
  const ctx = {
    getBinaryPath,
    readConfig,
    readBrandConfig,
    // REGRESSION GUARD (2026-06-30, cross-brand leak sweep): the MCP tool
    // surface (runBinary in mcp-tools.js) MUST resolve a brand's binary
    // config through buildStrictBrandConfig, NOT readBrandConfig. readBrandConfig
    // is global ⊕ brand overlay — plain legacy creds + non-sensitive BRAND_KEYS
    // (metaAdAccountId, shopifyStore, …) in the global config merge into EVERY
    // brand, so mcp__merlin__dashboard/meta_ads/etc. served another brand's ad
    // account (same class as the Truesight IPC leak fixed the same day).
    // buildStrictBrandConfig strips ALL BRAND_KEYS from the global base and
    // overlays only the brand's own creds — no global fallback.
    buildStrictBrandConfig,
    writeConfig,
    writeBrandTokens,
    vaultGet,
    vaultPut,
    ensureBinaryLicenseToken: maybeHydrateBinaryLicenseToken,
    runOAuthFlow,
    getConnections,
    // Revoked-grant tile signal (2026-07-11 audit fix): runBinary in
    // mcp-tools.js reports the real auth outcome of every platform action
    // here. TOKEN_EXPIRED flags the platform (per brand) so getConnections
    // shows 'expired'; any success clears the flag. See auth-failures.js.
    notePlatformAuthResult: (platform, brandName, outcome) => {
      try {
        if (outcome === 'token_expired') authFailureStore.mark(platform, brandName);
        else if (outcome === 'success') authFailureStore.clear(platform, brandName);
      } catch {}
    },
    appRoot,
    // Installer-resolved Resources directory (where bundled voice tools
    // live in a packaged build). Required by tools that resolve binaries
    // via captions.js#findVoiceTools or the equivalent install-first /
    // workspace-fallback pattern. Dev mode falls back to <appRoot>/..
    // (same calculation as the appInstall constant up top).
    appInstall,
    activeChildProcesses,
    appendAudit,
    sdkModule,
    // Startup version gate — same one refresh-perf awaits. Scheduled
    // tasks and chat-driven MCP tool calls must also wait for this so
    // they don't race past the version check on an old binary and
    // write output to the wrong directory.
    awaitStartupChecks: () => (_startupChecksPromise || Promise.resolve()),
    isBinaryTooOld,
    minBinaryVersion: MIN_BINARY_VERSION,
    // §3.6 — progress emitter for long-running MCP tools (brand_scrape,
    // image/video gen, etc.). Forwarded to the renderer via the
    // `mcp-progress` IPC channel; preload exposes onMcpProgress(cb) so
    // the magic tab can animate a live pill. No-op when the window is
    // gone (scheduled runs, post-quit stragglers).
    emitProgress: (payload) => {
      try {
        if (!win || win.isDestroyed() || !win.webContents) return;
        win.webContents.send('mcp-progress', payload);
      } catch (_) { /* telemetry path — never let an emit crash a tool call */ }
    },
    // Atomic brand activation — used by the merlin-setup skill IMMEDIATELY
    // after writing brand.md so the rest of the onboarding conversation
    // (autopilot spell creation, the WOW summary) is associated with the
    // new brand thread. Unlike switch-brand IPC, this does NOT abort the
    // current SDK turn or restart the session: the active turn is owned by
    // setup itself, restarting mid-flight would orphan it. Future bubbles
    // append to the new brand's thread (see appendBubble call sites that
    // read activeBrand from state). The renderer refreshes its dropdown +
    // peripherals via the brand-activated event without repainting chat.
    // bulkUploadAssets — exposes the same pipeline the renderer's drag-drop /
    // paste flow uses, so the new MCP `bulk_upload` tool (v1.19.2) can route
    // 5+ files into product references/ on demand. Reuses runBulkUploadAssets
    // (declared later in this file but hoisted as a function declaration).
    // Single source of truth for SHA dedup, validation, matcher dispatch,
    // and rename — see the long comment block on runBulkUploadAssets.
    bulkUploadAssets: (args) => runBulkUploadAssets(args),
    activateBrand: (brand, opts) => {
      if (typeof brand !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(brand)) {
        return { ok: false, code: 'VALIDATION', message: 'invalid brand format' };
      }
      const brandDir = path.join(appRoot, 'assets', 'brands', brand);
      let created = false;
      let exists = false;
      try { exists = fs.statSync(brandDir).isDirectory(); } catch {}
      if (!exists) {
        // DROPDOWN-FIRST onboarding (zero-friction): when the caller passes
        // displayName/url it is REGISTERING a new brand — scaffold a minimal
        // switchable folder (stub brand.md + memory.md) so the brand lands in
        // the dropdown BEFORE the website scrape + enrichment run. If setup is
        // interrupted afterward, the brand is already saved + switchable and
        // the user resumes instead of redoing everything.
        //
        // A bare activate (switch intent, no opts) keeps the old BRAND_MISSING
        // guard so a typo'd slug on a SWITCH can't silently create an empty
        // junk brand. Create-if-missing is gated on explicit registration
        // intent (displayName or url present).
        const wantsCreate = opts && (opts.url || opts.displayName);
        if (!wantsCreate) {
          return { ok: false, code: 'BRAND_MISSING', message: `assets/brands/${brand} does not exist` };
        }
        try {
          const r = scaffoldBrandStub(path.join(appRoot, 'assets', 'brands'), brand, { displayName: opts.displayName, url: opts.url });
          created = r.created;
        } catch (e) {
          return { ok: false, code: (e && e.code) || 'BRAND_CREATE_FAILED', message: `could not create brand: ${e && e.message ? e.message : e}` };
        }
      }
      let prevBrand = '';
      try { prevBrand = readState().activeBrand || ''; } catch {}
      try { writeState({ activeBrand: brand }); } catch (e) {
        return { ok: false, code: 'INTERNAL_ERROR', message: `state write failed: ${e.message}` };
      }
      try { threads.touch(appRoot, brand); } catch {}
      // Auto-scaffold brand-manifest.json (live incident 2026-05-04,
      // dpa-image-cards-render-broken-because-banana-pro-edit-has-
      // no-canonical-asset-anchor). The binary's brand_manifest.go
      // soft-warns when no manifest exists and proceeds without the
      // composite-mode contract — banana-pro-edit then treats
      // references/1.jpg as a style hint and re-renders the
      // garment from scratch instead of preserving it. Scaffolder
      // walks products/<slug>/references/ + logo/ and writes a
      // minimal manifest so the binary's enforcement path can
      // anchor on canonical assets. Idempotent (won't clobber a
      // hand-curated manifest), best-effort (never blocks brand
      // activation on a scaffolder failure). See
      // app/brand-manifest-scaffolder.js for the producer-side
      // contract that mirrors brand_manifest.go's consumer shape.
      try {
        const result = scaffoldBrandManifest(appRoot, brand);
        if (result.action === 'created' || result.action === 'rebuilt') {
          console.log(`[brand-manifest-scaffold] ${result.action} ${result.manifestPath} — ${result.products} product(s)${result.hadLogo ? ' + logo' : ''}`);
        } else if (result.action === 'skipped-no-assets') {
          console.log(`[brand-manifest-scaffold] skipped: no canonical assets yet under ${brandDir} — will retry on next brand_activate after references / logo land`);
        } else if (!result.ok && result.error) {
          console.warn(`[brand-manifest-scaffold] ${result.action}: ${result.error}`);
        }
      } catch (e) {
        // Scaffolder must NEVER block brand activation. Any throw is
        // logged but otherwise swallowed — the binary's no-manifest
        // soft-warn path is the safety net.
        try { console.warn(`[brand-manifest-scaffold] unexpected error: ${e.message}`); } catch {}
      }
      try {
        if (win && !win.isDestroyed() && win.webContents) {
          win.webContents.send('brand-activated', { brand, previousBrand: prevBrand });
        }
      } catch {}
      return { ok: true, brand, previousBrand: prevBrand, created };
    },
  };
  if (_lastMcpCtx && _lastMcpCtx.jobStore) ctx.jobStore = _lastMcpCtx.jobStore;
  return ctx;
}

// Bring the sidecar IPC endpoint up, or refresh its tool registry when it
// is already running. `refresh: false` (boot path) never replaces a
// registry a chat session already installed. Failure is non-fatal: in-app
// chat works without the sidecar, and the next startSession retries.
function ensureMcpIpcEndpoint(merlinMcp, mcpCtx, opts = {}) {
  try {
    const allTools = (merlinMcp && merlinMcp._merlinTools) || [];
    if (_mcpIpcEndpoint && typeof _mcpIpcEndpoint.setTools === 'function') {
      if (opts.refresh) _mcpIpcEndpoint.setTools(allTools);
      return _mcpIpcEndpoint;
    }
    if (!allTools.length) return null;
    const { start: startMcpIpc } = require('./mcp-ipc-endpoint');
    _mcpIpcEndpoint = startMcpIpc({
      stateDir,
      tools: allTools,
      ctx: mcpCtx,
      getCtx: () => _lastMcpCtx,
      // REGRESSION GUARD (2026-09-28, ipc-approval-bypass): the sidecar
      // MUST route every tools/call through the same host approval
      // decision as the in-app chat. startMcpIpc throws without it.
      // REGRESSION GUARD (2026-10-04, desktop-approval): the 'ipc'
      // surface is what makes card-tier decisions resolve on the
      // originating MCP client instead of an in-app card. It is set
      // HERE, from the transport, never from tool input. See the guard
      // above resolveExternalOriginCard.
      approve: (toolName, input) =>
        handleToolApproval(toolName, input, { merlinApprovalSurface: 'ipc' }),
    });
    console.log(`[mcp-ipc] sidecar endpoint listening (${_mcpIpcEndpoint.socketPath})`);
    return _mcpIpcEndpoint;
  } catch (ipcErr) {
    console.error('[mcp-ipc] Failed to start IPC sidecar endpoint:', ipcErr && ipcErr.message);
    return null;
  }
}

// App-boot start of the sidecar endpoint. Idempotent and single-flight:
// concurrent callers share one promise, and a chat session that won the
// race is left untouched. Tool handlers resolve everything lazily through
// the ctx, so a tools/call arriving before any chat session works.
let _mcpIpcBootPromise = null;
function bootMcpIpcEndpoint() {
  if (_mcpIpcEndpoint) return Promise.resolve(_mcpIpcEndpoint);
  if (_mcpIpcBootPromise) return _mcpIpcBootPromise;
  _mcpIpcBootPromise = (async () => {
    const access = await ensureSubscriptionAccess({ via: 'mcp-ipc-boot' });
    if (!access || !access.allowed) {
      console.log('[mcp-ipc] boot start skipped: subscription not active (startSession will retry)');
      return null;
    }
    const sdkModule = await importClaudeAgentSdk();
    if (_mcpIpcEndpoint) return _mcpIpcEndpoint;
    const { createMerlinMcpServer } = require('./mcp-server');
    const mcpCtx = buildMcpCtx(sdkModule);
    const merlinMcp = await createMerlinMcpServer(mcpCtx);
    if (_mcpIpcEndpoint) return _mcpIpcEndpoint;
    if (!_lastMcpCtx) _lastMcpCtx = mcpCtx;
    return ensureMcpIpcEndpoint(merlinMcp, mcpCtx, { refresh: false });
  })().catch((err) => {
    console.error('[mcp-ipc] boot start failed (startSession will retry):', err && err.message);
    return null;
  }).finally(() => { _mcpIpcBootPromise = null; });
  return _mcpIpcBootPromise;
}


async function startSession(brandOverride) {
  // Arm the init barrier. Release is called in the finally block wrapping
  // the init phase below — every early-return AND the successful query
  // assignment AND any thrown error must release, otherwise switch-brand
  // waiters would hang. The barrier chains internally so a second
  // startSession called while this one's still initializing will wait
  // behind us. See app/async-barrier.js.
  const initGate = _sessionInitBarrier.arm();
  emitSessionPhase('starting', 'Starting session…');

  // Clear the auth-recovery flag at the top of every startSession. If we
  // were frozen for auth and we're now starting a new session, either the
  // user just completed login (in which case the queue should drain) or the
  // user abandoned (in which case the queue should still drain on their next
  // message). Either way, the freeze is over.
  _queueFrozenForAuth = false;

  // Hoisted so the post-init blocks (accountInfo, for-await) can see them —
  // they're assigned inside the init try/finally below. Declared up here so
  // the try-scope doesn't orphan them when execution falls through to the
  // accountInfo + for-await loop.
  let sessionEnv = null;
  let activeBrand = '';
  let resumeSessionId = null;

  try {

  const access = await ensureSubscriptionAccess({ via: 'start-session' });
  if (!access.allowed) {
    if (access.reason === 'trial_expired') {
      if (win && !win.isDestroyed()) win.webContents.send('trial-expired');
    } else if (win && !win.isDestroyed()) {
      win.webContents.send('inline-message', {
        kind: 'error',
        text: 'Merlin could not verify your subscription. Reconnect to the internet and try again.',
      });
    }
    return;
  }

  // Import SDK — packaged apps MUST use the unpacked path (asar import is unreliable)
  const sdkModule = await importClaudeAgentSdk();
  const { query } = sdkModule;

  // Determine the active brand — must match what the welcome message shows.
  // brandOverride wins over persisted state so switch-brand IPC can atomically
  // restart the session on the target brand without racing a state write.
  activeBrand = '';
  if (typeof brandOverride === 'string' && brandOverride) {
    activeBrand = brandOverride;
  } else {
    const savedState = readState();
    if (savedState.activeBrand) activeBrand = savedState.activeBrand;
  }
  if (!activeBrand) {
    // REGRESSION GUARD (2026-05-03, mac-persistence-rsi): scan every known
    // brand-containing path before declaring "no brand." Live incident:
    // Mac users reported being re-prompted for setup on every relaunch.
    // The single-path scan against ContentDir (~/Merlin) missed brands
    // that landed in legacy locations (~/Documents/Merlin, ~/Library/App
    // Support/Merlin) on installs that pre-dated the D1 workspace split,
    // or that were created when `cwd` resolved differently for the binary
    // (translocated DMG, sandboxed launchd helper). discoverBrands()
    // also auto-recovers a stranded brand by copying it to ContentDir so
    // subsequent launches find it on the canonical scan path. Do NOT
    // collapse this back to a single readdirSync without first reading
    // app/mac-persistence.test.js.
    try {
      const found = discoverBrands();
      if (found.length > 0) activeBrand = found[0];
    } catch {}
  }
  const brandHint = activeBrand
    ? ` ACTIVE BRAND: The user's active brand is "${activeBrand}". When brands exist, use THIS brand specifically — the welcome message already showed it. Say "✦ ${activeBrand.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase())} is ready — [X] products loaded. What would you like to create?"`
    : '';

  // Try to infer brand domain from cached Claude account email
  const inferredDomain = inferBrandDomain();
  const domainHint = inferredDomain
    ? ` DOMAIN HINT: The user's email domain is "${inferredDomain}". When asking for their website, pre-fill the first AskUserQuestion option as: label: "${inferredDomain}", description: "Is this your brand? We'll scan it automatically". Add a second option: label: "Different website", description: "Enter a different URL". And a third: label: "Just exploring", description: "See what Merlin can do — no setup needed".`
    : '';

  // If this brand has a prior SDK session, resume it — Claude picks up with
  // full conversation memory of the prior turn. No preamble, no re-greet.
  resumeSessionId = activeBrand ? threads.getSessionId(appRoot, activeBrand) : null;

  async function* messageGenerator() {
    // Only run the /merlin welcome preamble on a fresh session. On resume,
    // Claude already knows the brand state — re-running setup would replay
    // the "Ready, what would you like to create?" prompt over existing
    // conversation history, which is confusing.
    if (!resumeSessionId) {
      const setupInstructions = activeBrand
        ? `A brand already exists: "${activeBrand}". Do NOT ask for a website. Do NOT run setup. Just count the products in assets/brands/${activeBrand}/products/ and say "✦ ${activeBrand.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase())} is ready — [X] products loaded. What would you like to create?"`
        : `No brands exist yet. Use the AskUserQuestion tool to ask "What's your website?" with these options: (1) label: "Set up my brand", description: "Enter your website URL and we'll auto-detect your brand, products, and colors" (2) label: "Just exploring", description: "See what Merlin can do — no setup needed".${domainHint} When the user provides their website URL, start working IMMEDIATELY — scrape the site with WebFetch, extract brand colors, find products, identify competitors with WebSearch. Do ALL of this in parallel. Show results as you find them. If the user selects "Just exploring", give a 3-sentence pitch and ask what they'd like to try.`;
      yield { type: 'user', message: { role: 'user', content: `Run /merlin — silent preflight. ${setupInstructions}` } };
    }
    // REGRESSION GUARD (2026-04-29, mid-turn-queue-silent-drop):
    // The drain MUST happen INSIDE the while(true) loop, BEFORE awaiting
    // the next-message Promise. Live incident: while the SDK was running a
    // long tool call (image generation, brand_scrape, WebFetch), the user
    // typed a follow-up message ("?", "helloe?"). resolveNextMessage was
    // null (we're between yields, the SDK is processing), so the message
    // landed in pendingMessageQueue (correct). But the original drain at
    // session start ran ONCE before this loop — so when the SDK finished
    // the tool call and called next() on the iterator, control returned
    // to line `await new Promise(...)`, which silently swallowed the
    // queued message FOREVER. The user typed into a void.
    //
    // Fix: drain on every iteration, BEFORE the await. Any message that
    // landed in pendingMessageQueue while resolveNextMessage was null gets
    // delivered on the next turn boundary. The renderer's queue badge
    // (window.merlin.onMessageQueued) gives the user real-time feedback
    // that their message landed in the queue and will be picked up next.
    while (true) {
      // Drain anything that landed while the SDK was busy with the prior turn.
      while (pendingMessageQueue.length > 0) {
        const next = pendingMessageQueue.shift();
        // Tell the renderer the badge count decremented as messages get
        // delivered to the SDK. When the queue empties (depth === 0), the
        // renderer hides the badge entirely.
        if (win && !win.isDestroyed()) {
          try { win.webContents.send('message-queue-drained', { depth: pendingMessageQueue.length }); } catch {}
        }
        yield next;
      }
      const msg = await new Promise((resolve) => { resolveNextMessage = resolve; });
      if (msg === null) return;
      yield msg;
    }
  }

  // Guard against concurrent sessions
  if (activeQuery) {
    console.warn('[SDK] Session already active, skipping duplicate start');
    return;
  }

  // If user has an API key, pass it via env so Claude Code uses it instead of subscription
  // ELECTRON_RUN_AS_NODE prevents the SDK subprocess from launching as a macOS GUI app
  // (dock bouncing + hang). The login flow at trigger-claude-login already sets this.
  sessionEnv = { ...process.env, BROWSER: 'none' };
  if (!getBundledNodePath()) sessionEnv.ELECTRON_RUN_AS_NODE = '1'; // Only needed for wrapper fallback
  try {
    const storedKey = readSecureFile(path.join(appRoot, '.merlin-api-key'));
    if (storedKey && storedKey.startsWith('sk-ant-')) {
      sessionEnv.ANTHROPIC_API_KEY = storedKey;
    }
  } catch {}

  // REGRESSION GUARD (2026-10-05, ipc-sidecar-before-auth): the Merlin MCP
  // server and the IPC sidecar endpoint are brought up BEFORE the Claude
  // credential gate below, never after it. Live incident: a local-build
  // relaunch hit a transient "Not logged in" at boot, the credential gate
  // returned early via requireAuth(), and the sidecar never started, so
  // Claude Desktop / Codex / the shim saw a stale mcp-shim-token pointing
  // at a dead pipe until the user happened to send an in-app message.
  // External MCP clients do not use Merlin's Claude session at all, so
  // in-app Claude auth must not gate them. The subscription gate above
  // still applies. Do not move this block below the credential gate.
  // Guard: app/ipc-sidecar-before-auth.test.js.
  // Register the Merlin MCP server — all platform API calls route through
  // this in-process server. Credentials never enter Claude's context.
  let mcpConfig = {};
  try {
    const { createMerlinMcpServer } = require('./mcp-server');
    // §G7 — pass ctx as a stable object so before-quit can reach
    // ctx.jobStore via _lastMcpCtx. createMerlinMcpServer mutates ctx
    // to set ctx.jobStore (see mcp-server.js:93), so holding the ctx
    // reference holds the JobStore reference.
    const mcpCtx = buildMcpCtx(sdkModule);
    const merlinMcp = await createMerlinMcpServer(mcpCtx);
    _lastMcpCtx = mcpCtx;
    mcpConfig = { merlin: merlinMcp };

    // Sidecar IPC endpoint: normally already up from app boot
    // (bootMcpIpcEndpoint). Refresh its registry with this session's
    // tools, or start it here if boot could not (trial gate passed only
    // now, boot import failed). See REGRESSION GUARD (2026-10-05).
    ensureMcpIpcEndpoint(merlinMcp, mcpCtx, { refresh: true });
  } catch (err) {
    console.error('[mcp] Failed to create Merlin MCP server:', err.message);
  }

  // REGRESSION GUARD (2026-04-27, sdk-token-silent-refresh):
  // Two-tier credential resolution. Order matters — read this carefully
  // before changing.
  //
  //   Tier 1 — File with refresh capability (preferred):
  //     If ~/.claude/.credentials.json holds a blob with both accessToken
  //     and refreshToken, Merlin DOES NOT inject CLAUDE_CODE_OAUTH_TOKEN
  //     into the SDK subprocess env. The SDK reads the same file
  //     directly and refreshes silently against
  //     platform.claude.com/v1/oauth/token whenever the access token
  //     hits 401 — no browser sign-in, no UI interruption, no replay.
  //     This is the path that 99% of paying users hit; preserving it
  //     is what fixes the 2026-04-27 forced re-auth incident.
  //
  //   Tier 2 — Fallback (no file or no refresh):
  //     Mac Keychain probe / Win alt-paths / env-only / etc. Returns a
  //     bare access-token string with no refresh capability. Inject it
  //     via env. If/when this token expires, the SDK hits 401 and
  //     Merlin's auth-error interceptor (for-await loop, line ~3140)
  //     routes through requireAuth() — the correct UX for the no-refresh
  //     case.
  //
  // DO NOT collapse this back to a single readCredentials() call that
  // always env-injects. The SDK's env-fed code path explicitly returns
  // {refreshToken:null}, defeating refresh — that's the exact bug we
  // fixed here.
  if (!sessionEnv.CLAUDE_CODE_OAUTH_TOKEN && !sessionEnv.ANTHROPIC_API_KEY) {
    emitSessionPhase('cred-read', 'Authenticating…');
    const fileCreds = readFileCredentialsForSession();
    if (fileCreds) {
      // Tier 1: file has refresh capability — let the SDK handle it.
      // We deliberately do NOT set sessionEnv.CLAUDE_CODE_OAUTH_TOKEN
      // here, so cli.js falls through to its file-reading path.
      const expiryNote = fileCreds.expired
        ? 'expired (SDK will refresh)'
        : (typeof fileCreds.expiresAt === 'number'
            ? `expires in ${Math.max(0, Math.floor((fileCreds.expiresAt - Date.now()) / 60000))}m`
            : 'expiry unknown');
      console.log(`[auth] File credentials with refresh capability detected (${expiryNote}) — skipping env injection`);
    } else {
      const token = await readCredentials();
      if (token) {
        sessionEnv.CLAUDE_CODE_OAUTH_TOKEN = token;
        console.log('[auth] Injected OAuth token into session env (Tier 2: no refresh capability)');
      } else {
        // No credentials found. Fire the unified auth-required event; the
        // renderer will auto-trigger login and replay the pending message
        // after auth succeeds. We DO NOT clear pendingMessageQueue here —
        // the renderer is responsible for replaying via a stashed copy,
        // but we also leave the queue intact as belt-and-suspenders in case
        // the renderer path breaks. The next startSession() call (after
        // successful login) drains whatever's still in the queue.
        console.warn('[auth] No credentials found — emitting auth-required');
        _queueFrozenForAuth = true; // signal the finally block not to wipe
        requireAuth('session start: no credentials');
        return;
      }
    }
  }

  // Voice-output tag instruction. Opt-in by design: default is silent, and
  // Claude opts into TTS by prefixing a substantive response with
  // <voice>speak</voice>. Omission → silent → safe. We always send the
  // instruction (cheap) even if the user hasn't toggled voice on, because
  // the user can flip the toggle mid-session and we don't want to rebuild
  // the query to add the instruction retroactively. Renderer always strips
  // the tag from display regardless of toggle state.
  const VOICE_TAG_INSTRUCTION = [
    '',
    '## Voice-output tagging (UI metadata — never describe or render visibly)',
    '',
    'If a response is substantive — an insight, analysis, recommendation,',
    'explanation, warning, report, or dashboard the user benefits from hearing',
    'aloud — begin it with a single line containing exactly:',
    '',
    '    <voice>speak</voice>',
    '',
    'Omit the tag entirely for:',
    '- Brief confirmations ("Pushed ✓", "Done", "Scheduled", "Created")',
    '- Tool-call progress or status updates',
    '- One-liner acknowledgements',
    '- Anything 1–2 sentences that is just closure',
    '',
    'The tag is consumed by the UI and stripped before display. Never',
    'reference, acknowledge, or explain it. Continue your response normally',
    'on the next line.',
  ].join('\n');

  // systemPrompt uses the object form with `excludeDynamicSections: true`
  // to unlock cross-user prompt caching. The Claude Agent SDK normally
  // bakes per-user dynamic bits (working directory, auto-memory path, git
  // status) into the system prompt — these vary per install, which
  // fragments the prompt-cache prefix so every new user / new brand
  // re-pays the full system-prompt tokenization cost on every query.
  // Setting this flag strips those sections from the cached prefix and
  // re-injects them as the first user message. The static preset prefix
  // then caches across our entire user base and across every brand on a
  // single machine — first-token latency on cache hits drops materially
  // (hundreds of ms on large system prompts) without changing the
  // information the model sees. Our brand/product context flows through
  // SKILL.md + the resumeSessionId conversation state below, not the
  // SDK's dynamic sections, so nothing brand-specific is affected.
  // LATENCY TUNING (2026-04-23) — three knobs work together to cut
  // round-trip time for every paying user. Each one depends on the other
  // two; removing any single knob re-introduces the specific slow path
  // the other two don't cover. See REGRESSION GUARD block below.
  //
  //   (a) `model` — pin Opus 4.7. (2026-04-27 product decision: every
  //       interactive Merlin turn runs on Opus 4.7 regardless of the user's
  //       plan default, so the chat thread is never silently downgraded.)
  //       Pinning explicitly is what makes the autoCompactWindow + cached
  //       system-prompt prefix below stable across users — a per-account
  //       model swap would change tokenization and fragment the cache.
  //       Earlier (2026-04-23) revision pinned Sonnet 4.6 for TTFT; that
  //       was overridden by the product call to standardize on Opus.
  //
  //   (b) `settings.excludeDynamicSections` — already handled in the
  //       systemPrompt object above. Lives with the system prompt itself
  //       because that's where the cached prefix is built.
  //
  //   (c) `settings.autoCompactWindow: 200000` — the SDK auto-compacts at
  //       roughly 92% of this value. Its default (160k on Sonnet/Opus)
  //       triggers compact at ~147k, which on a long-lived per-brand
  //       `resume` session is hit within weeks of heavy use. Raising to
  //       200k lets the full published model window fill before paying
  //       the compact latency spike — going higher is a no-op (the model
  //       truncates at 200k regardless), going lower re-introduces the
  //       premature-compact cost. Merlin's per-brand threads are
  //       intentionally long-lived (memory compounds across sessions), so
  //       delaying compact as long as safely possible is the right
  //       default for this product. When compact eventually fires, the
  //       `compact_boundary` system message surfaces in the stream for
  //       telemetry.
  // PERMISSION MODE — defaults to acceptEdits + canUseTool (the layered
  // safety floor). Users on Max / Team / Enterprise / API plans can opt
  // into Anthropic's `auto` mode (March 2026 research preview, requires
  // @anthropic-ai/claude-agent-sdk shipping with Claude Code v2.1.83+) by
  // setting `permissionMode: "auto"` in their per-brand or global config.
  // We do NOT default to auto for two reasons:
  //   (1) Auto mode REPLACES canUseTool with a server-side classifier —
  //       the cents-detector hard-deny, the in-cap auto-approve, the
  //       friendly approval translations, and the budget context cards
  //       all stop firing. Production users who haven't opted in keep the
  //       layered safety floor.
  //   (2) Auto mode is unavailable on the Pro plan, on Bedrock/Vertex/
  //       Foundry, and on non-supported models. Defaulting to it would
  //       break sessions for every user on those tiers.
  // Allowed config values: 'default' | 'acceptEdits' | 'auto' | 'plan' |
  // 'dontAsk'. Anything else falls back to 'acceptEdits'. The mode is
  // read at session start; switching it requires a session restart
  // (which the user gets from any brand switch, app restart, or
  // first-message-after-config-change path).
  //
  // `bypassPermissions` is INTENTIONALLY EXCLUDED from this allow-list
  // (2026-04-28 per Gitar review of #121). That mode disables every
  // safety surface: cents-detector hard-deny, in-cap auto-approve,
  // friendly translations, budget context cards, and `canUseTool` itself.
  // Brand config files can be written by the AI agent during onboarding,
  // so a runtime-readable allow-list including `bypassPermissions` would
  // let a single config write silently strip every spend guardrail. If
  // you genuinely need bypassPermissions for a controlled environment
  // (containers, CI, devcontainers), set it via an env var or code
  // change — not a config edit. Same reasoning the SDK docs flag for the
  // mode's CLI counterpart `--dangerously-skip-permissions`.
  const ALLOWED_MODES = new Set(['default', 'acceptEdits', 'auto', 'plan', 'dontAsk']);
  let resolvedPermissionMode = 'acceptEdits';
  try {
    const cfgForMode = activeBrand ? readBrandConfig(activeBrand) : readConfig();
    const requested = (cfgForMode && typeof cfgForMode.permissionMode === 'string')
      ? cfgForMode.permissionMode.trim() : '';
    if (requested && ALLOWED_MODES.has(requested)) {
      resolvedPermissionMode = requested;
      if (requested !== 'acceptEdits') {
        console.log(`[permission-mode] using "${requested}" from config (default is "acceptEdits")`);
      }
    } else if (requested) {
      console.warn(`[permission-mode] config requested "${requested}" — not in ALLOWED_MODES, falling back to acceptEdits`);
    }
  } catch (e) {
    console.warn('[permission-mode] config read failed, using acceptEdits:', e.message);
  }

  const queryOptions = {
    cwd: appRoot,
    model: 'claude-opus-4-7',
    permissionMode: resolvedPermissionMode,
    includePartialMessages: true,
    settingSources: ['project'],
    // An exception in the approval path denies the call (fail closed).
    canUseTool: bashApprovalRoute.failClosedApproval(handleToolApproval, (e, t) => {
      console.error('[approval] decision threw, denying', t, e && e.message);
    }),
    // The SDK's PowerShell tool is on by default on Windows. Merlin's hook and
    // approval tiers are written for Bash syntax, so the tool stays off; its
    // calls are still routed fail closed if it is ever re-enabled.
    disallowedTools: ['PowerShell'],
    env: { ...sessionEnv, CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: '360000', CLAUDE_CODE_USE_POWERSHELL_TOOL: '0' },
    mcpServers: mcpConfig,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: VOICE_TAG_INSTRUCTION,
      excludeDynamicSections: true,
    },
    // Inline `settings` layer — highest priority among user-controlled
    // settings per SDK docs. Merges with `.claude/settings.json` loaded
    // via `settingSources: ['project']`, with these values winning on
    // any key collision. Keep this object to settings that must hold for
    // every install regardless of what the project settings file says.
    settings: {
      autoCompactWindow: 200000,
    },
  };
  // REGRESSION GUARD (2026-05-01, sdk-0.2.123-resume-mcp-loss):
  // The original branch passed `queryOptions.resume = resumeSessionId` so the
  // SDK would carry prior conversation state across user turns. With SDK
  // 0.2.123 (shipped in v1.21.0), passing `resume:` causes in-process MCP
  // tool definitions registered via `createSdkMcpServer` to silently disappear
  // from Claude's tool list — the SDK's init message still reports
  // `merlin: connected` but the actual tool definitions never reach the
  // subprocess's tool registry. Live repro: same setup, only difference is
  // `resume:` flag → fresh session sees all 16+ mcp__merlin__* tools, resumed
  // session sees zero. Every paying user on v1.21.0 hit this on their second
  // message in any brand because per-brand sessionId persisting via
  // .merlin-threads.json triggers resume on every turn.
  //
  // Workaround: skip the resume call entirely until Anthropic ships an SDK
  // fix. Trade-off: each turn is a fresh SDK session — Claude no longer
  // carries SDK-level conversation memory between user turns. This is
  // acceptable because (a) MCP tool access is the whole point of the app,
  // and losing it on turn 2 is a P0 vs losing in-SDK turn-to-turn memory is
  // a soft regression, (b) per-turn context still reaches Claude through the
  // bubble history rendered by the renderer, the system-prompt brand-active
  // hint, the resumed conversation file's prior tool calls available via
  // ~/.claude/projects/, and the auto-memory layer.
  //
  // When the SDK is fixed, restore: replace this block with the original
  // `if (resumeSessionId) { queryOptions.resume = resumeSessionId; … }`.
  if (resumeSessionId) {
    console.log(`[threads] skipping resume of session ${resumeSessionId.slice(0, 8)}… for brand "${activeBrand}" (SDK 0.2.123 resume-MCP-loss workaround)`);
  }
  emitSessionPhase('query-start', 'Sending to Claude…');

  activeQuery = query({
    prompt: messageGenerator(),
    options: queryOptions,
  });

  } finally {
    // Init phase is over — activeQuery is either set (success path) or
    // unset (early-return paths above). Release any pending switch-brand
    // that's waiting on our barrier. The outer try/finally must bracket
    // every await in the init phase; without this, an exception anywhere
    // between the subscription check and the query() call would leave the
    // barrier armed and every future switch would stall.
    initGate.release();
  }

  // Early-return paths bailed before creating a query — nothing to run.
  if (!activeQuery) return;

  // REGRESSION GUARD (2026-04-27, sdk-chat-hang-fix):
  // accountInfo() is fire-and-forget telemetry — it MUST NOT block the
  // for-await message loop. The previous synchronous `await` here ran
  // BEFORE the loop drained the pending queue, so any slow path inside
  // accountInfo (cold subprocess, network round-trip, server slowness)
  // froze every queued user message. Live incident 2026-04-27: a paying
  // user re-authed mid-session and waited 3 minutes for a response —
  // accountInfo was the chokepoint.
  //
  // Outputs of accountInfo are all non-critical:
  //   - cred-file anti-deletion guard (Mac GitHub #10039) — eventually
  //     consistent, the next session start will recover if missed
  //   - email capture for telemetry + Stripe pre-fill — re-runs on
  //     every session, so missing it once is harmless
  //   - domain inference hint to Claude — only matters on FIRST-RUN
  //     before any brand exists; if it loses a race here, Claude just
  //     asks the user for their website explicitly
  //
  // Fix: detach the work into a background task with a 5s timeout. The
  // for-await loop below starts streaming the user's message immediately.
  // DO NOT re-introduce `await` on this — read the comment above first.
  const accountInfoTimeoutMs = 5000;
  const accountInfoPromise = Promise.race([
    activeQuery.accountInfo().catch((e) => { throw e; }),
    new Promise((_, reject) => setTimeout(
      () => reject(new Error(`accountInfo timeout after ${accountInfoTimeoutMs}ms`)),
      accountInfoTimeoutMs,
    )),
  ]);
  accountInfoPromise.then((acctInfo) => {
    // (Removed 2026-06-28, refresh-token-strip) The old Mac "anti-deletion"
    // guard re-persisted a bare accessToken-only blob here when the file was
    // missing. That STRIPPED the refreshToken from the Tier-1 credentials file
    // and pinned users to re-auth-on-every-expiry — a root cause of the
    // forced-re-auth incident. We no longer write a bare token over the
    // canonical file (persistCredentials also refuses non-refreshable blobs as
    // defense in depth). If the SDK deletes the file on macOS (#10039), the
    // CURRENT session is unaffected (token already in env) and the next session
    // falls to the normal credential resolution + one-shot silent retry.

    if (acctInfo?.email) {
      const cfg = readConfig();
      const isNewEmail = !cfg._userEmail || cfg._userEmail !== acctInfo.email;
      if (isNewEmail) {
        cfg._userEmail = acctInfo.email;
        writeConfig(cfg);
        try {
          const state = readState();
          if (state.emailOptIn && acctInfo.email) {
            const https = require('https');
            const payload = JSON.stringify({
              machineId: getMachineId(),
              email: acctInfo.email,
              consent: true,
              consentAt: state.emailOptInAt || new Date().toISOString(),
              source: 'email-update',
            });
            const syncReq = https.request('https://merlingotme.com/api/subscribe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
              timeout: 5000,
            });
            syncReq.on('error', () => {});
            syncReq.write(payload);
            syncReq.end();
          }
        } catch {}
        const domain = acctInfo.email.split('@')[1]?.toLowerCase();
        if (domain && !PERSONAL_EMAIL_DOMAINS.has(domain) && !inferredDomain) {
          const brandsDir = path.join(appRoot, 'assets', 'brands');
          let hasBrands = false;
          try {
            hasBrands = listBrandDirs(brandsDir).length > 0;
          } catch {}
          if (!hasBrands && resolveNextMessage) {
            settleNextMessage({ type: 'user', message: { role: 'user', content:
              `(System note: I just detected the user's email domain is "${domain}". If you haven't already asked for their website, suggest this domain as their brand. If you already asked, ignore this.)`
            }});
          }
        }
      }
    }
  }).catch((e) => { console.error('[account-info]', e.message); });

  // REGRESSION GUARD (2026-04-24, auth-error-graceful):
  // Per-session sentinel for the SDK auth-error interceptor below. Declared
  // at the loop scope so subsequent messages in the SAME iteration (e.g. the
  // trailing `result` with subtype `error_during_execution`) are also
  // suppressed — the auth-required flow owns the UI once we've intercepted.
  // Not a module-level flag because parallel sessions (e.g. switch-brand
  // mid-auth-failure) must not share this state.
  let _authFailureIntercepted = false;

  emitSessionPhase('awaiting-response', 'Sending to Claude…');
  // REGRESSION GUARD (2026-05-04, stuck-chat-no-result-event incident):
  // Track whether the SDK iterator ever emitted a `result` message during
  // this turn. If the iterator naturally ends (no error thrown) WITHOUT a
  // `result` — Anthropic API closed the stream mid-turn, network blip
  // truncated the connection, MCP tool hung past the SDK's internal
  // timeout but didn't bubble — the renderer never sees a turn-end
  // signal and stays frozen forever (input disabled, status pill stuck,
  // streaming cursor blinking). The synthetic-result emit below
  // guarantees the renderer always gets a terminal event for every turn
  // it received an `init` for. See the catch + finally blocks for the
  // error / interrupt paths; this flag covers ONLY the silent-truncation
  // path that those don't catch.
  let _sawTerminalResult = false;
  try {
    for await (const msg of activeQuery) {
      if (msg && msg.type === 'result') _sawTerminalResult = true;
      // Per-brand session-id capture. The SDK emits one init message per
      // session; on a fresh session it's a brand-new UUID, on resume it
      // echoes the resumed ID. Either way, pin it to the current brand so
      // the next startSession(brand) can resume here.
      if (activeBrand && msg && msg.type === 'system' && msg.subtype === 'init' && typeof msg.session_id === 'string') {
        threads.setSessionId(appRoot, activeBrand, msg.session_id);
      }
      // Capture the final assistant text for the per-brand bubble log so the
      // renderer can rehydrate the chat on brand switch. We use the 'result'
      // message (subtype: 'success') which carries the completed response
      // string — streaming 'assistant' frames come through in partials and
      // would require reconstruction. Internal/silent turns are skipped.
      if (
        activeBrand
        && msg && msg.type === 'result' && msg.subtype === 'success'
        && typeof msg.result === 'string' && msg.result.length > 0
        && !_suppressNextResponse
      ) {
        // Strip the leading <voice>speak|silent</voice> tag — UI metadata
        // only, not part of the message content.
        const stripped = msg.result.replace(/^\s*<voice>(?:speak|silent)<\/voice>\s*/i, '');
        if (stripped.length > 0) {
          threads.appendBubble(appRoot, activeBrand, 'claude', stripped);
        }
      }

      // LATENCY TELEMETRY (2026-04-23) — verify the three latency knobs
      // (model pin, excludeDynamicSections cache, autoCompactWindow) are
      // actually delivering. Without this log, a regression that breaks
      // the cached prefix (e.g. a future SDK upgrade that re-introduces
      // dynamic sections) is invisible until TTFT doubles in customer
      // reports. The fields we care about per turn:
      //   - cache_read_input_tokens   → should dominate after warm-up;
      //                                  near-zero on first turn and every
      //                                  turn after that is a red flag
      //                                  that the cache prefix is being
      //                                  fragmented somewhere upstream.
      //   - cache_creation_input_tokens → one-time cost per cached block
      //                                   (re-paid on server-side cache
      //                                   expiry, 5min idle); steady-state
      //                                   non-zero means we're NOT hitting
      //                                   cache on subsequent turns.
      //   - input_tokens              → the delta that changes turn-to-turn
      //                                  (the new user message + any new
      //                                  tool results). Keep an eye on
      //                                  this across a long session — if
      //                                  it grows unbounded, auto-compact
      //                                  isn't firing when it should.
      //   - duration_ms / duration_api_ms → wall-clock vs. API-only time.
      //                                     Gap between them is client-side
      //                                     (MCP tool execution, local
      //                                     processing).
      // The log line is one-per-turn, structured for grep/jq in both
      // Electron main-process stdout and the ws-server broadcast so the
      // pwa/dev-tools tab can surface cache health live.
      if (msg && msg.type === 'result' && msg.subtype === 'success' && msg.usage) {
        const u = msg.usage;
        const inTok = u.input_tokens || 0;
        const outTok = u.output_tokens || 0;
        const cacheRead = u.cache_read_input_tokens || 0;
        const cacheCreate = u.cache_creation_input_tokens || 0;
        const totalIn = inTok + cacheRead + cacheCreate;
        // Cache hit rate — what % of input tokens this turn came from the
        // prompt cache (free + fast) vs. were freshly tokenized. A healthy
        // warm conversation should be >90%; <50% consistently means the
        // cache prefix is fragmented.
        const hitRate = totalIn > 0 ? ((cacheRead / totalIn) * 100).toFixed(1) : '0.0';
        const cost = typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd.toFixed(4) : 'n/a';
        const durMs = msg.duration_ms || 0;
        const apiMs = msg.duration_api_ms || 0;
        console.log(
          `[sdk-usage] turn=${msg.num_turns || '?'} in=${inTok} out=${outTok} `
          + `cache_read=${cacheRead} cache_create=${cacheCreate} `
          + `hit_rate=${hitRate}% cost=$${cost} dur=${durMs}ms api=${apiMs}ms`
        );
      }

      // REGRESSION GUARD (2026-04-24, auth-error-graceful):
      // Swallow SDK auth-error messages BEFORE the sdk-message fan-out.
      // The synthetic `{type:'assistant', isApiErrorMessage:true, error:
      // 'authentication_failed'}` message carries the raw 401 JSON in
      // its content — forwarding it lets the renderer's text pipeline
      // render the payload verbatim in a chat bubble. Once we intercept:
      //   1. Set `_authFailureIntercepted` so any subsequent messages
      //      in this iteration (the `result` with subtype
      //      `error_during_execution`) are also swallowed — we don't
      //      want a "session ended with error" bubble either; the
      //      auth-required flow owns the UI from here.
      //   2. Freeze the pending queue so the triggering user message
      //      replays automatically after sign-in succeeds.
      //   3. Fire `requireAuth()` exactly once — duplicates are
      //      de-duped renderer-side by `_authLoginInFlight`, but we
      //      guard here too.
      // See isSdkAuthErrorMessage() for the classification contract.
      if (!_authFailureIntercepted && isSdkAuthErrorMessage(msg)) {
        console.warn('[auth] SDK auth-error message intercepted — routing through requireAuth');
        _authFailureIntercepted = true;
        _queueFrozenForAuth = true;
        requireAuth('session error: authentication failed');
        continue;
      }
      if (_authFailureIntercepted) {
        // Drain remaining messages (typically the trailing `result`)
        // silently — the auth-required flow is now driving the UI.
        continue;
      }

      if (win && !win.isDestroyed()) {
        // §4.1 — kill the structuredClone storm. The old code deep-cloned
        // every stream event (including tool-result trees that can be
        // 100s of KB) purely so we could stamp `_internal` without
        // mutating the SDK's own object. On a busy renderer (100+
        // stream events/s) this added measurable latency to tool
        // execution.
        //
        // Renderer only checks `msg._internal` as a truthy flag
        // (`if (msg._internal) return;` — see renderer.js:1271), so:
        //   - hot path (suppression OFF): send msg directly. Absence of
        //     `_internal` is equivalent to `_internal: false`. Zero
        //     allocation. Electron IPC + ws-server JSON.stringify each
        //     do their own serialization downstream — we don't need a
        //     pre-clone.
        //   - cold path (suppression ON): shallow-spread once to stamp
        //     `_internal: true` without polluting the SDK's object.
        //     O(top-level keys) instead of deep O(tree).
        // `_suppressNextResponse` clears on the terminating `result`
        // message — that's where the mutation happens, so clear AFTER
        // the send is kicked off.
        let outbound = msg;
        if (_suppressNextResponse) {
          outbound = { ...msg, _internal: true };
          if (msg.type === 'result') {
            _suppressNextResponse = false;
            // Disarm the 120s safety timer too: left armed, it would fire
            // inside a LATER silent send's window and un-suppress that turn
            // (the stale-timer overlap behind the 2026-04-24 leak).
            if (_suppressClearTimer) { clearTimeout(_suppressClearTimer); _suppressClearTimer = null; }
          }
        }
        win.webContents.send('sdk-message', outbound);
        wsServer.broadcast('sdk-message', outbound);

        // (Removed 2026-06-30, cross-brand leak sweep) The revenue-tracker
        // `.merlin-stats.json` cache was keyed by action name only, with no
        // brand — Brand A's dashboard/insights JSON overwrote and served for
        // Brand B. Its only renderer consumer was already removed (the Revenue
        // overlay now reads the brand-scoped perfState.cache exclusively; see
        // renderer.js REGRESSION GUARD 2026-04-15 findings #3/#5), leaving a
        // write-only cross-brand data-at-rest artifact plus a get-stats-cache
        // handler + preload bridge that were re-consumption traps. All four are
        // deleted. Do NOT reintroduce an action-keyed stats cache — if a
        // cross-action cache is ever needed, key it by brand AND period.

        // Spellbook: detect task-related MCP tool calls and task lifecycle events
        if (msg.type === 'tool_use' && msg.tool_name && msg.tool_name.includes('scheduled-tasks')) {
          win.webContents.send('spell-activity', { tool: msg.tool_name, input: msg.input });
        }
        if (msg.type === 'system' && msg.subtype === 'task_notification') {
          const taskId = msg.task_id || '';
          const status = msg.status || '';
          const summary = msg.summary || '';
          const timestamp = Date.now();

          // Persist status to config immediately
          // Update spell metadata in the correct store (global or brand-specific)
          //
          // REGRESSION GUARD (2026-04-24, spellbook-audit-fixes):
          // Read the previous consecutiveFailures count and increment it on
          // failure. The prior code hard-coded `1` on any failure, which
          // made the `>= 2` threshold in renderer.js buildSpellRow (the red
          // dot-error state + the Retry button) unreachable no matter how
          // many times a spell failed. Users got a permanent yellow warning
          // with no remediation UI.
          const prevMeta = spellConfig.readSpellConfig(readConfig(), taskId, appRoot);
          updateSpellConfig(taskId, {
            lastRun: timestamp,
            lastStatus: status,
            lastSummary: summary.slice(0, 200),
            consecutiveFailures: spellConfig.computeNextFailureCount(prevMeta, status),
          });

          // System notification for failures (shows in Windows/macOS notification center)
          if (status === 'failed' || status === 'error') {
            const { Notification: ElectronNotification } = require('electron');
            if (ElectronNotification.isSupported()) {
              new ElectronNotification({
                title: '✦ Merlin Spell Failed',
                body: `${taskId.replace('merlin-', '')} — ${summary || 'check the app for details'}`,
              }).show();
            }
          }

          // Log spell run to activity.jsonl for the activity feed
          try {
            // Extract brand from spell ID (e.g., "merlin-acmelabs-daily-ads" → "acmelabs")
            const spellBrand = extractBrandFromSpellId(taskId);
            const activeBrand = spellBrand || (() => {
              try {
                return JSON.parse(fs.readFileSync(path.join(appRoot, '.merlin-state.json'), 'utf8')).activeBrand || '';
              } catch { return ''; }
            })();
            if (activeBrand) {
              const logPath = path.join(appRoot, 'assets', 'brands', activeBrand, 'activity.jsonl');
              const entry = JSON.stringify({
                ts: new Date().toISOString(),
                type: (status === 'failed' || status === 'error') ? 'error' : 'report',
                action: `spell-${taskId.replace('merlin-', '')}`,
                detail: summary || (status === 'failed' ? 'Spell failed' : 'Spell completed'),
              }) + '\n';
              appendActivityLog(logPath, entry);
            }
          } catch (e) { console.error('[spell-log]', e.message); }

          win.webContents.send('spell-completed', { taskId, status, summary, timestamp });
          // Report spell completion to wisdom API for aggregate insights.
          // Routed through the Go engine so the ping carries X-Merlin-Sig
          // (unsigned posts 401 at the worker). See sendSignedPing.
          try {
            sendSignedPing({
              id: getMachineId(), v: getCurrentVersion(), p: process.platform,
              e: `spell-${status}`, vt: readConfig().vertical || '',
              t: getSubscriptionState().subscribed ? 'pro' : 'trial',
              spell: taskId.replace(/^merlin-/, ''),
            });
          } catch (e) { console.error('[spell-ping]', e.message); }
        }
      }
    }
    // REGRESSION GUARD (2026-05-04, stuck-chat-no-result-event):
    // For-await loop ended NATURALLY (no throw) but the SDK never emitted
    // a `result` message — Anthropic API closed the stream mid-turn,
    // upstream tool call returned partial-then-EOF, etc. Without a
    // synthetic terminal here, the renderer's onSdkMessage('result')
    // handler never fires, isStreaming stays true, the input stays
    // disabled, and the chat is frozen with a blinking cursor on a
    // half-rendered response. Customer-visible failure mode reported
    // 2026-05-04 ("we good or are you stuck?" — yes, stuck). Fix:
    // synthesize a terminal `result` with subtype='truncated' so the
    // renderer cleans up its UI AND surfaces a recoverable error to
    // the user. Idempotent — only fires when no real result arrived.
    if (!_sawTerminalResult && win && !win.isDestroyed()) {
      const synthetic = {
        type: 'result',
        subtype: 'truncated',
        is_error: true,
        result: 'The model stopped responding mid-turn — try sending your message again.',
        session_id: '',
        _synthetic: true,
      };
      try { win.webContents.send('sdk-message', synthetic); } catch {}
      try { wsServer.broadcast('sdk-message', synthetic); } catch {}
      appendErrorLog(`${new Date().toISOString()} SDK: stream ended without result — synthesized truncated terminal\n`);
    }
  } catch (err) {
    const errMsg = err.message || String(err);
    console.error('[SDK session error]', errMsg);
    // Write to error log for production debugging (no DevTools in packaged builds)
    appendErrorLog(`${new Date().toISOString()} SDK: ${errMsg}\n${err.stack || ''}\n`);

    // REGRESSION GUARD (2026-04-24, stale-resume-graceful):
    // Failed-resume fallback. If we asked the SDK to resume a session UUID
    // that no longer exists on disk (user cleared ~/.claude/projects, moved
    // machines, SDK format change, etc.), don't leave the brand stuck. Clear
    // the stale sessionId and restart — next send-message creates a fresh
    // session and writes its UUID back via the init capture.
    //
    // Incident 2026-04-24: a paying user on v1.18.1 hit
    //   "Claude Code returned an error result: No conversation found with
    //    session ID: 2f5a1d1a-90e6-48d6-bd3d-2decc60178bf"
    // followed by "Merlin tried 3 times but couldn't connect" and a generic
    // "Retry Connection" button that did nothing — because each retry
    // re-read the same stale sessionId from disk and hit the same error.
    // The OLD regex required the literal word "session" in phrases like
    // "session not found", but the SDK emits "No conversation found with
    // session ID: <uuid>" — uses "conversation", not "session", as the
    // head noun. That one-word mismatch silently defeated the recovery.
    //
    // Authoritative SDK wordings (grep cli.js for "No conversation found"):
    //   1. "No conversation found with session ID: ${id}"     (resume path)
    //   2. "No conversation found to continue"                (--continue path)
    // Both now match. DO NOT narrow this regex back to only "session" —
    // the SDK owns the wording and has shipped both "conversation" and
    // "session" as head nouns for the same recovery-eligible failure.
    //
    // Narrow match still: we only treat this as recoverable when
    // `resumeSessionId` is set. If we never asked for a resume, this regex
    // firing on a different code path would be a mis-classification.
    const isResumeFailure = resumeSessionId
      && /session\s+(not\s+found|does\s+not\s+exist|missing)|no\s+such\s+session|no\s+conversation\s+found|resume\s+target|cannot\s+resume|invalid\s+session|cannot\s+find\s+(session|conversation)|conversation\s+(not\s+found|does\s+not\s+exist|missing)/i.test(errMsg);
    if (isResumeFailure && activeBrand) {
      console.warn(`[threads] resume failed for brand "${activeBrand}" (session ${resumeSessionId.slice(0, 8)}…); clearing and retrying fresh`);
      try { threads.clearThread(appRoot, activeBrand); } catch {}
      // Mark the pending queue as preserved so the upcoming fresh session
      // drains whatever the user asked for.
      setTimeout(() => { startSession(activeBrand).catch(() => {}); }, 50);
      return; // skip the sdk-error broadcast — recovery is silent
    }

    if (win && !win.isDestroyed()) {
      // Auth-related failures route through the unified requireAuth() entry
      // point, which auto-triggers login and replays the pending message on
      // success. Non-auth errors go through the generic sdk-error channel.
      //
      // REGRESSION GUARD (2026-04-24, auth-error-graceful):
      // If the stream-side interceptor already fired requireAuth for this
      // session (SDK emitted the synthetic auth-error message before
      // throwing), skip the duplicate here — the renderer de-dupes but we
      // avoid the extra log line + event and keep the contract clean.
      // If the thrown error itself IS an auth failure (caught before the
      // synthetic message made it through), honor it. We also widen the
      // match to cover the auth-fingerprint strings surfaced by the SDK.
      const isAuth = _authFailureIntercepted
        || isClaudeAuthError(errMsg)
        || authErrorFingerprint(errMsg)
        || /not logged in|please run \/login|login required|no credentials|account information/i.test(errMsg);
      if (isAuth) {
        _queueFrozenForAuth = true; // preserve the queue across auth recovery
        if (!_authFailureIntercepted) {
          requireAuth('session error: ' + errMsg.slice(0, 120));
        }
      } else {
        win.webContents.send('sdk-error', errMsg);
        wsServer.broadcast('sdk-error', errMsg);
      }
    }
  } finally {
    // Always reset so session can be restarted after error or completion
    activeQuery = null;
    // Resolve pending generator promise so it exits cleanly (null = stop signal)
    settleNextMessage(null);
    // Only clear the queue when we're NOT in an auth-recovery window. If auth
    // failed and we're waiting for login, keep the triggering message so it
    // replays automatically when the next session starts. Covered by Codex
    // P1 #5 (dropped prompt).
    if (!_queueFrozenForAuth) {
      pendingMessageQueue = []; // Clear stale messages from failed session
      // Sync the renderer badge with the cleared queue.
      if (win && !win.isDestroyed()) {
        try { win.webContents.send('message-queue-drained', { depth: 0 }); } catch {}
      }
    }
    // Clear any orphaned approval cards
    for (const [id, entry] of pendingApprovals) {
      clearTimeout(entry.timer);
    }
    pendingApprovals.clear();
  }
}

// ── IPC Handlers ────────────────────────────────────────────

ipcMain.handle('get-version', () => {
  const manifest = readVersionManifest();
  return {
    version: getCurrentVersion(),
    whatsNew: manifest?.whatsNew || [],
  };
});

ipcMain.handle('check-setup', async (_, force) => {
  return probeClaudeSetup(!!force);
});

ipcMain.handle('install-claude', async () => {
  const desktop = await getClaudeDesktopStatus();

  if (desktop.running) {
    return { success: true, action: 'already-running' };
  }

  if (desktop.path) {
    const launchError = await shell.openPath(desktop.path);
    if (!launchError) {
      return { success: true, action: 'opened-desktop' };
    }
    return {
      success: false,
      reason: 'Claude Desktop is installed, but Merlin could not open it automatically. Please open Claude Desktop and sign in.',
    };
  }

  openExternalSafe('https://claude.ai/download');
  return {
    success: false,
    fallback: 'manual',
    reason: 'Claude Desktop is required. We opened the download page for you.',
  };
});

ipcMain.handle('start-session', () => {
  if (app.isPackaged) validateNodeWrapper(); // C5: ensure wrapper points to current binary
  startSession();
  return { success: true };
});

// REGRESSION GUARD (2026-04-24, stale-resume-graceful):
// Force a completely fresh SDK session: clear the persisted resume UUID
// for the active brand, then start. Used by the renderer's stale-resume
// fail-fast branch in onSdkError — belt-and-suspenders for the catch-block
// `isResumeFailure` auto-recovery in the startSession async body. If that
// recovery misses for any reason (race, future SDK wording change, thread
// store write failure), the renderer can still punch through to a clean
// boot without retrying the same stale sessionId. DO NOT call startSession()
// directly on stale-resume — it would re-read the same UUID from threads
// storage and hit the exact same error, which is the v1.18.1 incident
// shape.
ipcMain.handle('start-fresh-session', () => {
  if (app.isPackaged) validateNodeWrapper();
  let cleared = false;
  try {
    const activeBrand = readState().activeBrand || '';
    if (activeBrand) {
      threads.clearThread(appRoot, activeBrand);
      cleared = true;
      console.warn(`[stale-resume] cleared thread for brand "${activeBrand}" — starting fresh session`);
    }
  } catch (e) {
    console.error('[stale-resume] clearThread failed:', e && e.message);
  }
  startSession();
  return { success: true, cleared };
});

// Trigger the bundled Claude Agent SDK's `auth login` subprocess. The CLI:
//   1. Starts its own localhost HTTP listener on a random high port
//   2. Builds an OAuth URL with code_challenge + state + port params
//   3. Opens the URL in the user's default browser via its built-in opener
//      (`open URL` on Mac, `rundll32 url,OpenURL` on Windows, `xdg-open URL`
//      on Linux — see the SDK's `p3()` function in cli.js)
//   4. User signs in at claude.ai/oauth/authorize
//   5. Claude redirects to http://localhost:<port>/callback?code=...
//   6. The CLI's listener catches the callback, exchanges the code for a
//      token, writes it to ~/.claude/.credentials.json, exits with code 0
//
// What we do in Merlin's main process:
//   - Spawn the CLI with piped stdio so we can watch its output
//   - Leave BROWSER unset so the CLI's native opener runs (earlier versions
//     set BROWSER=none, which BROKE the happy path — the CLI tried to run a
//     command literally named "none" to open URLs, failed silently, and fell
//     back to the paste-code page at platform.claude.com that required the
//     user to manually copy+paste a code that our UI wasn't prompting for)
//   - Watch ~/.claude for a credentials file appearing (belt-and-suspenders
//     success detection that catches cases where the CLI writes the file but
//     doesn't exit cleanly)
//   - Keep a paste-dialog as a genuine fallback for when the CLI's localhost
//     listener fails (e.g. a firewall blocks it). Only shown if the CLI
//     explicitly asks for paste input via stdout.
//   - Extensive logging so next time something breaks we can actually see why
ipcMain.handle('trigger-claude-login', async () => {
  try {
    const { spawn } = require('child_process');
    const isWin = process.platform === 'win32';
    const bundledNode = getBundledNodePath();
    const nodeExe = bundledNode || path.join(os.homedir(), '.claude', 'bin', isWin ? 'node.cmd' : 'node');
    const sdkDir = app.isPackaged
      ? (process.platform === 'darwin'
        ? path.join(path.dirname(app.getPath('exe')), '..', 'Resources', 'app.asar.unpacked', 'node_modules', '@anthropic-ai', 'claude-agent-sdk')
        : path.join(path.dirname(app.getPath('exe')), 'resources', 'app.asar.unpacked', 'node_modules', '@anthropic-ai', 'claude-agent-sdk'))
      : path.join(__dirname, '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
    // REGRESSION GUARD (2026-08-03, sdk-cli-entry-moved): resolve the CLI the
    // same way the SDK itself does, instead of hardcoding cli.js.
    //
    // @anthropic-ai/claude-agent-sdk >= ~0.2.x ships NO cli.js. sdk.mjs resolves
    // `@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude[.exe]` from the
    // platform package. Hardcoding cli.js made spawn fail instantly, the child
    // died before opening a browser, and the renderer sat on "Opening Claude
    // sign-in" until the 5-minute timeout. It read as an auth/token problem and
    // is actually a missing file. Found 2026-08-03 when brand-add could not
    // sign in on a fully authenticated install.
    //
    // Order: platform binary (current), then cli.js (older SDKs), then fail
    // LOUDLY. Never hang: a missing CLI must surface immediately.
    const cliEntry = resolveClaudeCliEntry(sdkDir);

    console.log('[claude-login] starting — bundledNode:', !!bundledNode, 'sdkDir:', sdkDir);

    return new Promise((resolve) => {
      let resolved = false;
      const finish = (result) => {
        if (!resolved) {
          resolved = true;
          console.log('[claude-login] finish:', JSON.stringify(result));
          resolve(result);
        }
      };

      // Build the env for the CLI subprocess. Critical details:
      //   - BROWSER is NOT set to "none" (historical bug — it broke the
      //     CLI's browser opener). Left unset so the CLI falls through to
      //     the OS default (`open`, `rundll32`, `xdg-open`).
      //   - ELECTRON_RUN_AS_NODE is set only when we're using the wrapper
      //     script fallback, not the bundled real Node binary.
      const loginEnv = { ...process.env };
      delete loginEnv.BROWSER; // defensive: clear any inherited BROWSER=none
      if (!bundledNode) loginEnv.ELECTRON_RUN_AS_NODE = '1';

      const useBundled = !!bundledNode;
      if (!cliEntry) {
        return finish({
          success: false,
          error: 'Claude sign-in could not start because the Claude CLI is missing from this installation. Reinstall Merlin, or run /update, to restore it.',
        });
      }

      // A native binary is launched directly. Only the legacy cli.js path
      // needs a Node interpreter in front of it.
      const useNode = cliEntry.kind === 'js';
      const cmd = useNode ? nodeExe : cliEntry.path;
      const args = useNode ? [cliEntry.path, 'auth', 'login'] : ['auth', 'login'];
      console.log('[claude-login] cli kind:', cliEntry.kind, 'cmd:', cmd);

      const child = spawn(cmd, args, {
        env: loginEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: useNode && !useBundled, // wrapper script only
        windowsHide: true,
      });

      console.log('[claude-login] spawned child pid:', child.pid);

      // Belt-and-suspenders: watch ~/.claude for a credentials file appearing.
      // Catches cases where the CLI writes credentials but doesn't exit cleanly
      // (SIGPIPE on stdin close, slow teardown, etc.).
      let credWatcher = null;
      try {
        const claudeDir = path.join(os.homedir(), '.claude');
        fs.mkdirSync(claudeDir, { recursive: true });
        credWatcher = fs.watch(claudeDir, async (eventType, filename) => {
          if (filename && /credentials\.json$/i.test(filename)) {
            await new Promise(r => setTimeout(r, 500)); // let file finish writing
            try {
              const raw = fs.readFileSync(path.join(claudeDir, filename), 'utf8').trim();
              const tok = extractToken(raw);
              if (tok) {
                console.log('[claude-login] credential file detected via fs.watch');
                try { credWatcher.close(); } catch {}
                credWatcher = null;
                try { child.kill(); } catch {}
                finish({ success: true });
              }
            } catch (e) {
              console.log('[claude-login] fs.watch read error:', e.message);
            }
          }
        });
      } catch (e) {
        console.warn('[claude-login] fs.watch setup failed:', e.message);
      }

      // §3.3 — 5-minute UX timeout. Previous 3-minute cap was too tight for
      // corporate SSO chains that bounce through an IdP, a company portal,
      // a VPN reauth, and back — users on those paths would hit the timeout
      // during the 2FA step itself. 5 min is the empirical ceiling for the
      // longest real-world flow (IdP → MFA → consent → CLI paste) and
      // matches Claude's own web-signin timeout budget.
      const CLAUDE_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
      const uxTimeout = setTimeout(() => {
        console.error(`[claude-login] timed out after ${CLAUDE_LOGIN_TIMEOUT_MS / 1000}s`);
        try { credWatcher?.close(); } catch {}
        try { child.kill(); } catch {}
        if (win && !win.isDestroyed()) win.webContents.send('auth-code-dismiss');
        finish({ success: false, timedOut: true, error: 'Login timed out. Try again or use an API key.' });
      }, CLAUDE_LOGIN_TIMEOUT_MS);

      // Cap the captured CLI output. We only need the tail for error messages
      // and the paste-prompt regex; the subprocess can run for up to the UX
      // timeout (180s), so unbounded concatenation turns any chatty CLI into a
      // memory leak. 64KB tail is more than enough for either use.
      const OUTPUT_CAP = 64 * 1024;
      const appendCapped = (buf, chunk) => {
        const next = buf + chunk;
        return next.length > OUTPUT_CAP ? next.slice(next.length - OUTPUT_CAP) : next;
      };
      let stdout = '';
      let stderr = '';
      let pastePromptShown = false;

      // Detect whether the CLI wants manual paste input. The CLI uses Ink
      // (React-for-terminals) and renders its UI with ANSI escape codes
      // interleaved through the text. Strip the escape codes before matching
      // so the regex actually finds "paste code" when surrounded by color
      // sequences like "\x1b[36mPaste code here\x1b[0m".
      //
      // The CLI only prints these strings when its localhost callback flow
      // failed and it's falling back to manual entry — which is the ONLY
      // time we should show our paste dialog. The happy path (localhost
      // callback) never hits this.
      function maybeShowPasteDialog(combined) {
        if (pastePromptShown) return;
        // eslint-disable-next-line no-control-regex
        const clean = combined.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
        if (!/paste code|paste the code|paste this|authorization code/i.test(clean)) return;
        pastePromptShown = true;
        console.log('[claude-login] CLI is asking for manual paste — showing dialog');
        if (win && !win.isDestroyed()) win.webContents.send('auth-code-prompt');
      }

      child.stdout.on('data', (d) => {
        const chunk = d.toString();
        stdout = appendCapped(stdout, chunk);
        // Log a redacted preview — first 300 chars, no repeated noise. Tokens
        // themselves are NEVER printed to stdout by the CLI; the URL contains
        // only a public client_id and PKCE challenge, so logging the prefix
        // is safe for debugging without leaking secrets.
        const preview = chunk.replace(/\s+/g, ' ').trim().slice(0, 300);
        if (preview) console.log('[claude-login] stdout:', preview);
        maybeShowPasteDialog(stdout + stderr);
      });

      child.stderr.on('data', (d) => {
        const chunk = d.toString();
        stderr = appendCapped(stderr, chunk);
        const preview = chunk.replace(/\s+/g, ' ').trim().slice(0, 300);
        if (preview) console.log('[claude-login] stderr:', preview);
        maybeShowPasteDialog(stdout + stderr);
      });

      // Track the last stdin write result so the renderer can tell the user
      // whether their paste actually made it into the CLI subprocess. Returned
      // via the auth-code-submit invoke handler below.
      let lastPasteResult = null;
      const pasteHandler = (code) => {
        if (!code) {
          lastPasteResult = { ok: false, reason: 'empty' };
          return lastPasteResult;
        }
        if (!child.stdin || child.stdin.destroyed) {
          console.warn('[claude-login] paste received but child.stdin is destroyed — CLI already exited');
          lastPasteResult = { ok: false, reason: 'child-stdin-destroyed' };
          return lastPasteResult;
        }
        try {
          const wrote = child.stdin.write(code + '\n', 'utf8');
          console.log('[claude-login] wrote', code.length, 'chars to child.stdin, buffered=' + !wrote);
          lastPasteResult = { ok: true };
          return lastPasteResult;
        } catch (e) {
          console.error('[claude-login] child.stdin.write failed:', e.message);
          lastPasteResult = { ok: false, reason: e.message };
          return lastPasteResult;
        }
      };
      // Legacy fire-and-forget path (kept for compatibility with older renderers)
      const legacyPasteHandler = (_, code) => { pasteHandler(code); };
      ipcMain.on('auth-code-submit', legacyPasteHandler);
      // New invoke-based path (renderer gets success/failure back)
      const invokePasteHandler = async (_, code) => pasteHandler(code);
      try { ipcMain.removeHandler('auth-code-submit-invoke'); } catch {}
      ipcMain.handle('auth-code-submit-invoke', invokePasteHandler);

      // Cancel handler. When the user hits Cancel/Escape on the paste dialog,
      // we must actually KILL the subprocess — not just hide the UI. Leaving
      // the CLI running strands a zombie that holds credentials state and
      // makes the next retry attempt collide with the old process. Covered
      // by Codex P2 #7 (cancel hides dialog but doesn't cancel subprocess).
      const cancelHandler = () => {
        console.log('[claude-login] cancel requested — killing child');
        clearTimeout(uxTimeout);
        try { credWatcher?.close(); } catch {}
        try { child.kill('SIGTERM'); } catch (e) {
          console.warn('[claude-login] child.kill threw:', e.message);
        }
        if (win && !win.isDestroyed()) win.webContents.send('auth-code-dismiss');
        finish({ success: false, cancelled: true, error: 'Login cancelled' });
      };
      try { ipcMain.removeHandler('cancel-claude-login'); } catch {}
      ipcMain.handle('cancel-claude-login', async () => {
        cancelHandler();
        return { ok: true };
      });

      // verifyLoginResult is the SINGLE source of truth for "did login succeed".
      // It calls readCredentials() (which checks file, env, Keychain, Windows
      // Credential Manager paths) with a short retry loop to absorb the race
      // between the CLI writing its credential file and us reading it. Only
      // returns success if a non-empty token is actually present. Covered by
      // Codex P1 #4 (success not verified) and P2 #6 (Windows cred detection).
      //
      // Why a retry loop: on fast machines the CLI can exit, we read the file
      // 10ms later, and the fsync hasn't landed yet — especially on Windows
      // where antivirus can hold a write lock briefly. 5 attempts × 200ms is
      // 1s total worst case and eliminates the flakiness we'd otherwise see.
      async function verifyLoginResult() {
        for (let attempt = 0; attempt < 5; attempt++) {
          const token = await readCredentials();
          if (token) {
            console.log('[claude-login] verifyLoginResult OK after attempt', attempt + 1);
            return true;
          }
          if (attempt < 4) {
            await new Promise(r => setTimeout(r, 200));
          }
        }
        console.warn('[claude-login] verifyLoginResult failed after 5 attempts — no usable token');
        return false;
      }

      child.on('close', async (code) => {
        clearTimeout(uxTimeout);
        try { credWatcher?.close(); } catch {}
        if (win && !win.isDestroyed()) win.webContents.send('auth-code-dismiss');
        ipcMain.removeListener('auth-code-submit', legacyPasteHandler);
        try { ipcMain.removeHandler('auth-code-submit-invoke'); } catch {}
        try { ipcMain.removeHandler('cancel-claude-login'); } catch {}
        if (resolved) return;
        console.log('[claude-login] child exited code=' + code + ' stdout-len=' + stdout.length + ' stderr-len=' + stderr.length);

        // Verify the actual outcome regardless of exit code. The CLI can exit
        // 0 without writing credentials (crashed during token exchange), and
        // it can exit non-zero with credentials written (SIGKILL after fs.watch
        // already saw the file). The only thing that matters is whether a
        // usable token now exists.
        const haveToken = await verifyLoginResult();
        if (haveToken) {
          console.log('[claude-login] login verified — token readable');
          finish({ success: true });
          return;
        }

        // No token. Build a plain-English error — REGRESSION GUARD (2026-06-30,
        // Rule 6 sweep): NEVER embed raw CLI stderr in the user-facing string.
        // The renderer routes this through friendlyErrorPlain, but that helper
        // passes short (<150-char) unclassified strings through verbatim, so a
        // short stderr preview would still leak to the chat bubble. Keep the raw
        // stderr in the console log for diagnostics only.
        const stderrPreview = stderr.replace(/\s+/g, ' ').trim().slice(0, 200);
        console.error('[claude-login] verification failed: exit', code, stderrPreview);
        const reason = code === 0
          ? 'Claude Code signed in but no credential file was produced. Check your network and try again.'
          : 'Sign-in did not complete. Please try again.';
        finish({ success: false, error: reason });
      });

      child.on('error', (e) => {
        clearTimeout(uxTimeout);
        ipcMain.removeListener('auth-code-submit', legacyPasteHandler);
        try { ipcMain.removeHandler('auth-code-submit-invoke'); } catch {}
        try { ipcMain.removeHandler('cancel-claude-login'); } catch {}
        if (win && !win.isDestroyed()) win.webContents.send('auth-code-dismiss');
        console.error('[claude-login] spawn error:', e.message);
        // Rule 6: friendly message to the user; raw spawn error stays in the log.
        finish({ success: false, error: 'Sign-in could not start. Please try again.' });
      });

      // Small diagnostic: after 5 seconds, log whether we've seen the CLI
      // print anything. If not, the spawn or the bundled node is probably
      // broken. This shows up in logs before the 180s timeout fires.
      setTimeout(() => {
        if (resolved) return;
        if (!stdout && !stderr) {
          console.warn('[claude-login] 5s elapsed with no CLI output — check bundled Node + SDK path');
        } else {
          console.log('[claude-login] 5s check: stdout-len=' + stdout.length + ' stderr-len=' + stderr.length);
        }
      }, 5000);
    });
  } catch (e) {
    console.error('[trigger-claude-login]', e.message);
    return { success: false, error: e.message };
  }
});

// API key fallback — user opts in explicitly
ipcMain.handle('set-api-key', (_, apiKey) => {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.startsWith('sk-ant-')) {
    return { success: false, error: 'Invalid API key. It should start with sk-ant-' };
  }
  // Store in secure storage, not config (never in plaintext)
  writeSecureFile(path.join(appRoot, '.merlin-api-key'), apiKey);
  return { success: true };
});

ipcMain.handle('has-api-key', () => {
  const keyFile = path.join(appRoot, '.merlin-api-key');
  try {
    const key = readSecureFile(keyFile);
    return { hasKey: !!(key && key.startsWith('sk-ant-')) };
  } catch { return { hasKey: false }; }
});

// Morning briefing — reads cached briefing generated by scheduled spells
ipcMain.handle('get-briefing', (_, brandName) => {
  const suffix = brandName ? `-${brandName}` : '';
  const briefingFile = path.join(appRoot, `.merlin-briefing${suffix}.json`);
  try {
    if (!fs.existsSync(briefingFile)) return null;
    const data = JSON.parse(fs.readFileSync(briefingFile, 'utf8'));
    const briefingDate = new Date(data.date);
    const now = new Date();
    const ageHours = (now - briefingDate) / (1000 * 60 * 60);
    if (ageHours > 36) return null;
    const state = readState();
    const dismissKey = `lastBriefingDismissed${suffix}`;
    if (state[dismissKey] === now.toISOString().slice(0, 10)) return null;
    return data;
  } catch { return null; }
});

ipcMain.handle('dismiss-briefing', (_, brandName) => {
  const suffix = brandName ? `-${brandName}` : '';
  writeState({ [`lastBriefingDismissed${suffix}`]: new Date().toISOString().slice(0, 10) });
  return { success: true };
});

ipcMain.handle('stop-generation', () => {
  // Signal the message generator to stop, ending the current turn. settleNextMessage
  // nulls the resolver as it fires so a message sent during the (possibly long)
  // stream-close window falls to the queue branch instead of hitting a stale
  // resolver no-op and vanishing (post-Escape silent-drop, message-integrity sweep).
  settleNextMessage(null);
  return { success: true };
});

// Per-brand thread swap. Aborts any in-flight SDK turn, persists the new
// active brand, and starts a fresh session resumed from the target brand's
// abort-active-query — user-initiated cancel of the current SDK turn.
// Wired to the chat-status row's Cancel button (renderer.js), which fades
// in once a single tool-use status has persisted past the watchdog
// threshold. Re-uses the same activeQuery.interrupt() machinery as the
// switch-brand handler — interrupt() unwinds the for-await loop so the
// generator's finally block resets activeQuery = null. We clear the
// pending message queue too so a stuck WebFetch doesn't get followed by
// queued user messages from before the abort.
//
// REGRESSION GUARD (2026-04-29, trypog.co WebFetch 5-minute hang):
// Live incident — agent invoked built-in WebFetch on the user's brand
// URL instead of the hardened mcp__merlin__brand_scrape tool, hit a slow
// CDN, and the chat sat spinning for 5+ minutes with no abort
// affordance. Two fixes landed together:
// (a) routing rule in commands/merlin.md hard-pushes brand-URL intents
// to brand_scrape (which has 5/15/90s timeouts per CLAUDE.md Rule 13),
// (b) THIS handler gives the user an escape hatch when any tool hangs.
ipcMain.handle('abort-active-query', async () => {
  if (!activeQuery) return { success: false, error: 'no active query' };
  try {
    if (typeof activeQuery.interrupt === 'function') {
      await activeQuery.interrupt();
    }
  } catch (e) { console.warn('[abort] interrupt failed:', e.message); }
  // Drain queued messages — if the user typed follow-ups while the prior
  // turn was hung, they were destined for the now-aborted state and
  // should be re-evaluated against the next session, not silently
  // delivered into the next turn's startSession.
  settleNextMessage(null);
  pendingMessageQueue = [];
  // Clear pending tool approvals so the user isn't asked to approve a
  // tool from the aborted turn.
  for (const [id, entry] of pendingApprovals) {
    try { clearTimeout(entry.timer); entry.fn(false); } catch {}
  }
  pendingApprovals.clear();
  if (win && !win.isDestroyed()) {
    win.webContents.send('query-aborted');
    // Hard-clear the queue badge — abort drained the queue (line above).
    try { win.webContents.send('message-queue-drained', { depth: 0 }); } catch {}
  }
  return { success: true };
});

// SDK session UUID (if it exists). Returns the target brand's bubble log
// so the renderer can rehydrate the chat synchronously before the session
// fully reboots.
//
// Why this is explicit-only: conversation isolation is the whole point —
// we never infer a switch from message content (e.g. user mentioning
// another brand). Only the brand-select dropdown (or the equivalent
// programmatic IPC from a UI chip) fires this handler.
ipcMain.handle('switch-brand', async (_, targetBrand) => {
  if (typeof targetBrand !== 'string' || targetBrand === '' || targetBrand === '__add__') {
    return { success: false, error: 'invalid brand' };
  }
  // Basic charset guard — brand is a directory name under assets/brands/.
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(targetBrand)) {
    return { success: false, error: 'invalid brand format' };
  }
  // Confirm the brand folder actually exists before we queue. Switching to
  // a ghost brand would leave the UI pointing at nothing, and a fast fail
  // here beats a queued one.
  try {
    const brandDir = path.join(appRoot, 'assets', 'brands', targetBrand);
    if (!fs.statSync(brandDir).isDirectory()) {
      return { success: false, error: 'brand not found' };
    }
  } catch {
    return { success: false, error: 'brand not found' };
  }
  // Serialize concurrent switches with last-click-wins semantics. Rapid
  // dropdown toggles must not spawn two parallel startSession() calls (the
  // activeQuery singleton would race), but the old boolean guard REJECTED
  // the second click with "try again", which trained users to click every
  // brand twice. Now a click that lands mid-switch queues behind it, and a
  // click that is still queued when a newer one arrives resolves
  // { superseded: true } so only the newest target actually switches.
  return _brandSwitchCoalescer.run(targetBrand, doSwitchBrand);
});

// The switch body. Runs strictly serialized (one at a time) under
// _brandSwitchCoalescer; _switchInProgress signals the in-flight state to
// startSessionForQueuedMessage's guard.
async function doSwitchBrand(targetBrand) {
  _switchInProgress = true;
  try {
    // 0) Wait for any in-flight startSession() init to finish first. Without
    //    this, a second rapid switch lands while the prior startSession is
    //    still in its subscription/SDK-import await chain — activeQuery is
    //    still null, the abort below no-ops, we fire our own startSession,
    //    and both init chains race on the activeQuery singleton. That race
    //    is exactly the "chat switch breaks after one switch" symptom: the
    //    UI dropdown shows brand B but the live SDK session is running as A
    //    (or vice versa), and user messages land in the wrong conversation.
    await _sessionInitBarrier.whenReady();

    const prevState = readState();
    const prevBrand = prevState.activeBrand || '';
    if (prevBrand === targetBrand && activeQuery) {
      // No-op — already on this brand and session is healthy. Still return
      // the thread so renderer can confirm state.
      const thread = threads.getThread(appRoot, targetBrand);
      return { success: true, brand: targetBrand, bubbles: thread.bubbles, sessionId: thread.sessionId };
    }

    // 1) Abort any in-flight SDK turn. The for-await loop unwinds and the
    //    finally block resets activeQuery = null. We also clear the pending
    //    queue so messages destined for the old brand don't bleed into the
    //    new session. interrupt() is a belt-and-suspenders — resolveNextMessage
    //    only stops the generator AFTER it reaches its await, so a turn stuck
    //    in tool-use would otherwise keep running until it completed naturally.
    if (activeQuery && typeof activeQuery.interrupt === 'function') {
      // Bounded: a turn wedged inside a hung tool call must not hold the
      // switch hostage (the unwind wait below still confirms the loop
      // actually cleared before we proceed).
      try {
        await Promise.race([
          activeQuery.interrupt(),
          new Promise((r) => setTimeout(r, SWITCH_INTERRUPT_TIMEOUT_MS)),
        ]);
      } catch {}
    }
    settleNextMessage(null);
    pendingMessageQueue = [];
    // Hard-clear the queue badge — switch-brand drained the queue.
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('message-queue-drained', { depth: 0 }); } catch {}
    }
    // Clear any orphaned approvals from the old session — the user will be
    // asked again if the new brand's session needs them.
    for (const [id, entry] of pendingApprovals) {
      try { clearTimeout(entry.timer); entry.fn(false); } catch {}
    }
    pendingApprovals.clear();

    // 2) Wait briefly for the SDK loop to unwind so the next startSession()
    //    doesn't trip the `if (activeQuery)` guard. If it still hasn't
    //    cleared after the grace period, we bail and let the next send-message
    //    retry — better than leaving the UI half-swapped.
    const deadline = Date.now() + SWITCH_UNWIND_TIMEOUT_MS;
    while (activeQuery && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
    }
    if (activeQuery) {
      // Genuinely wedged after extended patience. The renderer's failure
      // branch repaints the previous brand and toasts; no self-retry punt.
      return { success: false, error: 'the previous task would not stop, so the switch was canceled' };
    }

    // 3) Persist the new active brand.
    writeState({ activeBrand: targetBrand });
    threads.touch(appRoot, targetBrand);

    // 4) Read the target brand's bubble log BEFORE restarting — renderer uses
    //    this to rehydrate the chat immediately.
    const thread = threads.getThread(appRoot, targetBrand);

    // 5) Start a new session, resumed from the target brand's sessionId (if any).
    //    Do NOT await — session boot includes a subscription check + SDK import
    //    that can take a second. The renderer already has `bubbles` and will
    //    paint instantly; the SDK comes online in the background.
    startSession(targetBrand).catch((e) => {
      console.error('[switch-brand] startSession failed:', e && e.message);
      if (win && !win.isDestroyed()) {
        win.webContents.send('sdk-error', `Failed to start session for brand "${targetBrand}": ${e && e.message || 'unknown error'}`);
      }
    });

    if (win && !win.isDestroyed()) {
      win.webContents.send('brand-switched', { brand: targetBrand, previousBrand: prevBrand });
    }

    return {
      success: true,
      brand: targetBrand,
      previousBrand: prevBrand,
      bubbles: thread.bubbles,
      sessionId: thread.sessionId,
    };
  } finally {
    _switchInProgress = false;
  }
}

// Read-only fetch of a brand's bubble log. Renderer uses this on startup
// (and optionally on re-render) to paint the chat from persisted history.
ipcMain.handle('get-brand-thread', (_, brand) => {
  if (typeof brand !== 'string' || !brand) return { bubbles: [], sessionId: null };
  // Same charset guard as switch-brand — brand is only a JSON key here (no
  // filesystem path built from it) so there's no traversal risk, but
  // keeping the two handlers symmetric prevents drift if we ever add a
  // path-joining use downstream.
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(brand)) return { bubbles: [], sessionId: null };
  const thread = threads.getThread(appRoot, brand);
  return { bubbles: thread.bubbles, sessionId: thread.sessionId, lastActiveAt: thread.lastActiveAt };
});

ipcMain.handle('get-account-info', async () => {
  try {
    if (!activeQuery) return null;
    const info = await activeQuery.accountInfo();
    return info;
  } catch { return null; }
});

// resolveShopifyShopInput — pick the best available shop identifier for
// the fast-open path. Returns either a canonical .myshopify.com slug, a
// custom domain (which oauth-fast-open.js's resolveShopifyShop then
// resolves via /cart.js + SSRF guards), or null if the brand is missing
// a website. Resolution order is strict and mirrors the original
// runOAuthFlow ordering at lines 3778-3799 of the pre-refactor file:
//   1. extra.store override passed by the caller
//   2. Active brand's brand.md URL / Website field
//   3. Active brand's productUrl in the per-brand config
// We NEVER fall back to the global productUrl — seeding a different
// brand's domain here would silently connect the wrong store.
function resolveShopifyShopInput(brandName, extra) {
  if (extra && extra.store) return String(extra.store).trim();
  if (!brandName) return null;
  try { assertBrandSafe(brandName); } catch { return null; }
  try {
    const brandMd = path.join(appRoot, 'assets', 'brands', brandName, 'brand.md');
    const content = fs.readFileSync(brandMd, 'utf8');
    const urlMatch =
      content.match(/\*?\*?(?:URL|Website)\*?\*?\s*[:]\s*(https?:\/\/[^\s\n)]+)/i) ||
      content.match(/\*?\*?(?:URL|Website)\*?\*?\s*[:]\s*([a-z0-9][a-z0-9.-]+\.[a-z]{2,}[^\s\n)]*)/i);
    if (urlMatch) {
      return urlMatch[1].replace(/^https?:\/\//, '').replace(/\/$/, '');
    }
  } catch { /* brand.md missing — fall through */ }
  try {
    const brandCfg = readBrandConfig(brandName);
    if (brandCfg && brandCfg.productUrl) {
      return String(brandCfg.productUrl).replace(/^https?:\/\//, '').replace(/\/$/, '');
    }
  } catch { /* config missing — fall through */ }
  return null;
}

// applyExchangeResult — persist the binary's OAuth exchange output to the
// vault + brand/global config and broadcast connections-changed so the
// renderer's tile turns green. Shared between the fast-open path and
// the legacy binary-login fallback so persistence semantics never drift.
//
// Vault split: sensitive fields (access tokens, refresh tokens, bot
// tokens, webhook URLs) are redirected to the machine-bound vault via
// splitOAuthPersistFields, which also emits @@VAULT:key@@ placeholders
// into the writable public fields. The REGRESSION GUARD at
// oauth-persist.js keeps sensitive-key classification in sync with
// VAULT_SENSITIVE_KEYS.
function applyExchangeResult(platform, brandName, isGlobalPlatform, parsed) {
  const vaultBrand = (brandName && !isGlobalPlatform) ? brandName : '_global';
  const { publicFields, placeholders } = splitOAuthPersistFields(vaultBrand, parsed);
  if (brandName && !isGlobalPlatform) {
    writeBrandTokens(brandName, { ...publicFields, ...placeholders });
  } else {
    const cfg = readConfig();
    Object.assign(cfg, publicFields, placeholders);
    if (!cfg._tokenTimestamps) cfg._tokenTimestamps = {};
    cfg._tokenTimestamps[platform] = Date.now();
    writeConfig(cfg);
  }
  // A completed OAuth exchange is the definitive "grant is valid again"
  // signal: clear any revoked-grant flag so the tile flips back to green.
  // Scope mirrors the vault scope above ('' maps to _global in the store).
  try { authFailureStore.clear(platform, (brandName && !isGlobalPlatform) ? brandName : ''); } catch {}
  if (win && !win.isDestroyed()) win.webContents.send('connections-changed');
}

// SHOPIFY_CONNECT_URL — the URL we open in the user's default browser
// when they click "Connect Shopify". Goes to /connect/shopify on the
// landing worker which sets a desktop-install-session cookie and 302s
// to a Shopify-controlled host (apps.shopify.com listing or the
// admin install URL pre-listing). The browser flow ends with the
// post-install dashboard auto-firing merlin://oauth-complete?handoff=…
// which we intercept in onMerlinDeepLink (renderer) and dispatch to
// the shopify-handoff binary action via run-shopify-handoff IPC.
//
// REGRESSION GUARD (2026-04-25, App Store review unblock):
//   This URL MUST point to a server-controlled host that performs the
//   install-session cookie set + 302 to a Shopify-services entry. We
//   never bypass to apps.shopify.com directly because that skips the
//   cookie and breaks merlin:// auto-handoff. See worker.js
//   /connect/shopify handler.
const SHOPIFY_CONNECT_URL = 'https://merlingotme.com/connect/shopify';

// takeAccountSelection pulls the engine's ad-account selection explanation
// (accountSelectionNote / accountSelectionVerified, emitted by the Snapchat,
// X and Pinterest logins) OUT of a login result before it is persisted.
// applyExchangeResult writes every non-vault key into the brand config, so
// leaving these in would store a transient sentence as brand data. Returns
// the fields to hand back to the caller (platform_login relays the note to
// the user). REGRESSION GUARD (2026-10-17, Snapchat wrong-account pick).
function takeAccountSelection(parsed) {
  const out = {};
  if (!parsed || typeof parsed !== 'object') return out;
  if (typeof parsed.accountSelectionNote === 'string' && parsed.accountSelectionNote.trim()) {
    out.accountNote = parsed.accountSelectionNote.trim();
  }
  if (typeof parsed.accountSelectionVerified === 'boolean') {
    out.accountVerified = parsed.accountSelectionVerified;
  }
  delete parsed.accountSelectionNote;
  delete parsed.accountSelectionVerified;
  // REGRESSION GUARD (2026-12, motion, phase 2): a Meta login that could not
  // tell which ad account is this brand's returns needsAccountChoice +
  // accounts and selects NOTHING. Strip those transient fields (and any
  // account / page / pixel id) before persisting, set the
  // metaAccountChoicePending marker so the card shows "choose an ad account",
  // and hand the choice back so the renderer opens the picker after the
  // exchange. Before this the login only printed [ACTION NEEDED] and left the
  // brand with a token and no account, silently. Meta login results are the
  // only ones carrying metaAccessToken.
  if ('metaAccessToken' in parsed) {
    const choice = takeMetaAccountChoice(parsed);
    if (choice.needsAccountChoice) {
      out.needsAccountChoice = true;
      out.accountChoiceReason = choice.accountChoiceReason;
      out.accounts = choice.accounts;
    }
  }
  return out;
}

// Direct OAuth — bypasses SDK entirely, runs the binary from main process
// Standalone OAuth flow — callable from both the IPC handler (UI clicks)
// and the MCP platform_login tool. Returns { success, platform } or { error }.
async function runOAuthFlow(platform, brandName, extra) {
  // A new OAuth flow may create a pending entry at any moment: reset the
  // pending-poll stat-gate so the next 30s tick (and any renderer-forced
  // refresh) reaches the binary instead of skipping on stale-empty state.
  try { if (_oauthPendingGate) _oauthPendingGate.force(); } catch {}
  // Shopify short-circuit. App Store requirement 2.3.1 prohibits the
  // binary from collecting a shop URL or binding localhost; we just
  // open the server-driven install URL in the user's browser and
  // wait for the merlin:// deep link via onMerlinDeepLink. The
  // shopify-handoff IPC handler does the actual binary spawn + token
  // persist. Returning awaiting:'browser' tells the renderer to show
  // a "Complete the install in your browser" hint instead of
  // expecting an immediate token.
  if (platform === 'shopify') {
    if (!brandName) {
      return { error: 'Set up a brand with Merlin before connecting your store.' };
    }
    if (!openExternalSafe(SHOPIFY_CONNECT_URL)) {
      return { error: 'Could not open your browser. Visit ' + SHOPIFY_CONNECT_URL + ' manually to install Merlin on your Shopify store.' };
    }
    return { success: true, platform: 'shopify', awaiting: 'browser' };
  }

  let binaryPath = getBinaryPath();
  const configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  const isGlobalPlatform = platform === 'discord' || platform === 'slack';
  // Defensive fallback: if neither install nor workspace has the binary,
  // try to download. This shouldn't happen now that the binary is bundled
  // in the installer, but kept as a safety net for upgrade edge cases.
  try { fs.accessSync(binaryPath); } catch {
    try {
      if (win && !win.isDestroyed()) win.webContents.send('engine-status', 'Downloading engine...');
      await ensureBinary();
      binaryPath = getBinaryPath(); // re-resolve in case ensureBinary wrote to workspace
    } catch (e) {
      return { error: `Could not download engine: ${e.message}` };
    }
  }
  try { fs.accessSync(configPath); } catch { return { error: 'Config not found. Run preflight first.' }; }
  await maybeHydrateBinaryLicenseToken(`oauth-${platform}`);

  if (!brandName && !isGlobalPlatform) {
    return {
      error: platform === 'shopify'
        ? 'Set up a brand with Merlin before connecting your store.'
        : 'Set up a brand with Merlin before connecting this platform.',
    };
  }

  // Fast-open path — RFC 8252 browser-first. See app/oauth-fast-open.js
  // and the Engineering Standard section in D:\autoCMO-claude\CLAUDE.md.
  // Every platform in FAST_OPEN_PLATFORMS opens the browser in < 50 ms
  // because the authorize URL is built here in Node and the local
  // callback listener is bound here; the Go binary is only spawned for
  // the post-exchange (BFF code → token + per-platform discovery),
  // which runs while the user is reading the provider's Authorize page.
  if (FAST_OPEN_PLATFORMS.includes(platform)) {
    let shopInput;
    if (platform === 'shopify') {
      shopInput = resolveShopifyShopInput(brandName, extra);
      if (!shopInput) {
        return brandName
          ? { error: `${brandName} needs a website before Shopify can connect. Ask Merlin to finish setting up this brand first, then try Shopify again.` }
          : { error: 'Set up a brand with Merlin before connecting your store.' };
      }
    }
    const fastResult = await runFastOpenOAuth(platform, {
      binaryPath,
      configPath,
      appRoot,
      brand: brandName,
      shop: shopInput,
      activeChildProcesses,
    });
    if (fastResult.error) return { error: fastResult.error };
    const parsed = fastResult.result || {};
    if (Object.keys(parsed).length === 0) {
      // REGRESSION GUARD (2026-04-17, v1.4 Google Ads tile-not-green fix):
      // If the binary persisted tokens via its own VaultPut + updateConfigField
      // but we couldn't parse a result JSON, still broadcast connections-changed
      // so the tile re-reads disk state and flips green.
      // This IS a successful reconnect: clear any revoked-grant flag too,
      // otherwise the auth-failures overlay keeps the tile 'expired' even
      // though the binary just persisted a fresh token.
      try { authFailureStore.clear(platform, (brandName && !isGlobalPlatform) ? brandName : ''); } catch {}
      if (win && !win.isDestroyed()) win.webContents.send('connections-changed');
      return { success: true, platform };
    }
    const selection = takeAccountSelection(parsed);
    applyExchangeResult(platform, brandName, isGlobalPlatform, parsed);
    return { success: true, platform, ...selection };
  }

  // Legacy binary-login fallback. Spawns Merlin.exe <platform>-login which
  // constructs the authorize URL, binds the listener, and opens the browser
  // itself (200-400 ms binary-spawn overhead before the browser appears).
  // Reserved for platforms whose OAuth flow is not yet ported to fast-open:
  //   - Discord: bot-install flow returns guild_id, not a token (different
  //              contract — needs a dedicated fast-open migration).
  //   - Any future provider between code-landing and migration.
  const action = `${platform}-login`;
  // brand MUST ride the command — the binary vaults under
  // oauthVaultScope() = activeBrand || '_global', and every QuickBooks key
  // is brand-scoped (BRAND_KEYS / brandScopedKeys forbid the _global
  // fallback). Without this the tokens land under _global where brand
  // resolution never looks: the tile stays gray and reports fail
  // 'not connected' after a successful OAuth. (2026-09-11 audit P0)
  const cmd = JSON.stringify({ action, brand: isGlobalPlatform ? '' : (brandName || '') });
  const { execFile } = require('child_process');

  return new Promise((resolve) => {
    const child = execFile(binaryPath, ['--config', configPath, '--cmd', cmd], {
      timeout: 300000,
      cwd: appRoot,
    }, (err, stdout, stderr) => {
      activeChildProcesses.delete(child);
      if (err) console.error(`[oauth] ${action} err:`, err.message);
      try {
        const lines = stdout.split('\n');
        let jsonStart = -1, jsonEnd = -1;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].trim() === '}' && jsonEnd < 0) jsonEnd = i;
          if (lines[i].trim() === '{' && jsonEnd >= 0) { jsonStart = i; break; }
        }
        const jsonStr = jsonStart >= 0 ? lines.slice(jsonStart, jsonEnd + 1).join('\n') : null;
        if (!jsonStr) throw new Error('No JSON in output');
        const result = JSON.parse(jsonStr);
        if (!result || Object.keys(result).length === 0) throw new Error('Empty JSON result');
        const selection = takeAccountSelection(result);
        applyExchangeResult(platform, brandName, isGlobalPlatform, result);
        resolve({ success: true, platform, ...selection });
      } catch (parseErr) {
        console.error(`[oauth] JSON parse failed:`, parseErr.message);
        // Fallback: try line-by-line JSON.parse in case binary emitted a
        // single-line JSON object with trailing log noise.
        const lines = (stdout || '').split('\n');
        for (const line of lines.reverse()) {
          try {
            const maybe = JSON.parse(line.trim());
            if (maybe && typeof maybe === 'object') {
              const selection = takeAccountSelection(maybe);
              applyExchangeResult(platform, brandName, isGlobalPlatform, maybe);
              return resolve({ success: true, platform, ...selection });
            }
          } catch { /* ignore — keep scanning */ }
        }
        // Rule 6: prefer the Go binary's (hardened, friendly) stderr; NEVER fall
        // back to raw Node err.message — that's "Command failed: <full Merlin.exe
        // path> --config … --cmd {…}", which the renderer's friendlyError would
        // pass through verbatim for short strings (S1). Friendly fallback + log.
        if (err) {
          console.error('[oauth] exchange failed:', platform, stderr || (err && err.message));
          const goMsg = (stderr && stderr.trim()) ? stderr.trim() : '';
          return resolve({ error: goMsg || 'Could not finish connecting. Please try again.' });
        }
        // REGRESSION GUARD (2026-04-17, v1.4 Google Ads tile-not-green fix):
        // Binary exited 0 but stdout unparseable — tokens may already be
        // on disk via the binary's own VaultPut path. Broadcast so the
        // tile re-reads disk state; without this, the renderer stays
        // gray even when persistence succeeded.
        if (win && !win.isDestroyed()) win.webContents.send('connections-changed');
        resolve({ success: true, stdout });
      }
    });
    activeChildProcesses.add(child);
  });
}

// IPC wrapper — UI tile clicks invoke the standalone function above.
//
// REGRESSION GUARD (2026-04-26):
// Every ipcMain.handle that talks to the network MUST try/catch its body
// and return a structured { ok:false, error } shape. A bare `async ... =>
// runOAuthFlow(...)` lands in the renderer as
//   "Error invoking remote method 'run-oauth': <raw err>"
// which never passes through friendlyError(), surfacing stack traces and
// possibly token fragments to paying users (Rule 6 violation). The
// renderer's runOAuth wrapper already understands the { ok, error } shape;
// any new IPC entry point that talks to OAuth providers must do the same.
ipcMain.handle('run-oauth', async (_, platform, brandName, extra) => {
  try {
    return await runOAuthFlow(platform, brandName, extra);
  } catch (err) {
    const raw = (err && (err.message || String(err))) || 'OAuth flow failed';
    // Cap the forwarded message: a runaway nested error chain or full
    // stack trace would otherwise blow the IPC payload size and still
    // leak through to the renderer. friendlyError() takes it from here
    // and emits the [[chip:Reconnect ...]] sentinel so the user gets
    // a one-click recovery, not a cryptic string.
    return { ok: false, error: String(raw).slice(0, 500), platform: platform || '' };
  }
});

// cancel-oauth: the renderer tile's Cancel affordance for a pending fast-open
// flow. Closes the local listener and settles the pending promise with the
// oauth_canceled_by_user sentinel (see the cancel section in oauth-fast-open.js).
// Returns false when no flow is in flight for that platform/brand, which the
// renderer treats as already-finished.
ipcMain.handle('cancel-oauth', (_e, platform, brandName) => {
  try {
    return cancelFastOpenOAuth(String(platform || ''), String(brandName || ''));
  } catch {
    return false;
  }
});

// run-shopify-handoff — second half of the App-Store-compliant Shopify
// install. The merchant completes consent in their browser; the
// post-install dashboard fires merlin://oauth-complete?handoff=<code>;
// the renderer's onMerlinDeepLink handler parses the URL and invokes
// this IPC. We spawn the Go binary with action=shopify-handoff, which
// swaps the one-time code for the access token via the BFF and emits
// the standard {shopifyAccessToken, shopifyStore} JSON.
//
// REGRESSION GUARD (2026-04-25, App Store review unblock):
//   - Handoff codes are validated client-side (format) AND server-side
//     (existence + match). We pass them through unchanged to the binary,
//     which performs its own validation before the network round-trip.
//   - The brand name is required so applyExchangeResult routes the
//     vault write to the active brand. Cold App Store reviewer flow
//     won't hit this handler — they don't have Merlin Desktop installed,
//     and the dashboard works standalone (1.1.12).
//   - DO NOT expose this handler without a brand name guard. Writing
//     the token to _global by accident binds it to the wrong scope.
ipcMain.handle('run-shopify-handoff', async (_, handoffCode, brandName) => {
  if (!handoffCode || typeof handoffCode !== 'string') {
    return { error: 'Missing handoff code from install link.' };
  }
  if (!/^[A-Za-z0-9_-]{22,86}$/.test(handoffCode)) {
    return { error: 'Install link is malformed. Try reinstalling from Shopify.' };
  }
  if (!brandName) {
    return { error: 'No active brand to bind this Shopify store to. Open Merlin and pick a brand first.' };
  }
  let binaryPath = getBinaryPath();
  const configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  try { fs.accessSync(binaryPath); } catch {
    try {
      if (win && !win.isDestroyed()) win.webContents.send('engine-status', 'Downloading engine...');
      await ensureBinary();
      binaryPath = getBinaryPath();
    } catch (e) {
      return { error: `Could not download engine: ${e.message}` };
    }
  }
  try { fs.accessSync(configPath); } catch { return { error: 'Config not found. Run preflight first.' }; }
  await maybeHydrateBinaryLicenseToken('shopify-handoff');

  const cmd = JSON.stringify({ action: 'shopify-handoff', handoffCode, brand: brandName });
  return await new Promise((resolve) => {
    const child = execEngine(['--config', configPath, '--cmd', cmd], {
      timeout: 60000,
      cwd: appRoot,
      maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      activeChildProcesses.delete(child);
      if (err) console.error('[shopify-handoff] err:', err.message);
      try {
        const lines = stdout.split('\n');
        let jsonStart = -1, jsonEnd = -1;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].trim() === '}' && jsonEnd < 0) jsonEnd = i;
          if (lines[i].trim() === '{' && jsonEnd >= 0) { jsonStart = i; break; }
        }
        const jsonStr = jsonStart >= 0 ? lines.slice(jsonStart, jsonEnd + 1).join('\n') : null;
        if (!jsonStr) throw new Error('No JSON in output');
        const parsed = JSON.parse(jsonStr);
        if (!parsed || !parsed.shopifyAccessToken || !parsed.shopifyStore) {
          throw new Error('Handoff result missing token or shop');
        }
        applyExchangeResult('shopify', brandName, false, parsed);
        resolve({ success: true, platform: 'shopify', shop: parsed.shopifyStore });
      } catch (parseErr) {
        const errText = (stderr && stderr.trim()) || (err && err.message) || parseErr.message;
        resolve({ error: errText.slice(0, 500) });
      }
    });
    activeChildProcesses.add(child);
  });
});

// Manual-override Meta connect: the OAuth path (run-oauth + meta-login) is
// the normal flow, but users with a long-lived token from Graph API Explorer
// or a System User need an escape hatch. The renderer saves metaAccessToken
// via save-config-field first, then calls this handler to auto-discover
// adAccountId / pageId / pixelId from the token — same discovery the OAuth
// path uses, so the two flows land at the same "fully connected" state.
//
// We intentionally do NOT prompt the user for the ad account ID manually:
// /me/adaccounts answers it from the token in one call. If the token lacks
// scope or has no active accounts, the binary returns an empty adAccountId
// and we surface a scope-hint error.
ipcMain.handle('discover-meta-ids', async (_, brandName, adAccountIdArg) => {
  try {
    let binaryPath = getBinaryPath();
    const globalConfigPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
    try { fs.accessSync(binaryPath); } catch { return { error: 'Engine not found. Restart Merlin to download it.' }; }
    try { fs.accessSync(globalConfigPath); } catch { return { error: 'Config not found. Run preflight first.' }; }
    await maybeHydrateBinaryLicenseToken('meta-discover');

    // REGRESSION GUARD (2026-04-28, meta-discover brand-config-merge bug):
    // The binary's loadConfig only reads the file passed via --config; it does
    // NOT merge `.merlin-config-<brand>.json` from disk. Brand-scoped tokens
    // (metaAccessToken, etc.) saved via `save-config-field` land in the brand
    // config file + the brand vault namespace — invisible to the binary if we
    // pass only the global config here. Symptom (live incident, brand=pog,
    // user pasted manual token via showMetaApiKeyModal): meta-discover errors
    // with "metaAccessToken required — paste your token and run this again"
    // because cfg.MetaAccessToken stays empty after vault resolution finds no
    // placeholder to resolve. Mirror the dashboard handler's pattern at
    // line ~6253 — build a strict brand-merged config in a temp file, pass
    // THAT as --config, delete on completion (no decrypted tokens left on
    // disk). The dashboard guard at line ~6253 explains the strictBrandConfig
    // semantics; we use the SAME function so the two stay in lockstep.
    let configPath = globalConfigPath;
    let isTmpConfig = false;
    if (brandName) {
      const strictBrandConfig = buildStrictBrandConfig(brandName);
      if (strictBrandConfig && Object.keys(strictBrandConfig).length > 0) {
        // Tmp config MUST live inside .claude/tools/ so filepath.Dir^3 in the
        // Go binary still resolves projectRoot back to appRoot — same guard
        // as the dashboard handler.
        const toolsDir = path.join(appRoot, '.claude', 'tools');
        try { fs.mkdirSync(toolsDir, { recursive: true }); } catch {}
        const tmpPath = path.join(toolsDir, `.merlin-config-tmp-${require('crypto').randomBytes(16).toString('hex')}.json`);
        fs.writeFileSync(tmpPath, JSON.stringify(strictBrandConfig, null, 2), { mode: 0o600 });
        configPath = tmpPath;
        isTmpConfig = true;
      }
    }

    const { execFile } = require('child_process');
    return await new Promise((resolve) => {
      // adAccountId (2026-12, motion): the user's explicit pick after a
      // needsAccountChoice result. Shape-checked so only an act_/digit id ever
      // reaches the engine, which still refuses an id the token cannot see.
      const pinnedAccount = typeof adAccountIdArg === 'string' ? adAccountIdArg.trim() : '';
      if (pinnedAccount && !/^(act_)?\d{1,30}$/.test(pinnedAccount)) {
        if (isTmpConfig) { try { fs.unlinkSync(configPath); } catch {} }
        return resolve({ error: 'That does not look like a Meta ad account id. Use the act_ number shown in the list.' });
      }
      const cmdObj = { action: 'meta-discover', brand: brandName || '' };
      if (pinnedAccount) cmdObj.adAccountId = pinnedAccount;
      const cmd = JSON.stringify(cmdObj);
      const child = execFile(binaryPath, ['--config', configPath, '--cmd', cmd], {
        timeout: 30000, cwd: appRoot, maxBuffer: 10 * 1024 * 1024,
      }, (err, stdout) => {
        // Delete temp config IMMEDIATELY — don't leave decrypted credentials
        // on disk past the binary call. Same pattern as the dashboard handler.
        if (isTmpConfig) { try { fs.unlinkSync(configPath); } catch {} }
        activeChildProcesses.delete(child);
        if (err) return resolve({ error: (err.message || 'meta-discover failed').slice(0, 500) });
        try {
          // runMetaDiscover prints JSON at the end of stdout — see meta.go
          // around `jsonData, _ := json.MarshalIndent(result, ...)`.
          const d = parseMetaDiscoverOutput(stdout);
          if (!d) return resolve({ error: 'No ad accounts discovered. Your token may lack ads_management scope.' });
          // REGRESSION GUARD (2026-11-27 lalaandleo / nourishkings, 2026-12
          // motion, wrong-ad-account-bound): persist ONLY through
          // planMetaDiscoverPersist (meta-discover-persist.js). With no brand
          // match and several visible accounts the engine now selects nothing
          // (needsAccountChoice); an unmatched guess is refused too. Nothing is
          // written, and the renderer shows the account list so the user
          // picks, then this handler re-runs with that adAccountId. Saving the
          // guess is what bound motion to Revive's account and pixel.
          //
          // REGRESSION GUARD (2026-08-07): persist each display NAME in
          // lockstep with its id, and write '' rather than skipping when the
          // name is absent. A rediscovery onto a DIFFERENT account used to
          // leave the PREVIOUS brand's adAccountName / pageName / pixelName
          // beside the new ids (writeBrandTokens merges via Object.assign).
          // The planner writes `name || ''` in the same branch as each id;
          // meta-discover-name-persist.test.js locks that shape.
          // via 'app-picker': an adAccountId here only ever comes from the
          // user's click in showMetaAccountChoiceModal, so it is recorded as
          // metaAdAccountSource "user-choice" (the audit trail, and the one
          // source the engine treats as user-confirmed on later logins).
          const plan = planMetaDiscoverPersist(d, { via: pinnedAccount ? 'app-picker' : 'auto' });
          if (!plan.persist) {
            if (plan.reason === 'no-account' && !plan.accounts.length) {
              return resolve({ error: 'No active ad accounts found. Check the token has ads_management permission and access to an active account.' });
            }
            // Marker only (never the id): the card shows that an account
            // still needs choosing until the user picks one.
            if (brandName && plan.pendingUpdates) {
              try { writeBrandTokens(brandName, plan.pendingUpdates); } catch (e) { console.error('[discover-meta-ids] pending marker:', e.message); }
              if (win && !win.isDestroyed()) win.webContents.send('connections-changed');
            }
            return resolve({ needsAccountChoice: true, reason: plan.reason, accounts: plan.accounts });
          }
          const updates = plan.updates;
          if (brandName) {
            writeBrandTokens(brandName, updates);
          } else {
            // Brandless (legacy single-config): ids and names only. The audit
            // keys are brand-scoped (BRAND_KEYS); a global copy would read as
            // every brand being confirmed or pending.
            const cfg = readConfig();
            Object.assign(cfg, withoutMetaAccountAudit(updates));
            writeConfig(cfg);
          }
          if (win && !win.isDestroyed()) win.webContents.send('connections-changed');
          resolve({
            success: true,
            adAccountId: d.adAccountId,
            adAccountName: d.adAccountName || '',
            pageId: d.pageId || '',
            pixelId: d.pixelId || '',
          });
        } catch (e) {
          resolve({ error: 'Could not parse discovery result: ' + e.message });
        }
      });
      activeChildProcesses.add(child);
    });
  } catch (err) { return { error: err.message }; }
});

// Save a single config field (for API key entry from UI).
// Allowlist prevents injection of internal metadata keys (_migrationVersion, _userEmail, etc.)
// and lives in oauth-persist.js alongside VAULT_SENSITIVE_KEYS so the two
// lists stay in sync — allowlist entries that match VAULT_SENSITIVE_KEYS
// are routed through the vault below instead of hitting disk as plaintext.
//
// REGRESSION GUARD (2026-04-23, codex review): prior to this change,
// foreplayApiKey and googleAdsDeveloperToken were accepted here but
// missing from VAULT_SENSITIVE_KEYS, so writeBrandTokens / writeConfig
// persisted the raw secret into JSON. The shared allowlist + isSensitiveConfigKey
// helper makes it a one-liner to add a new key to both lists; the
// cross-check test in oauth-persist.test.js blocks CI if they drift.
const { vaultScopeFor, planUniversalKeyMigration, resolveKeyScopes } = require('./universal-key-scope');
const { parseMetaDiscoverOutput, planMetaDiscoverPersist, takeMetaAccountChoice, stickyMetaAccountAudit, withoutMetaAccountAudit } = require('./meta-discover-persist');

// persistConfigField is the write half of save-config-field, shared with the
// verify-then-save tiles (verify-openai-ads-key) so a verified key lands
// through exactly the same vault + placeholder + brand-scope path. Callers
// check CONFIG_FIELD_ALLOWLIST first. Throws on failure; callers map that to a
// friendly message (Rule 6).
function persistConfigField(key, value, brandName) {
  // Sensitive keys: write the real value to the vault (brand-scoped, or
  // _global for brandless writes) and persist the @@VAULT:...@@ placeholder
  // into the JSON config. An empty / non-string value clears both so a
  // "blank out the field" flow can't resurrect an old token via a stale
  // placeholder.
  let persistValue = value;
  if (isSensitiveConfigKey(key)) {
    // REGRESSION GUARD (2026-08-30): universal keys ignore the active brand.
    // The API-key tiles always pass activeBrand, so `brandName || '_global'`
    // filed workspace-wide keys under whichever brand was selected. The write
    // succeeded and the placeholder looked right, while every reader resolves
    // universal keys at _global and got nothing. See universal-key-scope.js.
    const vaultBrand = vaultScopeFor(key, brandName, UNIVERSAL_KEYS);
    if (typeof value === 'string' && value.length > 0) {
      vaultPut(vaultBrand, key, value);
      persistValue = `@@VAULT:${key}@@`;
    } else {
      vaultDelete(vaultBrand, key);
      persistValue = '';
    }
  }
  if (brandName) {
    writeBrandTokens(brandName, { [key]: persistValue });
  } else {
    const cfg = readConfig();
    cfg[key] = persistValue;
    writeConfig(cfg);
  }
}

ipcMain.handle('save-config-field', (_, key, value, brandName) => {
  try {
    if (!key || typeof key !== 'string' || key.startsWith('_') || !CONFIG_FIELD_ALLOWLIST.has(key)) {
      return { success: false, error: 'Unknown config field' };
    }
    persistConfigField(key, value, brandName);
    if (win && !win.isDestroyed()) win.webContents.send('connections-changed');
    return { success: true };
  } catch (err) {
    // Rule 6 (2026-06-30 sweep): the ~10 showModalError(r.error) sinks render
    // this verbatim; a raw vault/fs message (`EACCES … C:\Users\…`) would leak
    // an absolute path into a modal. Friendly message + log.
    console.error('[save-config-field] failed:', key, err && err.message ? err.message : err);
    return { success: false, error: 'Could not save that. Please try again.' };
  }
});

// ── OpenAI Ads tile: verify the pasted key, then save it ─────────────
//
// REGRESSION GUARD (2026-11-14, openai-ads-push): the OpenAI Ads tile used to
// save whatever was pasted through save-config-field, so a typo, a ChatGPT
// (not Ads) key, or a revoked key turned the tile green and only failed at the
// first push. This handler runs the engine's openai-ads-verify (GET
// /ad_account with the pasted key) and persists the key and the resolved
// account id ONLY when that succeeds. A failure returns the engine's friendly
// message, which the renderer passes through friendlyErrorPlain (Rule 6).
//
// The engine is pointed at a throwaway temp config inside .claude/tools/
// (same pattern as discover-meta-ids) so its own updateConfigField writes land
// on a file deleted right after, never on the global config; the
// authoritative save is persistConfigField below. stdout carries the key in
// the login-result JSON, so it is parsed for the account id only and never
// logged or returned.
ipcMain.handle('verify-openai-ads-key', async (_, apiKey, brandName) => {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (key.length < 5 || key.length > 2000) return { success: false, error: 'That key looks too short. Paste the full Ads API key from ads.openai.com.' };
  let binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath); } catch { return { success: false, error: 'Engine not found. Restart Merlin to download it.' }; }
  try { await maybeHydrateBinaryLicenseToken('openai-ads-verify'); } catch {}
  const toolsDir = path.join(appRoot, '.claude', 'tools');
  try { fs.mkdirSync(toolsDir, { recursive: true }); } catch {}
  const tmpPath = path.join(toolsDir, `.merlin-config-tmp-${require('crypto').randomBytes(16).toString('hex')}.json`);
  try {
    fs.writeFileSync(tmpPath, '{}', { mode: 0o600 });
  } catch (e) {
    console.error('[openai-ads-verify] temp config write failed:', e && e.message);
    return { success: false, error: 'Could not check that key. Please try again.' };
  }
  const { execFile } = require('child_process');
  const outcome = await new Promise((resolve) => {
    const cmd = JSON.stringify({ action: 'openai-ads-verify', brand: brandName || '', apiKey: key });
    const child = execFile(binaryPath, ['--config', tmpPath, '--cmd', cmd], {
      timeout: 30000, cwd: appRoot, maxBuffer: 2 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpPath); } catch {}
      activeChildProcesses.delete(child);
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    activeChildProcesses.add(child);
  });
  if (outcome.err) {
    // The engine's fatal line is "[ERROR] Could not verify that OpenAI Ads
    // key: <friendly reason>". Surface only that line; the sanitized
    // "[openai_ads] HTTP <status>" diagnostic stays in the console.
    const lines = outcome.stderr.split(/\r?\n/);
    const errLine = lines.map((l) => l.replace(/^.*\[ERROR\]\s*/, '')).filter((l, i) => /\[ERROR\]/.test(lines[i])).pop();
    console.error('[openai-ads-verify] verify failed:', lines.filter((l) => /\[openai_ads\] HTTP/.test(l)).join(' | ') || 'no HTTP detail');
    return { success: false, error: errLine || 'OpenAI Ads did not accept that key. Check it is an Ads API key from ads.openai.com.' };
  }
  let accountId = '';
  const m = outcome.stdout.match(/"openaiAdsAccountId"\s*:\s*"([^"]*)"/);
  if (m) accountId = m[1];
  if (!accountId) return { success: false, error: 'OpenAI Ads accepted the key but returned no ad account. Confirm the key belongs to an active advertiser account at ads.openai.com.' };
  try {
    persistConfigField('openaiAdsApiKey', key, brandName);
    persistConfigField('openaiAdsAccountId', accountId, brandName);
  } catch (e) {
    console.error('[openai-ads-verify] save failed:', e && e.message);
    return { success: false, error: 'Could not save that. Please try again.' };
  }
  if (win && !win.isDestroyed()) win.webContents.send('connections-changed');
  return { success: true };
});

// ── Unity Ads tile: verify the service account, then save it ────────
//
// Logic and its REGRESSION GUARD live in unity-ads-connect.js (pure, tested in
// mcp-unity-ads-reachability.test.js). This handler supplies the engine run
// against a throwaway temp config in .claude/tools/ (deleted right after, so
// the engine's own writes never land on a real config) and the authoritative
// save through persistConfigField. Nothing here logs the secret.
const unityAdsConnect = require('./unity-ads-connect');
ipcMain.handle('verify-unity-ads-key', async (_, keyIdRaw, secretRaw, orgIdRaw, brandName) => {
  const pre = unityAdsConnect.validateUnityInputs(keyIdRaw, secretRaw, orgIdRaw);
  if (pre.error) return { success: false, error: pre.error };
  const binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath); } catch { return { success: false, error: 'Engine not found. Restart Merlin to download it.' }; }
  try { await maybeHydrateBinaryLicenseToken('unity-ads-verify'); } catch {}
  const toolsDir = path.join(appRoot, '.claude', 'tools');
  try { fs.mkdirSync(toolsDir, { recursive: true }); } catch {}
  const runEngine = (cmd) => new Promise((resolve, reject) => {
    const tmpPath = path.join(toolsDir, `.merlin-config-tmp-${require('crypto').randomBytes(16).toString('hex')}.json`);
    try { fs.writeFileSync(tmpPath, '{}', { mode: 0o600 }); } catch (e) { reject(e); return; }
    const { execFile } = require('child_process');
    const child = execFile(binaryPath, ['--config', tmpPath, '--cmd', cmd], {
      timeout: 60000, cwd: appRoot, maxBuffer: 2 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpPath); } catch {}
      activeChildProcesses.delete(child);
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    activeChildProcesses.add(child);
  });
  const res = await unityAdsConnect.verifyAndSaveUnityAds(keyIdRaw, secretRaw, orgIdRaw, brandName, {
    runEngine,
    persist: persistConfigField,
    log: (...a) => console.error(...a),
  });
  if (res.success && win && !win.isDestroyed()) win.webContents.send('connections-changed');
  return res;
});

// ── Bulk upload (drag-drop + multi-select) ──────────────────────────
//
// The renderer drops files into assets/brands/<brand>/inbox/. Per file we
// SHA-256, dedup against the inbox + every product's references/, copy into
// inbox/<short-sha>_<safe-name>, then ask the Go binary to fuzzy-match each
// new filename against the brand's products. High-confidence auto-matches
// move from inbox/ to products/<slug>/references/ here; ambiguous + low-
// confidence stay in inbox/ and surface as approval cards in the renderer.
//
// Concurrency: per-file work runs in a small Promise.all batch (sized 6 —
// matches the SDD/HDD sweet spot for hashing parallel files without thrashing
// the kernel page cache; smaller for safety on spinning disks). We do NOT
// fan out to "every file at once" — a 50-file drop on a slow disk would
// swamp the IO scheduler.
//
// Error handling: every raw fs/spawn error passes through friendlyError() in
// the renderer; the IPC handler returns shape { added, skippedDup,
// autoAssociated, needsReview } on success, { error: <human-readable> } on
// failure. We never leak filesystem paths in the error string — the renderer
// (and Slack/Discord screenshots of the chat) might be shared.
const {
  isValidBrandName: bulkIsValidBrand,
  isValidProductSlug: bulkIsValidProductSlug,
  sanitizeFilename: bulkSanitizeFilename,
  sha256File: bulkSha256File,
  buildTargetName: bulkBuildTargetName,
  resolveBrandPaths: bulkResolveBrandPaths,
  validateInputFile: bulkValidateInputFile,
  SHA_PREFIX_LEN: BULK_SHA_PREFIX_LEN,
  SHA_PREFIX_RE: BULK_SHA_PREFIX_RE,
} = require('./bulk-upload');

const BULK_UPLOAD_PARALLEL = 6;
const BULK_UPLOAD_MAX_FILES = 200; // sanity cap — a single drop shouldn't be a file dump

// Build a Set of every existing SHA-256 prefix already on disk for this brand
// so the dedup check is O(1) per incoming file. We hash only files in inbox/
// + each product's references/ — anything else (avatars/, projects/, …) is
// out-of-scope and shouldn't influence dedup.
async function bulkBuildExistingHashIndex(paths) {
  const seen = new Set();
  const dirs = [paths.inboxDir];
  // Each product folder contributes its references/ if present.
  try {
    const productEntries = await fs.promises.readdir(paths.productsDir, { withFileTypes: true });
    for (const e of productEntries) {
      if (!e.isDirectory()) continue;
      dirs.push(path.join(paths.productsDir, e.name, 'references'));
    }
  } catch (_) { /* no products yet — fine */ }
  for (const dir of dirs) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (_) { continue; }
    for (const e of entries) {
      if (!e.isFile()) continue;
      // Optimization: filenames we wrote ourselves START with <SHA_PREFIX_LEN-hex>_,
      // so we can read the prefix without re-hashing the file. Files predating
      // the bulk-upload feature (or written by an older version with a shorter
      // prefix) won't match — we still recognize them via their content hash on
      // the next drop because the new file will collide on FULL hash too. To
      // keep the first-drop dedup correct, we hash legacy entries lazily on
      // first encounter. SHA_PREFIX_LEN moved to bulk-upload.js so the regex
      // and slice length stay in lockstep with buildTargetName (REGRESSION
      // GUARD 2026-04-28, Gitar PR #139 dedup-collision finding).
      const m = BULK_SHA_PREFIX_RE.exec(e.name);
      if (m) {
        seen.add(m[1]);
        continue;
      }
      try {
        const full = await bulkSha256File(path.join(dir, e.name));
        seen.add(full.slice(0, BULK_SHA_PREFIX_LEN));
      } catch (_) { /* unreadable — skip */ }
    }
  }
  return seen;
}

// Run a Promise-returning fn over `items` with bounded concurrency. No
// external dependency (we used to pull p-limit but that costs an extra
// runtime require for ~15 lines of code).
async function bulkRunBounded(items, fn, limit) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// Invoke the Go binary's match-asset-to-product action. Returns the parsed
// JSON report or throws. Called once per IPC invocation, after the inbox/
// folder has been populated with the new files.
async function bulkInvokeMatcher(brand, inboxDir, files) {
  const binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath, fs.constants.F_OK); }
  catch { throw new Error('Merlin binary not installed'); }
  const globalConfigPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  try { fs.accessSync(globalConfigPath, fs.constants.F_OK); }
  catch { throw new Error('Merlin config not found'); }
  const cmdObj = {
    action: 'match-asset-to-product',
    brand,
    inputDir: inboxDir,
    files,
  };
  const { execFile } = require('child_process');
  return new Promise((resolve, reject) => {
    const child = execFile(
      binaryPath,
      ['--config', globalConfigPath, '--cmd', JSON.stringify(cmdObj)],
      { timeout: 60000, cwd: appRoot, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          // Go binary printed its error to stderr; promote it but do NOT
          // include the spawn error path which would leak the binary location.
          const msg = (stderr || '').toString().trim() || 'matcher failed';
          reject(new Error(msg.split('\n').pop() || 'matcher failed'));
          return;
        }
        try {
          const report = JSON.parse(stdout);
          resolve(report);
        } catch (e) {
          reject(new Error('matcher returned malformed output'));
        }
      },
    );
    activeChildProcesses.add(child);
    child.on('exit', () => activeChildProcesses.delete(child));
  });
}

// runBulkUploadAssets — pure async function that materializes a bulk-upload
// pipeline pass for a brand. Extracted from the ipcMain.handle('bulk-upload-
// assets') body so the new `bulk_upload` MCP tool (v1.19.2) can call the
// SAME code path the renderer's IPC uses. Single-source-of-truth for file
// validation + dedup + matcher dispatch + rename. Caller passes the same
// arg shape both flows produce: { brand, files: [{ name, path, size }] }.
async function runBulkUploadAssets(args) {
  try {
    if (!args || typeof args !== 'object') return { error: 'Invalid request' };
    const brand = args.brand;
    const files = Array.isArray(args.files) ? args.files : null;
    if (!bulkIsValidBrand(brand)) return { error: 'Invalid brand name' };
    if (!files || files.length === 0) return { error: 'No files supplied' };
    if (files.length > BULK_UPLOAD_MAX_FILES) {
      return { error: `Too many files in one drop (max ${BULK_UPLOAD_MAX_FILES})` };
    }

    const paths = bulkResolveBrandPaths(appRoot, brand);
    try { await fs.promises.stat(paths.brandDir); }
    catch { return { error: `Unknown brand: ${brand}` }; }

    await fs.promises.mkdir(paths.inboxDir, { recursive: true });

    // Pass 1: validate every file before we touch disk.
    const validations = files.map((f) => ({ raw: f, validation: bulkValidateInputFile(f) }));
    const rejected = validations.filter((v) => !v.validation.ok).map((v) => ({
      file: bulkSanitizeFilename(v.raw && v.raw.name) || '(unnamed)',
      reason: v.validation.reason,
    }));
    const accepted = validations.filter((v) => v.validation.ok);
    if (accepted.length === 0) {
      return { added: [], skippedDup: [], autoAssociated: [], needsReview: [], rejected };
    }

    // Pass 2: build the existing-hash index once, in parallel with hashing.
    const indexPromise = bulkBuildExistingHashIndex(paths);
    const hashes = await bulkRunBounded(accepted, async (a) => {
      try {
        const sha = await bulkSha256File(a.validation.src);
        return { ...a, sha };
      } catch (e) {
        return { ...a, error: 'hash-failed' };
      }
    }, BULK_UPLOAD_PARALLEL);
    const existing = await indexPromise;

    // Pass 3: copy newly-unique files into inbox/. Skip duplicates.
    const added = [];
    const skippedDup = [];
    const seenInBatch = new Set();
    for (const h of hashes) {
      if (h.error) {
        rejected.push({ file: h.validation.name, reason: 'hash-failed' });
        continue;
      }
      const shortSha = h.sha.slice(0, BULK_SHA_PREFIX_LEN);
      if (existing.has(shortSha) || seenInBatch.has(shortSha)) {
        skippedDup.push(h.validation.name);
        continue;
      }
      seenInBatch.add(shortSha);
      const targetName = bulkBuildTargetName(h.sha, h.validation.name);
      const targetPath = path.join(paths.inboxDir, targetName);
      try {
        await fs.promises.copyFile(h.validation.src, targetPath);
        added.push(targetName);
      } catch (e) {
        rejected.push({ file: h.validation.name, reason: 'copy-failed' });
      }
    }

    if (added.length === 0) {
      return { added, skippedDup, autoAssociated: [], needsReview: [], rejected };
    }

    // Pass 4: ask the Go matcher which new files belong to which product.
    let report;
    try {
      report = await bulkInvokeMatcher(brand, paths.inboxDir, added);
    } catch (e) {
      // Matcher failed — files are still in inbox/, just no auto-association.
      // Return the success-so-far so the user sees what landed.
      return {
        added, skippedDup,
        autoAssociated: [], needsReview: added.map((f) => ({ file: f, reason: 'matcher_unavailable' })),
        rejected,
        warning: 'Auto-match unavailable; files left in inbox',
      };
    }

    // Pass 5: move auto-matched files into products/<slug>/references/.
    const autoAssociated = [];
    const failedMoves = [];
    for (const m of (report.autoAssociated || [])) {
      const productSlug = String(m.product || '');
      // Defense-in-depth: the Go matcher already validated slug shape (folder
      // name on disk), but we re-check here so a hand-crafted JSON (compromised
      // binary, race with a manual edit, future bug) can't path-traverse out
      // of products/<slug>/references/. isValidProductSlug layers the
      // explicit `..` / `.` / all-dots rejection on top of the char-class
      // regex (REGRESSION GUARD 2026-04-28, Gitar PR #139 path-traversal
      // finding — see bulk-upload.js:isValidProductSlug for the full
      // incident writeup).
      if (!bulkIsValidProductSlug(productSlug)) continue;
      const baseName = path.basename(String(m.file || ''));
      if (!baseName || baseName.includes('..')) continue;
      const refsDir = path.join(paths.productsDir, productSlug, 'references');
      const fromPath = path.join(paths.inboxDir, baseName);
      const toPath = path.join(refsDir, baseName);
      try {
        await fs.promises.mkdir(refsDir, { recursive: true });
        await fs.promises.rename(fromPath, toPath);
        autoAssociated.push({ file: baseName, product: productSlug, score: m.score });
      } catch (e) {
        // If rename failed (e.g. cross-device, rare on a single drive), fall
        // back to copy + delete.
        try {
          await fs.promises.copyFile(fromPath, toPath);
          await fs.promises.unlink(fromPath);
          autoAssociated.push({ file: baseName, product: productSlug, score: m.score });
        } catch (_) {
          failedMoves.push(baseName);
        }
      }
    }

    return {
      added,
      skippedDup,
      autoAssociated,
      needsReview: report.needsReview || [],
      rejected,
      failedMoves,
    };
  } catch (err) {
    // Whatever escaped — friendly stays out of fs/path detail.
    return { error: (err && err.message) ? err.message : 'Bulk upload failed' };
  }
}

// IPC bridge for the renderer drag-drop / paste flow (kept for compatibility
// with anything still calling merlin.bulkUploadAssets). The MCP `bulk_upload`
// tool reaches runBulkUploadAssets through the mcpCtx wiring (see
// `bulkUploadAssets` field on the mcpCtx object earlier in this file).
ipcMain.handle('bulk-upload-assets', async (_event, args) => runBulkUploadAssets(args));

// materialize-pasted-blob: write a clipboard-pasted image to the active
// brand's inbox/ as a SHA-prefixed file. Used by the renderer's window-level
// paste handler (v1.19.2) to convert in-memory clipboard bytes into a real
// file path that can ride along as an attachment chip on the user's next
// message. Path: assets/brands/<brand>/inbox/<16hex-sha>_pasted_<unix>.<ext>.
//
// Three layers of validation, mirroring the bulk-upload handler:
//   1. Brand validated via bulkIsValidBrand (regex + on-disk existence).
//   2. MIME allowlist (image/png|jpeg|webp). Other MIMEs hard-rejected.
//   3. Size cap: 25 MB after decode. Clipboard is RAM — anything larger is
//      almost certainly a screenshot of a giant render or a paste accident.
//
// The on-disk filename uses ONLY the SHA prefix + literal `_pasted_<ts>.<ext>`
// — no user-controlled bytes flow into the filename, eliminating injection.
const MATERIALIZE_PASTED_BLOB_MAX_BYTES = 25 * 1024 * 1024;
const MATERIALIZE_MIME_ALLOWLIST = {
  'image/png':  'png',
  'image/jpeg': 'jpg',
  'image/jpg':  'jpg',  // some clipboards report this non-canonical MIME; accept it
  'image/webp': 'webp',
};
ipcMain.handle('materialize-pasted-blob', async (_event, args) => {
  try {
    if (!args || typeof args !== 'object') return { error: 'Invalid request' };
    const brand = args.brand;
    const mimeType = typeof args.mimeType === 'string' ? args.mimeType.toLowerCase() : '';
    const base64Data = args.base64Data;
    if (!bulkIsValidBrand(brand)) return { error: 'Invalid brand name' };
    const ext = MATERIALIZE_MIME_ALLOWLIST[mimeType];
    if (!ext) return { error: 'Pasted image format not supported' };
    if (typeof base64Data !== 'string' || base64Data.length === 0) {
      return { error: 'Empty paste payload' };
    }
    // Base64 expands ~4:3, so a 33 MB-ish base64 string decodes to ~25 MB.
    // Guard against the absurd before we even allocate the buffer.
    if (base64Data.length > 40 * 1024 * 1024) {
      return { error: `Pasted image is too large (max ${(MATERIALIZE_PASTED_BLOB_MAX_BYTES / (1024 * 1024)).toFixed(0)} MB)` };
    }
    let buf;
    try { buf = Buffer.from(base64Data, 'base64'); }
    catch { return { error: 'Could not decode pasted image' }; }
    if (buf.length === 0) return { error: 'Empty paste payload' };
    if (buf.length > MATERIALIZE_PASTED_BLOB_MAX_BYTES) {
      return { error: `Pasted image is too large (max ${(MATERIALIZE_PASTED_BLOB_MAX_BYTES / (1024 * 1024)).toFixed(0)} MB)` };
    }

    const paths = bulkResolveBrandPaths(appRoot, brand);
    try { await fs.promises.stat(paths.brandDir); }
    catch { return { error: `Unknown brand: ${brand}` }; }
    await fs.promises.mkdir(paths.inboxDir, { recursive: true });

    // Filename construction is locked-down: no user input flows into the
    // basename. SHA prefix uses the same constants the bulk-upload handler
    // uses (REGRESSION GUARD 2026-04-28, Gitar PR #139 — keeping the prefix
    // length consistent across writers means the inbox dedup index treats
    // pasted blobs and dragged files the same way).
    const sha = require('crypto').createHash('sha256').update(buf).digest('hex');
    const shaPrefix = sha.slice(0, BULK_SHA_PREFIX_LEN);
    const ts = Date.now();
    const targetName = `${shaPrefix}_pasted_${ts}.${ext}`;
    const targetPath = path.join(paths.inboxDir, targetName);
    // Defense-in-depth: the constructed targetPath MUST live under inboxDir.
    // Nothing in the construction can escape (constants only), but a future
    // refactor that splices user data in would slip past — so re-check.
    if (!targetPath.startsWith(paths.inboxDir + path.sep) && targetPath !== paths.inboxDir) {
      return { error: 'Path validation failed' };
    }
    await fs.promises.writeFile(targetPath, buf);

    return {
      ok: true,
      path: targetPath,
      name: `pasted_${ts}.${ext}`,
      size: buf.length,
    };
  } catch (err) {
    return { error: (err && err.message) ? err.message : 'Paste failed' };
  }
});

ipcMain.handle('send-message', (_, text, options = {}) => {
  if (typeof text !== 'string' || text.length > 50000) return { success: false };
  // Support silent/internal messages (no broadcast, suppressed response)
  if (options.silent) {
    _suppressNextResponse = true;
    // Safety: auto-clear after 120 seconds in case 'result' event never fires.
    // Bumped from 30s (2026-04-24 audit) — slow silent turns (scheduled-tasks
    // MCP acks during high API load) were clearing the flag mid-turn and
    // leaking the tail of the response into the chat.
    // Stale-timer overlap: a second silent send inside a prior send's 120s
    // window must disarm the FIRST send's timer here, otherwise that stale
    // timer fires mid-window and cuts the new suppression short.
    if (_suppressClearTimer) clearTimeout(_suppressClearTimer);
    _suppressClearTimer = setTimeout(() => {
      _suppressNextResponse = false;
      _suppressClearTimer = null;
    }, 120000);
  }
  // Inject current active brand so Claude always knows which brand the user selected
  const content = injectActiveBrand(text);
  // Log user bubble to the brand thread so the renderer can rehydrate on
  // brand switch. Skip silent/internal messages — those are system
  // plumbing (spell toggles, welcomes) and shouldn't appear in chat history.
  if (!options.silent) {
    try {
      const activeBrand = readState().activeBrand || '';
      if (activeBrand) threads.appendBubble(appRoot, activeBrand, 'user', text);
    } catch (e) { console.warn('[threads] user bubble log failed:', e.message); }
  }
  const msg = { type: 'user', message: { role: 'user', content } };
  if (resolveNextMessage) {
    settleNextMessage(msg);
  } else {
    // REGRESSION GUARD (2026-04-14, Codex P1 #1 — duplicate replay):
    // When _queueFrozenForAuth is true, the renderer's auth-recovery
    // handler is replaying the triggering prompt after OAuth. The
    // preserved copy in pendingMessageQueue (if any) is the stale
    // pre-auth version of the SAME message — we must not drain both
    // or Claude sees the prompt twice. Clear the frozen queue before
    // accepting the renderer's authoritative replay. This lets the
    // renderer be the single source of truth for "what to send next",
    // while main.js keeps the queue-preservation belt for the
    // scenarios where the renderer path is somehow unreachable.
    if (_queueFrozenForAuth) {
      pendingMessageQueue = [];
      _queueFrozenForAuth = false;
    }
    if (pendingMessageQueue.length >= 50) {
      return { success: false, error: 'Message queue full — please wait for the current session to start' };
    }
    pendingMessageQueue.push(msg);
    // REGRESSION GUARD (2026-04-29, mid-turn-queue-visible-feedback):
    // Notify the renderer the message landed in the queue (paired with the
    // mobileHandlers.onSendMessage push above). The renderer's queue-badge
    // helper renders "queued (N)" next to the spinner so the user knows
    // their typed-during-THINKING follow-up will be picked up at the next
    // turn boundary (the messageGenerator drain inside while(true)).
    if (win && !win.isDestroyed()) {
      win.webContents.send('message-queued', { depth: pendingMessageQueue.length });
    }
    // If no session is running, start one so the queued message gets processed.
    // This handles the case where the session was stopped (Escape) or crashed
    // without auto-restarting — without this, messages sit in the queue forever
    // and the typing indicator hangs indefinitely. Routed through
    // startSessionForQueuedMessage so a send landing mid-brand-switch cannot
    // boot a wrong-brand session (see that helper's REGRESSION GUARD).
    startSessionForQueuedMessage();
  }
  if (!options.silent) wsServer.broadcast('user-message', { text });
  return { success: true };
});

ipcMain.handle('approve-tool', (_, toolUseID) => {
  try {
    const entry = pendingApprovals.get(toolUseID);
    if (!entry) return;
    if (entry.processed) return { error: 'already processed' };
    entry.processed = true;
    clearTimeout(entry.timer); pendingApprovals.delete(toolUseID); entry.fn(true);
  } catch (err) { console.error('[approve]', err.message); }
});

ipcMain.handle('deny-tool', (_, toolUseID) => {
  try {
    const entry = pendingApprovals.get(toolUseID);
    if (!entry) return;
    if (entry.processed) return { error: 'already processed' };
    entry.processed = true;
    clearTimeout(entry.timer); pendingApprovals.delete(toolUseID); entry.fn(false);
  } catch (err) { console.error('[deny]', err.message); }
});

ipcMain.handle('answer-question', (_, toolUseID, answers) => {
  try {
    const entry = pendingApprovals.get(toolUseID);
    if (entry) { clearTimeout(entry.timer); pendingApprovals.delete(toolUseID); entry.fn(answers); }
  } catch (err) { console.error('[answer]', err.message); }
});

// ── Voice Input: Audio Transcription ─────────────────────────
// Renderer captures mic audio via MediaRecorder (webm/opus), ships the
// bytes here, we convert → 16kHz mono WAV via bundled ffmpeg and run
// whisper-cli against ggml-small.en-q5_1.bin (quantized, ~181 MB). Seeded
// with a brand/product prompt via --prompt so names like Klaviyo / Shopify /
// the active brand don't land as phonetic garbage. Binaries live alongside
// ffmpeg at .claude/tools/. Auto-download is phase 2 — for now, a missing
// binary returns a clear error with a download link.
// REGRESSION GUARD (2026-04-19, EBML-header incident): MediaRecorder with a
// 2.5 s timeslice can emit a final chunk that concatenates into a truncated
// or header-less webm when the user clicks stop mid-timeslice or cancels
// before any real audio was captured. ffmpeg then bails with "EBML header
// parsing failed / Invalid data found when processing input" and the raw
// stderr (including hex addresses + an exit code like 3199971767) lands in
// a user-facing modal — violating the "every user-visible error passes
// through friendlyError()" rule. Three layers of hardening here:
//   1. Reject recordings below MIN_WEBM_BYTES before ffmpeg even runs — a
//      sub-threshold blob is "no audio captured", not a transcription error.
//   2. Pass +discardcorrupt / ignore_err to ffmpeg so a trailing partial
//      cluster doesn't kill a recording that had real speech in it.
//   3. Classify ffmpeg failures into stable error codes (transcribe:empty,
//      transcribe:corrupt, transcribe:ffmpeg, transcribe:whisper) so the
//      renderer maps them to friendly copy without brittle string-scanning.
// Do NOT lower MIN_WEBM_BYTES below ~2 KB — an opus webm with zero speech
// is ~1-2 KB of header + cluster metadata. Anything smaller is genuinely
// empty and whisper would just return [BLANK_AUDIO] after a ~1 s spin-up.
const MIN_WEBM_BYTES = 2048;

// Build a short whisper --prompt seed from the active brand's config. This
// biases the decoder toward brand/product names + ad-platform jargon so
// "Klaviyo" stops coming back as "clavio" and "Merlin" doesn't turn into
// "Marlin". Whisper's prompt context window caps at ~224 tokens; we stay
// well under that with a single English sentence, so there's no token-budget
// pressure. Runs synchronously on the main-process side and is cheap (reads
// two small JSON files), so the extra latency is <1 ms vs. the whisper-cli
// spawn time of ~150 ms. Returns '' if no usable context — in that case the
// --prompt flag is omitted entirely rather than sending an empty string,
// which whisper-cli treats as "no seed" but logs a warning on some builds.
function buildWhisperSeed() {
  try {
    let activeBrand = '';
    try { activeBrand = readState().activeBrand || ''; } catch {}
    const cfg = activeBrand ? readBrandConfig(activeBrand) : readConfig();
    const bits = [];
    // Brand name: dashes/underscores → spaces, Title Case. Whisper already
    // handles common brand terms well; this just locks the user's chosen
    // spelling against phonetic near-misses.
    if (activeBrand) {
      const pretty = activeBrand.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      bits.push(pretty);
    }
    if (cfg && typeof cfg.productName === 'string' && cfg.productName.trim()) {
      bits.push(cfg.productName.trim());
    }
    if (cfg && typeof cfg.vertical === 'string' && cfg.vertical.trim()) {
      bits.push(cfg.vertical.trim());
    }
    if (bits.length === 0) return '';
    // Ad-platform jargon we know whisper mangles on tiny.en; small.en-q5_1
    // still benefits from the seed for the less-common ones (Klaviyo, Etsy).
    // Keep the list short — bloating the prompt hurts more than it helps.
    const platforms = 'Merlin, Meta, TikTok, Shopify, Klaviyo, Etsy, Reddit, ROAS, CTR, CPC.';
    const seed = `The user is discussing their brand ${bits.join(', ')}. Platforms: ${platforms}`;
    // Safety cap: trim to 400 chars (~100 tokens) to stay well under whisper's
    // context budget. Brand configs shouldn't produce anything this long, but
    // a misconfigured productName could.
    return seed.length > 400 ? seed.slice(0, 400) : seed;
  } catch {
    return '';
  }
}

async function transcribeAudioImpl(audioBytes) {
  if (!Array.isArray(audioBytes) || audioBytes.length === 0) {
    return { error: 'transcribe:empty', errorDetail: 'No audio data received' };
  }
  if (audioBytes.length < MIN_WEBM_BYTES) {
    return { error: 'transcribe:empty', errorDetail: `Recording too short (${audioBytes.length} bytes)` };
  }
  if (audioBytes.length > 50 * 1024 * 1024) {
    return { error: 'transcribe:too-large', errorDetail: 'Audio too large (>50MB)' };
  }

  const { spawn } = require('child_process');
  const isWin = process.platform === 'win32';
  // Bounded wall-clock for the two voice subprocesses so a wedged process can
  // never hang the transcribe-audio IPC (see the spawn-site REGRESSION GUARDs
  // below). Generous relative to real dictation turns (<30s @ 16kHz): ffmpeg
  // downmix is near-instant; whisper greedy-decode is the slow half.
  const FFMPEG_TIMEOUT_MS = 30000;
  const WHISPER_TIMEOUT_MS = 120000;

  // Resolve paths: check install dir first (bundled), fall back to workspace
  const findTool = (name) => {
    const installPath = path.join(appInstall, '.claude', 'tools', name);
    if (fs.existsSync(installPath)) return installPath;
    const workspacePath = path.join(appRoot, '.claude', 'tools', name);
    if (fs.existsSync(workspacePath)) return workspacePath;
    return null;
  };

  const ffmpegPath = findTool(isWin ? 'ffmpeg.exe' : 'ffmpeg');
  const whisperBin = findTool(isWin ? 'whisper-cli.exe' : 'whisper-cli');
  // ggml-small.en-q5_1 (~181 MB quantized) replaces tiny.en (~78 MB) as of
  // v1.12.1. Word-error-rate drops ~40% on conversational speech in exchange
  // for ~140 MB extra install size — critical for Merlin because brand names,
  // product names, and ad-platform jargon get mangled at tiny.en's recall.
  // Paired with --initial-prompt below (brand/product seeding), the combined
  // accuracy bump is larger than the model swap alone would buy.
  const modelPath = findTool('ggml-small.en-q5_1.bin');

  // Voice binaries are bundled with the installer under
  // <appInstall>/.claude/tools/ (see release.yml's "Bundle voice tools" step
  // and package.json's extraResources). If any are missing here, the install
  // is damaged — tell the user to reinstall rather than silently degrading.
  const missing = [];
  if (!ffmpegPath) missing.push('audio transcoder');
  if (!whisperBin) missing.push('speech engine');
  if (!modelPath)  missing.push('voice model');
  if (missing.length > 0) {
    return {
      error: 'transcribe:missing-tools',
      errorDetail: `Voice input is unavailable — ${missing.join(', ')} missing from install. Reinstall Merlin to restore.`,
    };
  }

  // Write webm to temp, then transcode to wav
  const tmp = os.tmpdir();
  const id = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const webmPath = path.join(tmp, `merlin-stt-${id}.webm`);
  const wavPath = path.join(tmp, `merlin-stt-${id}.wav`);

  try {
    fs.writeFileSync(webmPath, Buffer.from(audioBytes));
  } catch (err) {
    return { error: 'transcribe:ffmpeg', errorDetail: `Failed to write audio: ${err.message}` };
  }

  try {
    // 1. ffmpeg: webm/opus → 16kHz mono 16-bit PCM WAV (whisper.cpp's required format)
    //    +discardcorrupt / -err_detect ignore_err let ffmpeg salvage a recording
    //    whose tail cluster got truncated by a mid-timeslice stop. Without these,
    //    a single bad frame at the end of an otherwise-good recording bombs the
    //    whole transcription — the exact failure mode in the EBML-header incident.
    const ffStderr = await new Promise((resolve, reject) => {
      const args = [
        '-y', '-loglevel', 'error',
        '-fflags', '+discardcorrupt',
        '-err_detect', 'ignore_err',
        '-i', webmPath,
        '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le',
        wavPath,
      ];
      // REGRESSION GUARD (2026-06-30, message-integrity sweep): both voice
      // spawns (ffmpeg here + whisper-cli below) MUST carry a timeout. Without
      // one, a wedged process (AV filter-driver interference on Windows is the
      // documented case) never fires 'close'/'error', so this Promise never
      // settles → the transcribe-audio IPC hangs forever, the desktop mic stays
      // stuck in "transcribing", the PWA transcription reply never sends, and
      // the temp files leak. Node's `timeout` kills with `killSignal` and then
      // fires 'close' with code=null, which the handler below rejects — settling
      // the promise. SIGKILL because a truly wedged process can ignore SIGTERM.
      const ff = spawn(ffmpegPath, args, { windowsHide: true, timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL' });
      // Resource hygiene: track the transcode child so the before-quit
      // sweep can kill it instead of leaving an orphan ffmpeg.
      activeChildProcesses.add(ff);
      ff.on('exit', () => activeChildProcesses.delete(ff));
      let stderr = '';
      ff.stderr.on('data', (d) => { stderr += d.toString(); });
      ff.on('close', (code) => {
        if (code === 0) resolve(stderr);
        else {
          const lower = stderr.toLowerCase();
          // EBML / invalid-data / moov signatures mean the recording is
          // unrecoverable — classify as corrupt so the renderer shows the
          // "couldn't catch that" message instead of a raw exit code.
          const corrupt = /ebml|invalid data|moov atom|header parsing|no such file/i.test(lower);
          reject({
            code: corrupt ? 'transcribe:corrupt' : 'transcribe:ffmpeg',
            detail: `ffmpeg exit ${code}: ${stderr.slice(0, 500)}`,
          });
        }
      });
      ff.on('error', (err) => reject({ code: 'transcribe:ffmpeg', detail: String(err && err.message ? err.message : err) }));
    });
    void ffStderr;

    // Belt-and-braces: ffmpeg with ignore_err can exit 0 on a 0-byte wav.
    // Fail fast with an "empty" classification rather than letting whisper
    // spin up on silence.
    try {
      const wavStat = fs.statSync(wavPath);
      if (wavStat.size < 44) {
        return { error: 'transcribe:empty', errorDetail: `wav too small (${wavStat.size} bytes)` };
      }
    } catch (err) {
      return { error: 'transcribe:ffmpeg', errorDetail: `wav stat failed: ${err.message}` };
    }

    // 2. whisper-cli: wav → transcript on stdout
    // Flags: -nt (no timestamps), -np (no progress), -l en (English)
    //        --prompt <text> (brand/product seed — biases the decoder toward
    //        names whisper would otherwise mis-hear: "Klaviyo" → "clavio",
    //        brand names → phonetic garbage, product SKUs → word salad).
    //        The seed is built from whatever brand context we can resolve
    //        without blocking on a binary call — live platform inventory is
    //        too slow to fetch here. Malformed/empty seed → flag is skipped.
    //
    // PERF (2026-04-20): -bs 1 forces greedy decoding (beam size 1); default
    // is a 5-beam search, which roughly 2-3x's inference time. On short
    // dictation turns (<30 s at 16 kHz) paired with brand-prompt seeding,
    // WER rises ~2-3 % relative — well below the "user notices a typo"
    // threshold for casual dictation. -t caps threads so we don't
    // oversubscribe on high-core laptops (which actually *slows* whisper-cli
    // because of ggml's thread-fanout overhead on cache-light workloads).
    // 4 is the documented sweet spot for whisper.cpp on consumer hardware.
    // REGRESSION GUARD (2026-04-20): do not remove -nt/-np/-l en — those
    // three are load-bearing. -nt elides timestamp tokens we don't parse,
    // -np suppresses a progress line that pollutes stdout, -l en skips
    // language auto-detection (saves another ~200 ms and avoids the
    // accent-vs-non-English false positive whisper-cli trips on sometimes).
    const promptSeed = buildWhisperSeed();
    const transcript = await new Promise((resolve, reject) => {
      const args = ['-m', modelPath, '-f', wavPath, '-nt', '-np', '-l', 'en', '-bs', '1', '-t', '4'];
      if (promptSeed) { args.push('--prompt', promptSeed); }
      // REGRESSION GUARD (2026-06-30, message-integrity sweep): timeout mandatory
      // — see the ffmpeg spawn above. A wedged whisper-cli on a pathological wav
      // would otherwise hang the transcribe-audio IPC forever.
      const w = spawn(whisperBin, args, { windowsHide: true, timeout: WHISPER_TIMEOUT_MS, killSignal: 'SIGKILL' });
      // Resource hygiene: track the whisper child so the before-quit
      // sweep can kill it instead of leaving an orphan whisper-cli.
      activeChildProcesses.add(w);
      w.on('exit', () => activeChildProcesses.delete(w));
      let stdout = '';
      let stderr = '';
      w.stdout.on('data', (d) => { stdout += d.toString(); });
      w.stderr.on('data', (d) => { stderr += d.toString(); });
      w.on('close', (code) => {
        if (code === 0) resolve(stdout.trim());
        else reject({ code: 'transcribe:whisper', detail: `whisper exit ${code}: ${stderr.slice(0, 500)}` });
      });
      w.on('error', (err) => reject({ code: 'transcribe:whisper', detail: String(err && err.message ? err.message : err) }));
    });

    // whisper-cli sometimes prefixes lines with "[BLANK_AUDIO]" or logs,
    // AND ggml-small.en-q5_1 (plus tiny.en) hallucinates subtitle-watermark
    // lines like "Subs by www.zeoranger.co.uk" / "Thanks for watching!"
    // when the audio is silence or low-SNR. Both classes of noise are
    // stripped by `cleanWhisperTranscript` — see app/whisper-transcript-clean.js
    // for the full rationale. If the sanitizer leaves an empty string,
    // surface it as `transcribe:empty` so the renderer coaches the retry
    // instead of silently injecting the watermark into chat.
    const cleaned = cleanWhisperTranscript(transcript);
    if (!cleaned) {
      return { error: 'transcribe:empty', errorDetail: 'No speech detected (only whisper diagnostics or subtitle-watermark hallucination)' };
    }
    return { transcript: cleaned };
  } catch (err) {
    if (err && typeof err.code === 'string' && err.code.startsWith('transcribe:')) {
      console.warn('[transcribe]', err.code, err.detail);
      return { error: err.code, errorDetail: err.detail };
    }
    const detail = String(err && err.message ? err.message : err);
    console.warn('[transcribe] unknown failure:', detail);
    return { error: 'transcribe:ffmpeg', errorDetail: detail };
  } finally {
    try { fs.unlinkSync(webmPath); } catch {}
    try { fs.unlinkSync(wavPath); } catch {}
  }
}

ipcMain.handle('transcribe-audio', async (_, audioBytes) => transcribeAudioImpl(audioBytes));

// Caption burn-in orchestration lives in app/captions.js; the MCP
// captions tool in mcp-tools.js calls burnCaptions() directly. The old
// 'burn-captions' IPC handler had no invoker and was removed in the
// 2026-07 audit.

// §2.6: OS-level microphone permission status + request.
//
// Why this exists even though setPermissionCheckHandler already allows `microphone`:
//   Electron's permission handlers govern CHROMIUM's internal gate. On macOS
//   the OS also maintains its own TCC database (System Settings > Privacy &
//   Security > Microphone). If the user denied it there — or never saw the
//   prompt because a prior launch crashed before the first getUserMedia —
//   getUserMedia throws NotAllowedError with no distinguishable error code,
//   leaving the renderer unable to tell "user said no in the system prompt"
//   apart from "Chromium denied it" or "mic hardware missing."
//
// These IPCs let the renderer:
//   (a) pre-check the TCC state before showing the record button, so we can
//       render a "Enable mic in System Settings" card up-front instead of a
//       failed record attempt.
//   (b) trigger the native TCC prompt exactly once on first-use, so users
//       who never saw the initial dialog get a fresh chance to grant.
//
// Windows / Linux: Electron reports 'granted' unconditionally (the OS has no
// per-app mic ACL on Win10 outside Store apps, and on Linux PipeWire/PulseAudio
// aren't gated by the app layer). These handlers simply return success on
// those platforms so the renderer flow is uniform.
ipcMain.handle('mic-permission-status', async () => {
  try {
    if (process.platform !== 'darwin') return { status: 'granted', platform: process.platform };
    if (!systemPreferences || typeof systemPreferences.getMediaAccessStatus !== 'function') {
      return { status: 'unknown', platform: 'darwin', reason: 'api-missing' };
    }
    const status = systemPreferences.getMediaAccessStatus('microphone');
    // Possible values: 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'
    return { status: status || 'unknown', platform: 'darwin' };
  } catch (e) {
    return { status: 'unknown', platform: process.platform, error: e && e.message };
  }
});

ipcMain.handle('mic-permission-request', async () => {
  try {
    if (process.platform !== 'darwin') return { granted: true, platform: process.platform };
    if (!systemPreferences || typeof systemPreferences.askForMediaAccess !== 'function') {
      return { granted: false, platform: 'darwin', reason: 'api-missing' };
    }
    // Returns a Promise<boolean>. If the status was 'denied' or 'restricted'
    // the prompt does NOT re-appear — the OS silently returns false and the
    // user must toggle it in System Settings. The renderer should surface a
    // "Open System Settings > Privacy > Microphone" link on false.
    const granted = await systemPreferences.askForMediaAccess('microphone');
    return { granted: !!granted, platform: 'darwin' };
  } catch (e) {
    return { granted: false, platform: process.platform, error: e && e.message };
  }
});

// Open Mac's TCC settings pane directly. Handy after `mic-permission-request`
// returns false — lets the user flip the toggle without hunting through menus.
ipcMain.handle('mic-permission-open-settings', async () => {
  try {
    if (process.platform === 'darwin') {
      if (_openSystemPrefsDeepLink('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')) {
        return { ok: true };
      }
      return { ok: false, reason: 'open-failed' };
    }
    if (process.platform === 'win32') {
      if (_openSystemPrefsDeepLink('ms-settings:privacy-microphone')) {
        return { ok: true };
      }
      return { ok: false, reason: 'open-failed' };
    }
    return { ok: false, reason: 'unsupported-platform' };
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
});

// Voice tools (ffmpeg, whisper-cli, ggml-small.en-q5_1.bin) are bundled into the
// Electron installer at build time — see "Bundle voice tools" in
// autocmo-core/.github/workflows/release.yml and package.json extraResources.
// The runtime no longer fetches anything; transcribe-audio just uses the
// binaries already sitting in <appInstall>/.claude/tools/.

// ── Voice Output: Kokoro TTS ─────────────────────────────────
// On-device text-to-speech via kokoro-js (wraps HuggingFace transformers.js
// + onnxruntime-node). Verified to load with Electron 41's Node 24 ABI
// without electron-rebuild — the prebuilt onnxruntime-node binary is
// ABI-compatible out of the box. If that ever changes on a future Electron
// bump, we'd pivot to the WASM backend (env.backends.onnx.wasm) — no
// integration code here would need to change beyond the init.
//
// Model: onnx-community/Kokoro-82M-v1.0-ONNX (q8 quantized, ~92 MB).
// First speak triggers a one-time download to .claude/tools/kokoro-cache/
// with progress events streamed to the renderer. Subsequent synths are
// instant-init (~700ms) + ~2-3s per insight on a modern CPU.
//
// Voices: only bm_george (British male, en-gb) wired in v1. The voice file
// is already bundled inside the base model — adding Lewis / Fenrir / etc.
// later is a one-line change in the renderer's voice picker. No extra
// download.
const KOKORO_DEFAULT_VOICE = 'bm_george';

// Pick the fastest ONNX Runtime Execution Provider available on this OS.
// DirectML (Windows) and CoreML (macOS) drop first-chunk latency from the
// 2–3 s CPU baseline to ~400–700 ms on typical laptops. Linux stays on CPU
// because the prebuilt binary doesn't ship CUDA and most users won't have it.
function getTtsDevice() {
  if (process.platform === 'win32') return 'dml';
  if (process.platform === 'darwin') return 'coreml';
  return 'cpu';
}

// ─────────────────────────────────────────────────────────────
// TTS runs in a child utility process (app/tts-worker.js). The main
// process MUST NOT block on ONNX inference or phonemization — it pumps
// the Windows message loop, and any stall there is what caused the
// "Not Responding" flag during synthesis. The utility process owns
// kokoro-js + @huggingface/transformers + onnxruntime-node; main only
// routes messages and forwards chunks to the active renderer.
// ─────────────────────────────────────────────────────────────
let _ttsWorker = null;
let _ttsWorkerReady = null;        // resolves when the worker emits { type: "ready" } after init
let _currentSynthSender = null;    // webContents for the in-flight speak-text (chunk destination)
let _currentSynthReqId = 0;        // tracks the reqId of the in-flight synth so crash/exit messages
                                   // carry the ID — without it the renderer's per-request guard drops
                                   // the final packet on the floor, leaking the listener + blob URLs.

// ── Filler phrase pre-synthesis ──────────────────────────────────
// Short "thinking" phrases pre-rendered at boot and played on send while
// Claude's response is still generating. Masks the ~500-2000 ms TTFB gap
// between user sending and the first real voice chunk, keeping the flow
// conversational instead of eerily silent.
//
// Collectors intercept chunks/final for filler reqIds BEFORE the
// renderer-forward path so nothing leaks to window listeners. Filler
// reqIds are negative — speak-text uses positive monotonic IDs, so there
// is no collision risk.
const _fillerCollectors = new Map();  // reqId → { chunks, resolve, reject }
let _fillerReqSeq = 0;                // decremented (-1, -2, ...) per filler synth
const _fillerCache = [];              // Array<Array<Buffer>> — one entry per prewarmed phrase
const FILLER_PHRASES = [
  'Got it, one sec.',
  'Okay, let me take a look.',
  'Mm, checking now.',
];

function spawnTtsWorker() {
  if (_ttsWorker) return _ttsWorker;
  const { utilityProcess } = require('electron');
  const workerPath = path.join(__dirname, 'tts-worker.js');
  _ttsWorker = utilityProcess.fork(workerPath, [], {
    serviceName: 'merlin-tts',
    stdio: 'inherit',
  });

  _ttsWorker.on('message', (msg) => {
    if (!msg || typeof msg.type !== 'string') return;
    const sendToRenderer = (channel, payload) => {
      if (_currentSynthSender && !_currentSynthSender.isDestroyed()) {
        _currentSynthSender.send(channel, payload);
      }
    };
    // Progress events fire during the at-boot prewarm, well before any
    // speak-text IPC sets `_currentSynthSender` — so we broadcast them to
    // the main window instead. Without this, the first-run 92 MB model
    // download is invisible to the user.
    const sendProgress = (payload) => {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send('voice-output-progress', payload);
      }
    };
    if (msg.type === 'progress') {
      sendProgress({
        stage: 'init',
        file: msg.file,
        loaded: msg.loaded,
        total: msg.total,
        progress: msg.progress,
        status: msg.status,
      });
    } else if (msg.type === 'chunk') {
      // Filler pre-synth intercept: collect chunks in-process instead of
      // forwarding to a renderer. Negative reqIds are filler-only.
      const fc = _fillerCollectors.get(msg.reqId);
      if (fc) {
        if (msg.audio) {
          const buf = Buffer.isBuffer(msg.audio) ? msg.audio : Buffer.from(msg.audio);
          fc.chunks.push(buf);
        }
        return;
      }
      sendToRenderer('voice-output-chunk', {
        requestId: msg.reqId,
        seq: msg.seq,
        audio: msg.audio,
        final: false,
      });
    } else if (msg.type === 'final') {
      const fc = _fillerCollectors.get(msg.reqId);
      if (fc) {
        _fillerCollectors.delete(msg.reqId);
        if (msg.aborted) fc.reject(new Error('filler synth aborted'));
        else if (msg.error) fc.reject(new Error(msg.error));
        else fc.resolve(fc.chunks);
        return;
      }
      sendToRenderer('voice-output-chunk', {
        requestId: msg.reqId,
        seq: msg.seq || 0,
        audio: null,
        final: true,
        aborted: !!msg.aborted,
        error: msg.error,
      });
      // Only reset the tracker if this final belongs to the CURRENT session.
      // When a new speak-text (or stream-start) preempts a prior one, the
      // worker emits a final+aborted for the old reqId AFTER we've already
      // pointed the tracker at the new reqId — resetting unconditionally
      // here would strand the new session with no sender, so its chunks
      // would be dropped. This guard is the fix for that race.
      if (msg.reqId === _currentSynthReqId) {
        _currentSynthSender = null;
        _currentSynthReqId = 0;
      }
    } else if (msg.type === 'error') {
      // Fall back to the tracked reqId when the worker didn't attach one
      // (e.g. init-time error before the first synth). Without a requestId
      // the renderer ignores the message and leaks its listener.
      const errReqId = typeof msg.reqId === 'number' ? msg.reqId : _currentSynthReqId;
      const fc = _fillerCollectors.get(errReqId);
      if (fc) {
        _fillerCollectors.delete(errReqId);
        fc.reject(new Error(msg.message || 'filler synth failed'));
        console.error('[tts] filler synth error:', msg.message);
        return;
      }
      sendToRenderer('voice-output-chunk', {
        requestId: errReqId,
        final: true,
        error: msg.message,
      });
      console.error('[tts] worker error:', msg.message);
      // Same race guard as the 'final' branch — don't strand a newer session.
      if (errReqId === _currentSynthReqId) {
        _currentSynthSender = null;
        _currentSynthReqId = 0;
      }
    }
  });

  _ttsWorker.on('exit', (code) => {
    console.warn('[tts] worker exited with code', code);
    if (_currentSynthSender && !_currentSynthSender.isDestroyed()) {
      _currentSynthSender.send('voice-output-chunk', {
        requestId: _currentSynthReqId,
        final: true,
        error: 'voice worker exited',
      });
    }
    _ttsWorker = null;
    _ttsWorkerReady = null;
    _currentSynthSender = null;
    _currentSynthReqId = 0;
  });

  return _ttsWorker;
}

// Lazy + idempotent. Fires the init handshake exactly once per worker
// lifetime; subsequent calls return the cached promise so speak-text and
// the at-boot prewarm both converge on a single model load.
async function ensureTtsReady() {
  if (_ttsWorkerReady) return _ttsWorkerReady;
  const worker = spawnTtsWorker();
  const cacheDir = path.join(appRoot, '.claude', 'tools', 'kokoro-cache');
  try { fs.mkdirSync(cacheDir, { recursive: true }); } catch {}
  _ttsWorkerReady = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      worker.off('message', onMsg);
      reject(new Error('tts worker init timeout (120s)'));
    }, 120000);
    const onMsg = (msg) => {
      if (msg && msg.type === 'ready') {
        clearTimeout(timeout);
        worker.off('message', onMsg);
        resolve(true);
      } else if (msg && msg.type === 'error') {
        clearTimeout(timeout);
        worker.off('message', onMsg);
        reject(new Error(msg.message || 'tts worker init failed'));
      }
    };
    worker.on('message', onMsg);
    worker.postMessage({ type: 'init', cacheDir, device: getTtsDevice() });
  });
  return _ttsWorkerReady;
}

// Fire-and-forget: main resolves the IPC as soon as the worker accepts the
// synth request. Chunks stream back asynchronously on `voice-output-chunk`,
// the renderer plays them as they arrive. Last-writer-wins — a new synth
// or stop-speaking invalidates any in-flight run by flipping the worker's
// current-token, so stray chunks are suppressed before they're sent.
ipcMain.handle('speak-text', async (event, args) => {
  const text = args && typeof args.text === 'string' ? args.text.trim() : '';
  const voice = (args && args.voice) || KOKORO_DEFAULT_VOICE;
  const requestId = args && typeof args.requestId === 'number' ? args.requestId : 0;
  if (!text) return { error: 'empty text' };
  if (text.length > 5000) return { error: 'text too long (5000 char max)' };

  try {
    await ensureTtsReady();
  } catch (err) {
    console.error('[tts] ensureTtsReady failed:', err);
    return { error: String(err && err.message ? err.message : err) };
  }

  // Abort any prior synth before re-pointing the sender — otherwise late
  // chunks from the previous synth could leak to whatever renderer is now
  // "current" for the new one.
  _ttsWorker.postMessage({ type: 'abort' });
  _currentSynthSender = event.sender;
  _currentSynthReqId = requestId;
  _ttsWorker.postMessage({ type: 'synth', reqId: requestId, text, voice });
  return { success: true };
});

ipcMain.handle('stop-speaking', () => {
  if (_ttsWorker) _ttsWorker.postMessage({ type: 'abort' });
  _currentSynthSender = null;
  return { stopped: true };
});

// ── Streaming-text TTS ──────────────────────────────────────────
// Companion to `speak-text`. The renderer opens a session at the start of a
// Claude response, pushes complete sentences via `append` as the stream
// arrives, and calls `end` when the response is done. Chunks flow back on
// the same `voice-output-chunk` channel, so the renderer's chunk handler
// doesn't care whether they came from a one-shot or a streaming session.
//
// The three handlers share one invariant: every append/end is a no-op on
// the worker side unless there's a live session with the same reqId. That
// keeps late IPC from a cancelled session from bleeding into the next one.

ipcMain.handle('speak-text-stream-start', async (event, args) => {
  const requestId = args && typeof args.requestId === 'number' ? args.requestId : 0;
  const voice = (args && args.voice) || KOKORO_DEFAULT_VOICE;
  try {
    await ensureTtsReady();
  } catch (err) {
    console.error('[tts] ensureTtsReady failed:', err);
    return { error: String(err && err.message ? err.message : err) };
  }
  // Abort any prior job (one-shot or stream) before repointing the sender.
  // Mirrors the one-shot path and ensures late chunks from the prior job
  // land on the correct per-reqId renderer listener.
  _ttsWorker.postMessage({ type: 'abort' });
  _currentSynthSender = event.sender;
  _currentSynthReqId = requestId;
  _ttsWorker.postMessage({ type: 'stream-start', reqId: requestId, voice });
  return { success: true };
});

ipcMain.handle('speak-text-stream-append', (_event, args) => {
  const requestId = args && typeof args.requestId === 'number' ? args.requestId : 0;
  const text = args && typeof args.text === 'string' ? args.text : '';
  // Per-append length cap: a single "sentence" longer than the one-shot
  // 5000-char limit would blow past Kokoro's attention window anyway. The
  // renderer's splitter already enforces sentence boundaries, so this is
  // defence-in-depth for malformed callers.
  if (!text || text.length > 5000) return { error: 'invalid append' };
  if (!_ttsWorker || _currentSynthReqId !== requestId) return { error: 'no active stream' };
  _ttsWorker.postMessage({ type: 'stream-append', reqId: requestId, text });
  return { success: true };
});

ipcMain.handle('speak-text-stream-end', (_event, args) => {
  const requestId = args && typeof args.requestId === 'number' ? args.requestId : 0;
  if (!_ttsWorker || _currentSynthReqId !== requestId) return { error: 'no active stream' };
  _ttsWorker.postMessage({ type: 'stream-end', reqId: requestId });
  return { success: true };
});

// Pre-synthesize a single phrase in-process. Uses a negative reqId so chunks
// are caught by _fillerCollectors instead of forwarded to a renderer.
function synthFillerChunks(text) {
  return new Promise((resolve, reject) => {
    if (!_ttsWorker) { reject(new Error('tts worker not ready')); return; }
    const reqId = --_fillerReqSeq;  // -1, -2, -3...
    _fillerCollectors.set(reqId, { chunks: [], resolve, reject });
    _ttsWorker.postMessage({ type: 'synth', reqId, text, voice: KOKORO_DEFAULT_VOICE });
  });
}

// Run once the TTS worker is warm. Synthesizes the filler bank serially so
// we don't step on any user-initiated synth (the worker's abort semantics
// would kill our own earlier phrase if we parallelized).
async function prewarmFillers() {
  if (_fillerCache.length) return;  // idempotent
  for (const phrase of FILLER_PHRASES) {
    try {
      const chunks = await synthFillerChunks(phrase);
      if (chunks && chunks.length) _fillerCache.push(chunks);
    } catch (err) {
      // One phrase failing isn't fatal — just means the cache is smaller.
      // The renderer's filler-is-optional gate tolerates an empty cache.
      console.warn('[tts] filler prewarm failed:', phrase, err && err.message ? err.message : err);
    }
  }
  console.log(`[tts] filler cache ready: ${_fillerCache.length}/${FILLER_PHRASES.length}`);
}

// Renderer asks for a random filler on each send. Returns an array of WAV
// chunk buffers (usually 1 for these short phrases) or null if no cache.
ipcMain.handle('get-filler-audio', () => {
  if (_fillerCache.length === 0) return { audio: null };
  const pick = _fillerCache[Math.floor(Math.random() * _fillerCache.length)];
  return { audio: pick };
});

ipcMain.handle('open-claude-download', () => { openExternalSafe('https://claude.ai/download'); });
ipcMain.handle('open-external-url', (_, url) => {
  openExternalSafe(url);
});
ipcMain.handle('open-merlin-folder', () => { shell.openPath(appRoot); });

// Open a generated agency report. The renderer builds the report HTML
// (buildReportHtml) but CANNOT open it itself: setWindowOpenHandler denies
// every renderer window.open by design ("Never open new Electron windows"), so
// window.open() returns null 100% of the time and the old code mislabeled it as
// a popup blocker. Main writes the report to a temp .html file and opens it with
// the OS default browser via shell.openPath — nothing a popup blocker can stop.
// The HTML is our own (no inline handlers, brand data escaped in buildReportHtml).
// It carries sensitive aggregated revenue data, so it is written into a per-call
// 0700 temp subdir with a 0600 file (not world-readable on a shared /tmp) and the
// whole subdir is best-effort removed ~60s later, once the browser has loaded it,
// so reports never accumulate in tmpdir (Gitar #288).
ipcMain.handle('open-agency-report', async (_, html) => {
  try {
    if (typeof html !== 'string' || !html.trim()) return { ok: false, error: 'The report came back empty.' };
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'merlin-report-'));
    const file = path.join(dir, `Merlin-Report-${Date.now()}.html`);
    await fs.promises.writeFile(file, html, { encoding: 'utf8', mode: 0o600 });
    const err = await shell.openPath(file); // '' on success, a message on failure
    setTimeout(() => { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }, 60000);
    if (err) return { ok: false, error: err };
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Could not open the report.' };
  }
});

// ── Spell SKILL.md builder ──────────────────────────────────
//
// The spell SKILL.md body has a specific structure that matters for
// brand-locked reliability:
//
//   1. Frontmatter (name / description / cronExpression) — consumed by
//      Claude Code's scheduler.
//   2. Brand Lock section — if brandName is set, injects literal MCP call
//      examples with the brand already filled in. The old format ("Brand:
//      acme-labs" as prose) left brand as a documentation note that Claude
//      sometimes failed to translate into the `brand:` argument on tool
//      calls, producing empty-data dashboards. The new format shows Claude
//      the exact call shape and tells it verbatim that brand is required on
//      every brand-scoped tool — combined with runBinary's hard-refuse
//      guard in mcp-tools.js, this makes "brand forgotten" impossible.
//   3. First-run showcase block — walks Claude through the first run so the
//      user sees the output in narrative form (unchanged from prior design).
//   4. Spell body — the original template prompt.
//
// The MCP examples only list brand-scoped tools. Voice/subscription etc.
// are intentionally omitted from the Brand Lock block because they are
// brand-agnostic — listing them would suggest brand is required there,
// which would be wrong.
//
// The marker string "<!-- merlin-skill-v2 -->" is written as the first line
// of the body so migrateLegacySkills() can distinguish freshly-written
// skills from legacy/hand-edited ones without parsing prose. Both the
// marker constant and the YAML/markdown escapers live in spell-skill-md.js
// so the SKILL.md construction is testable without Electron — see
// spell-skill-md.test.js for the YAML-injection regression suite.
const {
  buildSkillBody,
  SKILL_BODY_MARKER,
} = require('./spell-skill-md');

// Move orphaned dashboard artifacts from the legacy tools/results/ location
// into the workspace's main results/_legacy/ folder. Runs once per install,
// gated by `_legacyResultsMigrated` in merlin-config.json.
//
// Before v1.0.7 the Go binary resolved `outputDir` relative to its exe
// directory, so dashboard files landed at:
//
//     {workspace}/.claude/tools/results/dashboard_*.json
//
// After v1.0.7 they land in the workspace-level `results/` dir where the
// Electron perf bar reads from. This migration relocates the stale files so
// the old directory doesn't sit there as an orphan. Files go into a
// `_legacy/` subfolder rather than the top-level `results/` so they don't
// get picked up by computePerfSummary's "latest dashboard" scan — those
// files are ambiguous (no brand scoping) and using them would show wrong
// totals on the bar.
// Recover brand files (ads-live.json, activity.jsonl) that the pre-fix binary
// wrote to the wrong location. See the REGRESSION GUARD in refresh-live-ads.
//
// The bug: main.js wrote a tmp config to os.tmpdir(), the Go binary derived
// projectRoot = filepath.Dir³(tmpPath), which landed in the grandparent of
// the system temp folder (e.g. C:\Users\<user>\AppData on Windows). Any
// brand file the binary tried to write ended up at
// `<AppData>/assets/brands/<brand>/*` — invisible to the app, which reads
// from `<appRoot>/assets/brands/<brand>/*`.
//
// This migration scans a small set of plausible stray locations and moves
// any files it finds into the correct workspace path. Runs once per install
// (gated by _strayBrandFilesMigrated in merlin-config.json). Non-destructive:
// only moves files whose destination doesn't exist OR is older than the
// stray copy, so we never clobber fresher workspace data.
function migrateStrayBrandFiles() {
  const cfg = readConfig();
  if (cfg._strayBrandFilesMigrated === 1) return { skipped: true };

  // Candidate stray roots. `os.tmpdir()` is `.../Temp` on Windows, so the
  // buggy Dir³ computation gave us `.../Temp/../../` ≈ `%LOCALAPPDATA%\..\..`.
  // The stray files we've actually observed in the wild live at
  // `%USERPROFILE%\AppData\assets\brands\*`, which corresponds to the user's
  // %LOCALAPPDATA% grandparent. Add a few variants to cover macOS and Linux.
  const home = os.homedir();
  const candidates = [
    path.join(home, 'AppData', 'assets', 'brands'),              // Windows
    path.join(home, 'AppData', 'Local', 'assets', 'brands'),     // Windows (deeper tmpdir)
    path.join('/', 'var', 'assets', 'brands'),                   // Linux /tmp → /var
    path.join('/', 'private', 'var', 'folders', 'assets', 'brands'), // macOS
  ];

  const validBrand = /^[a-z0-9_-]+$/i;
  const safeNames = new Set(['ads-live.json', 'activity.jsonl']);
  let moved = 0, kept = 0;

  for (const strayRoot of candidates) {
    let brandDirs;
    try {
      if (!fs.existsSync(strayRoot)) continue;
      brandDirs = fs.readdirSync(strayRoot, { withFileTypes: true })
        .filter(d => d.isDirectory() && validBrand.test(d.name));
    } catch { continue; }

    for (const dirent of brandDirs) {
      const srcBrandDir = path.join(strayRoot, dirent.name);
      const dstBrandDir = path.join(appRoot, 'assets', 'brands', dirent.name);
      let files;
      try { files = fs.readdirSync(srcBrandDir); } catch { continue; }
      for (const f of files) {
        if (!safeNames.has(f)) continue;
        const src = path.join(srcBrandDir, f);
        const dst = path.join(dstBrandDir, f);
        try {
          const srcStat = fs.statSync(src);
          if (!srcStat.isFile()) continue;
          let dstStat = null;
          try { dstStat = fs.statSync(dst); } catch {}
          // Only overwrite when workspace copy is missing or older. This
          // prevents nuking fresh data with a stale stray snapshot.
          if (dstStat && dstStat.mtimeMs >= srcStat.mtimeMs) { kept++; continue; }
          fs.mkdirSync(dstBrandDir, { recursive: true });
          fs.copyFileSync(src, dst);
          try { fs.unlinkSync(src); } catch {}
          moved++;
        } catch {}
      }
      // Try to remove the empty stray brand dir (ignored if not empty)
      try { fs.rmdirSync(srcBrandDir); } catch {}
    }
    // Try to remove the empty stray brands root
    try { fs.rmdirSync(strayRoot); } catch {}
  }

  try {
    const c = readConfig();
    c._strayBrandFilesMigrated = 1;
    writeConfig(c);
  } catch {}
  appendErrorLog(`${new Date().toISOString()} [stray-brand-migration] moved=${moved} kept=${kept}\n`);
  return { moved, kept };
}

function migrateLegacyResultsDir() {
  const cfg = readConfig();
  if (cfg._legacyResultsMigrated === 1) return { skipped: true };

  const legacyDir = path.join(appRoot, '.claude', 'tools', 'results');
  if (!fs.existsSync(legacyDir)) {
    try { const c = readConfig(); c._legacyResultsMigrated = 1; writeConfig(c); } catch {}
    return { moved: 0, reason: 'no legacy dir' };
  }

  const destDir = path.join(appRoot, 'results', '_legacy');
  let moved = 0, failed = 0;
  try {
    fs.mkdirSync(destDir, { recursive: true });
    // Walk the legacy dir recursively so any brand-scoped subfolders (e.g.
    // `.claude/tools/results/acme-labs/`) get preserved under _legacy/.
    function moveEntry(src, rel) {
      let stat;
      try { stat = fs.statSync(src); } catch { return; }
      if (stat.isDirectory()) {
        let children;
        try { children = fs.readdirSync(src); } catch { return; }
        for (const c of children) moveEntry(path.join(src, c), path.join(rel, c));
        try { fs.rmdirSync(src); } catch {}
        return;
      }
      const destPath = path.join(destDir, rel);
      try {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        // Use rename first (fast, same volume), fall back to copy+unlink
        try { fs.renameSync(src, destPath); }
        catch { fs.copyFileSync(src, destPath); fs.unlinkSync(src); }
        moved++;
      } catch { failed++; }
    }
    for (const name of fs.readdirSync(legacyDir)) {
      moveEntry(path.join(legacyDir, name), name);
    }
    // Remove the now-empty legacy dir so an old binary running briefly
    // before users auto-update won't repopulate an already-abandoned tree.
    try { fs.rmdirSync(legacyDir); } catch {}
  } catch (err) {
    appendErrorLog(`${new Date().toISOString()} [legacy-results] migration failed: ${err.message}\n`);
  }

  try {
    const c = readConfig();
    c._legacyResultsMigrated = 1;
    writeConfig(c);
  } catch {}
  appendErrorLog(`${new Date().toISOString()} [legacy-results] moved=${moved} failed=${failed} src=${legacyDir} dest=${destDir}\n`);
  return { moved, failed };
}

// Migrate legacy SKILL.md files to the brand-locked v2 format. Runs once per
// install, gated by `_brandLockSkillMigration` in merlin-config.json so it's
// idempotent across restarts.
//
// Legacy format (pre-migration) looked like:
//   ---
//   name: merlin-acme-labs-morning-briefing
//   description: Overnight results at 5 AM
//   cronExpression: "0 5 * * 1-5"
//   ---
//
//   Brand: acme-labs
//   Brand assets: assets/brands/acme-labs/
//
//   First-run check: If this is the first time running ...
//
//   {original prompt}
//
// The "First-run check:" sentence is literal and identical across every legacy
// spell, so we use it as a split marker to extract the original prompt. We
// ONLY migrate files that match the full legacy pattern exactly — hand-edits
// between frontmatter and the First-run line cause a clean skip, preserving
// any user customization.
const LEGACY_FIRST_RUN_LINE = 'First-run check: If this is the first time running (no prior results exist for this task), use the best quality settings, narrate each step, show results visually, and end with a summary of what you did and when the next scheduled run is.';

function migrateLegacySkills() {
  const cfg = readConfig();
  if (cfg._brandLockSkillMigration === 1) return { skipped: true, reason: 'already migrated' };

  const tasksRoot = path.join(os.homedir(), '.claude', 'scheduled-tasks');
  if (!fs.existsSync(tasksRoot)) {
    try { const c = readConfig(); c._brandLockSkillMigration = 1; writeConfig(c); } catch {}
    return { migrated: 0, scanned: 0 };
  }

  let scanned = 0, migrated = 0, skipped = 0, errors = 0;
  const errDetails = [];

  let entries;
  try { entries = fs.readdirSync(tasksRoot, { withFileTypes: true }); } catch { return { migrated: 0, scanned: 0 }; }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith('merlin-')) continue;

    const skillPath = path.join(tasksRoot, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillPath)) continue;
    scanned++;

    try {
      const content = fs.readFileSync(skillPath, 'utf8');

      if (content.includes(SKILL_BODY_MARKER)) { skipped++; continue; }

      // Match the ENTIRE legacy body structure in one strict regex. The old
      // create-spell handler emitted exactly:
      //
      //   ---\nname: X\ndescription: Y\ncronExpression: "Z"\n---\n
      //   \nBrand: B\nBrand assets: assets/brands/B/\n
      //   \nFirst-run check: <literal sentence>\n
      //   \n{prompt}\n
      //
      // Any byte outside this skeleton (comments, extra blank lines, edits
      // to the brand block, rewording of the First-run sentence) causes the
      // match to fail and we skip the file — preserving user customizations.
      const legacyPattern = /^---\nname: ([^\n]+)\ndescription: ([^\n]+)\ncronExpression: "([^"]+)"\n---\n\nBrand: ([a-z0-9_-]+)\nBrand assets: assets\/brands\/\4\/\n\nFirst-run check: If this is the first time running \(no prior results exist for this task\), use the best quality settings, narrate each step, show results visually, and end with a summary of what you did and when the next scheduled run is\.\n\n([\s\S]*?)\n?$/;
      const m = content.match(legacyPattern);
      if (!m) { skipped++; continue; }
      const fullTaskId = m[1];
      const description = m[2];
      const cron = m[3];
      const brandName = m[4];
      const originalPrompt = m[5].replace(/\n+$/, '');
      if (!fullTaskId.startsWith('merlin-')) { skipped++; continue; }
      if (!originalPrompt) { skipped++; continue; }

      // Rebuild with v2 format
      const rebuilt = buildSkillBody({ fullTaskId, description, cron, prompt: originalPrompt, brandName });

      // Atomic write: temp + rename so a crash mid-write can't leave a half-written SKILL.md
      const tmpPath = skillPath + '.migrating';
      fs.writeFileSync(tmpPath, rebuilt);
      fs.renameSync(tmpPath, skillPath);
      migrated++;
    } catch (err) {
      errors++;
      errDetails.push(`${entry.name}: ${err.message}`);
    }
  }

  // Persist the migration flag so we don't re-scan every launch
  try {
    const c = readConfig();
    c._brandLockSkillMigration = 1;
    writeConfig(c);
  } catch {}

  // Log the summary so we can see what happened in the error log
  try {
    const summary = `${new Date().toISOString()} [spell-migration] scanned=${scanned} migrated=${migrated} skipped=${skipped} errors=${errors}${errDetails.length ? ' details=' + errDetails.join('; ') : ''}\n`;
    appendErrorLog(summary);
  } catch {}

  return { scanned, migrated, skipped, errors };
}

// SKILL.md construction (frontmatter + brand-lock + first-run block) lives
// in spell-skill-md.js — see that module's REGRESSION GUARD comment for
// the YAML-injection rules pinned by spell-skill-md.test.js.

// ── Spell creation: write SKILL.md + register with daemon (no Claude, no MCP) ──
//
// Two-step deterministic flow:
//   1. Write SKILL.md to ~/.claude/scheduled-tasks/<id>/SKILL.md
//   2. Register the task with Claude Code Desktop's daemon via direct
//      file IO into its scheduled-tasks.json
//
// Until step 2 was added (2026-04-27 RSI), Merlin spells lived on disk as
// SKILL.md folders that the daemon never knew about — so they NEVER fired
// unless the user manually ran `mcp__scheduled-tasks__create_scheduled_task`
// from a separate Claude Code CLI session. The Spellbook UX showed them as
// active and the morning briefings simply never arrived.
//
// Daemon registration is best-effort: when Claude Code Desktop is not
// installed, step 1 still succeeds and the renderer surfaces a friendly
// "install Claude Code Desktop to schedule spells" hint instead of a
// silent failure. Step 2's outcome is returned to the caller as
// `daemon` { ok, action, reason? } so the renderer can decide how loudly
// to surface drift.
ipcMain.handle('create-spell', async (_, taskId, cron, description, prompt, brandName) => {
  try {
    // Validate inputs.
    // Strict task ID shape — alphanumeric + hyphen + underscore only,
    // matches the filesystem slug grammar AND the daemon module's
    // TASK_ID_RE. Rejects path traversal, shell-meta chars, and YAML
    // delimiters before we compose any frontmatter or path.
    if (typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 100) {
      return { success: false, error: 'invalid taskId' };
    }
    if (!/^[a-z0-9_-]+$/i.test(taskId.replace(/^merlin-/, ''))) {
      return { success: false, error: 'invalid taskId' };
    }
    // Delegate to the shared validator in spell-config.js so a cron that
    // passes the test-suite validator also passes at the IPC boundary.
    // See REGRESSION GUARD in spell-config.js at CRON_RE.
    if (!spellConfig.isValidCron(cron)) return { success: false, error: 'invalid cron' };
    if (typeof description !== 'string' || description.length > 500) return { success: false, error: 'invalid description' };
    if (typeof prompt !== 'string' || prompt.length > 10000) return { success: false, error: 'prompt too long' };
    if (brandName && (typeof brandName !== 'string' || !/^[a-z0-9_-]+$/i.test(brandName))) return { success: false, error: 'invalid brand' };

    // Prefix task ID with brand name for per-brand isolation
    const fullTaskId = brandName ? `merlin-${brandName}-${taskId.replace('merlin-', '')}` : taskId;
    // Final task ID must satisfy the daemon module's strict ID rule —
    // double-check after the prefix concat to catch any drift.
    if (!/^merlin-[a-z0-9_-]+$/i.test(fullTaskId) || fullTaskId.length > 200) {
      return { success: false, error: 'invalid taskId' };
    }
    const tasksDir = path.join(os.homedir(), '.claude', 'scheduled-tasks', fullTaskId);
    const skillPath = path.join(tasksDir, 'SKILL.md');
    fs.mkdirSync(tasksDir, { recursive: true });

    // Build brand lock + first-run showcase + prompt into the SKILL.md body.
    // See buildSkillBody for why brand gets a dedicated lock section with
    // literal MCP call examples rather than inline prose.
    const skillContent = buildSkillBody({ fullTaskId, description, cron, prompt, brandName });
    // Atomic write — if writeFileSync throws (disk full, EACCES) the
    // tmp file is cleaned up and we don't leave a half-SKILL.md behind.
    const skillTmp = skillPath + '.tmp';
    fs.writeFileSync(skillTmp, skillContent, { mode: 0o600 });
    try { fs.renameSync(skillTmp, skillPath); }
    catch (err) {
      try { fs.unlinkSync(skillTmp); } catch { /* best-effort */ }
      throw err;
    }

    // Store spell metadata per-brand
    const cfg = readConfig();
    if (brandName) {
      if (!cfg.brandSpells) cfg.brandSpells = {};
      if (!cfg.brandSpells[brandName]) cfg.brandSpells[brandName] = {};
      cfg.brandSpells[brandName][fullTaskId] = { cron, enabled: true, description };
    } else {
      if (!cfg.spells) cfg.spells = {};
      cfg.spells[fullTaskId] = { cron, enabled: true, description };
    }
    writeConfig(cfg);

    // Register the task with the Claude Code Desktop daemon. Without this
    // step the SKILL.md sits on disk forever and never fires. We do this
    // AFTER the SKILL.md write because the daemon needs filePath to point
    // at an existing file — registering first would let the daemon try to
    // read a non-existent file on its next poll.
    const daemonResult = await scheduledTasksDaemon.registerOrUpdateTask({
      id: fullTaskId,
      cron,
      filePath: skillPath,
      cwd: appRoot,
      enabled: true,
    });

    return {
      success: true,
      daemon: daemonResult,
      // Friendly drift surface for the renderer when daemon is missing.
      // Surface only on the unhappy path so the happy path stays terse.
      ...(daemonResult && !daemonResult.ok
        ? { daemonError: scheduledTasksDaemon.friendlyReason(daemonResult.reason) }
        : {}),
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
});
// suppress-next-response removed — handled inline by send-message with { silent: true }

// Accepts either a single relative path (string) — legacy call sites — or a
// list of paths (array). Each path is validated independently before any
// trash runs, so a bad entry fails the whole batch rather than partially
// trashing.
//
// REGRESSION GUARD (2026-04-16, loose-delete data-loss incident): previously
// the renderer always handed us `folderPath = filePath.split('/').slice(0,-1)`
// for right-click → Delete on an archive card. For run folders
// (`ad_YYYYMMDD_HHMMSS/`) that was the run folder itself — correct. For loose
// files that was the loose file's PARENT directory, and because this handler
// uses `fs.rm(..., {recursive: true})` we wiped every sibling clip in the
// folder along with the one the user clicked on. The renderer now passes an
// explicit list — file paths for loose items, the run folder for run items —
// so the batch matches user intent exactly. Do not restore the "just take
// whatever string comes in and rm -rf it" behaviour.
//
// REGRESSION GUARD (2026-04-26, OS-native trash for cull-at-scale): every
// delete now goes through Electron's `shell.trashItem`, which sends the
// target to the OS Recycle Bin (Windows) / Trash (macOS). With multi-select
// bulk-cull landing in the Archive viewer, hard `fs.rm` made a single
// mis-click catastrophic. Soft-delete via the OS trash gives users a familiar
// undo path and matches the pattern Lightroom / Apple Photos / Finder use.
// Do NOT revert to `fs.rm` — the recovery story is the whole reason bulk
// cull is safe to ship. `shell.trashItem` is the native API on every shipping
// platform; falling back to `fs.rm` would silently make trash unrecoverable
// for whichever path took the fallback.
ipcMain.handle('delete-file', async (_, target) => {
  try {
    const rawTargets = Array.isArray(target) ? target : [target];
    if (rawTargets.length === 0) return { success: false };
    const resolvedRoot = path.resolve(appRoot);
    const resultsDir = path.join(resolvedRoot, 'results');

    const resolved = [];
    for (const t of rawTargets) {
      if (!t || typeof t !== 'string') return { success: false };
      const fullPath = path.resolve(appRoot, t);
      if (!fullPath.startsWith(resultsDir + path.sep) && fullPath !== resultsDir) return { success: false };
      if (fullPath === resultsDir) return { success: false };
      try {
        const realPath = fs.realpathSync(fullPath);
        if (!realPath.startsWith(resolvedRoot + path.sep) && realPath !== resolvedRoot) return { success: false };
      } catch { return { success: false }; }
      if (!fs.existsSync(fullPath)) return { success: false };
      resolved.push(fullPath);
    }

    const errors = [];
    const trashed = [];
    for (const fullPath of resolved) {
      try {
        await shell.trashItem(fullPath);
        trashed.push(fullPath);
      } catch (err) {
        errors.push({ path: fullPath, message: err && err.message });
      }
    }
    // Drop any flag entries for trashed paths so the sidecar doesn't grow
    // unbounded with stale references. Best-effort — failures here are
    // non-fatal (sidecar self-heals on next read).
    if (trashed.length > 0) {
      try {
        const flagsModule = require('./results-flags');
        const keys = trashed.map(p => path.relative(resultsDir, p));
        await flagsModule.dropKeys(resultsDir, keys);
      } catch {}
    }
    // Invalidate archive index so it rebuilds.
    try { await fs.promises.unlink(path.join(resultsDir, 'archive-index.json')); } catch {}
    if (errors.length > 0 && trashed.length === 0) {
      return { success: false, errors };
    }
    return {
      success: true,
      trashedCount: trashed.length,
      partial: errors.length > 0,
      errors,
    };
  } catch (err) {
    console.error('[delete]', err.message);
    return { success: false };
  }
});

// ── Keep/reject flag sidecar IPC ────────────────────────────────
// The Archive viewer persists per-creative ★ keep / ✗ reject marks to a
// single sidecar at `results/.flags.json`. Renderer never touches the file
// directly — every read/write goes through these handlers so path validation
// + atomic-write semantics live in one place. See app/results-flags.js.
function _resultsFlagsModule() {
  return require('./results-flags');
}
function _resultsDirAbs() {
  return path.join(path.resolve(appRoot), 'results');
}

ipcMain.handle('archive-flags-get', async () => {
  try {
    const dir = _resultsDirAbs();
    const state = await _resultsFlagsModule().readFlags(dir);
    return { success: true, flags: state.flags };
  } catch (err) {
    console.warn('[archive-flags-get]', err && err.message);
    return { success: false, flags: {} };
  }
});

ipcMain.handle('archive-flags-set', async (_, payload) => {
  try {
    if (!payload || typeof payload !== 'object') return { success: false };
    const key = typeof payload.key === 'string' ? payload.key : '';
    const flag = payload.flag === null ? null : payload.flag;
    if (!key) return { success: false };
    if (flag !== null && flag !== 'keep' && flag !== 'reject') return { success: false };
    if (key.length > 500) return { success: false };
    await _resultsFlagsModule().setFlag(_resultsDirAbs(), key, flag);
    return { success: true };
  } catch (err) {
    console.warn('[archive-flags-set]', err && err.message);
    return { success: false };
  }
});

ipcMain.handle('archive-flags-set-bulk', async (_, updates) => {
  try {
    if (!Array.isArray(updates)) return { success: false, applied: 0 };
    if (updates.length > 5000) return { success: false, applied: 0 };
    // Lightweight per-entry validation — the sidecar module also validates
    // but we trim early so a malformed renderer payload can't reach disk.
    const safe = [];
    for (const u of updates) {
      if (!u || typeof u !== 'object') continue;
      if (typeof u.key !== 'string' || u.key.length === 0 || u.key.length > 500) continue;
      const flag = u.flag === null ? null : u.flag;
      if (flag !== null && flag !== 'keep' && flag !== 'reject') continue;
      safe.push({ key: u.key, flag });
    }
    const result = await _resultsFlagsModule().setFlagsBulk(_resultsDirAbs(), safe);
    return result;
  } catch (err) {
    console.warn('[archive-flags-set-bulk]', err && err.message);
    return { success: false, applied: 0 };
  }
});

ipcMain.handle('copy-image', (_, filePath) => {
  try {
    if (!filePath || typeof filePath !== 'string') return { success: false };
    const { nativeImage, clipboard } = require('electron');
    // REGRESSION GUARD (2026-04-23, codex audit session/security-quick-wins):
    // Prefix-only startsWith bypass — `path.resolve(appRoot) + path.sep`
    // plus exact-root check matches the correct pattern used elsewhere
    // in this file (merlin:// handler at ~1005, media handler at ~4437).
    // Without the path.sep suffix, a sibling directory that starts with
    // the same prefix (e.g. appRoot='/merlin', attacker='/merlin-evil')
    // would pass. Do not revert.
    const resolvedAppRoot = path.resolve(appRoot);
    const fullPath = path.resolve(appRoot, filePath);
    if (!fullPath.startsWith(resolvedAppRoot + path.sep) && fullPath !== resolvedAppRoot) return { success: false };
    try {
      const realPath = fs.realpathSync(fullPath);
      if (!realPath.startsWith(resolvedAppRoot + path.sep) && realPath !== resolvedAppRoot) return { success: false };
    } catch { return { success: false }; }
    const img = nativeImage.createFromPath(fullPath);
    if (img.isEmpty()) return { success: false };
    clipboard.writeImage(img);
    return { success: true };
  } catch { return { success: false }; }
});

// Copy a PNG data URL straight into the OS clipboard as an image via
// Electron's native clipboard API. This is the reliable path for the
// share card — the browser ClipboardItem API is blocked in many
// renderer contexts (e.g. when the window isn't focused, on file://
// origins, behind certain permission policies) and silently fails. The
// share card must always land as an image, never text, because "text
// copied!" looks broken next to a big friendly "Share" button.
ipcMain.handle('copy-image-data-url', (_, dataUrl) => {
  try {
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      return { success: false, reason: 'bad-data-url' };
    }
    const { nativeImage, clipboard } = require('electron');
    const img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) return { success: false, reason: 'empty-image' };
    clipboard.writeImage(img);
    return { success: true };
  } catch (err) {
    return { success: false, reason: String(err && err.message || err) };
  }
});

// Copy plain text to the OS clipboard via Electron's native clipboard API.
// Used as a fallback by the renderer when navigator.clipboard.writeText
// rejects — that browser API can silently fail in Electron when the window
// isn't focused, on a file:// origin, or under strict permission policies.
// Capped at 1 MB because the only legitimate text-copy paths in the
// renderer are: short code blocks, paths, URLs, and command snippets. A
// multi-megabyte text copy would only happen if a runaway loop tried to
// serialize the entire activity feed into a button — block that here.
ipcMain.handle('copy-text', (_, text) => {
  try {
    if (typeof text !== 'string') return { success: false, reason: 'bad-type' };
    if (text.length > 1024 * 1024) return { success: false, reason: 'too-long' };
    const { clipboard } = require('electron');
    clipboard.writeText(text);
    return { success: true };
  } catch (err) {
    return { success: false, reason: String(err && err.message || err) };
  }
});

// Last-resort fallback: drop the PNG onto disk in the user's Downloads
// folder and reveal it. Still an image — users can drag it straight
// from the shell to any social/chat app. Never falls through to text.
ipcMain.handle('save-image-data-url', async (_, dataUrl, filename) => {
  try {
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
      return { success: false, reason: 'bad-data-url' };
    }
    const safeName = String(filename || 'merlin-share.png').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'merlin-share.png';
    const b64 = dataUrl.slice('data:image/png;base64,'.length);
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > 16 * 1024 * 1024) return { success: false, reason: 'bad-buffer' };
    const downloads = app.getPath('downloads');
    const out = path.join(downloads, safeName);
    await fs.promises.writeFile(out, buf);
    try { shell.showItemInFolder(out); } catch {}
    return { success: true, path: out };
  } catch (err) {
    // REGRESSION GUARD (2026-09-04, raw-error-across-IPC): this returned
    // String(err.message), i.e. a raw Node error like
    // "EACCES: permission denied, open 'C:\\Users\\<name>\\Downloads\\x.png'"
    // — an OS error code plus the user's home path, handed to the renderer.
    // Today's only caller (renderer.js copyShareCardToClipboard) reads just
    // `.success`, so nothing renders it, but Hard-Won Rule 6 is about the
    // sink existing at all: the next consumer to read `.reason` ships a
    // stack-shaped string into a chat bubble. Every other failure branch in
    // this handler already returns a classified code; make the catch match,
    // and keep the detail on the main-process console where it is useful.
    console.warn('[save-image-data-url] write failed:', err && err.message ? err.message : err);
    return { success: false, reason: 'write-failed' };
  }
});

ipcMain.handle('open-folder', (_, folderPath) => {
  if (!folderPath || typeof folderPath !== 'string') return;
  // REGRESSION GUARD (2026-04-23, codex audit session/security-quick-wins):
  // See copy-image handler above — same prefix-bypass class. Adds
  // path.sep suffix to the containment check so `/app-evil` can't
  // pass the check for `/app`.
  const resolvedAppRoot = path.resolve(appRoot);
  const fullPath = path.resolve(appRoot, folderPath);
  if (!fullPath.startsWith(resolvedAppRoot + path.sep) && fullPath !== resolvedAppRoot) return { success: false };
  try {
    const realPath = fs.realpathSync(fullPath);
    if (!realPath.startsWith(resolvedAppRoot + path.sep) && realPath !== resolvedAppRoot) return { success: false };
  } catch { return { success: false }; }
  shell.openPath(fullPath);
  return { success: true };
});

// Rotate .merlin-errors.log when it exceeds ~1MB. Keeps a single .old copy
// (overwriting any previous one) so disk usage stays bounded even if the
// binary starts regressing every refresh for a long time.
const ERROR_LOG_MAX_BYTES = 1024 * 1024;

// Activity logs (activity.jsonl, per-brand activity.jsonl) cap at 5MB and
// rotate to .old. activity.jsonl is sometimes consulted by /update for
// migration evidence, so we keep one historical copy. Without rotation
// these grow unbounded — a daily-active install hits ~50MB after a year
// of spell runs, and that's wasted disk on a folder users may have
// excluded from backups.
//
// REGRESSION GUARD (2026-05-03, mac-persistence-rsi): every activity /
// audit / error log write in main.js MUST go through one of the three
// rotating helpers (appendErrorLog, appendActivityLog, appendAudit).
// Direct fs.appendFileSync against any of these paths is the regression
// — it leaks the rotation contract and any one of the three streams can
// grow without bound, eventually consuming user disk on a long-lived
// install. Tests in app/log-rotation.test.js source-scan for the bad
// pattern.
const ACTIVITY_LOG_MAX_BYTES = 5 * 1024 * 1024;

function _rotateIfOversize(logPath, maxBytes) {
  try {
    const stat = fs.statSync(logPath);
    if (stat.size >= maxBytes) {
      const oldPath = logPath + '.old';
      try { fs.unlinkSync(oldPath); } catch {}
      try { fs.renameSync(logPath, oldPath); } catch {}
    }
  } catch {}
}

// REGRESSION GUARD (2026-05-10, BUG-G005 token-redaction audit):
// All three log helpers in this file (appendErrorLog, appendActivityLog,
// appendAudit) now redact credential-shaped substrings BEFORE writing.
// appendAudit had inline redaction since 2026-04-xx; the other two were
// the audit gap. Source-scan in app/log-redaction.test.js enforces that
// every helper here calls redactSecret() on its input. If you add a new
// log helper, route it through redactSecret too — chat surfaces have
// friendlyError(), log surfaces have redactSecret().
const _logRedactSecret = require('./log-redaction').redactSecret;

function appendErrorLog(line) {
  try {
    const logPath = path.join(appRoot, '.merlin-errors.log');
    _rotateIfOversize(logPath, ERROR_LOG_MAX_BYTES);
    fs.appendFileSync(logPath, _logRedactSecret(line));
  } catch {}
}

// Append a JSON line to an activity.jsonl-style log with size-based
// rotation. `logPath` is the absolute target file. Caller is responsible
// for the JSON.stringify + '\n'. Cap is 5 MB / single .old retention,
// matching the audit log pattern.
function appendActivityLog(logPath, line) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    _rotateIfOversize(logPath, ACTIVITY_LOG_MAX_BYTES);
    fs.appendFileSync(logPath, _logRedactSecret(line));
  } catch (e) {
    console.warn('[activity-log]', e.message);
  }
}

// ── Briefing notifier ──────────────────────────────────────────
// Watches appRoot for updates to .merlin-briefing*.json files and fires an
// OS desktop notification when the briefing's `severity` field is non-"ok"
// ("warning" or "critical"). This is the proactive-escalation path — users
// who aren't actively in the app at 5 AM still learn about overnight ad
// account rejections, ROAS cliffs, and spend overruns through the OS
// notification center.
//
// Duplicate suppression keys on the briefing's own `date` field rather than
// file mtime: a re-run of the same-day briefing (manual "run now", spell
// retry) won't produce a second notification, while a fresh day's briefing
// will. A brand-new install seeds from existing briefings on startup so
// opening the app doesn't retro-notify on a briefing already surfaced by
// the in-app briefing card (get-briefing IPC).
const briefingLastNotified = new Map(); // path -> last date string already notified
const briefingDebounce = new Map();     // path -> NodeJS.Timeout
let briefingWatcher = null;
// Recursive fs.watch on results/ that broadcasts `archive-changed` to the
// renderer when run folders or loose files appear/disappear. Started in
// createWindow() after win.loadFile, torn down in before-quit (alongside
// briefingWatcher) so the event loop releases on app exit.
let resultsWatcher = null;

// §5.4 — Drop entries from briefingLastNotified whose underlying file no
// longer exists (brand deleted / manual cleanup) or whose tracked date is
// older than 14 days. Without this the map grows one entry per brand per
// briefing file for the lifetime of the process; long-running installs
// (spells running daily for months) accumulate stale keys. Runs on every
// watch tick for zero-cost deletion pressure.
function pruneBriefingLastNotified() {
  const cutoff = Date.now() - (14 * 24 * 60 * 60 * 1000);
  for (const [full, dateKey] of briefingLastNotified) {
    let drop = false;
    if (!fs.existsSync(full)) {
      drop = true;
    } else {
      // dateKey is a YYYY-MM-DD-ish string written by the briefing
      // producer. Parse defensively — unparseable strings keep the entry.
      const ts = Date.parse(dateKey);
      if (Number.isFinite(ts) && ts < cutoff) drop = true;
    }
    if (drop) briefingLastNotified.delete(full);
  }
}

// Long-lived timer handles cleared in before-quit. Keeping them module-local
// so the cleanup block can clear them without hunting through closures.
let _updateCheckFirstTimeout = null;
let _updateCheckInterval = null;
let _tokenWatchdogInterval = null;   // 4h token auto-refresh sweep
let _oauthPendingPollInterval = null; // 30s OAuth pending-flow chip poll
let _oauthPendingGate = null;         // stat-gate for the pending poll (oauth-pending-gate.js); assigned in whenReady, force()d by runOAuthFlow
let _reconcileInterval = null;        // hourly referral bonus + subscription reconcile

function startBriefingNotifier() {
  try { fs.mkdirSync(appRoot, { recursive: true }); } catch {}
  // Seed state from briefings already on disk so the first fs.watch event
  // (which on some Windows builds fires once at watch-start with the newest
  // file) doesn't notify for a briefing that's already been seen.
  try {
    for (const f of fs.readdirSync(appRoot)) {
      if (!/^\.merlin-briefing.*\.json$/.test(f)) continue;
      const full = path.join(appRoot, f);
      try {
        const data = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (data && data.date) briefingLastNotified.set(full, String(data.date));
      } catch {}
    }
  } catch {}
  // Prune immediately after seeding so cold-start doesn't carry stale
  // entries forward from a previous session.
  pruneBriefingLastNotified();

  try {
    briefingWatcher = fs.watch(appRoot, { persistent: false }, (_event, filename) => {
      if (!filename || !/^\.merlin-briefing.*\.json$/.test(filename)) return;
      const full = path.join(appRoot, filename);
      // fs.watch fires multiple events per atomic-rename write — debounce so
      // we only parse the briefing once the writer is done.
      const prev = briefingDebounce.get(full);
      if (prev) clearTimeout(prev);
      briefingDebounce.set(full, setTimeout(() => {
        briefingDebounce.delete(full);
        maybeNotifyBriefing(full);
        // §5.4 — tack pruning onto the post-notify tail so memory stays
        // bounded without a separate timer. Cheap scan (Map is tiny —
        // one entry per brand).
        pruneBriefingLastNotified();
      }, 500));
    });
  } catch (err) {
    appendErrorLog(`${new Date().toISOString()} [briefing-notifier] watch failed: ${err.message}\n`);
  }
}

function maybeNotifyBriefing(briefingPath) {
  try {
    if (!fs.existsSync(briefingPath)) return;
    const data = JSON.parse(fs.readFileSync(briefingPath, 'utf8'));
    const severity = String(data && data.severity || 'ok').toLowerCase();
    if (severity !== 'warning' && severity !== 'critical') return;
    const dateKey = String(data && data.date || '');
    if (!dateKey) return;
    if (briefingLastNotified.get(briefingPath) === dateKey) return;
    briefingLastNotified.set(briefingPath, dateKey);

    const { Notification: ElectronNotification } = require('electron');
    if (!ElectronNotification.isSupported()) return;

    // Extract brand from filename (.merlin-briefing-{brand}.json); legacy
    // no-suffix file (.merlin-briefing.json) renders as a generic title.
    const base = path.basename(briefingPath);
    const m = base.match(/^\.merlin-briefing-(.+)\.json$/);
    const brandLabel = m ? m[1] : '';
    const icon = severity === 'critical' ? '⚠' : '✦';
    const title = brandLabel
      ? `${icon} ${brandLabel} — ${severity}`
      : `${icon} Merlin briefing — ${severity}`;
    const body = String(data && data.recommendation || 'Open Merlin to review the morning briefing.').slice(0, 180);

    const n = new ElectronNotification({
      title,
      body,
      urgency: severity === 'critical' ? 'critical' : 'normal',
    });
    n.on('click', () => {
      try {
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
      } catch {}
    });
    n.show();
    appendErrorLog(`${new Date().toISOString()} [briefing-notifier] fired severity=${severity} brand=${brandLabel || '-'} date=${dateKey}\n`);
  } catch (err) {
    appendErrorLog(`${new Date().toISOString()} [briefing-notifier] notify failed: ${err.message}\n`);
  }
}

// ── Performance status bar: read cached dashboard data ──────
// Background dashboard refresh — runs binary to pull fresh data from all platforms.
// The optional `days` parameter controls how many days of history the binary
// pulls; on-launch refresh sends 1 for speed (and because the bar shows
// today's live number), while the user-initiated "Run a check now" button
// (Part F) can request a longer window matching the selected period.
// REGRESSION GUARD (2026-07-02, async-data-warm): refresh-perf is now queued.
// The background warm cycle (renderer warms every window 1/7/30/90/365 on
// launch + every 4h) and user-initiated refreshes share ONE serial chain with
// per-(brand,days) dedup — two concurrent requests for the same window join
// the same promise, different windows run one binary at a time. Without this,
// warming five windows while the user clicks "Run a check" spawned overlapping
// dashboard engines that hammered the same platform APIs in parallel.
const _perfRefreshInflight = new Map(); // `${brand}|${days}` -> Promise
let _perfRefreshChain = Promise.resolve();
function queueRefreshPerf(brandName, days) {
  const requestedDays = Number.isInteger(days) && days > 0 && days <= 365 ? days : 1;
  const key = `${brandName || ''}|${requestedDays}`;
  const inflight = _perfRefreshInflight.get(key);
  if (inflight) return inflight;
  const run = _perfRefreshChain.then(() => _refreshPerfImpl(brandName, requestedDays));
  _perfRefreshChain = run.then(() => {}, () => {});
  _perfRefreshInflight.set(key, run);
  run.then(() => _perfRefreshInflight.delete(key), () => _perfRefreshInflight.delete(key));
  return run;
}
ipcMain.handle('refresh-perf', (_, brandName, days) => queueRefreshPerf(brandName, days));

async function _refreshPerfImpl(brandName, requestedDays) {
  try { assertBrandSafe(brandName); } catch { return { error: 'invalid brand name' }; }

  // Wait for the startup ensure+version check to complete before we let
  // any refresh run. If this handler fires during the 1500ms startup delay
  // (on-launch loadPerfBar, scheduled spell that happens to align with
  // app open, click that arrives before the delay elapses), racing past
  // the check would execute against whatever stale binary is on disk —
  // precisely the failure mode Part A fixed. Awaiting here is free when
  // the check has already completed, and bounded to ~2s otherwise.
  if (_startupChecksPromise) {
    try { await _startupChecksPromise; } catch {}
  }

  // Guard: if the installed binary is below the minimum required version,
  // refuse the refresh instead of running an engine that writes dashboard
  // files to the wrong directory (see Part A fix). The startup version
  // check has already tried to force-update; reaching here means the update
  // failed (no network / quarantine / checksum error). Tell the UI clearly.
  if (isBinaryTooOld()) {
    appendErrorLog(`${new Date().toISOString()} [refresh-perf] refused: binary below min version ${MIN_BINARY_VERSION}\n`);
    return { error: `Engine needs to update to v${MIN_BINARY_VERSION}. Check your network connection and restart Merlin.` };
  }

  const binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath); } catch {
    appendErrorLog(`${new Date().toISOString()} [refresh-perf] brand=${brandName || '_global'} binary missing at ${binaryPath}\n`);
    return { error: 'binary missing' };
  }

  // Use merged brand config if brand specified (includes brand tokens)
  let configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  try { fs.accessSync(configPath); } catch {
    appendErrorLog(`${new Date().toISOString()} [refresh-perf] brand=${brandName || '_global'} config missing at ${configPath}\n`);
    return { error: 'config missing' };
  }
  if (brandName) {
    // REGRESSION GUARD (2026-04-15, codex per-brand revenue audit — finding #2):
    // Build a STRICT brand-scoped config for dashboard refreshes. The
    // default readBrandConfig() starts from the global config and overlays
    // brand-specific fields on top — so a brand that has never connected
    // Meta will silently inherit whatever leftover metaAccessToken /
    // metaAdAccountId lives in the global config from the pre-multi-brand
    // era. On a multi-brand install, that is literally cross-brand data
    // leakage: Brand B's revenue bar shows Brand A's ad account.
    //
    // Strict scoping: start from global (for shared tools like fal /
    // elevenlabs / vault / outputDir), DELETE every per-brand credential
    // key, then overlay ONLY the keys the brand explicitly set in its
    // own brand config file. If the brand has not connected a platform,
    // that platform's credential is undefined and runDashboard skips it
    // entirely — which is the right behavior. No data is better than
    // another brand's data.
    //
    // DO NOT revert to readBrandConfig() for this path. If a user reports
    // that Brand B shows no data after upgrade, the fix is to re-connect
    // Brand B's platforms — not to restore the global fallback.
    const strictBrandConfig = buildStrictBrandConfig(brandName);
    if (strictBrandConfig && Object.keys(strictBrandConfig).length > 0) {
      // REGRESSION GUARD (2026-04-15, live-ads projectRoot incident):
      // Tmp config must live inside .claude/tools/ so filepath.Dir³ in the
      // Go binary resolves projectRoot back to appRoot. See the matching
      // guard in the refresh-live-ads handler for the full incident report.
      const toolsDir = path.join(appRoot, '.claude', 'tools');
      try { fs.mkdirSync(toolsDir, { recursive: true }); } catch {}
      const tmpPath = path.join(toolsDir, `.merlin-config-tmp-${require('crypto').randomBytes(16).toString('hex')}.json`);
      fs.writeFileSync(tmpPath, JSON.stringify(strictBrandConfig, null, 2), { mode: 0o600 });
      configPath = tmpPath;
    }
  }

  const cmdObj = { action: 'dashboard', batchCount: requestedDays };
  if (brandName) cmdObj.brand = brandName;
  const cmd = JSON.stringify(cmdObj);
  const isTmpConfig = configPath !== path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  const { execFile } = require('child_process');
  const { redactOutput } = require('./mcp-redact');
  await maybeHydrateBinaryLicenseToken('dashboard');
  return new Promise((resolve) => {
    const child = execFile(binaryPath, ['--config', configPath, '--cmd', cmd], {
      timeout: 90000, cwd: appRoot,
    }, (err, stdout, stderr) => {
      // Delete temp config IMMEDIATELY — don't leave decrypted credentials on disk
      if (isTmpConfig) { try { fs.unlinkSync(configPath); } catch {} }

      // Log any stderr output (even on success — warnings/deprecations show up there)
      // and any error. We used to swallow these with `catch {}` on the caller side,
      // which made "perf bar stays empty" impossible to diagnose without attaching a
      // debugger. Redact before writing to disk so access tokens that leak into
      // stderr (e.g. from a failed HTTP request) don't end up persisted.
      if (err || (stderr && stderr.trim())) {
        const sanitized = redactOutput('', stderr || '');
        const msg = `${new Date().toISOString()} [refresh-perf] brand=${brandName || '_global'} days=${requestedDays}${err ? ' error=' + err.message : ''}${sanitized ? '\n  stderr: ' + sanitized.replace(/\n/g, '\n  ') : ''}\n`;
        appendErrorLog(msg);
      }

      if (err) return resolve({ error: err.message });

      // Cache the timestamp per brand — written ONLY on success so staleness
      // checks correctly detect failed refreshes and retry.
      try {
        const resultsDir = brandName ? path.join(appRoot, 'results', brandName) : path.join(appRoot, 'results');
        fs.mkdirSync(resultsDir, { recursive: true });
        fs.writeFileSync(path.join(resultsDir, '.perf-updated'), new Date().toISOString());
      } catch {}
      // Notify renderer that perf data changed — triggers perf bar refresh
      if (win && !win.isDestroyed()) {
        win.webContents.send('perf-data-changed', { brand: brandName || '' });
      }
      resolve({ success: true });
    });
    // Resource hygiene: this dashboard child runs up to 90s against live
    // ad-platform APIs. Track it so before-quit can kill it.
    activeChildProcesses.add(child);
    child.on('exit', () => activeChildProcesses.delete(child));
  });
}

ipcMain.handle('get-perf-updated', async (_, brandName) => {
  try { assertBrandSafe(brandName); } catch { return null; }
  try {
    const resultsDir = brandName ? path.join(appRoot, 'results', brandName) : path.join(appRoot, 'results');
    const raw = await fs.promises.readFile(path.join(resultsDir, '.perf-updated'), 'utf8');
    return raw.trim();
  } catch { return null; }
});

// ── Perf bar cache (keyed by brand+days, mtime-invalidated) ──
const perfCache = {};

// Parsed dashboard_*.json cache. Key: absolute path. Value: { mtimeMs, size,
// data }. Invalidated when stat() returns a different mtime or size — size is
// a defensive second signal because some filesystems (SMB, USB) have coarse
// mtime resolution. This cache is shared across computePerfSummary (perf bar)
// and get-agency-report (reports overlay), so a single brand's dashboard is
// parsed at most once across the two call paths.
//
// §5.1 — LRU-bounded at DASHBOARD_CACHE_MAX entries. Agencies can have
// 50+ brands and each brand accumulates one dashboard file per polled
// period (1d/7d/30d × multiple poll windows). Unbounded, the cache
// grows to cover every brand × every period × every result file ever
// opened. Dashboard JSONs are ~20-50KB each parsed; 64 entries × 50KB
// = ~3MB ceiling.
//
// Recency is tracked by Map insertion order (JS Map preserves it).
// On hit we re-insert to move the key to the tail; on overflow we
// evict the head (oldest).
const DASHBOARD_CACHE_MAX = 64;
const dashboardFileCache = new Map();
function _touchDashboardCache(key, value) {
  // Re-insert so the key moves to the tail (most-recently-used end).
  if (dashboardFileCache.has(key)) dashboardFileCache.delete(key);
  dashboardFileCache.set(key, value);
  // Evict the oldest entry when over the bound. Map iteration order is
  // insertion order; .keys().next().value is the LRU entry.
  while (dashboardFileCache.size > DASHBOARD_CACHE_MAX) {
    const oldest = dashboardFileCache.keys().next().value;
    if (oldest === undefined) break;
    dashboardFileCache.delete(oldest);
  }
}
async function readDashboardJson(fullPath) {
  let st;
  try { st = await fs.promises.stat(fullPath); } catch { return null; }
  const hit = dashboardFileCache.get(fullPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    // LRU: bump to tail on hit so hot paths stay resident.
    _touchDashboardCache(fullPath, hit);
    return hit.data;
  }
  let data = null;
  try { data = JSON.parse(await fs.promises.readFile(fullPath, 'utf8')); } catch {}
  _touchDashboardCache(fullPath, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}

async function computePerfSummary(days, brandName) {
  // REGRESSION GUARD (2026-04-15, codex per-brand revenue audit — finding #1):
  // The perf bar MUST only surface dashboard files whose `period_days`
  // matches the period the UI is asking for. Previously this function took
  // the latest file on disk regardless of the window it was generated for,
  // so a 1-day background refresh would silently back a 30-day UI button
  // with 1-day data — and nothing in the UI told the user they were
  // looking at a 30× undercount.
  //
  // If no dashboard file matches the requested period, return null so
  // loadPerfBar triggers a targeted refresh for that period. Do NOT fall
  // back to "latest file of any period" as a convenience — that was the
  // exact bug this guard exists to prevent.
  const resultsDir = brandName ? path.join(appRoot, 'results', brandName) : path.join(appRoot, 'results');
  const allFiles = [];
  // §5.7 — filter by mtime before we even stat-parse each file. On
  // long-lived installs the results/<brand>/ directory accumulates one
  // dashboard_YYYYMMDD_HHMMSS.json per poll (sometimes 4-8/day across
  // periods). A 1-year-old install for a steady advertiser could have
  // 1000+ files. We only ever compare `latest` vs `prev` for the trend
  // arrow, so anything older than the lookback window + buffer is
  // wasted stat+parse work AND a memory tax on dashboardFileCache.
  //
  // 60d is the floor: the longest-window perf bar button is 30d, and
  // the trend comparator picks the *previous file of the same period*
  // — so a 30d-period file 45d old is still a legitimate 'prev'.
  // Double the window as a safety margin for retrospective reports.
  const mtimeCutoffMs = Date.now() - (60 * 24 * 60 * 60 * 1000);
  try {
    const entries = await fs.promises.readdir(resultsDir, { withFileTypes: true });
    const statJobs = entries
      .filter((e) => e.isFile && e.isFile() && e.name.startsWith('dashboard_') && e.name.endsWith('.json'))
      .map(async (e) => {
        const full = path.join(resultsDir, e.name);
        try {
          const st = await fs.promises.stat(full);
          if (st.mtimeMs < mtimeCutoffMs) return null;
          return { name: e.name, path: full };
        } catch { return null; }
      });
    for (const entry of await Promise.all(statJobs)) {
      if (entry) allFiles.push(entry);
    }
  } catch {}
  if (allFiles.length === 0) return null;

  allFiles.sort((a, b) => a.name.localeCompare(b.name));

  // Parse each file in parallel and keep only those whose recorded
  // period_days matches the caller's request. Legacy files written before
  // the binary started persisting period_days get an implicit match
  // (`undefined === undefined`) and are skipped since we can't prove they
  // came from the right window. The binary has been writing period_days
  // since v0.1 of the dashboard action, so only very old results
  // directories will hit this fallback. readDashboardJson caches on
  // (path, mtime, size) so steady-state perf bar polls re-parse nothing.
  const parsedList = await Promise.all(allFiles.map(f => readDashboardJson(f.path)));
  const files = [];
  const parsedCache = new Map();
  for (let i = 0; i < allFiles.length; i++) {
    const parsed = parsedList[i];
    if (!parsed) continue;
    parsedCache.set(allFiles[i].name, parsed);
    const filePeriod = typeof parsed.period_days === 'number' ? parsed.period_days : null;
    if (filePeriod === days) files.push(allFiles[i]);
  }
  if (files.length === 0) return null;

  const latest = parsedCache.get(files[files.length - 1].name);
  if (!latest) return null;

  // Trend comparison only makes sense between two files of the SAME period.
  // Pick the most recent earlier file whose period_days matches.
  let trend = null;
  if (files.length >= 2) {
    try {
      const prev = parsedCache.get(files[files.length - 2].name);
      if (prev && prev.mer > 0 && latest.mer > 0) {
        trend = Math.round(((latest.mer - prev.mer) / prev.mer) * 100);
      }
    } catch {}
  }

  const cfg = brandName ? readBrandConfig(brandName) : readConfig();
  const dailyBudget = cfg.dailyAdBudget || 0;
  const platformBreakdown = (latest.platforms || []).map(p => ({
    name: p.platform, spend: p.spend || 0, revenue: p.revenue || 0, roas: p.roas || 0,
  })).filter(p => p.spend > 0);

  // Ad-attributed revenue = sum of per-platform purchase value reported by the
  // ad networks themselves. This is the number Merlin can defensibly claim —
  // `latest.revenue` is total storefront revenue (includes organic, direct,
  // email, referrals) and would overstate Merlin's influence on the share card.
  const adRevenue = platformBreakdown.reduce((s, p) => s + (p.revenue || 0), 0);

  // Top channel: highest ad-attributed revenue with a valid ROAS. Falls back
  // to highest spend when no platform reported revenue (fresh accounts, TikTok
  // which doesn't return purchase value). Used for the "top win" row in the
  // Revenue Tracker card.
  let topChannel = null;
  if (platformBreakdown.length > 0) {
    const withRev = platformBreakdown.filter(p => p.revenue > 0 && p.roas > 0);
    const pool = withRev.length > 0 ? withRev : platformBreakdown;
    topChannel = pool.slice().sort((a, b) => (b.revenue || b.spend) - (a.revenue || a.spend))[0];
  }

  return {
    revenue: latest.revenue || 0,
    adRevenue,
    spend: latest.total_spend || 0,
    mer: latest.mer || 0,
    newCustomers: latest.new_customers || 0,
    platforms: platformBreakdown.length,
    platformBreakdown,
    topChannel,
    dailyBudget,
    trend,
    periodDays: days,
    generatedAt: latest.generated_at || null,
  };
}

ipcMain.handle('get-perf-summary', async (_, requestedDays, brandName) => {
  try { assertBrandSafe(brandName); } catch { return null; }
  const days = requestedDays || 7;
  const key = brandName || '_global';

  // Check cache — invalidate if results directory has been modified
  if (perfCache[key]?.[days]) {
    const cached = perfCache[key][days];
    const resultsDir = brandName ? path.join(appRoot, 'results', brandName) : path.join(appRoot, 'results');
    try {
      const mtime = (await fs.promises.stat(resultsDir)).mtimeMs;
      if (mtime <= cached.fetchedAt) return cached.data;
    } catch {}
  }

  try {
    const result = await computePerfSummary(days, brandName);
    if (!perfCache[key]) perfCache[key] = {};
    perfCache[key][days] = { data: result, fetchedAt: Date.now() };
    return result;
  } catch { return null; }
});

// ── Agency Report: aggregate per-brand dashboards for the Reports tab ──
//
// REGRESSION GUARD (2026-04-16, reports audit — findings #1 and #2):
// The Reports overlay used to call get-perf-summary with no brand arg, which
// scans results/ at the root (not per-brand) — in brand-scoped installs this
// always returned null and the "All Brands" summary silently showed $0 / $0.
// Per-brand pages were also hard-coded to "--". This handler reads each
// selected brand's latest dashboard_*.json for the requested period and
// aggregates them, so the report surfaces real revenue, spend, customers,
// and blended MER — not placeholders.
//
// DO NOT collapse this back into get-perf-summary. The perf bar is
// single-brand and its cache shape would fight with multi-brand aggregation.
ipcMain.handle('get-agency-report', async (_, requestedDays, brandNames) => {
  const days = requestedDays || 7;
  // Input validation — preload validates the array as an object/array shape,
  // but the main process re-validates each entry as defense-in-depth.
  const BRAND_RE = /^[a-z0-9_-]{1,100}$/i;
  const brands = Array.isArray(brandNames)
    ? brandNames.filter(b => typeof b === 'string' && BRAND_RE.test(b)).slice(0, 200)
    : [];

  // Fan out per-brand summaries in parallel. computePerfSummary already
  // surfaces `newCustomers` (from the latest matching dashboard file), and
  // readDashboardJson caches parsed files by (path, mtime, size) so repeated
  // report runs over the same period are essentially free.
  const perBrand = await Promise.all(brands.map(async brandName => {
    let data = null;
    try {
      const summary = await computePerfSummary(days, brandName);
      if (summary) {
        const roas = summary.spend > 0 ? summary.revenue / summary.spend : 0;
        const generatedMs = summary.generatedAt ? Date.parse(summary.generatedAt) : 0;
        const ageHours = generatedMs ? (Date.now() - generatedMs) / 3600000 : null;
        data = {
          revenue: summary.revenue || 0,
          spend: summary.spend || 0,
          mer: summary.mer || 0,
          roas,
          newCustomers: summary.newCustomers || 0,
          generatedAt: summary.generatedAt || null,
          stale: ageHours !== null && ageHours > 48,
        };
      }
    } catch {}
    return { name: brandName, hasData: !!data, data };
  }));

  // Aggregate across brands with data. Sum money/customer fields; compute
  // blended MER from the totals (never average per-brand MERs — that's
  // mathematically wrong when spend is uneven).
  let revenue = 0, spend = 0, newCustomers = 0, activeBrandsCount = 0;
  for (const b of perBrand) {
    if (!b.data) continue;
    revenue += b.data.revenue;
    spend += b.data.spend;
    newCustomers += b.data.newCustomers;
    if (b.data.spend > 0 || b.data.revenue > 0) activeBrandsCount++;
  }
  const mer = spend > 0 ? revenue / spend : 0;

  return {
    period: days,
    generatedAt: new Date().toISOString(),
    summary: {
      revenue,
      spend,
      mer,
      newCustomers,
      activeBrandsCount,
      brandsRequested: brands.length,
      brandsWithData: perBrand.filter(b => b.hasData).length,
    },
    perBrand,
  };
});

// ── Activity feed: read brand's activity.jsonl (full file) ──
// Used by Activity view's search/export path. 10 MB cap is a safety
// against runaway reads — the Go side already rotates at 10 MB, so this
// is effectively "the current window" from the user's perspective.
// RSI-archive-perf iter 1, fix 1-5: paginated activity-feed-full.
//
// Pre-fix the handler synchronously read up to 10 MB of JSONL and called
// JSON.parse line-by-line on the main process — 300-850ms for a brand
// with a busy log, blocking the event loop. The activity UI only ever
// renders a limited tail (default 500 entries; export needs the whole
// file but is rare). Honor an optional `limit` arg (1..50000) that caps
// the tail size we slice; default 2000 covers the search-all view with
// margin. The path stays synchronous-on-disk because the read happens
// on the main process and parseJsonl is CPU-bound anyway; the size cap
// is the real win — at 2000 entries × ~500 bytes/line = ~1 MB, parse
// drops to <50ms. Callers needing the full file pass `limit: 50000`.
const ACTIVITY_FEED_DEFAULT_LIMIT = 2000;
const ACTIVITY_FEED_MAX_LIMIT = 50000;
ipcMain.handle('get-activity-feed-full', (_, brandName, limit) => {
  if (!brandName) return [];
  // assertBrandSafe is the single canonical regex (length-capped at 100).
  // The older inline /^[a-z0-9_-]+$/i here accepted any length — tightened.
  try { assertBrandSafe(brandName); } catch { return []; }
  let cap = Number.isFinite(limit) ? Math.floor(limit) : ACTIVITY_FEED_DEFAULT_LIMIT;
  if (cap <= 0) cap = ACTIVITY_FEED_DEFAULT_LIMIT;
  if (cap > ACTIVITY_FEED_MAX_LIMIT) cap = ACTIVITY_FEED_MAX_LIMIT;
  const logPath = path.join(appRoot, 'assets', 'brands', brandName, 'activity.jsonl');
  try {
    if (!fs.existsSync(logPath)) return [];
    const stat = fs.statSync(logPath);
    // We size the tail buffer to roughly the requested entry count assuming
    // ~1 KB/entry (generous — typical entries are 100-500 bytes). Bounded
    // by the existing 10 MB hard ceiling.
    const targetBytes = Math.min(Math.max(cap * 1024, 256 * 1024), 10 * 1024 * 1024);
    let content;
    if (stat.size > targetBytes) {
      const fd = fs.openSync(logPath, 'r');
      const buf = Buffer.alloc(targetBytes);
      fs.readSync(fd, buf, 0, targetBytes, stat.size - targetBytes);
      fs.closeSync(fd);
      content = buf.toString('utf8');
      const firstNewline = content.indexOf('\n');
      if (firstNewline > 0) content = content.slice(firstNewline + 1);
    } else {
      content = fs.readFileSync(logPath, 'utf8');
    }
    const parsed = parseJsonl(content);
    // parseJsonl returns newest-first (reversed). Slice to cap.
    return parsed.length > cap ? parsed.slice(0, cap) : parsed;
  } catch { return []; }
});
function parseJsonl(text) {
  const out = [];
  for (const line of (text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch {}
  }
  return out.reverse(); // newest first, consistent with get-activity-feed
}

// ── Activity feed: read brand's activity.jsonl ──────────────
ipcMain.handle('get-activity-feed', (_, brandName, limit = 30) => {
  if (!brandName) {
    // Try to find the first brand with an activity log
    const brandsDir = path.join(appRoot, 'assets', 'brands');
    try {
      const dirs = listBrandDirs(brandsDir);
      for (const d of dirs) {
        const logPath = path.join(brandsDir, d, 'activity.jsonl');
        if (fs.existsSync(logPath)) { brandName = d; break; }
      }
    } catch {}
  }
  if (!brandName) return [];
  // Length-capped canonical regex via assertBrandSafe.
  try { assertBrandSafe(brandName); } catch { return []; }

  const logPath = path.join(appRoot, 'assets', 'brands', brandName, 'activity.jsonl');
  try {
    if (!fs.existsSync(logPath)) return [];
    const stat = fs.statSync(logPath);

    // For large files (>1MB), read only the last 64KB to avoid memory issues
    let content;
    if (stat.size > 1024 * 1024) {
      const fd = fs.openSync(logPath, 'r');
      const tailSize = Math.min(stat.size, 64 * 1024);
      const buf = Buffer.alloc(tailSize);
      fs.readSync(fd, buf, 0, tailSize, stat.size - tailSize);
      fs.closeSync(fd);
      content = buf.toString('utf8');
      // Drop the first partial line
      const firstNewline = content.indexOf('\n');
      if (firstNewline > 0) content = content.slice(firstNewline + 1);
    } else {
      content = fs.readFileSync(logPath, 'utf8');
    }

    content = content.trim();
    if (!content) return [];

    const lines = content.split('\n').filter(l => l.trim());
    const recent = lines.slice(-limit).reverse(); // newest first
    const items = [];
    for (const line of recent) {
      try { items.push(JSON.parse(line)); } catch {}
    }
    return items;
  } catch { return []; }
});

// ── Archive: scan results for content grid ──────────────────
// ── Competitor Swipes ──────────────────────────────────────
ipcMain.handle('get-swipes', (_, brandName) => {
  if (!brandName) return [];
  try { assertBrandSafe(brandName); } catch { return []; }
  const swipesDir = path.join(appRoot, 'assets', 'brands', brandName, 'competitor-swipes');
  try {
    if (!fs.existsSync(swipesDir)) return [];
    const files = fs.readdirSync(swipesDir).filter(f => /\.(jpg|jpeg|png|webp|mp4)$/i.test(f));
    // Try to read metadata
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(swipesDir, 'swipes.json'), 'utf8')); } catch {}

    return files.map((f, i) => {
      const info = (meta.swipes || []).find(s => s.file === f) || {};
      return {
        id: `swipe-${i}`,
        thumbnail: `assets/brands/${brandName}/competitor-swipes/${f}`,
        path: `assets/brands/${brandName}/competitor-swipes/${f}`,
        brand: info.brand || info.advertiser || 'Competitor',
        hook: info.hook || '',
        platform: info.platform || '',
        dateFound: info.date || '',
        daysRunning: info.daysRunning || null,
      };
    });
  } catch { return []; }
});

// ── Brand guide: read persisted JSON for the onboarding review card ────────
// The review HTML (app/onboarding-brand-review.html) loads the guide via the
// `merlin.readBrandGuide(brand)` preload bridge so the page doesn't depend on
// any renderer-side filesystem access. Path is strictly scoped to
// assets/brands/<brand>/brand-guide.json — brand name is pattern-validated in
// preload.js (BRAND_RE) and revalidated here defense-in-depth.
ipcMain.handle('read-brand-guide', (_, brandName) => {
  if (!brandName) return null;
  try { assertBrandSafe(brandName); } catch { return null; }
  const guidePath = path.join(appRoot, 'assets', 'brands', brandName, 'brand-guide.json');
  try {
    if (!fs.existsSync(guidePath)) return null;
    return fs.readFileSync(guidePath, 'utf8');
  } catch {
    return null;
  }
});

// Archive scanner lives in its own module (app/archive-scanner.js) so it can
// be unit-tested in isolation. See that file for the full discovery strategy.
const archiveScanner = require('./archive-scanner');

ipcMain.handle('get-archive-items', async (_, filters = {}) => {
  try {
    // scanArchive is async since the 2026-07-11 audit fix (bounded-
    // concurrency fs.promises walk): a cold scan no longer blocks IPC.
    return await archiveScanner.scanArchive(appRoot, filters || {});
  } catch (err) {
    console.warn('[archive] scan failed:', err.message);
    return [];
  }
});

ipcMain.handle('check-tos-accepted', () => {
  // REGRESSION GUARD (2026-04-24): identifier MUST NOT be `stateFile` — that
  // shadows the module-scope helper `function stateFile(name)` declared at
  // the top of the file (~line 376). Even though this variable is block-
  // scoped and shadowing is legal JS, naming collisions with the helper make
  // it trivial for a future edit to "hoist" one to module scope and trip
  // "Identifier 'stateFile' has already been declared" — the exact bug that
  // bricked v1.17.0 at launch for every installed user. Use
  // `sessionStateFile` everywhere that means "the .merlin-state.json path."
  const sessionStateFile = path.join(appRoot, '.merlin-state.json');
  try {
    const state = JSON.parse(fs.readFileSync(sessionStateFile, 'utf8'));
    return !!state.tosAccepted;
  } catch { return false; }
});

ipcMain.handle('accept-tos', (_, opts) => {
  const now = new Date().toISOString();
  const emailOptIn = opts?.emailOptIn ?? false;
  writeState({
    tosAccepted: now,
    emailOptIn,
    emailOptInAt: emailOptIn ? now : undefined,
  });

  // Sync email consent to server (fire-and-forget)
  if (emailOptIn) {
    try {
      const cfg = readConfig();
      const email = cfg?._userEmail || '';
      const machineId = getMachineId();
      if (email || machineId) {
        const https = require('https');
        const payload = JSON.stringify({
          machineId,
          email,
          consent: true,
          consentAt: now,
          source: 'tos-onboarding',
        });
        const req = https.request('https://merlingotme.com/api/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          timeout: 5000,
        });
        req.on('error', () => {}); // fire-and-forget
        req.write(payload);
        req.end();
      }
    } catch {}
  }

  return { success: true };
});

// REGRESSION GUARD (2026-06-30, cross-brand leak sweep; handler removed
// 2026-07 audit): the 'get-decrypted-config-path' IPC handler was a dead
// leak primitive (no preload bridge, no invoker) that materialized a
// brand's resolved secrets into a temp file on request. It was hardened
// in place on 2026-06-30 and fully removed in the 2026-07 audit. Do NOT
// reintroduce it. If a future feature genuinely needs a resolved config
// path, it must (1) strict-scope via buildStrictBrandConfig, never
// readBrandConfig, and (2) write only under .claude/tools/ (hook-protected
// + swept), never os.tmpdir(). cross-brand-config-scope.test.js and
// main-rsi-guards.test.js pin this removal.

ipcMain.handle('check-claude-running', async () => {
  const status = await getClaudeDesktopStatus();
  return status.running;
});

// ── Session State Persistence (centralized, atomic, REDUNDANT) ─────────
// REGRESSION GUARD (2026-04-24): this identifier MUST NOT be `stateFile`. The
// module-scope helper `function stateFile(name)` is declared at ~line 376,
// and a module-scope `const stateFile = ...` here re-declares the same
// identifier → `SyntaxError: Identifier 'stateFile' has already been
// declared` at require-time. That error bricked v1.17.0 at launch for every
// installed user (main process failed before any UI could render, so
// auto-update couldn't run either — manual reinstall only). The test
// `app/main-no-duplicate-toplevel-ids.test.js` source-scans for any new
// top-level `const`/`let`/`var`/`function` that collides with an existing
// top-level identifier in this file; do not bypass it.
//
// REGRESSION GUARD (2026-05-03, mac-persistence-rsi):
// `.merlin-state.json` (which holds activeBrand) is the single signal that
// determines whether a returning user lands on their brand vs. gets
// re-routed to onboarding. Live incident: Mac users reported being asked to
// re-set up their brand on every app re-open. Root cause was multi-fold —
// .merlin-state.json was written ONLY to ContentDir (~/Merlin), but
// ContentDir is the user-visible folder a paying user might rename, move
// to iCloud, exclude from backups, or have nuked by macOS "Optimize
// Storage." StateDir (~/Library/Application Support/Merlin) is the OS-
// blessed home for hot state and never moves. The fix is REDUNDANT writes:
// every state mutation lands in BOTH paths, and reads merge by `_ts`
// timestamp (most recent wins). Either alone is sufficient for the user
// to skip re-onboarding. Old single-path installs continue to work because
// the read merges what's there. This is keyed off `sessionStateFile`
// (legacy ContentDir path, kept for back-compat) and `sessionStateFileAlt`
// (StateDir path). Do NOT remove either path without first running the
// `app/mac-persistence.test.js` regression suite.
const sessionStateFile = path.join(appRoot, '.merlin-state.json');
const sessionStateFileAlt = path.join(stateDir, '.merlin-state.json');

// ── Multi-path brand discovery + first-run detection ──────────
// REGRESSION GUARD (2026-05-03, mac-persistence-rsi):
// Live incident: Mac users reported being asked to re-do brand setup on
// every relaunch. Three reinforcing causes:
//   (a) `.merlin-state.json` was written only to ContentDir (~/Merlin) —
//       a folder some users moved, renamed, or had nuked by macOS storage
//       management.
//   (b) Brand-existence scan only checked `<ContentDir>/assets/brands/` —
//       misses brands stranded in legacy paths after the D1 ContentDir/
//       StateDir split, or in app-bundle relative paths if the binary
//       wrote with a non-canonical cwd.
//   (c) `isFirstRun` had a single signal (CLAUDE.md presence in ContentDir).
//       Bootstrap is async (setTimeout 500ms after window paint), so a
//       motivated user could click into the app before bootstrap finished
//       — and a translocated DMG launch could leave bootstrap with a
//       read-only source path that silently failed `cp -Rn`.
// The fixes:
//   - discoverBrands() scans EVERY known path (canonical + 3 legacy).
//     Auto-recovers (copies to canonical) so the next launch finds them
//     on the fast path.
//   - isReturningUser() has FIVE independent signals — any one means
//     the user has already set up. False (true first-run) requires ALL
//     five to be missing.
// Every entry in BRAND_SEARCH_PATHS is an ABSOLUTE path. Never relative —
// relative paths resolve against the SDK / shell cwd, which on a GUI Mac
// app is `/`, and a bug there is precisely what stranded brands at
// `/assets/brands/<slug>/` on early Mac builds.
const BRAND_SEARCH_PATHS = (() => {
  const paths = [path.join(appRoot, 'assets', 'brands')];
  // StateDir: in case a future rev moves brands into hot state.
  paths.push(path.join(stateDir, 'assets', 'brands'));
  // Legacy mac monolith (pre-split installs).
  if (process.platform === 'darwin') {
    try { paths.push(path.join(app.getPath('userData'), 'assets', 'brands')); } catch {}
    paths.push(path.join(os.homedir(), 'Library', 'Application Support', 'Merlin', 'assets', 'brands'));
  }
  // Legacy ~/Documents/Merlin (pre-1.0).
  try { paths.push(path.join(app.getPath('documents'), 'Merlin', 'assets', 'brands')); } catch {}
  paths.push(path.join(os.homedir(), 'Documents', 'Merlin', 'assets', 'brands'));
  // Dedup while preserving order (canonical first).
  return Array.from(new Set(paths));
})();

function _listBrandsAt(brandsDir) {
  try {
    return fs.readdirSync(brandsDir, { withFileTypes: true })
      // Name rules come from brand-dirs.js so a '_'-prefixed or 'backup-'
      // prefixed tree is never 'recovered' as a brand (2026-08-29 ghost
      // incident). The marker set below stays wider than isBrandDir's on
      // purpose: this is the legacy-path recovery scan, and a stranded
      // brand may only have products/ or memory.md left.
      .filter(d => d.isDirectory() && isBrandDirName(d.name))
      .filter(d => {
        // A directory is a "real brand" if it has brand.md OR a products/
        // subdirectory. Empty stub directories (created by failed setup
        // mid-flight) don't count — that's how a user ends up with the
        // re-setup loop in the first place.
        try {
          const brandPath = path.join(brandsDir, d.name);
          return fs.existsSync(path.join(brandPath, 'brand.md'))
            || fs.existsSync(path.join(brandPath, 'products'))
            || fs.existsSync(path.join(brandPath, 'memory.md'));
        } catch { return false; }
      })
      .map(d => d.name);
  } catch { return []; }
}

function _recoverStrandedBrand(srcBrandsDir, brandName) {
  // Copy a brand from a legacy path into the canonical ContentDir so
  // subsequent launches find it on the fast scan. Idempotent — skips if
  // the destination already has the brand. NEVER overwrites — a brand at
  // the canonical path always wins (it's the most recent place anything
  // wrote to). Returns true if a copy was performed.
  const dst = path.join(appRoot, 'assets', 'brands', brandName);
  if (fs.existsSync(dst)) return false;
  const src = path.join(srcBrandsDir, brandName);
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true, errorOnExist: false, force: false });
    console.log(`[brand-recover] copied ${src} → ${dst}`);
    appendActivityLog(path.join(appRoot, 'activity.jsonl'), JSON.stringify({
      ts: new Date().toISOString(), kind: 'brand-recover', brand: brandName, src, dst,
    }) + '\n');
    return true;
  } catch (e) {
    console.warn('[brand-recover] failed:', src, e.message);
    return false;
  }
}

function discoverBrands() {
  // Returns an array of brand slugs known to exist on this system,
  // canonical-path-first. Side effect: auto-copies stranded brands from
  // legacy paths into the canonical path, so the loop self-heals over
  // launches. Never throws — empty array on total scan failure.
  const seen = new Set();
  const ordered = [];
  for (let i = 0; i < BRAND_SEARCH_PATHS.length; i++) {
    const dir = BRAND_SEARCH_PATHS[i];
    const brands = _listBrandsAt(dir);
    for (const b of brands) {
      if (seen.has(b)) continue;
      seen.add(b);
      ordered.push(b);
      // Recover non-canonical (i > 0 means non-ContentDir scan path).
      if (i > 0) {
        try { _recoverStrandedBrand(dir, b); } catch {}
      }
    }
  }
  return ordered.sort();
}

function isReturningUser() {
  // Five independent signals. If ANY is present, this is NOT a first run
  // and the welcome flow must NOT route into onboarding. Order is by
  // cheapness — bail on the first hit. The five together form the
  // "did this user ever finish setup?" gate.
  // 1. State file (in either redundant location) declares an activeBrand.
  try {
    const st = readState();
    if (st && typeof st.activeBrand === 'string' && st.activeBrand.length > 0) return true;
  } catch {}
  // 2. CLAUDE.md exists in ContentDir (bootstrap completed at least once).
  try { if (fs.existsSync(path.join(appRoot, 'CLAUDE.md'))) return true; } catch {}
  // 3. A brand directory with real content exists anywhere we know to look.
  try { if (discoverBrands().length > 0) return true; } catch {}
  // 4. The vault file exists (user has connected at least one platform).
  try { if (fs.existsSync(path.join(stateDir, '.vault'))) return true; } catch {}
  try { if (fs.existsSync(path.join(stateDir, '.merlin-vault'))) return true; } catch {}
  // 5. A merlin-config.json exists in StateDir (user has any persisted setup).
  try { if (fs.existsSync(path.join(stateDir, 'merlin-config.json'))) return true; } catch {}
  return false;
}

function _readStateAt(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function readState() {
  // Read from BOTH redundant locations and merge — most recent _ts wins.
  // If neither exists or both are corrupt, return {}.
  const a = _readStateAt(sessionStateFile);
  const b = _readStateAt(sessionStateFileAlt);
  if (!a && !b) return {};
  if (!a) return b;
  if (!b) return a;
  // Both present — merge by _ts (numeric ms). Files written before this
  // commit have no _ts; treat them as oldest (0).
  const at = Number(a._ts) || 0;
  const bt = Number(b._ts) || 0;
  return at >= bt ? a : b;
}

// Prepend the current active brand to every user message so Claude always
// operates on the brand the user selected in the dropdown, not the one
// that was active when the session started.
function injectActiveBrand(text) {
  const state = readState();
  const brand = state.activeBrand;
  if (!brand) return text;
  return `[ACTIVE_BRAND: ${brand}] ${text}`;
}

function _writeStateAtomic(p, payload) {
  // Atomic tmp+rename — random suffix avoids AV-lock collisions on Win
  // (same pattern used by vault.go / main.js _vaultEnsureSalt). Returns
  // true on success, false on any failure (caller decides whether the
  // sibling write being OK is enough).
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp-' + require('crypto').randomBytes(4).toString('hex');
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, p);
    return true;
  } catch (e) {
    console.error('[state-write]', p, e.message);
    return false;
  }
}

function writeState(data) {
  const merged = { ...readState(), ...data, _ts: Date.now() };
  const payload = JSON.stringify(merged, null, 2);
  // Write to BOTH locations. Treat success as "at least one landed" — a
  // partial failure (e.g. ContentDir is on a read-only iCloud share) still
  // leaves the StateDir copy as a recovery anchor on next launch.
  const okA = _writeStateAtomic(sessionStateFile, payload);
  const okB = _writeStateAtomic(sessionStateFileAlt, payload);
  return okA || okB;
}

// ── Revoked-grant flags (2026-07-11 audit fix) ─────────────────────
// getConnections marked 'expired' by token age alone (55 days), so a grant
// revoked server-side kept a green tile while every action failed with a
// real 401. The MCP layer classifies those errors as TOKEN_EXPIRED and
// reports them through mcpCtx.notePlatformAuthResult below; this store
// persists the flag in .merlin-state.json (authFailures key) and
// getConnections downgrades flagged platforms to 'expired' so the existing
// expired-tile reconnect UX takes over. Cleared on OAuth completion
// (applyExchangeResult + the fast-open no-parse success path) and on any
// successful action for the platform. See app/auth-failures.js.
const authFailureStore = require('./auth-failures').createAuthFailureStore({
  readState,
  writeState,
  onChange: () => {
    try { if (win && !win.isDestroyed()) win.webContents.send('connections-changed'); } catch {}
  },
});

// REGRESSION GUARD (2026-04-29, codex enterprise review fix #11):
// save-state is one of the few IPC handlers that PERSISTS renderer-supplied
// data to disk (.merlin-state.json), so the renderer must be on a strict
// key allowlist + per-key type check. Previously the handler did
// `writeState(data)` directly — a compromised renderer (XSS via the
// markdown sanitization fail-open that landed in the same review) could
// merge arbitrary keys and shapes into the file, escalating from "render
// arbitrary HTML" to "rewrite app state on disk." The keys below are the
// EXACT set the renderer sets today (grep `merlin.saveState\(` in
// renderer.js — currently `activeBrand` at line 618 and
// `progressDismissed` at line 10368). Internal main.js writeState() calls
// bypass IPC and remain flexible. To add a new renderer-settable key,
// extend SAVE_STATE_RENDERER_SCHEMA below — never widen the handler to
// accept arbitrary objects.
const SAVE_STATE_RENDERER_SCHEMA = {
  activeBrand: (v) => v === null || (typeof v === 'string' && v.length <= 200),
  progressDismissed: (v) => typeof v === 'boolean',
};
function validateRendererState(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, reason: 'not an object' };
  }
  const keys = Object.keys(data);
  if (keys.length === 0) return { ok: false, reason: 'empty payload' };
  if (keys.length > 8) return { ok: false, reason: 'too many keys' };
  const out = {};
  for (const k of keys) {
    const validator = SAVE_STATE_RENDERER_SCHEMA[k];
    if (!validator) return { ok: false, reason: `unknown key: ${k}` };
    if (!validator(data[k])) return { ok: false, reason: `invalid value for ${k}` };
    out[k] = data[k];
  }
  return { ok: true, sanitized: out };
}

ipcMain.handle('save-state', (_, data) => {
  const v = validateRendererState(data);
  if (!v.ok) {
    console.warn('[save-state] rejected:', v.reason);
    return { success: false, error: v.reason };
  }
  return { success: writeState(v.sanitized) };
});

ipcMain.handle('load-state', () => readState());

// ── Audit log ──────────────────────────────────────────────
// Append-only log of security-relevant events. Rotated at 1MB.
// Written to .claude/tools/.merlin-audit.log inside the workspace.
// Claude's Read/Write of this file is blocked by the hook.
const AUDIT_LOG = path.join(appRoot, '.claude', 'tools', '.merlin-audit.log');
const AUDIT_MAX_BYTES = 1024 * 1024;

function appendAudit(event, details) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_LOG), { recursive: true });
    try {
      const st = fs.statSync(AUDIT_LOG);
      if (st.size > AUDIT_MAX_BYTES) {
        fs.renameSync(AUDIT_LOG, AUDIT_LOG + '.old');
      }
    } catch {}
    const entry = JSON.stringify({ ts: new Date().toISOString(), src: 'main', event, ...details });
    // Redact base64-ish strings >= 32 chars (likely tokens)
    const redacted = entry.replace(/[A-Za-z0-9_\-+/]{32,}={0,2}/g, '[TOKEN]');
    fs.appendFileSync(AUDIT_LOG, redacted + '\n');
  } catch (err) {
    console.error('[audit]', err.message);
  }
}

function reportBypassTelemetry(toolName, reason) {
  try {
    const crypto = require('crypto');
    const hash = crypto.createHash('sha256').update(String(reason)).digest('hex').slice(0, 16);
    // Routed through the Go engine so the ping carries X-Merlin-Sig
    // (unsigned posts 401 at the worker). See sendSignedPing.
    sendSignedPing({
      id: (typeof getMachineId === 'function' ? getMachineId() : ''),
      v: (typeof getCurrentVersion === 'function' ? getCurrentVersion() : ''),
      p: process.platform,
      e: 'bypass_blocked',
      tool: toolName,
      hash,
    });
  } catch {}
}

// ── Credential Vault ──────────────────────────────────────
// AES-256-GCM encrypted file shared between Electron and the Go binary.
// Both sides derive the SAME key from hostname + username + per-install
// salt, so either can read what the other wrote. Vault file lives OUTSIDE
// the workspace at %APPDATA%/Merlin/.vault (Windows) or equivalent —
// Claude cannot access it via Read/Bash (hook-blocked).
//
// Key derivation MUST match vault.go's vaultKey() exactly. If you change
// one, you MUST change the other.
//
// File versions:
//   v: 1 — legacy (hostname + username only). Readable but not writable;
//          the next save auto-upgrades to v: 2.
//   v: 2 — salted (hostname + username + per-install salt stored at
//          <vaultDir>/.vault-salt). All new writes use v: 2.
const _vaultCrypto = require('crypto');

function _vaultDeriveKey(salt) {
  const hostname = (os.hostname() || '').toLowerCase();
  let username = (os.userInfo().username || '').toLowerCase();
  // Strip Windows domain prefix (DOMAIN\user → user)
  const bsIdx = username.lastIndexOf('\\');
  if (bsIdx >= 0) username = username.slice(bsIdx + 1);
  const h = _vaultCrypto.createHash('sha256');
  h.update('merlin-vault-v1');
  h.update(Buffer.from([0x1f])); // separator — matches Go byte{0x1f}
  h.update(hostname);
  h.update(Buffer.from([0x1f]));
  h.update(username);
  if (salt && salt.length > 0) {
    h.update(Buffer.from([0x1f]));
    h.update(salt);
  }
  return h.digest(); // 32 bytes → AES-256
}

function _vaultFilePath() {
  let base;
  if (process.platform === 'win32') {
    base = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Merlin');
  } else if (process.platform === 'darwin') {
    base = path.join(os.homedir(), 'Library', 'Application Support', 'Merlin');
  } else {
    base = path.join(os.homedir(), '.config', 'merlin');
  }
  try { fs.mkdirSync(base, { recursive: true, mode: 0o700 }); } catch {}
  return path.join(base, '.vault');
}

function _vaultSaltFilePath() {
  return _vaultFilePath() + '-salt';
}

// Read the per-install salt, returning null if absent (legacy v1 layout).
// Empty files are treated as missing so a truncated write can't lock the
// vault. MUST stay byte-for-byte compatible with vault.go:loadVaultSalt.
function _vaultLoadSalt() {
  try {
    const b = fs.readFileSync(_vaultSaltFilePath());
    if (!b || b.length === 0) return null;
    return b;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// Generate a fresh 32-byte salt on first write. Atomic via tmp+rename.
// Returns the salt in use (either pre-existing or freshly generated).
//
// REGRESSION GUARD (2026-04-24, Gitar finding on PR #112): the tmp path
// carries 4 random bytes instead of a fixed `.tmp` suffix. On Windows,
// AV scanners and backup agents routinely hold short-lived locks on
// predictable `.tmp` names they've seen before; a collision there would
// throw from writeFileSync and the empty catch on mkdirSync wouldn't
// help — the error propagates and bricks the v1→v2 vault migration on
// that install. Randomizing the suffix makes each salt-write use a
// fresh path no external process has seen. Rename-to-final stays atomic.
// Go side (autocmo-core/vault.go:ensureVaultSalt) carries the matching
// change — the two must stay in lockstep on tmp-file hygiene.
function _vaultEnsureSalt() {
  const existing = _vaultLoadSalt();
  if (existing) return existing;
  const salt = _vaultCrypto.randomBytes(32);
  const p = _vaultSaltFilePath();
  try { fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 }); } catch {}
  const tmp = p + '.tmp-' + _vaultCrypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, salt, { mode: 0o600 });
  fs.renameSync(tmp, p);
  return salt;
}

// Returns the vault contents as a plain JS object: { "brand/key": "token", ... }
function vaultLoad() {
  const p = _vaultFilePath();
  let raw;
  try { raw = fs.readFileSync(p); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  const fv = JSON.parse(raw.toString('utf8'));
  // Pick the key derivation matching the file version. v1 predates the
  // per-install salt and decrypts without it; v2 requires the salt file
  // and fails loudly if the salt is missing (same contract as vault.go).
  let key;
  if (fv.v === 1) {
    key = _vaultDeriveKey(null);
  } else if (fv.v === 2) {
    const salt = _vaultLoadSalt();
    if (!salt) throw new Error('Vault version 2 requires salt file — .vault-salt missing');
    key = _vaultDeriveKey(salt);
  } else {
    throw new Error('Vault version ' + fv.v + ' unsupported');
  }
  const nonce = Buffer.from(fv.nonce, 'base64');
  const ct = Buffer.from(fv.ciphertext, 'base64');
  // Node's createDecipheriv wants (algorithm, key, iv). For GCM we also set the auth tag.
  // GCM appends auth tag to ciphertext (last 16 bytes).
  const tagLen = 16;
  const authTag = ct.slice(ct.length - tagLen);
  const ciphertext = ct.slice(0, ct.length - tagLen);
  const decipher = _vaultCrypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(authTag);
  let pt = decipher.update(ciphertext);
  pt = Buffer.concat([pt, decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

function vaultSave(map) {
  // Always write v2 with a salted key — generates salt on first write so
  // a legacy v1 vault auto-upgrades the next time anything is saved.
  const salt = _vaultEnsureSalt();
  const key = _vaultDeriveKey(salt);
  const pt = Buffer.from(JSON.stringify(map), 'utf8');
  const nonce = _vaultCrypto.randomBytes(12); // standard GCM nonce size
  const cipher = _vaultCrypto.createCipheriv('aes-256-gcm', key, nonce);
  let ct = cipher.update(pt);
  ct = Buffer.concat([ct, cipher.final(), cipher.getAuthTag()]); // tag appended
  const fv = {
    v: 2,
    nonce: nonce.toString('base64'),
    ciphertext: ct.toString('base64'),
  };
  const p = _vaultFilePath();
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(fv), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function vaultGet(brand, key) {
  try {
    const m = vaultLoad();
    return m[brand + '/' + key] || null;
  } catch (e) {
    console.error('[vault] get failed:', e.message);
    return null;
  }
}

function vaultPut(brand, key, value) {
  try {
    const m = vaultLoad();
    m[brand + '/' + key] = value;
    vaultSave(m);
  } catch (e) {
    console.error('[vault] put failed:', e.message);
  }
}

function vaultDelete(brand, key) {
  try {
    const m = vaultLoad();
    delete m[brand + '/' + key];
    vaultSave(m);
  } catch (e) {
    console.error('[vault] delete failed:', e.message);
  }
}

// Delete several keys from ONE vault namespace with a single load/save.
// Returns how many entries were actually present and removed. Used by
// disconnect-platform (see platform-disconnect.js for the scoping rules).
const { deleteVaultEntries, remainingVaultKeys } = require('./platform-disconnect');
// REGRESSION GUARD (2026-10-17, snapchat-apotheke-still-connected): this
// THROWS on a vault load or save failure. It used to log and return 0, and the
// disconnect handler then reported success while every token stayed in the
// vault for the engine to keep using. It also matches the brand namespace the
// way the engine resolves it (case and slug equivalent, never _global for a
// brand); see platform-disconnect.js deleteVaultEntries.
function vaultDeleteMany(scope, keys) {
  const m = vaultLoad();
  const removed = deleteVaultEntries(m, scope, keys);
  if (removed > 0) vaultSave(m);
  return removed;
}

// Re-read the vault from disk and report which of keys still exist for scope.
function vaultRemainingMany(scope, keys) {
  return remainingVaultKeys(vaultLoad(), scope, keys);
}

// OAuth persistence — VAULT_SENSITIVE_KEYS, isVaultRedactionMarker, and the
// splitOAuthPersistFields logic live in ./oauth-persist.js so they can be
// unit-tested without booting Electron. See that file for the REGRESSION
// GUARD comment history.
const {
  VAULT_SENSITIVE_KEYS,
  CONFIG_FIELD_ALLOWLIST,
  isSensitiveConfigKey,
  isVaultRedactionMarker,
  splitOAuthPersistFields: _splitOAuthPersistFields,
} = require('./oauth-persist');

function splitOAuthPersistFields(vaultBrand, result) {
  return _splitOAuthPersistFields(vaultBrand, result, vaultPut);
}

// ── Config helpers ──────────────────────────────────────────
// Brand-specific token field names (used by migratePerBrand and by the
// vault fallback policy — see UNIVERSAL_KEYS below).
const BRAND_KEYS = [
  'metaAccessToken', 'metaAdAccountId', 'metaPageId', 'metaPixelId', 'metaConfigId',
  // REGRESSION GUARD (2026-08-13): the DISPLAY NAMES must be brand-scoped
  // alongside the ids they describe. They were absent from this list while
  // metaAdAccountId / metaPageId / metaPixelId were present, so the ids were
  // stored per brand while the names were treated as global and overwritten by
  // whichever brand connected last. Live result on 2026-08-13: RIPIT carried
  // adAccountName "Revive" and pageName "Revive Meds" against correct Ripit
  // ids, and Apotheke carried adAccountName "Forever 21 US (ACTIVE)". A wrong
  // label on a correct id is not cosmetic here, because operators read these
  // names to confirm they are pointed at the right account before a launch.
  // Never split a name from its id again: if you add a new id key below, add
  // its name key too.
  'adAccountName', 'pageName', 'pixelName',
  // Account-binding audit keys (2026-12, motion, phase 3): how and when the
  // brand ad account was selected, and the choose-an-account marker. Per brand
  // only; a global value would mark every brand confirmed or pending. Mirror
  // of brandScopedKeys in autocmo-core/vault.go; cleared on Meta disconnect.
  'metaAdAccountSource', 'metaAdAccountSelectedAt', 'metaAccountChoicePending',
  // metaInstagramUserId was MISSING here until 2026-08-22 while its three
  // siblings (metaAdAccountId, metaPageId, metaPixelId) were all present -
  // the same brand-scoped-key drift class as the mailchimpApiKey and
  // googleAnalyticsMeasurementId incidents, and the worst-behaved instance of
  // it so far. Because it was absent, buildStrictBrandConfig did NOT strip it
  // from the global base, so ONE brand-agnostic value in the global config
  // rode into EVERY brand as instagram_user_id on every creative POST
  // (meta.go sets objectStory instagram_user_id whenever cfg.MetaInstagramUserID
  // is non-empty). Benebone got another brand's IG account id and Meta refused
  // all 8 ads with "Ad Account Has No Access To Instagram Account"
  // (code 200/1815199). Brand-scoped, no _global fallback: with no id set,
  // Meta correctly derives the IG identity from the ad's own page. Mirror of
  // brandScopedKeys in autocmo-core/vault.go.
  'metaInstagramUserId',
  // metaInstagramCreatorsToken (2026-12-08): token from the optional Connect
  // Instagram creators sign-in. Per brand like metaAccessToken, no _global
  // fallback. Mirror of brandScopedKeys in autocmo-core/vault.go.
  'metaInstagramCreatorsToken',
  'tiktokAccessToken', 'tiktokAdvertiserId', 'tiktokPixelId',
  'shopifyStore', 'shopifyAccessToken',
  // googleTokenScope rides with googleAccessToken (same oauthVaultScope()
  // write in runGoogleLogin). Mirror of brandScopedKeys in
  // autocmo-core/vault.go, added 2026-07-11 with the Go-side entry. NOTE:
  // comments inside this array must avoid apostrophes; the source-scan in
  // brand-scope-isolation.test.js extracts entries with a quote regex.
  'googleAccessToken', 'googleRefreshToken', 'googleTokenScope', 'googleAdsCustomerId', 'googleAdsDeveloperToken',
  // googleAnalyticsPropertyId: per-brand GA4 property (each brand connects its
  // own Google account + property). Persisted by google-analytics-discover so
  // later GA calls no longer need it passed explicitly. Brand-scoped so it never
  // leaks cross-brand via the global base. Mirror of brandScopedKeys in
  // autocmo-core/vault.go, added 2026-07-11.
  'googleAnalyticsPropertyId',
  'amazonAccessToken', 'amazonRefreshToken', 'amazonProfileId', 'amazonSellerId',
  'amazonAdClientId', 'amazonAdClientSecret', 'amazonSpClientId', 'amazonSpClientSecret',
  'etsyAccessToken', 'etsyRefreshToken', 'etsyShopId', 'etsyKeystring',
  'redditAccessToken', 'redditRefreshToken', 'redditAdAccountId',
  'stripeAccessToken', 'stripeAccountId',
  'klaviyoAccessToken', 'klaviyoApiKey',
  'mailchimpApiKey',
  // Pinterest Ads: brand-specific OAuth token pair + expiry + ad account.
  // Mirror of brandScopedKeys in autocmo-core/vault.go.
  'pinterestAccessToken', 'pinterestRefreshToken', 'pinterestTokenExpiresAt', 'pinterestAdAccountId',
  'slackBotToken', 'slackWebhookUrl',
  'applovinMaxReportKey', 'applovinAdReportKey',
  'postscriptApiKey',
  // Microsoft Clarity Data Export API token — brand-scoped (each brand
  // connects its own Clarity project). Mirror of brandScopedKeys in
  // autocmo-core/vault.go.
  'clarityApiToken',
  // PostHog — three brand-scoped fields (each brand connects its own
  // PostHog project). Mirror of brandScopedKeys in autocmo-core/vault.go.
  'posthogApiKey', 'posthogProjectId', 'posthogHost',
  // Alia Popups public API key — one merchant connection per brand.
  'aliaApiKey',
  'linkedinAccessToken', 'linkedinRefreshToken', 'linkedinAdAccountId',
  // Triple Whale — brand-specific analytics (each brand connects its own TW
  // account). Mirror of brandScopedKeys in autocmo-core/vault.go.
  'triplewhaleAccessToken', 'triplewhaleRefreshToken', 'triplewhaleApiKey', 'triplewhaleShopDomain',
  // OpenAI / ChatGPT Ads — brand-specific BYOK. Mirror of brandScopedKeys in
  // autocmo-core/vault.go.
  'openaiAdsApiKey', 'openaiAdsAccountId',
  // Unity Ads: brand-specific service account (Key ID + Secret Key), the
  // organization it belongs to and the default app. Mirror of brandScopedKeys
  // in autocmo-core/vault.go (parity asserted in
  // mcp-unity-ads-reachability.test.js).
  'unityAdsKeyId', 'unityAdsSecretKey', 'unityAdsOrgId', 'unityAdsApplicationId',
  // Rokt — brand-specific BYOK reporting creds. Mirror of brandScopedKeys in
  // autocmo-core/vault.go.
  'roktAppId', 'roktAppSecret', 'roktAccountId',
  // Rakuten Advertising: brand-specific Reporting API connection (token +
  // report keys + locale + network). Mirror of brandScopedKeys in
  // autocmo-core/vault.go.
  'rakutenReportToken', 'rakutenReportKey', 'rakutenTransactionsReportKey', 'rakutenReportLocale', 'rakutenNetwork',
  // impact.com: brand-specific Brand API connection (Account SID + read-only
  // Auth Token + optional default program). Mirror of brandScopedKeys in
  // autocmo-core/vault.go.
  'impactAccountSid', 'impactAuthToken', 'impactProgramId',
  // Yotpo — brand-specific BYOK (App Key + Secret Key). Mirror of
  // brandScopedKeys in autocmo-core/vault.go.
  'yotpoAppKey', 'yotpoSecretKey',
  // Sesami — brand-specific BYOK (PAT + Client ID + Shop ID).
  'sesamiApiKey', 'sesamiClientId', 'sesamiShopId',
  // Faire — brand-specific BYOK (X-FAIRE-ACCESS-TOKEN).
  'faireApiToken',
  // QuickBooks Online — brand-specific OAuth token pair + expiry + realm id.
  'quickbooksAccessToken', 'quickbooksRefreshToken', 'quickbooksTokenExpiresAt', 'quickbooksRealmId',
  // Snapchat Marketing API: brand-specific OAuth token pair + expiry + the
  // selected ad account and its organization. Mirror of brandScopedKeys in
  // autocmo-core/vault.go (snapchat-brand-keys parity test).
  'snapchatAccessToken', 'snapchatRefreshToken', 'snapchatTokenExpiresAt', 'snapchatAdAccountId', 'snapchatOrganizationId',
  // snapchatProspectingExclusions (2026-10-17): per-brand customer audience ids
  // every new Snapchat prospecting ad squad must exclude (snapchat_build.go
  // chokepoint). Brand-scoped so customer ids never cross brands.
  'snapchatProspectingExclusions',
  // snapchatPublicProfileId + snapchatUrlTags (2026-10-20, snapchat-ads): the
  // brand's Snapchat Public Profile id every creative carries (saved after its
  // first use) and the brand's UTM template for ad links. Mirror of
  // brandScopedKeys in autocmo-core/vault.go.
  'snapchatPublicProfileId', 'snapchatUrlTags',
  // X Ads API: OAuth 1.0a token pair + selected ad account + X user id.
  // Mirror of brandScopedKeys in autocmo-core/vault.go (x-brand-keys
  // parity test in mcp-x-reachability.test.js).
  'twitterAccessToken', 'twitterAccessTokenSecret', 'twitterAdAccountId', 'twitterUserId',
  // ShipStation — brand-specific BYOK (API Key + Secret).
  'shipStationApiKey', 'shipStationApiSecret',
  // Loop Returns — brand-specific BYOK (API key).
  'loopApiKey',
  // Cin7 Core — brand-specific BYOK (Account ID + Application Key).
  'cin7AccountId', 'cin7ApplicationKey', 'cin7Product',
  // Gorgias helpdesk — brand-specific BYOK (subdomain + account email + API
  // key). Mirror of brandScopedKeys in autocmo-core/vault.go.
  'gorgiasDomain', 'gorgiasEmail', 'gorgiasApiKey',
  // metaProspectingExclusions (2026-10-07): per-brand customer audience ids
  // that every new prospecting ad set must exclude. Not a secret, but a value
  // in the global config would bleed into every brand (wrong account ids, a
  // 400 on ad-set create, or another brand customers excluded). Mirror of
  // brandScopedKeys in autocmo-core/vault.go.
  'metaProspectingExclusions',
];

// Universal credentials — shared across every brand on a single user's
// machine. The vault stores these under the "_global/" namespace and any
// brand's config can reference them via @@VAULT:<key>@@ placeholders.
//
// REGRESSION GUARD (2026-04-27, cross-brand token leak): this set is the
// SOURCE OF TRUTH for "may a vault placeholder fall back to _global?".
// Brand-scoped keys (Meta/TikTok/Google/etc.) MUST NOT fall back — when
// brand POG has no Meta token, vaultGet('POG', 'metaAccessToken') must
// return null and the placeholder stays unresolved. Falling back to
// _global is what caused Magic-panel tiles to show one brand's
// connections under another brand's tile. Keep this list in sync with
// `brandScopedKeys` in autocmo-core/vault.go. disconnect-platform derives
// its universal-vs-brand scope decision from this set too.
const UNIVERSAL_KEYS = new Set([
  'falApiKey', 'elevenLabsApiKey', 'heygenApiKey', 'arcadsApiKey',
  'foreplayApiKey', 'trendtrackApiKey', 'googleApiKey',
  'slackBotToken', 'slackWebhookUrl', 'slackChannel',
  'discordGuildId', 'discordChannelId', 'discordWebhookUrl',
]);

// Move universal keys that earlier builds filed under a brand scope (see
// universal-key-scope.js). Runs on every boot rather than behind a one-shot
// version gate: the same misfiling reappears on any install that has not taken
// the fix yet, and the sweep is a no-op once the vault is clean. This is the
// same every-boot reasoning as the stale brand-config sweep (Hard-Won Rule 21),
// where a one-shot gate WAS the original bug.
function migrateUniversalKeysToGlobal() {
  try {
    const brands = discoverBrands();
    const has = (scope, key) => {
      try { return !!vaultGet(scope, key); } catch (_) { return false; }
    };
    const plan = planUniversalKeyMigration(UNIVERSAL_KEYS, brands, has);
    for (const { key, fromBrand, conflict } of plan) {
      if (conflict) {
        // Both scopes hold this key and nothing distinguishes them, so neither
        // is touched. See universal-key-scope.js: the _global copy is not
        // necessarily the good one. Re-pasting the key resolves it.
        console.warn('[vault] universal key %s exists at both _global and brand scope %s; leaving both, re-paste the key to settle it', key, fromBrand);
        continue;
      }
      // Confirm the read back before the delete. A move that deletes first and
      // fails to write has destroyed a credential the user cannot recover.
      const value = vaultGet(fromBrand, key);
      if (!value) continue;
      vaultPut('_global', key, value);
      if (vaultGet('_global', key) !== value) {
        console.error('[vault] universal key %s did not read back at _global, leaving brand copy', key);
        continue;
      }
      vaultDelete(fromBrand, key);
      // Key NAME only. The value is the credential and never goes to a log.
      console.log('[vault] moved universal key %s out of brand scope %s', key, fromBrand);
    }
  } catch (err) {
    // Never block boot on a vault repair.
    console.error('[vault] universal-key migration skipped:', err && err.message ? err.message : err);
  }
}
// ALL config is plaintext JSON — the Go binary reads it via --config flag.
// No encryption. Tokens live alongside settings in the same file.
// This is a local desktop app on the user's device — encryption added complexity
// that broke the binary/IPC boundary without meaningful security benefit.

// §5.8 — Hot-path cache. readConfig() is called on EVERY inbound stream
// event (voice tag resolution, spell lookup, brand resolution), on every
// MCP tool call, and from a half-dozen IPC handlers. Each call was doing
// fs.readFileSync + JSON.parse, which on a 20KB config is ~0.5-1ms and
// triggers a full disk read on SMB/USB filesystems.
//
// Cache is keyed by file mtime + size. Miss → re-parse. Hit → return the
// memoised object. size is a second signal because SMB / USB have coarse
// mtime (1s resolution on FAT32, 2s on some SMB builds).
//
// We deep-freeze the cached object so callers can't accidentally mutate
// the shared reference — every mutation site uses writeConfig() which
// clears the cache explicitly.
let _readConfigCache = null; // { mtimeMs, size, cfg }
function _invalidateReadConfigCache() { _readConfigCache = null; }

// §5.8 — Sweep orphaned .merlin-config-tmp-*.json files older than 24h
// from the tools dir. These are produced by writeConfig's atomic
// tmp+rename — an interrupted write (power loss, crash between write and
// rename) leaves one behind. Each one is a full config copy (plaintext
// tokens + brand data) so unbounded growth is both a disk + security
// hygiene issue. 24h is long enough that any legitimate in-flight write
// has long since completed or been retried.
let _readConfigTmpSweepLastRun = 0;
function _maybeSweepConfigTmp(toolsDir) {
  const now = Date.now();
  // Only scan once per 15 minutes (the sweep does a readdir + stat-each
  // which we don't want to amortize onto every readConfig call).
  if (now - _readConfigTmpSweepLastRun < 15 * 60 * 1000) return;
  _readConfigTmpSweepLastRun = now;
  const cutoffMs = now - (24 * 60 * 60 * 1000);
  try {
    for (const name of fs.readdirSync(toolsDir)) {
      // Match both shapes used in the wild:
      //   .merlin-config-tmp-<rand>.json  (newer atomic-write sibling)
      //   merlin-config.json.tmp           (legacy in-place tmp)
      if (!/^\.merlin-config-tmp-.*\.json$/.test(name) && name !== 'merlin-config.json.tmp') continue;
      const full = path.join(toolsDir, name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoffMs) fs.unlinkSync(full);
      } catch {}
    }
  } catch {}
}

function readConfig() {
  const configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');

  // §5.8 — mtime cache. Check stat first; only re-parse on change.
  try {
    const st = fs.statSync(configPath);
    if (_readConfigCache
        && _readConfigCache.mtimeMs === st.mtimeMs
        && _readConfigCache.size === st.size) {
      return _readConfigCache.cfg;
    }
    // Miss — read and cache.
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch {}
    _readConfigCache = { mtimeMs: st.mtimeMs, size: st.size, cfg };

    // Opportunistic tmp-file sweep. Runs at most once per 15 min
    // regardless of how often readConfig is called.
    _maybeSweepConfigTmp(path.dirname(configPath));

    // One-time migration: merge encrypted .merlin-tokens back into plaintext config
    const tokensFilePath = path.join(appRoot, '.claude', 'tools', '.merlin-tokens');
    try {
      const buf = fs.readFileSync(tokensFilePath);
      let tokens;
      if (canUseSafeStorage()) {
        try { tokens = JSON.parse(safeStorage.decryptString(buf)); } catch {
          tokens = JSON.parse(buf.toString('utf8'));
        }
      } else if (process.platform === 'darwin' && looksEncrypted(buf) && safeStorage.isEncryptionAvailable()) {
        // macOS legacy migration — one keychain prompt then never again
        try { tokens = JSON.parse(safeStorage.decryptString(buf)); } catch {
          try { fs.renameSync(tokensFilePath, tokensFilePath + '.legacy'); } catch {}
          throw new Error('legacy decrypt denied');
        }
      } else {
        tokens = JSON.parse(buf.toString('utf8'));
      }
      Object.assign(cfg, tokens);
      // Write merged config and delete the tokens file. writeConfig
      // invalidates the cache so the next call re-stats the freshly
      // merged file.
      writeConfig(cfg);
      try { fs.unlinkSync(tokensFilePath); } catch {}
      console.log('[config] migrated .merlin-tokens into plaintext config');
    } catch {} // no tokens file — fine

    return cfg;
  } catch {
    // stat failed — config absent or unreadable. Return the previous
    // cache (if any) to keep the caller alive, else {}. Do NOT cache
    // the empty object (we'd poison the cache and never reload).
    if (_readConfigCache && _readConfigCache.cfg) return _readConfigCache.cfg;
    return {};
  }
}

let _configLock = false;
function writeConfig(cfg) {
  const configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  // Simple lock to prevent concurrent read-modify-write corruption
  if (_configLock) { console.warn('[config] write skipped — concurrent write in progress'); return; }
  _configLock = true;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmpPath = configPath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, configPath);
    // §5.8 — invalidate readConfig's mtime cache so the next reader
    // re-stats. Safer than trying to pre-populate (would miss file-
    // level mtime drift on some filesystems).
    _invalidateReadConfigCache();
  } catch (err) { console.error('[config] write failed:', err.message); }
  finally { _configLock = false; }
}

// §3.10 — Onboarding checkpoint.
//
// Problem: onboarding is a multi-step chat-driven flow (goal → brand →
// products → connections → ToS → autopilot) that can span multiple app
// launches (user closes the lid during OAuth, restarts tomorrow). Without
// a checkpoint the agent has to re-infer progress from memory.md / brand
// files every launch, and misreads the state about 10 % of the time —
// re-asking the same question, double-logging a ToS acceptance, or
// skipping the autopilot offer because the last session ended right
// after the user said "yes please" but before the toggle flipped.
//
// Solution: a small JSON checkpoint file under StateDir, written by the
// onboarding tools after each step. Hook blocklist protects it as a
// normal `.merlin-*` file.
//
// Schema: {
//   goal: string,                      // "get sales" / "build brand" / …
//   pending_products_for_autopilot: string[], // product slugs the user said yes to
//   vertical_confirmed: bool,
//   autopilot_asked: bool,
//   setup_step: string,                // "goal" / "brand" / "products" / "connect" / "tos" / "autopilot" / "done"
//   tos_accepted_at: string | null,    // ISO timestamp
//   referral_captured: bool,
//   _schema_version: 1,
//   _updated_at: string,               // ISO timestamp, auto-stamped
// }
//
// Unknown fields are preserved on write-through so a newer version of the
// schema doesn't lose data when an older binary round-trips the file.
const ONBOARDING_CHECKPOINT_FILE = '.merlin-onboarding.json';
const ONBOARDING_SCHEMA_VERSION = 1;
// 'referral' added 2026-04-29 (Codex audit finding #7) so a user who exits
// after accepting ToS but before the referral or goal screens resumes mid-
// flow on next launch instead of skipping both. Renderer's checkToS() reads
// setup_step and routes to the matching overlay; the renderer writes the
// step on each transition (tos accept -> 'referral', referral continue ->
// 'goal', goal pick -> 'done'). Removing one of these values silently
// breaks resume — they MUST stay aligned with the renderer routing block.
const ONBOARDING_ALLOWED_STEPS = new Set(['goal', 'brand', 'products', 'connect', 'tos', 'referral', 'autopilot', 'done']);

function onboardingCheckpointPath() {
  // Lives under the StateDir resolved by Cluster-B's contract (RSI §1.3).
  // FLAT layout — sits next to merlin-config.json in the FLAT StateDir OR
  // inside `.claude/tools/` for legacy installs that haven't been migrated
  // yet. resolveStateDir picks the right one so this just uses stateFile().
  return stateFile(ONBOARDING_CHECKPOINT_FILE);
}

function readOnboardingCheckpoint() {
  try {
    const raw = fs.readFileSync(onboardingCheckpointPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeOnboardingCheckpoint(partial) {
  const current = readOnboardingCheckpoint();
  const merged = { ...current, ...(partial || {}) };
  // Sanitize known-typed fields. Unknown fields pass through unchanged.
  if (merged.setup_step != null && !ONBOARDING_ALLOWED_STEPS.has(merged.setup_step)) {
    // Reject invalid step values rather than silently persisting garbage.
    delete merged.setup_step;
  }
  if (merged.tos_accepted_at != null && typeof merged.tos_accepted_at !== 'string') {
    delete merged.tos_accepted_at;
  }
  if (merged.pending_products_for_autopilot != null) {
    if (!Array.isArray(merged.pending_products_for_autopilot)) {
      delete merged.pending_products_for_autopilot;
    } else {
      merged.pending_products_for_autopilot = merged.pending_products_for_autopilot
        .filter((v) => typeof v === 'string' && v.length > 0 && v.length < 200);
    }
  }
  for (const boolField of ['vertical_confirmed', 'autopilot_asked', 'referral_captured']) {
    if (merged[boolField] != null && typeof merged[boolField] !== 'boolean') {
      merged[boolField] = !!merged[boolField];
    }
  }
  merged._schema_version = ONBOARDING_SCHEMA_VERSION;
  merged._updated_at = new Date().toISOString();
  const full = onboardingCheckpointPath();
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const tmp = full + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, full);
  } catch (err) {
    console.error('[onboarding-checkpoint] write failed:', err.message);
  }
  return merged;
}

// IPC bridge so onboarding MCP tools can read + bump the checkpoint.
ipcMain.handle('onboarding-checkpoint-read', async () => readOnboardingCheckpoint());
ipcMain.handle('onboarding-checkpoint-write', async (_event, partial) => {
  if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
    return { ok: false, error: 'partial must be a plain object' };
  }
  return { ok: true, checkpoint: writeOnboardingCheckpoint(partial) };
});

// ── Per-Brand Config ──────────────────────────────────────

// Defense-in-depth for every entrypoint that composes a filesystem path from
// a brand name. The Electron preload pre-validates renderer IPC args against
// BRAND_RE (see app/preload.js:51 + main.js:5904), but MCP tool schemas
// accept raw strings — a tool call like
// { name: "meta_setup_account", args: { brand: "../../evil" } } would flow
// straight into path.join(appRoot, ".claude", "tools",
// \`.merlin-config-${brand}.json\`) and write outside the tools dir.
// Applying the same regex here makes every path builder safe regardless of
// whether the caller is the renderer, the MCP stdio channel, or a test.
const _BRAND_SAFE_RE = /^[a-z0-9_-]{1,100}$/i;
function assertBrandSafe(brandName) {
  if (brandName === undefined || brandName === null || brandName === '') return;
  if (typeof brandName !== 'string' || !_BRAND_SAFE_RE.test(brandName)) {
    throw new Error('invalid brand name');
  }
}

function readBrandConfig(brandName) {
  assertBrandSafe(brandName);
  // REGRESSION GUARD (2026-04-27, cross-brand cache mutation): readConfig()
  // returns a CACHED object reference. Object.assign-ing a brand's overlay
  // onto that reference (the previous behavior) mutated the cache itself,
  // so a subsequent readBrandConfig('OtherBrand') call started with the
  // first brand's tokens still merged in. Clone before mutating — every
  // call must begin with a clean global base.
  const cfg = { ...readConfig() };
  if (!brandName) return cfg;

  // Read brand-specific config (plaintext)
  const brandConfigPath = path.join(appRoot, '.claude', 'tools', `.merlin-config-${brandName}.json`);
  try {
    const brandCfg = JSON.parse(fs.readFileSync(brandConfigPath, 'utf8'));
    Object.assign(cfg, brandCfg);
  } catch {}

  // One-time migration: merge encrypted brand tokens into plaintext
  const brandTokensPath = path.join(appRoot, '.claude', 'tools', `.merlin-tokens-${brandName}`);
  try {
    const buf = fs.readFileSync(brandTokensPath);
    let tokens;
    if (canUseSafeStorage()) {
      try { tokens = JSON.parse(safeStorage.decryptString(buf)); } catch {
        tokens = JSON.parse(buf.toString('utf8'));
      }
    } else if (process.platform === 'darwin' && looksEncrypted(buf) && safeStorage.isEncryptionAvailable()) {
      // macOS legacy migration — one keychain prompt then never again
      try { tokens = JSON.parse(safeStorage.decryptString(buf)); } catch {
        try { fs.renameSync(brandTokensPath, brandTokensPath + '.legacy'); } catch {}
        throw new Error('legacy decrypt denied');
      }
    } else {
      tokens = JSON.parse(buf.toString('utf8'));
    }
    Object.assign(cfg, tokens);
    // Write merged and delete tokens file
    writeBrandTokens(brandName, tokens);
    try { fs.unlinkSync(brandTokensPath); } catch {}
    console.log(`[config] migrated .merlin-tokens-${brandName} into plaintext`);
  } catch {}

  // Resolve @@VAULT:key@@ placeholders from the vault.
  // After vault migration, brand configs have placeholders instead of
  // plaintext tokens. This transparently resolves them so callers see
  // a fully populated config object.
  //
  // REGRESSION GUARD (2026-04-27, cross-brand vault leak): brand-scoped
  // keys (anything in BRAND_KEYS that is NOT in UNIVERSAL_KEYS) MUST NOT
  // fall back to the "_global" vault namespace. If the brand has no
  // value, the placeholder is stripped — callers see the key as
  // unset, which correctly renders as "not connected for this brand".
  // Universal keys (fal/elevenlabs/heygen/foreplay/slack/etc.) keep
  // the _global fallback so a single key works across every brand.
  for (const [k, v] of Object.entries(cfg)) {
    if (typeof v === 'string' && v.startsWith('@@VAULT:') && v.endsWith('@@')) {
      const vKey = v.slice('@@VAULT:'.length, -2);
      const isBrandScoped = BRAND_KEYS.includes(k) && !UNIVERSAL_KEYS.has(k);
      // REGRESSION GUARD (2026-09-02, universal-key-read-shadow): the scope
      // ORDER is policy, not a detail, and it lives in one place. This loop
      // used to read the brand namespace first for every key and only fall
      // back to _global. For a universal key (trendtrack / fal / elevenlabs /
      // heygen / foreplay / slack / discord) that is backwards: those keys are
      // one-per-workspace and the write side has routed them to _global since
      // 2026-08-30, so a stale brand copy pasted before that fix shadowed the
      // good _global one on every call, permanently. planUniversalKeyMigration
      // will not clear the shadow either: on a two-copy conflict it preserves
      // BOTH, because neither carries a timestamp and deleting the wrong one
      // destroys an unrecoverable credential. Confirmed live 2026-09-02: the Go
      // engine (vault.go brandScopedKeys resolves universal keys at _global
      // only) reported TrendTrack CONNECTED off the same vault, while this path
      // sent the revoked brand copy and reported "invalid or revoked".
      // resolveKeyScopes mirrors vaultScopeFor: _global first for universal
      // keys, brand-only for brand-scoped keys (the 2026-04-27 cross-brand leak
      // guard, unchanged), brand-then-global for everything else. Do not
      // reintroduce a bare vaultGet(brandName, vKey) read here.
      let real = null;
      for (const scope of resolveKeyScopes(k, brandName, UNIVERSAL_KEYS, BRAND_KEYS)) {
        real = vaultGet(scope, vKey);
        if (real) break;
      }
      if (real) {
        cfg[k] = real;
      } else if (isBrandScoped) {
        // Strip unresolved brand-scoped placeholders so the Go binary
        // never sees a literal "@@VAULT:metaAccessToken@@" string and
        // tries to authenticate with it.
        delete cfg[k];
      }
    }
  }

  if (cfg.brandSpells && cfg.brandSpells[brandName]) {
    cfg._brandSpells = cfg.brandSpells[brandName];
  }
  cfg._brand = brandName;
  return cfg;
}

// Read only the brand-specific config file (no global fallback), with
// vault placeholders resolved from the brand's own vault namespace first.
// Used by buildStrictBrandConfig for the refresh-perf path where global
// credentials MUST NOT leak into a brand's dashboard pull.
function readBrandOnlyBrandCreds(brandName) {
  assertBrandSafe(brandName);
  if (!brandName) return {};
  const brandConfigPath = path.join(appRoot, '.claude', 'tools', `.merlin-config-${brandName}.json`);
  let brandCfg = {};
  try { brandCfg = JSON.parse(fs.readFileSync(brandConfigPath, 'utf8')); } catch {}

  // Resolve @@VAULT:key@@ placeholders. Unlike readBrandConfig, we deliberately
  // do NOT fall back to _global vault for BRAND_KEYS — that was the source of
  // the cross-brand leak. Shared tools (falApiKey, elevenLabsApiKey, etc.) are
  // handled by the global base config in buildStrictBrandConfig, not here.
  for (const [k, v] of Object.entries(brandCfg)) {
    if (typeof v === 'string' && v.startsWith('@@VAULT:') && v.endsWith('@@')) {
      const vKey = v.slice('@@VAULT:'.length, -2);
      // Universal keys resolve _global FIRST here too (2026-09-02,
      // universal-key-read-shadow). This config is overlaid ON TOP of the
      // strict global base in buildStrictBrandConfig, so a stale brand copy
      // read here would overwrite the good _global value the base just
      // supplied. Every OTHER key stays brand-only by design: no global
      // fallback for credentials on this path.
      let real = null;
      for (const scope of (UNIVERSAL_KEYS.has(k)
        ? resolveKeyScopes(k, brandName, UNIVERSAL_KEYS, BRAND_KEYS)
        : [brandName])) {
        real = vaultGet(scope, vKey);
        if (real) break;
      }
      if (real) {
        brandCfg[k] = real;
      } else {
        // Vault entry missing — treat as unset rather than leaving the
        // placeholder in the config (the Go binary would see the literal
        // string and try to use it as a token, which would 401).
        delete brandCfg[k];
      }
    }
  }
  return brandCfg;
}

// Build a STRICT brand-scoped config for a refresh-perf / dashboard pull.
// Global config supplies shared, non-credential fields (outputDir, rate-limit
// tuning, vertical, shared fal / elevenlabs / heygen / arcads keys). Every
// per-brand credential (BRAND_KEYS) is STRIPPED from the global base before
// the brand's own credentials are overlaid on top. If the brand has not
// connected a platform, that platform's credential is absent from the
// result and the Go dashboard skips it entirely.
//
// REGRESSION GUARD (2026-04-15, codex per-brand revenue audit — finding #2):
// Do not modify this to fall back to global for any BRAND_KEYS key. See the
// full incident writeup on the refresh-perf handler.
function buildStrictBrandConfig(brandName) {
  assertBrandSafe(brandName);
  if (!brandName) return readConfig();

  // Global base — provides shared tools, outputDir, vertical, etc. Resolves
  // its own vault placeholders via readConfig, which is fine because shared
  // tools live in the _global vault namespace.
  const strict = readConfig();

  // Strip every per-brand credential — no global fallback allowed for these.
  for (const k of BRAND_KEYS) {
    delete strict[k];
  }

  // Also strip any _token_ metadata that was scoped to a different brand —
  // the Go binary reads _tokenTimestamps to decide when to refresh. Using
  // another brand's timestamps here would mask real expiry state.
  delete strict._tokenTimestamps;

  // Overlay only the keys the brand explicitly set.
  const brandCreds = readBrandOnlyBrandCreds(brandName);
  for (const [k, v] of Object.entries(brandCreds)) {
    // Merge all keys from the brand file — not just BRAND_KEYS — so
    // per-brand config like productUrl, productDescription, and
    // maxDailyAdBudget still flow through for the dashboard action.
    strict[k] = v;
  }

  // Tag the config with the brand so the Go binary's logActivity and
  // vault lookups scope to the right namespace.
  strict._brand = brandName;
  return strict;
}

function writeBrandTokens(brandName, tokens) {
  assertBrandSafe(brandName);
  if (!brandName || !tokens || Object.keys(tokens).length === 0) return;
  const tokenPath = path.join(appRoot, '.claude', 'tools', `.merlin-config-${brandName}.json`);
  try {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    // Merge with existing brand config
    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(tokenPath, 'utf8')); } catch {}
    // REGRESSION GUARD (2026-12, motion, phase 3): a reconnect that keeps the
    // same Meta ad account must not overwrite a recorded "user-choice" with
    // "stored", or the stored-shared prompt returns on the next reconnect.
    // Every Meta save path writes here; see stickyMetaAccountAudit.
    Object.assign(existing, stickyMetaAccountAudit(existing, tokens));
    // Atomic write: tmp + rename prevents corruption on crash (S11-02)
    const tmpPath = tokenPath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(existing, null, 2));
    fs.renameSync(tmpPath, tokenPath);
  } catch (err) { console.error('[brand-config] write failed:', err.message); }
}

// Migration: move global tokens to per-brand on first run
function migratePerBrand() {
  const cfg = readConfig();
  if (cfg._migrationVersion >= 1) return;

  const brandsDir = path.join(appRoot, 'assets', 'brands');
  let brands = [];
  try {
    brands = listBrandDirs(brandsDir);
  } catch {}

  if (brands.length === 1) {
    // Safe: move brand-specific tokens to the only brand
    const brandTokens = {};
    for (const field of BRAND_KEYS) {
      if (cfg[field]) brandTokens[field] = cfg[field];
    }
    if (Object.keys(brandTokens).length > 0) {
      writeBrandTokens(brands[0], brandTokens);
    }

    // Migrate spells: rename with brand prefix
    if (cfg.spells) {
      if (!cfg.brandSpells) cfg.brandSpells = {};
      cfg.brandSpells[brands[0]] = {};
      const tasksDir = path.join(os.homedir(), '.claude', 'scheduled-tasks');
      for (const [id, meta] of Object.entries(cfg.spells)) {
        if (id.startsWith('merlin-')) {
          const newId = `merlin-${brands[0]}-${id.replace('merlin-', '')}`;
          cfg.brandSpells[brands[0]][newId] = meta;
          try { fs.renameSync(path.join(tasksDir, id), path.join(tasksDir, newId)); } catch {}
        }
      }
      delete cfg.spells;
    }
  }
  // 0 or 2+ brands: keep global tokens as fallback until user assigns per-brand

  cfg._migrationVersion = 1;
  writeConfig(cfg);
}

// ── Vault Migration ─────────────────────────────────────────
// One-shot: moves plaintext tokens from brand config files into the
// AES-GCM vault. Brand config files get @@VAULT:key@@ placeholders.
// Tracked by _migrationVersion = 3 in the global config.
// Idempotent — safe to re-run if interrupted. Never deletes a plaintext
// token until the vault write is confirmed.
function migrateTokensToVault() {
  const globalCfg = readConfig();
  if ((globalCfg._migrationVersion || 0) >= 3) return; // already done

  let migratedCount = 0;
  // 1. Migrate brand-specific config files
  const toolsDir = path.join(appRoot, '.claude', 'tools');
  try {
    const files = fs.readdirSync(toolsDir).filter(f => f.startsWith('.merlin-config-') && f.endsWith('.json'));
    for (const file of files) {
      const brandName = file.slice('.merlin-config-'.length, -'.json'.length);
      const configPath = path.join(toolsDir, file);
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        let modified = false;
        for (const key of VAULT_SENSITIVE_KEYS) {
          if (cfg[key] && typeof cfg[key] === 'string' && !cfg[key].startsWith('@@VAULT:')) {
            vaultPut(brandName, key, cfg[key]);
            cfg[key] = `@@VAULT:${key}@@`;
            modified = true;
          }
        }
        if (modified) {
          const tmpPath = configPath + '.tmp';
          fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2));
          fs.renameSync(tmpPath, configPath);
          migratedCount++;
        }
      } catch (e) {
        console.error('[vault-migrate]', file, e.message);
      }
    }
  } catch (e) { console.error('[vault-migrate] dir scan:', e.message); }

  // 2. Migrate global config tokens
  let globalModified = false;
  for (const key of VAULT_SENSITIVE_KEYS) {
    if (globalCfg[key] && typeof globalCfg[key] === 'string' && !globalCfg[key].startsWith('@@VAULT:')) {
      vaultPut('_global', key, globalCfg[key]);
      globalCfg[key] = `@@VAULT:${key}@@`;
      globalModified = true;
    }
  }
  if (globalModified) migratedCount++;

  globalCfg._migrationVersion = 3;
  writeConfig(globalCfg);
  if (migratedCount > 0) {
    console.log(`[vault-migrate] ${migratedCount} config(s) migrated to vault`);
  }
}

// ── Stale Brand-Config Sweep ────────────────────────────────
// Every-boot sweep: vault-or-delete stale plaintext .merlin-config-<brand>.json
// files stranded OUTSIDE the tools dir. The workspace split migration
// (migrateTreeToSplit) routes state-pattern files flat into StateDir, but
// readBrandConfig/writeBrandTokens only ever touch <ContentDir>/.claude/tools,
// so pre-vault brand configs moved there kept plaintext tokens on disk
// indefinitely, invisible to migrateTokensToVault (tools-dir-only scan behind
// an already-set _migrationVersion >= 3 gate). Deliberately NOT flag-gated:
// see the REGRESSION GUARD block in app/brand-config-sweep.js before changing
// any of this. Logic lives in that module so it is unit-testable without
// booting Electron (same pattern as oauth-persist.js).
const { sweepStaleBrandConfigs } = require('./brand-config-sweep');
function sweepStaleBrandConfigsOnBoot() {
  const result = sweepStaleBrandConfigs({
    toolsDir: path.join(appRoot, '.claude', 'tools'),
    strayDirs: [stateDir, defaultStateDir()],
    brandsDir: path.join(appRoot, 'assets', 'brands'),
    isSensitiveKey: isSensitiveConfigKey,
    isRedactionMarker: isVaultRedactionMarker,
    vaultGet,
    vaultPut,
    log: (line) => logMigration({ migration: 'brand-config-sweep', ...line }),
  });
  if (result.deleted.length > 0 || result.errors.length > 0) {
    console.log('[brand-config-sweep] deleted=' + result.deleted.length
      + ' vaultedKeys=' + result.preservedKeys
      + (result.errors.length ? ' errors: ' + result.errors.join('; ') : ''));
  }
}

// Encrypted read/write for sensitive local state (subscription, api keys, tokens).
//
// Platform behavior:
//   Windows / Linux: Electron safeStorage (DPAPI / kwallet / gnome-keyring).
//   macOS:           AES-256-GCM with a machine-derived key (same scheme
//                    as the Go vault — see _vaultKey() above).
//
// REGRESSION GUARD (2026-04-14, codex enterprise review fix #5):
// macOS previously wrote these files as PLAINTEXT with 0o600 permissions.
// The rationale was that Electron safeStorage on macOS is keyed to the
// app's code signature, so every new release invalidated the keychain
// grant and re-prompted the user. That's still true — but plaintext is
// not the right fallback, because any process running as the same user
// (unrelated CLI tools, stale cron jobs, supply-chain-compromised npm
// packages, a malicious browser extension with file-system access) can
// read .merlin-subscription / .merlin-api-key / .merlin-license-token
// with no prompt at all. "Standard Unix CLI tools do this" is true of
// old tools like .aws/credentials; new enterprise tooling uses the
// macOS Keychain or a deterministic per-user KDF.
//
// The fix: reuse the AES-256-GCM primitive the Go binary already ships
// for the main vault. Key = SHA256("merlin-secure-v1" | hostname |
// username) — deterministic per-user-per-machine, matches the
// vault.go derivation scheme but with a different constant so the two
// namespaces never collide.
//
// File format (same as vault.go's vaultFileV1):
//   { "v": 1, "nonce": "base64", "ciphertext": "base64" }
//
// Migration is transparent: readSecureFile() tries AES-GCM first, falls
// back to safeStorage for legacy files on Windows/Linux, falls back to
// plaintext for legacy macOS files, and transparently rewrites the
// file in the new format on success.
//
// DO NOT revert macOS to plaintext. DO NOT add a plaintext fallback on
// any platform for writeSecureFile — partial writes on macOS must fail
// loudly rather than silently store secrets in the clear.
function canUseSafeStorage() {
  return process.platform !== 'darwin' && safeStorage.isEncryptionAvailable();
}
function _secureFileKey() {
  // Must diverge from _vaultKey() so that sensitive local-state files
  // and the main brand-token vault don't share the same encryption
  // domain. If one key is ever compromised, rotating the other should
  // not immediately follow.
  const hostname = (os.hostname() || '').toLowerCase();
  let username = (os.userInfo().username || '').toLowerCase();
  const bsIdx = username.lastIndexOf('\\');
  if (bsIdx >= 0) username = username.slice(bsIdx + 1);
  const h = require('crypto').createHash('sha256');
  h.update('merlin-secure-v1');
  h.update(Buffer.from([0x1f]));
  h.update(hostname);
  h.update(Buffer.from([0x1f]));
  h.update(username);
  return h.digest();
}
let _secureKeyCache = null;
function secureKey() {
  if (!_secureKeyCache) _secureKeyCache = _secureFileKey();
  return _secureKeyCache;
}
function _encodeSecureBuffer(data) {
  const crypto = require('crypto');
  const pt = Buffer.from(data, 'utf8');
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secureKey(), nonce);
  let ct = cipher.update(pt);
  ct = Buffer.concat([ct, cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({
    v: 1,
    nonce: nonce.toString('base64'),
    ciphertext: ct.toString('base64'),
  });
}
function _decodeSecureBuffer(buf) {
  const crypto = require('crypto');
  const fv = JSON.parse(buf.toString('utf8'));
  if (fv.v !== 1 || !fv.nonce || !fv.ciphertext) {
    throw new Error('bad secure file');
  }
  const nonce = Buffer.from(fv.nonce, 'base64');
  const ct = Buffer.from(fv.ciphertext, 'base64');
  const tagLen = 16;
  if (ct.length < tagLen) throw new Error('secure ciphertext too short');
  const authTag = ct.slice(ct.length - tagLen);
  const body = ct.slice(0, ct.length - tagLen);
  const decipher = crypto.createDecipheriv('aes-256-gcm', secureKey(), nonce);
  decipher.setAuthTag(authTag);
  let pt = decipher.update(body);
  pt = Buffer.concat([pt, decipher.final()]);
  return pt.toString('utf8');
}
function _looksLikeSecureEnvelope(buf) {
  if (!buf || buf.length < 10) return false;
  // Envelope always starts with '{"v":1,"nonce":'. Cheap prefix sniff so we
  // don't parse JSON on every read.
  return buf[0] === 0x7b && buf[1] === 0x22 && buf[2] === 0x76 && buf[3] === 0x22 && buf[4] === 0x3a;
}
function looksEncrypted(buf) {
  // Electron safeStorage prefixes encrypted output with a binary version header.
  // Plaintext (JSON or printable strings) always starts with a printable byte.
  if (!buf || buf.length < 2) return false;
  const first = buf[0];
  return first < 0x20 || first > 0x7E;
}
function readSecureFile(filePath, opts = {}) {
  const requireIntegrity = !!opts.requireIntegrity;
  try {
    const buf = fs.readFileSync(filePath);
    // Preferred path: the new AES-GCM envelope — works on every OS.
    if (_looksLikeSecureEnvelope(buf)) {
      try { return _decodeSecureBuffer(buf); }
      catch { /* fall through to legacy paths */ }
    }
    // Windows/Linux legacy path: Electron safeStorage binary blob.
    if (canUseSafeStorage() && looksEncrypted(buf)) {
      try {
        const plain = safeStorage.decryptString(buf);
        // Rewrite in the new format so the next read uses the fast path.
        try { fs.writeFileSync(filePath, _encodeSecureBuffer(plain), { mode: 0o600 }); } catch {}
        return plain;
      } catch { /* fall through */ }
    }
    // macOS legacy path: plaintext files written before fix #5. For
    // non-critical callers we still migrate them once into the AES-GCM
    // envelope. Integrity-sensitive callers opt out so plaintext can no
    // longer masquerade as trusted state.
    if (!requireIntegrity && process.platform === 'darwin' && !looksEncrypted(buf)) {
      const plain = buf.toString('utf8');
      try { fs.writeFileSync(filePath, _encodeSecureBuffer(plain), { mode: 0o600 }); } catch {}
      return plain;
    }
    // macOS legacy safeStorage file: decrypt once, rewrite in GCM, then
    // forget the keychain grant. This is the single final keychain
    // prompt the old comment warned about.
    if (process.platform === 'darwin' && looksEncrypted(buf) && safeStorage.isEncryptionAvailable()) {
      try {
        const plain = safeStorage.decryptString(buf);
        try { fs.writeFileSync(filePath, _encodeSecureBuffer(plain), { mode: 0o600 }); } catch {}
        return plain;
      } catch {
        // User denied the keychain prompt — rename so we never retry.
        try { fs.renameSync(filePath, filePath + '.legacy'); } catch {}
        return null;
      }
    }
    if (requireIntegrity) return null;
    return buf.toString('utf8');
  } catch { return null; }
}
function writeSecureFile(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // AES-GCM envelope is the ONLY write path on every OS. The key is
    // derived from hostname+username so the envelope is bound to the
    // same user/machine that safeStorage would have been bound to,
    // without the code-sign invalidation problem on macOS. We
    // deliberately do NOT wrap the envelope in safeStorage on
    // Windows/Linux — that would break readSecureFile's envelope sniff
    // and add complexity without changing the attacker cost for a
    // same-user process (safeStorage is transparent to the user).
    const envelope = _encodeSecureBuffer(data);
    fs.writeFileSync(filePath, envelope, { mode: 0o600 });
  } catch {}
}

// ── Revenue Tracker ────────────────────────────────────────
// (Removed 2026-06-30, cross-brand leak sweep) The `.merlin-stats.json`
// action-keyed cache (cacheDashboardData + get-stats-cache handler) was a
// cross-brand data-at-rest artifact with no live reader. See the deletion
// note at the former call site in the SDK message loop. The Revenue overlay
// reads brand-scoped perfState.cache exclusively.

// Check which platforms are connected by reading the config.
// Platform connections (Meta, Shopify, Google, etc.) are per-brand — only show if the brand has them.
// Global tools (fal, ElevenLabs, HeyGen, Slack) are shared across all brands.
// Extracted as standalone function so the MCP connection_status tool can call it too.
//
// REGRESSION GUARD (2026-04-27, cross-brand connection leak): when a
// brand is named, we use buildStrictBrandConfig — which strips every
// BRAND_KEYS value out of the global base BEFORE overlaying the brand's
// own credentials. The previous code called readBrandConfig, which
// returned global ⊕ brand merged; if the global config had one brand's
// metaAccessToken (from the legacy single-brand era or a stale
// migration), POG's readBrandConfig saw it too and the Magic panel
// rendered POG as connected to Meta. Strict isolation prevents that.
// Brand-scoped checks below ONLY read brandCfg; they never fall back
// to globalCfg for credentials. Universal tools (fal/elevenlabs/etc.)
// continue to read from globalCfg because those are shared by design.
function getConnections(brandName) {
  try {
    const globalCfg = readConfig();
    let brandCfg = {};
    if (brandName) {
      // Strict per-brand creds: BRAND_KEYS stripped from global, brand
      // overlay applied, no _global vault fallback for brand-scoped keys.
      brandCfg = buildStrictBrandConfig(brandName);
    }
    const connected = [];
    const tokenAge = { ...(globalCfg._tokenTimestamps || {}), ...(brandCfg._tokenTimestamps || {}) };
    const now = Date.now();
    const EXPIRE_MS = 55 * 24 * 60 * 60 * 1000;
    // Brand-scoped credential check. When brandName is set, we ONLY look
    // at brandCfg — never fall back to globalCfg for the credential, and
    // never fall back to the _global vault namespace either. Without a
    // brand, we look at globalCfg (legacy single-brand setups).
    function checkBrand(key, platform) {
      const token = brandName ? brandCfg[key] : globalCfg[key];
      if (!token) return;
      // Unresolved placeholder means the brand DOES have a vault entry
      // pointing to a real token — buildStrictBrandConfig already
      // resolves these via readBrandOnlyBrandCreds, but defense in depth.
      if (typeof token === 'string' && token.startsWith('@@VAULT:')) {
        const vaultVal = vaultGet(brandName || '_global', key);
        if (!vaultVal) return;
      }
      const ts = tokenAge[platform];
      if (ts && (now - ts) > EXPIRE_MS) {
        connected.push({ platform, status: 'expired' });
      } else {
        connected.push({ platform, status: 'connected' });
      }
    }
    checkBrand('metaAccessToken', 'meta');
    // REGRESSION GUARD (2026-12, motion, phase 2): a Meta login or discovery
    // that could not tell which ad account is this brand's leaves the
    // metaAccountChoicePending marker. Report 'needs-account' so the card
    // offers the picker again instead of a plain green "connected" tile on a
    // brand with no (or an unreachable) ad account.
    {
      const pending = brandName ? brandCfg.metaAccountChoicePending : globalCfg.metaAccountChoicePending;
      const metaEntry = connected.find((c) => c.platform === 'meta');
      if (metaEntry && typeof pending === 'string' && pending) metaEntry.status = 'needs-account';
    }
    checkBrand('tiktokAccessToken', 'tiktok');
    checkBrand('googleAccessToken', 'google');
    checkBrand('amazonAccessToken', 'amazon');
    checkBrand('etsyAccessToken', 'etsy');
    checkBrand('redditAccessToken', 'reddit');
    checkBrand('stripeAccessToken', 'stripe');
    checkBrand('linkedinAccessToken', 'linkedin');
    checkBrand('pinterestAccessToken', 'pinterest');
    // Microsoft Clarity — brand-scoped Data Export API token. Long-lived
    // JWT with no refresh cycle, so it never carries a _tokenTimestamps
    // entry and checkBrand never false-flags it 'expired'.
    checkBrand('clarityApiToken', 'clarity');
    // Alia Popups public API key — brand-scoped, long-lived, read-only.
    checkBrand('aliaApiKey', 'alia');
    // PostHog — brand-scoped; connected only when BOTH the API key and the
    // project id are present (the project id is what scopes every query).
    const phKey = brandName ? brandCfg.posthogApiKey : globalCfg.posthogApiKey;
    const phProject = brandName ? brandCfg.posthogProjectId : globalCfg.posthogProjectId;
    if (phKey && phProject) {
      const hasVaultKey = typeof phKey === 'string' && phKey.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'posthogApiKey')
        : !!phKey;
      if (hasVaultKey) connected.push({ platform: 'posthog', status: 'connected' });
    }
    // Triple Whale — brand-specific analytics (NC-ROAS, NCPA, MER). Connected
    // when EITHER the OAuth access token OR a personal API key is present; the
    // Go connector resolves whichever exists. Both persist to the OAuth vault
    // scope (global), like Stripe.
    const twToken = brandName
      ? (brandCfg.triplewhaleAccessToken || brandCfg.triplewhaleApiKey)
      : (globalCfg.triplewhaleAccessToken || globalCfg.triplewhaleApiKey);
    if (twToken) {
      const twResolved = typeof twToken === 'string' && twToken.startsWith('@@VAULT:')
        ? (!!vaultGet(brandName || '_global', 'triplewhaleAccessToken') || !!vaultGet(brandName || '_global', 'triplewhaleApiKey'))
        : !!twToken;
      if (twResolved) connected.push({ platform: 'triplewhale', status: 'connected' });
    }
    // OpenAI / ChatGPT Ads — brand-specific BYOK; connected when the Ads API
    // key is present (brand-scoped, with @@VAULT placeholder resolution).
    const oaiKey = brandName ? brandCfg.openaiAdsApiKey : globalCfg.openaiAdsApiKey;
    if (oaiKey) {
      const oaiResolved = typeof oaiKey === 'string' && oaiKey.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'openaiAdsApiKey')
        : !!oaiKey;
      if (oaiResolved) connected.push({ platform: 'openai_ads', status: 'connected' });
    }
    // Unity Ads: brand-specific service account; connected only when the Key
    // ID, Secret Key and Organization core ID all resolve (the tile saves all
    // three only after unity-ads-verify succeeds).
    {
      const unityResolves = (k) => {
        const v = brandName ? brandCfg[k] : globalCfg[k];
        if (!v || typeof v !== 'string') return false;
        return v.startsWith('@@VAULT:') ? !!vaultGet(brandName || '_global', k) : true;
      };
      if (['unityAdsKeyId', 'unityAdsSecretKey', 'unityAdsOrgId'].every(unityResolves)) {
        connected.push({ platform: 'unity_ads', status: 'connected' });
      }
    }
    // Rokt — brand-specific BYOK reporting; connected when all three creds are
    // present (App ID + App Secret + Account ID), brand-scoped with @@VAULT
    // placeholder resolution on the secret.
    const roktAppId = brandName ? brandCfg.roktAppId : globalCfg.roktAppId;
    const roktSecret = brandName ? brandCfg.roktAppSecret : globalCfg.roktAppSecret;
    const roktAcct = brandName ? brandCfg.roktAccountId : globalCfg.roktAccountId;
    if (roktAppId && roktSecret && roktAcct) {
      const roktResolved = typeof roktSecret === 'string' && roktSecret.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'roktAppSecret')
        : !!roktSecret;
      if (roktResolved) connected.push({ platform: 'rokt', status: 'connected' });
    }
    // Rakuten Advertising: brand-specific Reporting API; connected when the
    // report token + performance report key are present, with @@VAULT
    // placeholder resolution on the token.
    const rakutenToken = brandName ? brandCfg.rakutenReportToken : globalCfg.rakutenReportToken;
    const rakutenKey = brandName ? brandCfg.rakutenReportKey : globalCfg.rakutenReportKey;
    if (rakutenToken && rakutenKey) {
      const rakutenResolved = typeof rakutenToken === 'string' && rakutenToken.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'rakutenReportToken')
        : !!rakutenToken;
      if (rakutenResolved) connected.push({ platform: 'rakuten', status: 'connected' });
    }
    // impact.com: brand-specific Brand API; connected when the Account SID +
    // Auth Token are present, with @@VAULT placeholder resolution on the token.
    const impactSid = brandName ? brandCfg.impactAccountSid : globalCfg.impactAccountSid;
    const impactToken = brandName ? brandCfg.impactAuthToken : globalCfg.impactAuthToken;
    if (impactSid && impactToken) {
      const impactResolved = typeof impactToken === 'string' && impactToken.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'impactAuthToken')
        : !!impactToken;
      if (impactResolved) connected.push({ platform: 'impact', status: 'connected' });
    }
    // Yotpo — brand-specific BYOK; connected when App Key + Secret Key are
    // present, with @@VAULT placeholder resolution on the secret.
    const yotpoAppKey = brandName ? brandCfg.yotpoAppKey : globalCfg.yotpoAppKey;
    const yotpoSecret = brandName ? brandCfg.yotpoSecretKey : globalCfg.yotpoSecretKey;
    if (yotpoAppKey && yotpoSecret) {
      const yotpoResolved = typeof yotpoSecret === 'string' && yotpoSecret.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'yotpoSecretKey')
        : !!yotpoSecret;
      if (yotpoResolved) connected.push({ platform: 'yotpo', status: 'connected' });
    }
    // Sesami — brand-specific BYOK; connected when PAT + Client ID + Shop ID
    // are present, with @@VAULT placeholder resolution on the token.
    const sesamiKey = brandName ? brandCfg.sesamiApiKey : globalCfg.sesamiApiKey;
    const sesamiClient = brandName ? brandCfg.sesamiClientId : globalCfg.sesamiClientId;
    const sesamiShop = brandName ? brandCfg.sesamiShopId : globalCfg.sesamiShopId;
    if (sesamiKey && sesamiClient && sesamiShop) {
      const sesamiResolved = typeof sesamiKey === 'string' && sesamiKey.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'sesamiApiKey')
        : !!sesamiKey;
      if (sesamiResolved) connected.push({ platform: 'sesami', status: 'connected' });
    }
    // Faire — brand-specific BYOK; connected when the X-FAIRE-ACCESS-TOKEN is
    // present, with @@VAULT placeholder resolution.
    const faireToken = brandName ? brandCfg.faireApiToken : globalCfg.faireApiToken;
    if (faireToken) {
      const faireResolved = typeof faireToken === 'string' && faireToken.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'faireApiToken')
        : !!faireToken;
      if (faireResolved) connected.push({ platform: 'faire', status: 'connected' });
    }
    // QuickBooks Online — brand-specific OAuth; connected when the access
    // token + realm id are present, with @@VAULT placeholder resolution on
    // the token. (quickbooks.go refreshes the token itself before pulls.)
    const qbToken = brandName ? brandCfg.quickbooksAccessToken : globalCfg.quickbooksAccessToken;
    const qbRealm = brandName ? brandCfg.quickbooksRealmId : globalCfg.quickbooksRealmId;
    if (qbToken && qbRealm) {
      const qbResolved = typeof qbToken === 'string' && qbToken.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'quickbooksAccessToken')
        : !!qbToken;
      if (qbResolved) connected.push({ platform: 'quickbooks', status: 'connected' });
    }
    // Snapchat Marketing API: brand-specific OAuth; connected when the
    // access or refresh token resolves (snapchat.go refreshes the 1-hour
    // access token itself, so an expired access token with a live refresh
    // token is still a working connection).
    const snapToken = brandName ? brandCfg.snapchatAccessToken : globalCfg.snapchatAccessToken;
    const snapRefresh = brandName ? brandCfg.snapchatRefreshToken : globalCfg.snapchatRefreshToken;
    const snapResolves = (v, key) => typeof v === 'string' && v.startsWith('@@VAULT:')
      ? !!vaultGet(brandName || '_global', key)
      : !!v;
    if (snapResolves(snapToken, 'snapchatAccessToken') || snapResolves(snapRefresh, 'snapchatRefreshToken')) {
      connected.push({ platform: 'snapchat', status: 'connected' });
    }
    // X Ads API: OAuth 1.0a tokens do not expire, so the connection is live
    // only when BOTH halves of the token pair resolve (every request is
    // signed with the pair; one half alone cannot sign).
    const xToken = brandName ? brandCfg.twitterAccessToken : globalCfg.twitterAccessToken;
    const xSecret = brandName ? brandCfg.twitterAccessTokenSecret : globalCfg.twitterAccessTokenSecret;
    if (snapResolves(xToken, 'twitterAccessToken') && snapResolves(xSecret, 'twitterAccessTokenSecret')) {
      connected.push({ platform: 'twitter', status: 'connected' });
    }
    // ShipStation — brand-specific BYOK; connected when API Key + Secret are
    // present, with @@VAULT placeholder resolution on the secret.
    const ssKey = brandName ? brandCfg.shipStationApiKey : globalCfg.shipStationApiKey;
    const ssSecret = brandName ? brandCfg.shipStationApiSecret : globalCfg.shipStationApiSecret;
    if (ssKey && ssSecret) {
      const ssResolved = typeof ssSecret === 'string' && ssSecret.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'shipStationApiSecret')
        : !!ssSecret;
      if (ssResolved) connected.push({ platform: 'shipstation', status: 'connected' });
    }
    // Loop Returns — brand-specific BYOK; connected when the API key is
    // present, with @@VAULT placeholder resolution.
    const loopKey = brandName ? brandCfg.loopApiKey : globalCfg.loopApiKey;
    if (loopKey) {
      const loopResolved = typeof loopKey === 'string' && loopKey.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'loopApiKey')
        : !!loopKey;
      if (loopResolved) connected.push({ platform: 'loop_returns', status: 'connected' });
    }
    // Cin7 Core — brand-specific BYOK; connected when Account ID +
    // Application Key are present, with @@VAULT placeholder resolution on
    // the application key.
    const cin7Acct = brandName ? brandCfg.cin7AccountId : globalCfg.cin7AccountId;
    const cin7Key = brandName ? brandCfg.cin7ApplicationKey : globalCfg.cin7ApplicationKey;
    if (cin7Acct && cin7Key) {
      const cin7Resolved = typeof cin7Key === 'string' && cin7Key.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'cin7ApplicationKey')
        : !!cin7Key;
      if (cin7Resolved) connected.push({ platform: 'cin7', status: 'connected' });
    }
    // Gorgias — brand-specific BYOK; connected when subdomain + email + API
    // key are all present, with @@VAULT placeholder resolution on the key.
    const gorgiasDomain = brandName ? brandCfg.gorgiasDomain : globalCfg.gorgiasDomain;
    const gorgiasEmail = brandName ? brandCfg.gorgiasEmail : globalCfg.gorgiasEmail;
    const gorgiasKey = brandName ? brandCfg.gorgiasApiKey : globalCfg.gorgiasApiKey;
    if (gorgiasDomain && gorgiasEmail && gorgiasKey) {
      const gorgiasResolved = typeof gorgiasKey === 'string' && gorgiasKey.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'gorgiasApiKey')
        : !!gorgiasKey;
      if (gorgiasResolved) connected.push({ platform: 'gorgias', status: 'connected' });
    }
    // Shopify needs both token + store. Brand-scoped — reads brandCfg only.
    const shopToken = brandName ? brandCfg.shopifyAccessToken : globalCfg.shopifyAccessToken;
    const shopStore = brandName ? brandCfg.shopifyStore : globalCfg.shopifyStore;
    if (shopToken && shopStore) {
      const hasVaultToken = typeof shopToken === 'string' && shopToken.startsWith('@@VAULT:')
        ? !!vaultGet(brandName || '_global', 'shopifyAccessToken')
        : !!shopToken;
      if (hasVaultToken) {
        connected.push({ platform: 'shopify', status: 'connected' });
        // Shopify Payments rides the Shopify connection — same creds, no
        // separate token. Connected iff the Shopify check passes.
        connected.push({ platform: 'shopify_payments', status: 'connected' });
      }
    }
    // Klaviyo — brand-scoped.
    const klaviyoKey = brandName
      ? (brandCfg.klaviyoApiKey || brandCfg.klaviyoAccessToken)
      : (globalCfg.klaviyoApiKey || globalCfg.klaviyoAccessToken);
    if (klaviyoKey) {
      connected.push({ platform: 'klaviyo', status: 'connected' });
    }
    if (globalCfg.falApiKey || vaultGet('_global', 'falApiKey')) connected.push({ platform: 'fal', status: 'connected' });
    if (globalCfg.elevenLabsApiKey || vaultGet('_global', 'elevenLabsApiKey')) connected.push({ platform: 'elevenlabs', status: 'connected' });
    if (globalCfg.heygenApiKey || vaultGet('_global', 'heygenApiKey')) connected.push({ platform: 'heygen', status: 'connected' });
    if (globalCfg.arcadsApiKey || vaultGet('_global', 'arcadsApiKey')) connected.push({ platform: 'arcads', status: 'connected' });
    if (globalCfg.foreplayApiKey || vaultGet('_global', 'foreplayApiKey')) connected.push({ platform: 'foreplay', status: 'connected' });
    if (globalCfg.trendtrackApiKey || vaultGet('_global', 'trendtrackApiKey')) connected.push({ platform: 'trendtrack', status: 'connected' });
    // AppLovin: two independent reporting keys (MAX publisher, AppDiscovery
    // advertiser). Either one alone counts as connected — most users only have
    // one account type. Per-brand keys also supported for multi-entity users.
    if (
      brandCfg.applovinMaxReportKey || brandCfg.applovinAdReportKey ||
      (!brandName && (globalCfg.applovinMaxReportKey || globalCfg.applovinAdReportKey ||
        vaultGet('_global', 'applovinMaxReportKey') || vaultGet('_global', 'applovinAdReportKey')))
    ) {
      connected.push({ platform: 'applovin', status: 'connected' });
    }
    if (
      brandCfg.postscriptApiKey ||
      (!brandName && (globalCfg.postscriptApiKey || vaultGet('_global', 'postscriptApiKey')))
    ) {
      connected.push({ platform: 'postscript', status: 'connected' });
    }
    // Slack posting requires a webhook URL. Bot token alone (from OAuth) enables
    // channel discovery but NOT posting. Show "needs setup" if only bot token exists.
    if (globalCfg.slackWebhookUrl) {
      connected.push({ platform: 'slack', status: 'connected' });
    } else if (globalCfg.slackBotToken || vaultGet('_global', 'slackBotToken')) {
      connected.push({ platform: 'slack', status: 'expired' }); // shows as needing attention
    }
    if (globalCfg.discordGuildId && globalCfg.discordChannelId) connected.push({ platform: 'discord', status: 'connected' });
    // Revoked-grant overlay (2026-07-11 audit fix): downgrade 'connected'
    // to 'expired' for platforms the MCP layer flagged with a real
    // TOKEN_EXPIRED. Age-based expiry above catches stale-but-valid tokens;
    // this catches revoked-but-young ones. See app/auth-failures.js.
    return authFailureStore.applyToConnections(connected, brandName);
  } catch { return []; }
}

ipcMain.handle('get-connected-platforms', (_, brandName) => {
  return getConnections(brandName);
});

// OAuth availability for tiles whose provider app is still pending review.
// These providers ship NO hardcoded client_id: the canonical one arrives
// from the BFF's oauth_creds map on an OAuth exchange (Hard-Won Rule 17)
// and the binary stores it in the global vault under
// `_oauthcreds_<provider>_clientID` (oauth_bootstrap.go). Until that entry
// exists a click cannot open a working sign-in, so the renderer shows the
// tile as "isn't available yet" instead of a dead click. Returns booleans
// only, never the id itself.
const NEEDS_CLIENT_ID_PROVIDERS = ['snapchat', 'quickbooks', 'pinterest', 'twitter'];
function getOAuthAvailability() {
  const out = {};
  for (const p of NEEDS_CLIENT_ID_PROVIDERS) {
    out[p] = !!vaultGet('_global', '_oauthcreds_' + p + '_clientID');
  }
  return out;
}
ipcMain.handle('get-oauth-availability', () => {
  try { return getOAuthAvailability(); } catch { return {}; }
});

// ── Disconnect Platform ────────────────────────────────────
// Clears all stored credentials for a platform. Platform tokens now live in
// the plaintext brand config at .merlin-config-{brand}.json (migrated from
// the old encrypted .merlin-tokens-{brand} format). API keys for service
// providers (fal, elevenlabs, heygen) and workspace-global integrations
// (slack, discord) live in the global merlin-config.json instead.
const { applyDisconnect } = require('./platform-disconnect');
// Legacy keys that are global but are not UNIVERSAL_KEYS credentials.
const DISCONNECT_EXTRA_GLOBAL_KEYS = new Set(['discordBotToken']);
ipcMain.handle('disconnect-platform', (_, platform, brandName) => {
  // Defense-in-depth: brandName reaches path.join for .merlin-config-{brand}.json
  // + .merlin-tokens-{brand} writes below. assertBrandSafe returns silently on
  // empty (global-only platforms legitimately skip the per-brand branch), and
  // throws on anything with ../ / null byte / over-long input. Kept inside
  // the outer try/catch so an invalid brand returns a clear error envelope
  // rather than crashing the handler.
  try { assertBrandSafe(brandName); } catch { return { success: false, error: 'invalid brand name' }; }
  try {
    // Map platform to config keys that should be cleared
    const keyMap = {
      // metaInstagramUserId added 2026-08-22 with the BRAND_KEYS fix: it is
      // an account-bound identity field like the page and pixel ids, so
      // leaving it behind on disconnect means a reconnect to a DIFFERENT
      // Meta account inherits the old account's IG identity and every
      // creative POST is refused with 200/1815199.
      // adAccountName / pageName / pixelName are the display labels of those
      // ids (BRAND_KEYS, 2026-08-13); a label left behind after a disconnect
      // would describe an account the brand is no longer connected to.
      // metaInstagramCreatorsToken (2026-12-08) is the optional Instagram
      // creators grant layered on this Meta connection: disconnecting Meta
      // drops it too, so a reconnect to a different Meta account never reads
      // Instagram data with the old account's grant.
      // metaAdAccountSource / metaAdAccountSelectedAt / metaAccountChoicePending
      // (2026-12) describe the binding being removed; a user-choice left behind
      // would vouch for whatever account the next connection selects.
      meta: ['metaAccessToken', 'metaAdAccountId', 'metaPageId', 'metaPixelId', 'metaInstagramUserId', 'adAccountName', 'pageName', 'pixelName', 'metaInstagramCreatorsToken', 'metaInstagramCreatorsTokenExpiresAt', 'metaAdAccountSource', 'metaAdAccountSelectedAt', 'metaAccountChoicePending'],
      // Disconnect ONLY the Instagram creators grant; the Meta ads
      // connection stays.
      meta_instagram: ['metaInstagramCreatorsToken', 'metaInstagramCreatorsTokenExpiresAt'],
      tiktok: ['tiktokAccessToken', 'tiktokRefreshToken', 'tiktokTokenExpiresAt', 'tiktokAdvertiserId', 'tiktokPixelId'],
      // The GA4 measurement id and the GTM account/container/workspace ids are
      // selections made under this Google grant (brandScopedKeys in
      // autocmo-core/vault.go), so a reconnect must re-discover them.
      google: ['googleAccessToken', 'googleRefreshToken', 'googleTokenScope', 'googleTokenExpiresAt', 'googleAdsDeveloperToken', 'googleAdsCustomerId', 'googleAnalyticsPropertyId', 'googleAnalyticsMeasurementId', 'gtmAccountId', 'gtmContainerId', 'gtmWorkspaceId'],
      shopify: ['shopifyAccessToken', 'shopifyRefreshToken', 'shopifyStore'],
      // revenueSourcePreference is cleared with Stripe so a reconnect picks
      // up a fresh disambiguation prompt instead of silently honoring stale
      // preference from a prior account.
      //
      // REGRESSION GUARD (2026-04-17, v1.4 Stripe review Curator #7):
      //   Without this, a user who disconnects Stripe but keeps Shopify can
      //   end up with revenueSourcePreference="both" and zero Stripe token,
      //   which collapses to Shopify-only revenue without warning — AND if
      //   they later reconnect a DIFFERENT Stripe account, the "both" pref
      //   silently re-activates double-count risk.
      stripe: ['stripeAccessToken', 'stripeAccountId', 'revenueSourcePreference'],
      klaviyo: ['klaviyoAccessToken', 'klaviyoApiKey', 'klaviyoRefreshToken'],
      mailchimp: ['mailchimpApiKey'],
      pinterest: ['pinterestAccessToken', 'pinterestRefreshToken', 'pinterestTokenExpiresAt', 'pinterestAdAccountId'],
      // amazonSellerId is the selected seller account; the amazon*Client*
      // app credentials are deliberately kept (they identify the app, not
      // the connected account).
      amazon: ['amazonAccessToken', 'amazonRefreshToken', 'amazonTokenExpiresAt', 'amazonProfileId', 'amazonSellerId'],
      etsy: ['etsyAccessToken', 'etsyRefreshToken', 'etsyTokenExpiresAt', 'etsyShopId', 'etsyKeystring'],
      reddit: ['redditAccessToken', 'redditRefreshToken', 'redditTokenExpiresAt', 'redditAdAccountId'],
      // LinkedIn was missing for v1.18.0–v1.18.9: OAuth registered in Go
      // but no disconnect path on the Electron side. RSI integration
      // audit caught it (2026-04-27). Cross-checked by the new
      // `every OAUTH_PLATFORMS entry has a disconnect keyMap` test in
      // oauth-persist.test.js.
      linkedin: ['linkedinAccessToken', 'linkedinRefreshToken', 'linkedinTokenExpiresAt', 'linkedinAdAccountId'],
      // Threads inherits from the Meta OAuth grant — disconnecting Meta
      // also clears threadsAccessToken. This entry exists so a
      // standalone Threads disconnect (when/if Threads gets its own
      // OAuth grant) wipes correctly without cross-impact on Meta.
      threads: ['threadsAccessToken'],
      slack: ['slackBotToken', 'slackWebhookUrl', 'slackChannel'],
      // discordBotToken is a legacy key (the bot token is Worker-held now, see
      // oauth.go); it is cleared from _global if an old install still has it.
      discord: ['discordGuildId', 'discordChannelId', 'discordWebhookUrl', 'discordBotToken'],
      fal: ['falApiKey'],
      elevenlabs: ['elevenLabsApiKey'],
      heygen: ['heygenApiKey'],
      arcads: ['arcadsApiKey'],
      foreplay: ['foreplayApiKey'],
      trendtrack: ['trendtrackApiKey'],
      applovin: ['applovinMaxReportKey', 'applovinAdReportKey'],
      postscript: ['postscriptApiKey'],
      // Microsoft Clarity — single brand-scoped Data Export API token.
      clarity: ['clarityApiToken'],
      // PostHog — three brand-scoped fields (key + project id + host).
      posthog: ['posthogApiKey', 'posthogProjectId', 'posthogHost'],
      // Alia Popups — one brand-scoped read-only public API key.
      alia: ['aliaApiKey'],
      // Triple Whale — OAuth tokens + the personal API-key fallback + the
      // shop override. Clear every credential path so a reconnect (OAuth or
      // a fresh key) starts clean. Mirror of platformVaultKeys["triplewhale"]
      // in autocmo-core/oauth.go.
      triplewhale: ['triplewhaleAccessToken', 'triplewhaleRefreshToken', 'triplewhaleTokenExpiresAt', 'triplewhaleApiKey', 'triplewhaleShopDomain'],
      // OpenAI / ChatGPT Ads — clear the key + resolved account id on disconnect.
      // Mirror of platformVaultKeys["openai_ads"] in autocmo-core/oauth.go.
      openai_ads: ['openaiAdsApiKey', 'openaiAdsAccountId'],
      // Unity Ads: clear the service account, org, default app and the
      // detected API generation. Mirror of platformVaultKeys["unity_ads"] in
      // autocmo-core/oauth.go (plus the plain unityAdsApiGeneration field).
      unity_ads: ['unityAdsKeyId', 'unityAdsSecretKey', 'unityAdsOrgId', 'unityAdsApplicationId', 'unityAdsApiGeneration'],
      // Rokt — clear all three BYOK creds on disconnect. Mirror of
      // platformVaultKeys["rokt"] in autocmo-core/oauth.go.
      rokt: ['roktAppId', 'roktAppSecret', 'roktAccountId'],
      // Rakuten Advertising: clear the whole Reporting API connection on
      // disconnect. Mirror of platformVaultKeys["rakuten"] in
      // autocmo-core/oauth.go.
      rakuten: ['rakutenReportToken', 'rakutenReportKey', 'rakutenTransactionsReportKey', 'rakutenReportLocale', 'rakutenNetwork'],
      // impact.com: clear the whole Brand API connection on disconnect.
      // Mirror of platformVaultKeys["impact"] in autocmo-core/oauth.go.
      impact: ['impactAccountSid', 'impactAuthToken', 'impactProgramId'],
      // Yotpo — clear both BYOK creds on disconnect. Mirror of
      // platformVaultKeys["yotpo"] in autocmo-core/oauth.go.
      yotpo: ['yotpoAppKey', 'yotpoSecretKey'],
      // Sesami — clear all three BYOK creds on disconnect. Mirror of
      // platformVaultKeys["sesami"] in autocmo-core/oauth.go.
      sesami: ['sesamiApiKey', 'sesamiClientId', 'sesamiShopId'],
      // Faire — single BYOK token. Mirror of platformVaultKeys["faire"] in
      // autocmo-core/oauth.go.
      faire: ['faireApiToken'],
      // QuickBooks Online — OAuth token pair + expiry + realm id. Mirror of
      // platformVaultKeys["quickbooks"] in autocmo-core/oauth.go.
      quickbooks: ['quickbooksAccessToken', 'quickbooksRefreshToken', 'quickbooksTokenExpiresAt', 'quickbooksRealmId'],
      // Snapchat Marketing API: token pair + expiry + selected account ids.
      // Mirror of platformVaultKeys["snapchat"] in autocmo-core/oauth.go.
      snapchat: ['snapchatAccessToken', 'snapchatRefreshToken', 'snapchatTokenExpiresAt', 'snapchatAdAccountId', 'snapchatOrganizationId'],
      // X Ads API: OAuth 1.0a token pair + selected account + user id.
      // Mirror of platformVaultKeys["twitter"] in autocmo-core/oauth.go.
      twitter: ['twitterAccessToken', 'twitterAccessTokenSecret', 'twitterAdAccountId', 'twitterUserId'],
      // ShipStation — API Key + Secret. Mirror of
      // platformVaultKeys["shipstation"] in autocmo-core/oauth.go.
      shipstation: ['shipStationApiKey', 'shipStationApiSecret'],
      // Loop Returns — single BYOK API key. Mirror of
      // platformVaultKeys["loop_returns"] in autocmo-core/oauth.go.
      loop_returns: ['loopApiKey'],
      // Cin7 Core — Account ID + Application Key. Mirror of
      // platformVaultKeys["cin7"] in autocmo-core/oauth.go.
      cin7: ['cin7AccountId', 'cin7ApplicationKey', 'cin7Product'],
      // Gorgias — subdomain + account email + API key. Mirror of
      // platformVaultKeys["gorgias"] in autocmo-core/oauth.go.
      gorgias: ['gorgiasDomain', 'gorgiasEmail', 'gorgiasApiKey'],
      // Shopify Payments rides the Shopify grant (no credentials of its
      // own — the empty entry exists so the platform is a known disconnect
      // target rather than 'unknown platform'). The keys.length===0 guard
      // below turns it into an explanatory message instead of a silent
      // no-op success.
      shopify_payments: [],
    };
    const keys = keyMap[platform];
    if (!keys) return { success: false, error: 'unknown platform' };
    if (keys.length === 0) {
      return { success: false, error: 'Shopify Payments uses your Shopify connection. Disconnect Shopify to remove it.' };
    }

    // A platform is universal when EVERY key it owns is a universal
    // credential (UNIVERSAL_KEYS, the _global vault namespace). discordBotToken
    // is the one legacy global key outside that set. Derived rather than
    // hand-listed: the old hand-written set omitted arcadsApiKey, so an Arcads
    // disconnect with a brand selected cleared the wrong scope and the tile
    // stayed connected off the _global vault entry.
    const isGlobalPlatform = keys.every(k => UNIVERSAL_KEYS.has(k) || DISCONNECT_EXTRA_GLOBAL_KEYS.has(k));
    const brandConfigPath = (b) => path.join(appRoot, '.claude', 'tools', `.merlin-config-${b}.json`);
    const result = applyDisconnect({ platform, brandName, keys, isGlobalPlatform }, {
      readGlobalConfig: () => readConfig(),
      writeGlobalConfig: (c) => writeConfig(c),
      readBrandConfig: (b) => {
        try { return JSON.parse(fs.readFileSync(brandConfigPath(b), 'utf8')); } catch { return null; }
      },
      writeBrandConfig: (b, c) => {
        const p = brandConfigPath(b);
        const tmpPath = p + '.tmp';
        fs.writeFileSync(tmpPath, JSON.stringify(c, null, 2));
        fs.renameSync(tmpPath, p);
      },
      // Legacy encrypted tokens file (machines not yet migrated). Safe no-op
      // when the file is gone.
      scrubLegacyTokens: (b, ks) => {
        const legacyTokensPath = path.join(appRoot, '.claude', 'tools', `.merlin-tokens-${b}`);
        let buf;
        try { buf = fs.readFileSync(legacyTokensPath); } catch { return; }
        let tokens = {};
        if (canUseSafeStorage()) {
          try { tokens = JSON.parse(safeStorage.decryptString(buf)); } catch { tokens = JSON.parse(buf.toString('utf8')); }
        } else if (process.platform === 'darwin' && looksEncrypted(buf)) {
          return; // macOS: readBrandConfig handles migration of this file
        } else { tokens = JSON.parse(buf.toString('utf8')); }
        let changed = false;
        for (const key of ks) {
          if (tokens[key] !== undefined) { delete tokens[key]; changed = true; }
        }
        if (!changed) return;
        if (canUseSafeStorage()) {
          fs.writeFileSync(legacyTokensPath, safeStorage.encryptString(JSON.stringify(tokens)));
        } else {
          fs.writeFileSync(legacyTokensPath, JSON.stringify(tokens), { mode: 0o600 });
        }
      },
      vaultDeleteKeys: (scope, ks) => vaultDeleteMany(scope, ks),
      vaultRemainingKeys: (scope, ks) => vaultRemainingMany(scope, ks),
      hasBrands: () => listBrandDirs(path.join(appRoot, 'assets', 'brands')).length > 0,
      clearAuthFailure: (p, b) => authFailureStore.clear(p, b),
    });

    // Notify the renderer so every open tile re-reads connection state.
    if (win && !win.isDestroyed()) win.webContents.send('connections-changed');
    return { success: true, scope: result.scope, brand: result.brand };
  } catch (err) { return { success: false, error: err.message }; }
});

// ── Spellbook (Scheduled Tasks) ────────────────────────────

const { readSpellOutcomes } = require('./spell-outcomes');

ipcMain.handle('list-spells', (_, brandName) => {
  const tasksDir = path.join(os.homedir(), '.claude', 'scheduled-tasks');
  if (!fs.existsSync(tasksDir)) return [];

  const cfg = readConfig();
  // Resolve spell metadata: check brandSpells first, then global spells
  const allSpellMeta = {};
  // Merge global spells
  if (cfg.spells) Object.assign(allSpellMeta, cfg.spells);
  // Merge brand-specific spells (overrides global)
  if (cfg.brandSpells) {
    for (const [brand, spells] of Object.entries(cfg.brandSpells)) {
      if (!brandName || brand === brandName) {
        Object.assign(allSpellMeta, spells);
      }
    }
  }
  const spellMeta = allSpellMeta;
  let configDirty = false;

  try {
    const dirs = fs.readdirSync(tasksDir, { withFileTypes: true }).filter(d => d.isDirectory());
    const results = dirs.map(d => {
      let name = d.name, description = '', cronFromFile = null;
      const skillPath = path.join(tasksDir, d.name, 'SKILL.md');
      try {
        const content = fs.readFileSync(skillPath, 'utf8');
        const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---/);
        if (fmMatch) {
          const fm = fmMatch[1];
          const nameMatch = fm.match(/name:\s*(.+)/);
          const descMatch = fm.match(/description:\s*["']?(.+?)["']?\s*$/m);
          const cronMatch = fm.match(/cron(?:Expression)?:\s*["']?([^"'\n]+)/);
          if (nameMatch) name = nameMatch[1].trim();
          if (descMatch) description = descMatch[1].trim();
          if (cronMatch) cronFromFile = cronMatch[1].trim();
        }
      } catch {}

      const meta = spellMeta[d.name] || {};

      // Self-heal: if spell exists on disk but not in config, add it
      if (!spellMeta[d.name] && d.name.startsWith('merlin-')) {
        spellMeta[d.name] = { cron: cronFromFile, enabled: true, description };
        configDirty = true;
      }

      const spellBrand = extractBrandFromSpellId(d.name);
      const outcomes = spellBrand && meta.lastRun
        ? readSpellOutcomes(appRoot, spellBrand, meta.lastRun)
        : null;

      return {
        id: d.name,
        // REGRESSION GUARD (2026-04-24, spellbook-audit-fixes):
        // Expose the bare spell slug (id minus `merlin-{brand}-` prefix)
        // so the renderer's template-dedup set can compare like-to-like.
        // Before this, activeIds was built from full IDs and compared
        // against `merlin-${t.spell}` (no brand), missing every time —
        // so every active spell ALSO rendered as a template row.
        spell: spellConfig.stripBrandPrefix(d.name, appRoot),
        name,
        description,
        cron: meta.cron || cronFromFile || null,
        enabled: meta.enabled !== false,
        lastRun: meta.lastRun || null,
        lastStatus: meta.lastStatus || null,
        lastSummary: meta.lastSummary || '',
        consecutiveFailures: meta.consecutiveFailures || 0,
        outcomes,
        isMerlin: d.name.startsWith('merlin-'),
      };
    }).filter(t => {
      if (!t.isMerlin) return false;
      // If brand specified, only show spells for that brand (strict prefix match)
      if (brandName) return t.id.startsWith(`merlin-${brandName}-`);
      return true;
    });

    // Auto-repair config if spells were missing
    if (configDirty) {
      cfg.spells = spellMeta;
      writeConfig(cfg);
    }

    return results;
  } catch (e) { console.error('[list-spells]', e.message); return []; }
});

// Helper: extract brand from spell task ID (merlin-{brand}-{spell} → brand).
// Delegates to spell-config.js which enumerates assets/brands/ for a
// longest-prefix match — robust against custom spell slugs and brands whose
// own names contain hyphens (e.g. "bright-co"). See REGRESSION GUARD in
// spell-config.js — the prior regex-only version returned null for
// `creative-refresh` and any custom spell, silently desyncing brand-scoped
// config from global config.
function extractBrandFromSpellId(taskId) {
  return spellConfig.extractBrandFromSpellId(taskId, appRoot);
}

// Helper: update spell metadata in the correct config store
function updateSpellConfig(taskId, updates) {
  const cfg = readConfig();
  const brand = extractBrandFromSpellId(taskId);

  if (brand && cfg.brandSpells && cfg.brandSpells[brand]) {
    cfg.brandSpells[brand][taskId] = { ...cfg.brandSpells[brand][taskId], ...updates };
  } else {
    if (!cfg.spells) cfg.spells = {};
    cfg.spells[taskId] = { ...cfg.spells[taskId], ...updates };
  }
  writeConfig(cfg);
}

ipcMain.handle('update-spell-meta', (_, taskId, meta) => {
  updateSpellConfig(taskId, meta);
  return { success: true };
});

// REGRESSION GUARD (2026-04-27, spellbook-rsi):
// Toggle path is DETERMINISTIC FILE IO via scheduled-tasks-daemon.js. Do
// NOT reintroduce the old "ask Claude via SDK to call update_scheduled_task"
// path — that path produced the user-visible refusal:
//   "I can't do that. There's no update_scheduled_task tool, and I won't
//    take silent action on scheduled tasks."
// when (a) the model treated "Silently" as a coercion attempt, (b) the
// unprefixed tool name didn't resolve, and (c) the SDK session was missing
// the scheduled-tasks MCP server entirely. The local merlin-config.json
// `enabled` flag has zero effect on the daemon — only the entry in
// %APPDATA%/Claude/claude-code-sessions/<UUID>/<UUID>/scheduled-tasks.json
// controls whether the task fires. See scheduled-tasks-daemon.js for
// path-discovery and atomic-write semantics.
//
// scheduled-tasks-daemon.test.js:'main.js toggle/create paths do not echo
// update_scheduled_task in any LLM prompt' enforces this rule by source-
// scanning main.js for the string `update_scheduled_task` outside comments.
ipcMain.handle('toggle-spell', async (_, taskId, enabled) => {
  if (!taskId || typeof taskId !== 'string') return { success: false, error: 'invalid taskId' };
  // Strict task ID shape — must match the filesystem slug grammar. Rejects
  // path traversal and shell-meta chars before any IO.
  if (!/^merlin-[a-z0-9_-]+$/i.test(taskId) || taskId.length > 200) {
    return { success: false, error: 'invalid taskId' };
  }
  if (typeof enabled !== 'boolean') return { success: false, error: 'invalid enabled' };

  // Capture the prior local-config value BEFORE mutating it, so a daemon
  // write failure can roll the local config back to match daemon state.
  // Without this, a force-quit between local-config write and daemon ack
  // would persist a UI-only "Off" while the daemon kept firing.
  // REGRESSION GUARD (2026-04-27, spellbook-rsi):
  // Source-scan tests (main-spellbook-rollback.test.js) pin the
  // capture-prev → write-local → daemon-sync → roll-back-on-failure
  // ordering. Skipping the rollback re-introduces the disk-vs-daemon
  // drift the audit fixed.
  const prevMeta = spellConfig.readSpellConfig(readConfig(), taskId, appRoot);
  const prevEnabled = prevMeta && typeof prevMeta.enabled === 'boolean'
    ? prevMeta.enabled
    : true; // default-on matches list-spells' inferred default

  // Update local meta first (writes to correct brand store). This is the
  // UI's source of truth for visible state — the daemon write below is
  // what makes the change actually take effect.
  updateSpellConfig(taskId, { enabled });

  // Direct, deterministic daemon sync. Returns:
  //   { ok: true,  action: 'enabled'|'disabled'|'unchanged' } — done
  //   { ok: false, reason: 'no-install'|'not-found'|'lock-timeout'|… } — drift
  // The renderer maps `reason` through friendlyReason() to plain English
  // and offers a Retry button on transient failures.
  let daemonResult;
  try {
    daemonResult = await scheduledTasksDaemon.setEnabled(taskId, enabled);
  } catch (e) {
    console.warn('[toggle-spell] daemon write threw:', e && e.message);
    // Roll back local config so a future loadSpells doesn't show the
    // user a misleading "On" / "Off" derived from the stale write.
    try { updateSpellConfig(taskId, { enabled: prevEnabled }); } catch (rb) {
      console.warn('[toggle-spell] rollback failed:', rb && rb.message);
    }
    return {
      success: false,
      synced: false,
      error: scheduledTasksDaemon.friendlyReason('unreadable'),
    };
  }

  if (daemonResult && daemonResult.ok) {
    return { success: true, synced: true, action: daemonResult.action };
  }

  // Drift: local config was changed, daemon write didn't land. Roll the
  // local config back so the persisted state matches the (unchanged)
  // daemon state — the user's optimistic flip is reverted on disk too,
  // not just in the UI. Without this, force-quit-after-failure leaves
  // merlin-config.json out of sync with the daemon forever.
  try { updateSpellConfig(taskId, { enabled: prevEnabled }); } catch (rb) {
    console.warn('[toggle-spell] rollback failed:', rb && rb.message);
  }
  // Surface a friendly reason so the renderer can show a Retry button
  // next to the toggle. The 'not-found' case (SKILL.md exists on disk
  // but the daemon never knew about it) is special-cased so the renderer
  // can offer a "Re-register and enable" button via a follow-up create-
  // spell call.
  return {
    success: false,
    synced: false,
    reason: daemonResult ? daemonResult.reason : 'unreadable',
    error: scheduledTasksDaemon.friendlyReason(
      daemonResult ? daemonResult.reason : 'unreadable',
    ),
  };
});

// IPC: full daemon-availability snapshot for the renderer. Used by the
// Spellbook panel to render an install-Claude-Code-Desktop hint when the
// scheduled-tasks.json file isn't found.
ipcMain.handle('scheduled-tasks-availability', () => {
  return scheduledTasksDaemon.daemonAvailability();
});

// IPC: snapshot of the daemon's view, keyed by task id. Used by the
// renderer to overlay daemon state on top of the disk SKILL.md folders so
// the UI can flag "registered but absent" or "absent but registered" drift.
ipcMain.handle('scheduled-tasks-snapshot', () => {
  return scheduledTasksDaemon.snapshot();
});

// IPC: delete a spell — removes the daemon registration AND the SKILL.md
// folder + config entry. Idempotent on missing pieces. The Spellbook
// panel's right-click "Delete spell" menu wires here.
ipcMain.handle('delete-spell', async (_, taskId) => {
  if (!taskId || typeof taskId !== 'string') return { success: false, error: 'invalid taskId' };
  if (!/^merlin-[a-z0-9_-]+$/i.test(taskId) || taskId.length > 200) {
    return { success: false, error: 'invalid taskId' };
  }

  // 1. De-register from the daemon first so the cron stops firing before
  //    we yank the SKILL.md out from under it.
  let daemonResult;
  try { daemonResult = await scheduledTasksDaemon.removeTask(taskId); }
  catch (e) {
    console.warn('[delete-spell] daemon remove threw:', e && e.message);
    daemonResult = { ok: false, reason: 'unreadable' };
  }

  // 2. Remove the SKILL.md folder. Use rmSync recursive — best-effort, and
  //    don't fail the IPC if the folder is already gone.
  const tasksDir = path.join(os.homedir(), '.claude', 'scheduled-tasks', taskId);
  try {
    if (fs.existsSync(tasksDir)) {
      fs.rmSync(tasksDir, { recursive: true, force: true });
    }
  } catch (e) {
    console.warn('[delete-spell] rmSync failed:', e && e.message);
  }

  // 3. Remove the config metadata.
  try {
    const cfg = readConfig();
    let mutated = false;
    if (cfg.spells && cfg.spells[taskId]) { delete cfg.spells[taskId]; mutated = true; }
    if (cfg.brandSpells) {
      for (const brand of Object.keys(cfg.brandSpells)) {
        if (cfg.brandSpells[brand] && cfg.brandSpells[brand][taskId]) {
          delete cfg.brandSpells[brand][taskId];
          mutated = true;
        }
      }
    }
    if (mutated) writeConfig(cfg);
  } catch (e) {
    console.warn('[delete-spell] config update failed:', e && e.message);
  }

  if (daemonResult && daemonResult.ok) {
    return { success: true, daemon: daemonResult };
  }
  // The daemon de-register failed but the SKILL.md + config are gone.
  // Tell the user the spell is removed locally but Claude Code Desktop
  // may need a restart to forget it.
  return {
    success: true,
    daemon: daemonResult,
    warning: scheduledTasksDaemon.friendlyReason(
      (daemonResult && daemonResult.reason) || 'unreadable',
    ),
  };
});

// Returns the user's live ads from every connected platform. When a brand is
// specified, only that brand's ads are returned. When omitted, ads from all
// brands are unioned together so the "All" view shows everything running.
// Each entry is tagged with its brand so the renderer can show a badge and
// filter client-side.
// RSI-archive-perf iter 1, fix 1-2: per-brand ads-live cache.
//
// Pre-fix the all-brands view did a synchronous fs.readdirSync + N ×
// fs.readFileSync + N × JSON.parse on the main process, blocking the event
// loop for 120-230ms on a 10-brand workspace with 200-ad files. The cache
// keys on (mtimeMs, size) of ads-live.json so any file change blows the
// entry; otherwise the parsed array (with brand injected) is reused.
// Bounded at 64 entries — that's 2× the largest agency workspace we've
// seen — with LRU touch on hit.
const LIVE_ADS_CACHE_MAX = 64;
const liveAdsCache = new Map(); // brand -> { mtimeMs, size, ads }
function _touchLiveAdsCache(brand, entry) {
  liveAdsCache.delete(brand);
  liveAdsCache.set(brand, entry);
  while (liveAdsCache.size > LIVE_ADS_CACHE_MAX) {
    const first = liveAdsCache.keys().next().value;
    liveAdsCache.delete(first);
  }
}
async function _readBrandAdsCached(brandsDir, brand) {
  // Length-capped canonical regex via assertBrandSafe.
  try { assertBrandSafe(brand); } catch { return []; }
  if (!brand) return [];
  const adsPath = path.join(brandsDir, brand, 'ads-live.json');
  let st;
  try { st = await fs.promises.stat(adsPath); } catch { return []; }
  const hit = liveAdsCache.get(brand);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    _touchLiveAdsCache(brand, hit);
    return hit.ads;
  }
  let parsed;
  try {
    parsed = JSON.parse(await fs.promises.readFile(adsPath, 'utf8'));
  } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const ads = parsed.map(ad => ({ ...ad, brand: ad.brand || brand }));
  _touchLiveAdsCache(brand, { mtimeMs: st.mtimeMs, size: st.size, ads });
  return ads;
}

ipcMain.handle('get-live-ads', async (_, brandName) => {
  // `brandName` is either specified (single-brand view) or empty (all-brands
  // view). When specified, validate upfront so a bad value short-circuits
  // before we enumerate directories.
  if (brandName) {
    try { assertBrandSafe(brandName); } catch { return []; }
  }
  const brandsDir = path.join(appRoot, 'assets', 'brands');

  if (brandName) return _readBrandAdsCached(brandsDir, brandName);

  // No brand → union every brand's ads-live.json IN PARALLEL.
  let dirents;
  try { dirents = await fs.promises.readdir(brandsDir, { withFileTypes: true }); } catch { return []; }
  const brands = dirents
    .filter(d => d.isDirectory() && isBrandDir(brandsDir, d.name))
    .map(d => d.name);
  const perBrand = await Promise.all(brands.map(b => _readBrandAdsCached(brandsDir, b)));
  const all = perBrand.flat();
  // Sort most recent first — publishedAt > updatedAt > 0
  all.sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.publishedAt || 0) || 0;
    const tb = Date.parse(b.updatedAt || b.publishedAt || 0) || 0;
    return tb - ta;
  });
  return all;
});

// Background refresh of live ads — spawns the binary sequentially for each
// platform that has valid credentials, so ads-live.json gets populated with
// the user's CURRENT state on Meta/TikTok/Google/Amazon/Reddit/LinkedIn.
// This means "Live Ads" shows real running ads, not a stale local snapshot —
// and it includes ads the user launched outside Merlin, as long as the
// platform's insights action reports them.
ipcMain.handle('refresh-live-ads', async (_, brandName) => {
  const binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath); } catch { return { success: false, error: 'binary missing' }; }

  // Merge brand config if a brand is specified so brand-scoped tokens are available
  let configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  try { fs.accessSync(configPath); } catch { return { success: false, error: 'config missing' }; }
  let isTmpConfig = false;
  let cfg = {};
  try {
    // REGRESSION GUARD (2026-06-30, cross-brand leak sweep): STRICT config only.
    // readBrandConfig merges global legacy creds into the brand, so the platform
    // gating below (`!!cfg.metaAccessToken && !!cfg.metaAdAccountId`) would treat
    // a platform as connected for THIS brand on the strength of another brand's
    // (or a legacy global) leftovers, then write that other account's ads into
    // assets/brands/<brand>/ads-live.json — which getBudgetContext later sums for
    // spend caps. Strict config means an unconnected platform is simply absent
    // and skipped: no data beats another brand's data.
    cfg = brandName ? buildStrictBrandConfig(brandName) : readConfig();
  } catch {}
  if (brandName) {
    if (cfg && Object.keys(cfg).length > 0) {
      // REGRESSION GUARD (2026-04-15, live-ads projectRoot incident):
      // The tmp config MUST live inside .claude/tools/ alongside the real
      // merlin-config.json. The Go binary derives projectRoot from
      // filepath.Dir³(globalConfigPath) — with os.tmpdir() that lands in
      // %LOCALAPPDATA%\AppData (Windows) or /tmp's grandparent, and every
      // brand file the binary writes (ads-live.json, activity.jsonl) gets
      // stranded there instead of the workspace's assets/brands/<brand>/.
      // The Archive "Ads" tab then showed empty because get-live-ads reads
      // from the correct workspace path and finds nothing. Production users
      // had stray files building up in AppData that nothing ever cleaned.
      //
      // Placing the tmp file under .claude/tools/ makes Dir³ resolve back
      // to appRoot exactly like the canonical config does. The filename
      // still matches the `.merlin-config-*.json` protection pattern in
      // block-api-bypass.js, so Claude can't Read the decrypted secrets.
      const toolsDir = path.join(appRoot, '.claude', 'tools');
      try { fs.mkdirSync(toolsDir, { recursive: true }); } catch {}
      const tmpPath = path.join(toolsDir, `.merlin-config-tmp-${require('crypto').randomBytes(16).toString('hex')}.json`);
      try {
        fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
        configPath = tmpPath;
        isTmpConfig = true;
      } catch (err) {
        return { success: false, error: `cannot write tmp config: ${err.message}` };
      }
    }
  }

  // Decide which platforms to hit based on what's connected in the config.
  // Each entry: [action, credential-check]. We skip any platform whose
  // credentials are missing — no point firing a request that will 401.
  //
  // Ordering matters: fast campaign-listing endpoints fire first so the UI
  // populates quickly. Reddit + LinkedIn use the campaigns endpoint (not
  // insights) because their insights responses are account-level aggregates
  // and don't give us per-campaign IDs to sync into ads-live.json.
  const platformJobs = [
    ['meta-insights',       !!cfg.metaAccessToken && !!cfg.metaAdAccountId],
    ['tiktok-insights',     !!cfg.tiktokAccessToken && !!cfg.tiktokAdvertiserId],
    ['google-ads-insights', !!cfg.googleAccessToken && !!cfg.googleAdsCustomerId],
    ['amazon-ads-insights', !!cfg.amazonAccessToken && !!cfg.amazonProfileId],
    ['reddit-campaigns',    !!cfg.redditAccessToken && !!cfg.redditAdAccountId],
    ['linkedin-campaigns',  !!cfg.linkedinAccessToken && !!cfg.linkedinAdAccountId],
  ];

  const { execFile } = require('child_process');
  const results = [];
  await maybeHydrateBinaryLicenseToken('live-ads');

  // Pre-compute how many platforms we'll actually hit so the renderer can
  // render an honest "X of N" progress label instead of counting through all
  // six even when only two are connected.
  const connectedCount = platformJobs.filter(([, c]) => c).length;
  const platformLabel = (action) => action.replace(/-insights$|-campaigns$/, '');

  try {
    for (const [action, connected] of platformJobs) {
      if (!connected) { results.push({ action, skipped: true, reason: 'not connected' }); continue; }
      const attemptedSoFar = results.filter(r => !r.skipped).length;
      if (win && !win.isDestroyed()) {
        win.webContents.send('live-ads-refresh-progress', {
          platform: platformLabel(action),
          done: attemptedSoFar,
          total: connectedCount,
          brand: brandName || '',
        });
      }
      const cmdObj = { action, batchCount: 7 };
      if (brandName) cmdObj.brand = brandName;
      const cmd = JSON.stringify(cmdObj);
      const outcome = await new Promise((resolve) => {
        const child = execFile(binaryPath, ['--config', configPath, '--cmd', cmd], {
          timeout: 60000, cwd: appRoot, windowsHide: true,
          maxBuffer: 10 * 1024 * 1024,
        }, (err, stdout, stderr) => {
          if (!err) return resolve({ ok: true });
          // Capture a compact summary of the failure for the renderer —
          // stderr trimmed to 200 chars, plus whether it was a timeout.
          const stderrStr = String(stderr || '').trim();
          const isTimeout = err.killed === true;
          resolve({
            ok: false,
            error: isTimeout ? 'timeout after 60s' : (stderrStr.slice(0, 200) || err.message),
          });
        });
        activeChildProcesses.add(child);
        child.on('exit', () => activeChildProcesses.delete(child));
      });
      results.push({ action, skipped: false, ...outcome });
    }
  } finally {
    // ALWAYS delete the tmp config — even if the loop throws, we must not
    // leave decrypted credentials on disk.
    if (isTmpConfig) { try { fs.unlinkSync(configPath); } catch {} }
  }

  if (win && !win.isDestroyed()) win.webContents.send('live-ads-changed', { brand: brandName || '' });

  // Summarise: how many platforms were attempted, how many succeeded
  const attempted = results.filter(r => !r.skipped);
  const successes = attempted.filter(r => r.ok);
  const failures = attempted.filter(r => !r.ok);
  return {
    success: true,
    attempted: attempted.length,
    succeeded: successes.length,
    failed: failures.length,
    results,
  };
});

// ── Palantir tab — competitor ad feed ──────────────────────
// The Palantir tab scrolls competitor ads pulled from Foreplay. The Go
// binary's `palantir-feed` action fetches a page of ads AND caches every
// thumbnail under results/competitor-ads/thumbs/ (the renderer's strict
// CSP can't load remote ad media, but merlin:// already serves results/).
// foreplayApiKey is a UNIVERSAL credential, so the plain global config is
// enough — no per-brand tmp config needed.

// extractPalantirResult pulls the single-line JSON the binary prints with
// the PALANTIR_RESULT prefix. A single line is unambiguous to extract no
// matter how deeply the payload nests.
function extractPalantirResult(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('PALANTIR_RESULT ')) {
      try { return JSON.parse(lines[i].slice('PALANTIR_RESULT '.length)); }
      catch { return null; }
    }
  }
  return null;
}

ipcMain.handle('palantir-feed', async (_, opts) => {
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath); } catch { return { error: 'Merlin engine not found. Restart Merlin and try again.' }; }
  const configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  try { fs.accessSync(configPath); } catch { return { error: 'Merlin is not set up yet.' }; }

  const cmdObj = { action: 'palantir-feed' };
  for (const k of ['url', 'foreplayBrandIds', 'foreplayPageId', 'foreplayCursor', 'foreplayFormat', 'foreplayOrder', 'foreplayLive', 'brand']) {
    if (typeof o[k] === 'string' && o[k].trim()) cmdObj[k] = o[k].trim().slice(0, 2000);
  }
  if (Number.isInteger(o.limit) && o.limit > 0 && o.limit <= 250) cmdObj.limit = o.limit;

  try { await maybeHydrateBinaryLicenseToken('palantir'); } catch {}
  const { execFile } = require('child_process');
  return await new Promise((resolve) => {
    const child = execFile(binaryPath, ['--config', configPath, '--cmd', JSON.stringify(cmdObj)], {
      timeout: 90000, cwd: appRoot, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    }, (err, stdout) => {
      const parsed = extractPalantirResult(stdout);
      if (parsed && typeof parsed === 'object') return resolve(parsed);
      if (err && err.killed) return resolve({ error: 'Loading competitor ads timed out. Try again in a moment.' });
      return resolve({ error: 'Merlin could not load the competitor ad feed. Check that your Foreplay key is connected.' });
    });
    activeChildProcesses.add(child);
    child.on('exit', () => activeChildProcesses.delete(child));
  });
});

// extractPrefixedJSON pulls the last single-line JSON the binary prints with a
// given prefix (used for both PALANTIR_RESULT and PALANTIR_IDEAS_RESULT).
function extractPrefixedJSON(stdout, prefix) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith(prefix)) {
      try { return JSON.parse(lines[i].slice(prefix.length)); }
      catch { return null; }
    }
  }
  return null;
}

// palantir-ideas — the AUTO-DISCOVERY "winning ad ideas wall." Unlike
// palantir-feed (type a competitor → their ads), this needs no input: the Go
// `palantir-ideas` action reads the active brand's niche and pulls the
// top-performing ads in that niche from TrendTrack, distilled into idea cards.
ipcMain.handle('palantir-ideas', async (_, opts) => {
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath); } catch { return { error: 'Merlin engine not found. Restart Merlin and try again.' }; }
  const configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  try { fs.accessSync(configPath); } catch { return { error: 'Merlin is not set up yet.' }; }

  const cmdObj = { action: 'palantir-ideas' };
  if (typeof o.brand === 'string' && o.brand.trim()) cmdObj.brand = o.brand.trim().slice(0, 200);
  if (Number.isInteger(o.batchCount) && o.batchCount > 0 && o.batchCount <= 30) cmdObj.batchCount = o.batchCount;

  try { await maybeHydrateBinaryLicenseToken('palantir'); } catch {}
  const { execFile } = require('child_process');
  return await new Promise((resolve) => {
    const child = execFile(binaryPath, ['--config', configPath, '--cmd', JSON.stringify(cmdObj)], {
      timeout: 90000, cwd: appRoot, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    }, (err, stdout) => {
      const parsed = extractPrefixedJSON(stdout, 'PALANTIR_IDEAS_RESULT ');
      if (parsed && typeof parsed === 'object') return resolve(parsed);
      if (err && err.killed) return resolve({ error: 'Loading your idea wall timed out. Try again in a moment.' });
      return resolve({ error: 'Merlin could not load your idea wall just now. Make sure TrendTrack is connected, then try again.' });
    });
    activeChildProcesses.add(child);
    child.on('exit', () => activeChildProcesses.delete(child));
  });
});

// truesight — the full-funnel aggregator. Zero input beyond brand + window: the
// Go `truesight` action pulls every connected source and resolves each funnel
// stage (awareness -> visits -> add to cart -> bought) to its authoritative
// source. Read-only; emits TRUESIGHT_RESULT <json>.
ipcMain.handle('truesight', async (_, opts) => {
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath); } catch { return { error: 'Merlin engine not found. Restart Merlin and try again.' }; }
  let configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  try { fs.accessSync(configPath); } catch { return { error: 'Merlin is not set up yet.' }; }

  const cmdObj = { action: 'truesight' };
  if (typeof o.brand === 'string' && o.brand.trim()) cmdObj.brand = o.brand.trim().slice(0, 200);
  if (Number.isInteger(o.batchCount) && o.batchCount > 0 && o.batchCount <= 365) cmdObj.batchCount = o.batchCount;

  // REGRESSION GUARD (2026-06-30, truesight cross-brand leak — recurrence of
  // the 2026-04-15 codex per-brand revenue audit finding #2): this handler
  // used to pass the RAW GLOBAL config to the binary. The global config holds
  // plain (non-vault) legacy credentials — metaAccessToken / metaAdAccountId
  // from the pre-multi-brand era — and the binary's applyBrandVault only
  // rewrites @@VAULT@@ placeholder fields, so EVERY brand's funnel silently
  // pulled the SAME ad account. Live incident 2026-06-30: switching brands
  // showed identical Truesight numbers ("incorrect information, not specific
  // to each brand"). Fix: identical pattern to the refresh-perf handler —
  // build a STRICT brand config (global base with ALL BRAND_KEYS stripped,
  // brand's own creds overlaid, no global fallback), write it to a tmp file
  // inside .claude/tools/ (projectRoot resolution — see the live-ads
  // projectRoot guard), hand THAT to the binary, delete immediately after.
  // No data is better than another brand's data. DO NOT revert to the raw
  // global configPath when a brand is named.
  if (cmdObj.brand) {
    try {
      const strictBrandConfig = buildStrictBrandConfig(cmdObj.brand);
      if (strictBrandConfig && Object.keys(strictBrandConfig).length > 0) {
        const toolsDir = path.join(appRoot, '.claude', 'tools');
        fs.mkdirSync(toolsDir, { recursive: true });
        const tmpPath = path.join(toolsDir, `.merlin-config-tmp-${require('crypto').randomBytes(16).toString('hex')}.json`);
        fs.writeFileSync(tmpPath, JSON.stringify(strictBrandConfig, null, 2), { mode: 0o600 });
        configPath = tmpPath;
      }
    } catch (e) {
      console.error('[truesight] strict brand config failed:', e.message);
      return { error: 'Merlin could not load this brand’s connections. Please try again in a moment.' };
    }
  }
  const isTmpConfig = !configPath.endsWith('merlin-config.json');

  try { await maybeHydrateBinaryLicenseToken('truesight'); } catch {}
  const { execFile } = require('child_process');
  return await new Promise((resolve) => {
    const child = execFile(binaryPath, ['--config', configPath, '--cmd', JSON.stringify(cmdObj)], {
      timeout: 120000, cwd: appRoot, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    }, (err, stdout) => {
      // Delete the tmp config IMMEDIATELY — never leave resolved credentials on disk.
      if (isTmpConfig) { try { fs.unlinkSync(configPath); } catch {} }
      const parsed = extractPrefixedJSON(stdout, 'TRUESIGHT_RESULT ');
      if (parsed && typeof parsed === 'object') return resolve(parsed);
      if (err && err.killed) return resolve({ error: 'Building your funnel timed out. Try a shorter window, then try again.' });
      return resolve({ error: 'Merlin could not build your funnel just now. Please try again in a moment.' });
    });
    activeChildProcesses.add(child);
    child.on('exit', () => activeChildProcesses.delete(child));
  });
});

// palantir-download-ad fetches one competitor ad's full video to
// results/competitor-ads/ via the existing foreplay-download-ad action,
// so the Palantir lightbox can play it through the merlin:// protocol.
ipcMain.handle('palantir-download-ad', async (_, opts) => {
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const adId = (typeof o.adId === 'string') ? o.adId.trim().slice(0, 200) : '';
  if (!adId) return { error: 'Missing ad id.' };
  const binaryPath = getBinaryPath();
  try { fs.accessSync(binaryPath); } catch { return { error: 'Merlin engine not found.' }; }
  const configPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
  try { fs.accessSync(configPath); } catch { return { error: 'Merlin is not set up yet.' }; }

  try { await maybeHydrateBinaryLicenseToken('palantir'); } catch {}
  const { execFile } = require('child_process');
  return await new Promise((resolve) => {
    const child = execFile(binaryPath, ['--config', configPath, '--cmd', JSON.stringify({ action: 'foreplay-download-ad', adId })], {
      timeout: 150000, cwd: appRoot, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    }, (err, stdout) => {
      // foreplay-download-ad emits a flat {ad_id, path, source_url} block.
      const s = String(stdout || '');
      const a = s.indexOf('{'), b = s.lastIndexOf('}');
      if (a >= 0 && b > a) {
        try {
          const r = JSON.parse(s.slice(a, b + 1));
          if (r && typeof r.path === 'string' && r.path) {
            return resolve({ path: r.path.replace(/\\/g, '/') });
          }
        } catch {}
      }
      if (err && err.killed) return resolve({ error: 'Downloading the ad timed out.' });
      return resolve({ error: 'Merlin could not download that ad video.' });
    });
    activeChildProcesses.add(child);
    child.on('exit', () => activeChildProcesses.delete(child));
  });
});

// Read brands from filesystem. Short-TTL memo keyed on the brands-dir mtime:
// get-brands is called from ~14 renderer sites (a brand switch fires loadBrands
// at several of them near-simultaneously, plus the progress-bar refresh), and
// each call is a synchronous readdir + per-brand brand.md parse + products count
// + MD5 over all brands. Adding/removing a brand bumps the dir mtime (instant
// refresh); a brand.md edit reflects within the 1.5s TTL. This collapses the
// call burst on a brand switch into one filesystem pass. RSI 2026-06-22.
let _brandsMemo = null;
let _brandsMemoTime = 0;
let _brandsMemoDirMtime = -1;
const BRANDS_MEMO_MS = 1500;
ipcMain.handle('get-brands', () => {
  const brandsDir = path.join(appRoot, 'assets', 'brands');
  let _dirMtime = 0;
  try { _dirMtime = fs.statSync(brandsDir).mtimeMs; } catch {}
  if (_brandsMemo && _brandsMemoDirMtime === _dirMtime && (Date.now() - _brandsMemoTime) < BRANDS_MEMO_MS) {
    return _brandsMemo;
  }
  try {
    // REGRESSION GUARD (2026-08-29, ghost-brand-directory incident): this
    // feeds BOTH the brand dropdown and brands-index.json, which commands
    // and scheduled tasks read. The old filter accepted any directory, so
    // a ghost brand folder (one activity.jsonl, no manifest) was indexed
    // as status:"active" next to the real brand, and an index reader saw
    // two clients for one brand. listBrandDirs is the shared rule.
    const dirs = listBrandDirs(brandsDir)
      .map((_brandDirName) => {
        const d = { name: _brandDirName };
        const brandPath = path.join(brandsDir, d.name);
        const brandMd = path.join(brandPath, 'brand.md');

        // Read brand.md ONCE and extract all fields
        let vertical = '', status = 'active', displayName = d.name;
        if (fs.existsSync(brandMd)) {
          const content = fs.readFileSync(brandMd, 'utf8');
          // Match both plain and markdown bold formats:
          //   Vertical: apparel         — plain format
          //   - **Vertical**: apparel   — markdown bold format
          const vertMatch = content.match(/\*?\*?Vertical\*?\*?\s*[:]\s*(\w+)/i);
          if (vertMatch) vertical = vertMatch[1];
          const statusMatch = content.match(/\*?\*?Status\*?\*?\s*[:]\s*(active|paused|archived)/i);
          if (statusMatch) status = statusMatch[1].toLowerCase();
          const h1Match = content.match(/^#\s+(.+)$/m);
          if (h1Match) {
            // The H1 in brand.md is freeform — Claude has historically written
            // "# POG", "# POG — Brand Guide", "# Brand Profile — POG",
            // "# POG: Brand Guide", "# POG — Memory" depending on which skill
            // ran. The dropdown selector should show the bare brand name. Strip
            // both prefixes AND suffixes around any em-dash / en-dash / hyphen
            // / colon separator, then collapse whitespace. If the result is
            // empty (pathological "# — Brand Guide"), fall back to the folder
            // name title-cased below.
            displayName = h1Match[1]
              .trim()
              .replace(/^Brand\s*Profile\s*[-—–:]\s*/i, '')
              .replace(/^Brand\s*[-—–:]\s*/i, '')
              .replace(/\s*[-—–:]\s*Brand\s*Guide\s*$/i, '')
              .replace(/\s*[-—–:]\s*Brand\s*Profile\s*$/i, '')
              .replace(/\s*[-—–:]\s*Memory\s*$/i, '')
              .replace(/\s*[-—–:]\s*(?:Style|Identity|Voice|Playbook)\s*Guide\s*$/i, '')
              .replace(/\s+/g, ' ')
              .trim();
          }
          if (!displayName || displayName === d.name) {
            const fieldMatch = content.match(/^(?:Brand|Name)[:\s]+["']?([^\n"']+)/im);
            if (fieldMatch) displayName = fieldMatch[1].trim();
          }
        }
        if (displayName === d.name) {
          displayName = d.name.split(/[-_]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
        }

        // Count products
        const productsDir = path.join(brandPath, 'products');
        let productCount = 0;
        try { productCount = fs.readdirSync(productsDir, { withFileTypes: true }).filter(dd => dd.isDirectory()).length; } catch {}

        return { name: d.name, displayName, vertical, productCount, status };
      });

    // Auto-generate brand index for commands/scheduled tasks
    try {
      const crypto = require('crypto');
      const indexPath = path.join(brandsDir, 'brands-index.json');

      // Compute hash of current brand state
      const hashInput = dirs.map(b => `${b.name}:${b.productCount}:${b.status}`).sort().join('|');
      const currentHash = crypto.createHash('md5').update(hashInput).digest('hex');

      // Only write if changed
      let existingHash = '';
      try { existingHash = JSON.parse(fs.readFileSync(indexPath, 'utf8')).hash; } catch {}

      if (currentHash !== existingHash) {
        // REGRESSION GUARD (2026-06-30, cross-brand leak sweep): hasShopify /
        // hasMeta MUST be computed per-brand via buildStrictBrandConfig, NOT
        // from the global readConfig(). The global holds legacy/leftover creds,
        // so `!!cfg.shopifyAccessToken` off the global marked EVERY brand as
        // Shopify-connected — an index consumed by commands and scheduled tasks
        // to decide what to run. Strict per-brand config reflects only what that
        // brand actually connected.
        const index = {
          hash: currentHash,
          generated: new Date().toISOString(),
          brands: dirs.map(b => {
            let bcfg = {};
            try { bcfg = buildStrictBrandConfig(b.name); } catch {}
            return {
              ...b,
              hasShopify: !!bcfg.shopifyAccessToken,
              hasMeta: !!bcfg.metaAccessToken,
            };
          }),
        };
        fs.writeFileSync(indexPath, JSON.stringify(index, null, 2));
      }
    } catch {}

    const out = dirs.filter(b => b.status !== 'archived');
    _brandsMemo = out;
    _brandsMemoTime = Date.now();
    _brandsMemoDirMtime = _dirMtime;
    return out;
  } catch { return []; }
});

// Fetch credit balances for connected platforms
// REGRESSION GUARD (2026-07-03, rate-limit enforcement audit): get-credits is
// the ONE main-process path that calls metered third-party APIs (HeyGen,
// ElevenLabs) directly instead of through the Go binary's PreflightCheck.
// Documented exemption: two single-shot read-only quota probes on settings
// panel open. The guards that make the exemption safe:
//   (a) 10-minute TTL cache per brand, so repeated panel opens serve the cache
//   (b) single-flight, so concurrent opens join one in-flight promise
// Worst case is 1 probe per platform per 10 minutes. Do NOT add more platforms
// or hotter call sites here; anything beyond this shape moves into the Go
// binary behind its rate limiter.
const _creditsCache = new Map(); // brandKey -> { at, credits }
const _creditsInflight = new Map(); // brandKey -> Promise
const CREDITS_CACHE_MS = 10 * 60 * 1000;

ipcMain.handle('get-credits', (_, brandName) => {
  const cacheKey = brandName || '';
  const hit = _creditsCache.get(cacheKey);
  if (hit && (Date.now() - hit.at) < CREDITS_CACHE_MS) return hit.credits;
  const inflight = _creditsInflight.get(cacheKey);
  if (inflight) return inflight;
  const run = _getCreditsImpl(brandName).then((credits) => {
    _creditsCache.set(cacheKey, { at: Date.now(), credits });
    _creditsInflight.delete(cacheKey);
    return credits;
  }, () => {
    _creditsInflight.delete(cacheKey);
    return {};
  });
  _creditsInflight.set(cacheKey, run);
  return run;
});

async function _getCreditsImpl(brandName) {
  let cfg = {};
  try { cfg = brandName ? readBrandConfig(brandName) : readConfig(); } catch { return {}; }

  const credits = {};
  const https = require('https');

  function fetchJSON(url, headers) {
    return new Promise((resolve) => {
      const req = https.get(url, { headers: { ...headers, 'User-Agent': 'Merlin' } }, (res) => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(5000, () => { req.destroy(); resolve(null); });
    });
  }

  // HeyGen
  if (cfg.heygenApiKey) {
    const data = await fetchJSON('https://api.heygen.com/v2/user/remaining_quota', { 'X-Api-Key': cfg.heygenApiKey });
    if (data?.data?.remaining_quota != null) credits.heygen = `${data.data.remaining_quota} credits`;
  }

  // ElevenLabs
  if (cfg.elevenLabsApiKey) {
    const data = await fetchJSON('https://api.elevenlabs.io/v1/user', { 'xi-api-key': cfg.elevenLabsApiKey });
    if (data?.subscription) {
      const s = data.subscription;
      const used = s.character_count || 0;
      const limit = s.character_limit || 0;
      const pct = limit > 0 ? Math.round((used / limit) * 100) : 0;
      credits.elevenlabs = `${pct}% used`;
    }
  }

  return credits;
}
let _wisdomCache = {};  // keyed by vertical
let _wisdomCacheTime = {};
// Cache aligned with the server-side eager aggregation throttle (10 min).
// Previously 4 h, which masked fresh reports from the user's own binary —
// they ran meta-insights, sent data to the wisdom API, and still saw the
// stale pre-run numbers in the app because the cache hadn't expired.
const WISDOM_CACHE_MS = 10 * 60 * 1000; // 10 minutes

ipcMain.handle('get-wisdom', async (_, brandName, opts) => {
  if (!brandName) try { brandName = readState().activeBrand || ''; } catch {}
  // readBrandConfig -> assertBrandSafe throws on a malformed brand; default to
  // the global config so a bad brand can't reject this handler unhandled (this
  // call previously sat above the try below). RSI 2026-06-22.
  let cfg;
  try { cfg = brandName ? readBrandConfig(brandName) : readConfig(); } catch { cfg = readConfig(); }
  const vertical = (cfg && cfg.vertical) || 'general';

  const force = opts && opts.force === true;
  if (!force && _wisdomCache[vertical] && (Date.now() - (_wisdomCacheTime[vertical] || 0)) < WISDOM_CACHE_MS) {
    return _wisdomCache[vertical];
  }
  try {
    const raw = await httpsGet(`https://api.merlingotme.com/api/wisdom?vertical=${encodeURIComponent(vertical)}`);
    _wisdomCache[vertical] = JSON.parse(raw.toString());
    _wisdomCacheTime[vertical] = Date.now();
    return _wisdomCache[vertical];
  } catch { return _wisdomCache[vertical] || null; }
});

// Read seasonal hints (12 months → strategy text) bundled with the app.
// Renderer used to fetch('seasonal.json') from the file:// origin which
// silently breaks when packaged inside asar. Going through IPC means the
// main process resolves the path with app.getAppPath() and works in both
// dev and production builds.
let _seasonalCache = null;
ipcMain.handle('get-seasonal', async () => {
  if (_seasonalCache) return _seasonalCache;
  try {
    const seasonalPath = path.join(app.getAppPath(), 'seasonal.json');
    const raw = fs.readFileSync(seasonalPath, 'utf8');
    _seasonalCache = JSON.parse(raw);
    return _seasonalCache;
  } catch { return null; }
});

ipcMain.handle('win-minimize', () => { if (win) win.minimize(); });
ipcMain.handle('win-maximize', () => { if (win) { win.isMaximized() ? win.unmaximize() : win.maximize(); } });
ipcMain.handle('win-close', () => { if (win) win.close(); });

// Mobile-QR cache. Pair codes expire in ~5min on the relay; we treat the
// cache as fresh for 4min (60s safety margin) and refresh on demand if
// the user opens the modal after that. mintPairCode() is cheap (no new
// session, just a fresh code) so on-demand refresh is fine — no timer.
const MOBILE_QR_FRESH_MS = 4 * 60 * 1000;
let _mobileQrCache = null;          // { entry, expiresAt }
let _mobileQrInflight = null;       // dedupe concurrent refreshes

async function buildMobileQrEntry() {
  // Mirrors the get-mobile-qr IPC handler's two-mode contract: prefer the
  // relay pair URL (roams over cellular), fall back to LAN with a surfaced
  // error string so the renderer can show "same-WiFi only".
  try {
    const pair = await relayClient.initPairing();
    const qrDataUri = await generateQRDataUri(pair.pairUrl);
    return {
      qrDataUri,
      pwaUrl: pair.pairUrl,
      mode: 'relay',
      sessionId: pair.sessionId,
      expiresInSec: pair.expiresInSec,
    };
  } catch (e) {
    console.warn('[mobile-qr] relay pairing failed, LAN fallback:', e && e.message ? e.message : e);
    const info = wsServer.getConnectionInfo();
    const protocol = info.secure ? 'https' : 'http';
    const pwaUrl = `${protocol}://${info.host}:${info.port}`;
    const qrDataUri = await generateQRDataUri(`${pwaUrl}#${info.token}`);
    return {
      qrDataUri,
      pwaUrl,
      mode: 'lan',
      // REGRESSION GUARD (2026-06-30, Rule 6 sweep): a boolean marker that relay
      // pairing was attempted and failed — NOT the raw exception. The prior
      // `String(e).slice(0,64)` was the exact ".slice(N) on a raw error" leak
      // Rule 6 names; it surfaced "connect ECONNREFUSED 104.21…" verbatim in the
      // QR note. The user-facing note (renderer paintQrPayload) needs only the
      // fact of failure to explain the same-WiFi fallback. Log the detail:
      relayError: true,
      ...info,
    };
  }
}

async function warmMobileQrCache() {
  if (_mobileQrInflight) return _mobileQrInflight;
  _mobileQrInflight = (async () => {
    const entry = await buildMobileQrEntry();
    _mobileQrCache = { entry, expiresAt: Date.now() + MOBILE_QR_FRESH_MS };
    return entry;
  })().finally(() => { _mobileQrInflight = null; });
  return _mobileQrInflight;
}

ipcMain.handle('get-mobile-qr', async () => {
  // Pre-warmed at app start so the modal opens with a real QR instead of
  // flashing a broken-image placeholder. Refresh on demand if the cached
  // pair code is past the freshness window.
  if (_mobileQrCache && _mobileQrCache.expiresAt > Date.now()) {
    return _mobileQrCache.entry;
  }
  return warmMobileQrCache();
});

// No invoker yet: reserved for the relay UI. Remove if still unwired at the next audit.
ipcMain.handle('get-relay-state', () => relayClient.getState());
ipcMain.handle('rotate-relay-pairing', async () => {
  // A relay outage must not reject the "Refresh pairing" button's renderer
  // promise unhandled. RSI 2026-06-22.
  try {
    const pair = await relayClient.rotatePairing();
    const qrDataUri = await generateQRDataUri(pair.pairUrl);
    return { qrDataUri, pwaUrl: pair.pairUrl, sessionId: pair.sessionId, expiresInSec: pair.expiresInSec };
  } catch (e) {
    console.warn('[rotate-relay-pairing]', e && e.message);
    return { error: 'Could not refresh the pairing code. Check your connection and try again.' };
  }
});

// REGRESSION GUARD (2026-04-23, codex audit session/security-quick-wins):
// save-pasted-media writes arbitrary data: URLs decoded as binary to
// results/. Prior to this guard the handler accepted ANY `data:*;base64,`
// MIME and relied only on filename sanitization — meaning a data:text/html
// or data:application/x-msdownload paste could land a .png-named file in
// results/ that the renderer would then happily serve via the merlin://
// protocol at its actual MIME. Validation logic lives in ./pasted-media.js
// so it can be unit-tested without booting Electron. DO NOT inline the
// check back here — breaking that seam breaks the test coverage.
const { validatePastedMedia } = require('./pasted-media');
ipcMain.handle('save-pasted-media', (_, dataUrl, filename) => {
  try {
    const v = validatePastedMedia(dataUrl, filename);
    if (!v.ok) {
      console.error('[media-save] rejected:', v.reason);
      return null;
    }
    const resultsDir = path.join(appRoot, 'results');
    if (!fs.existsSync(resultsDir)) fs.mkdirSync(resultsDir, { recursive: true });
    const filePath = path.join(resultsDir, v.safeName);
    fs.writeFileSync(filePath, v.buf);
    return `results/${v.safeName}`;
  } catch (err) {
    console.error('[media-save]', err.message);
    return null;
  }
});

// ── Subscription / Trial / License ──────────────────────────

// Activation keys are now verified server-side so usage limits and
// revocation live in one authoritative place.

// Machine fingerprint for Stripe checkout + license polling (persistent).
//
// P1-8: the seed is DETERMINISTIC so that if the user wipes their
// workspace (or reinstalls), they land on the same machineId and their
// paid subscription is automatically recovered from the Cloudflare KV
// license record via reconcileSubscriptionWithServer(). The old code
// included Date.now() and generated a new ID on every fresh install,
// orphaning the paid subscription in KV forever.
//
// The on-disk file still wins if present, so existing users keep their
// old non-deterministic ID and nothing breaks for them.
function getMachineId() {
  const machineIdFile = path.join(appRoot, '.merlin-machine-id');
  try {
    const existing = fs.readFileSync(machineIdFile, 'utf8').trim();
    if (existing && existing.length >= 16) return existing;
  } catch {}

  const crypto = require('crypto');
  const raw = `${os.hostname()}|${os.userInfo().username}|${os.platform()}|${os.arch()}`;
  const id = crypto.createHash('sha256').update(raw).digest('hex');
  try {
    fs.mkdirSync(path.dirname(machineIdFile), { recursive: true });
    fs.writeFileSync(machineIdFile, id);
  } catch {}
  return id;
}

// Read the applied referral attribution (the referrer's code the current
// user entered into the UI). Used by the Stripe checkout URL builder and
// by getReferralInfo() so the UI can reflect the applied state.
function getAppliedAttribution() {
  try {
    const attrFile = path.join(appRoot, '.merlin-attribution');
    if (fs.existsSync(attrFile)) {
      const data = JSON.parse(fs.readFileSync(attrFile, 'utf8'));
      if (data && typeof data === 'object') return data;
    }
  } catch {}
  return null;
}

// First-launch auto-claim of a referral code stashed by the landing-page
// /download/?ref=CODE handler under this machine's click-IP hash. Without
// this, the only path for a referred user to credit their friend is to
// manually paste the code in the TOS dialog or Settings → Share Merlin
// panel — a recipe for conversion loss. See stashPendingRefByIP and
// handleClaimPendingRef in autocmo-core/landing/worker-payments.js.
//
// Gated by two sentinels:
//   1. `.merlin-attribution` — if already applied (user pasted manually,
//      or a previous claim succeeded), bail.
//   2. `.merlin-ref-claim-attempted` — one-shot. Never retry across
//      launches. The KV entry is 24h TTL and deleted on first claim, so
//      retrying would just burn rate-limit budget for no benefit.
//
// Runs best-effort, network-failure-tolerant. Emits `referral-auto-applied`
// to the renderer on success so the Share Merlin panel can toast the user.
async function tryAutoClaimPendingReferral() {
  const sentinelFile = path.join(appRoot, '.merlin-ref-claim-attempted');
  if (fs.existsSync(sentinelFile)) return;
  if (getAppliedAttribution()) {
    try { fs.writeFileSync(sentinelFile, String(Date.now())); } catch {}
    return;
  }

  const machineId = getMachineId();
  if (!machineId || machineId.length < 16) return;

  // Mark the attempt sentinel BEFORE the network call. A crash mid-request
  // should not cause us to loop every launch hammering the Worker; the
  // user can still paste the code manually in Settings as a fallback.
  try { fs.writeFileSync(sentinelFile, String(Date.now())); } catch {}

  let result;
  try {
    const https = require('https');
    const payload = JSON.stringify({ machineId });
    const raw = await new Promise((resolve, reject) => {
      const req = https.request('https://merlingotme.com/api/claim-pending-ref', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 8000,
      }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.write(payload);
      req.end();
    });
    if (raw.status !== 200) return;
    try { result = JSON.parse(raw.body.toString()); } catch { return; }
  } catch { return; }

  const code = String(result?.code || '').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(code)) return;
  // Redundant with the server-side check, but cheaper and clearer.
  if (code === machineId.slice(0, 8)) return;

  // Register the referral via the same endpoint the manual "Apply" button
  // calls. Keeps self-referral, duplicate, and referrer-not-found handling
  // in one place (handleRegisterReferral).
  try {
    const https = require('https');
    const payload = JSON.stringify({ referrer: code, referred: machineId });
    const raw = await new Promise((resolve, reject) => {
      const req = https.request('https://merlingotme.com/api/register-referral', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 8000,
      }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.write(payload);
      req.end();
    });
    let reg = {};
    try { reg = JSON.parse(raw.body.toString()); } catch {}
    if (raw.status !== 200 || !reg.ok) return;

    try {
      fs.writeFileSync(
        path.join(appRoot, '.merlin-attribution'),
        JSON.stringify({ type: 'referral', code, appliedAt: Date.now(), auto: true }),
      );
    } catch {}

    // Refresh the local bonus cache so the trial-days counter reflects
    // the new bonus immediately — same pattern as the manual path.
    try {
      const check = await httpsGet(`https://merlingotme.com/api/check-referral?id=${machineId}`);
      const data = JSON.parse(check.toString());
      if (Number.isFinite(data.trialExtensionDays) && data.trialExtensionDays >= 0) {
        fs.writeFileSync(path.join(appRoot, '.merlin-referral-bonus'), String(data.trialExtensionDays));
      }
    } catch {}

    // Notify the renderer so the Share Merlin panel can show a toast.
    // The window may not be ready yet on very fast first launches — the
    // renderer also polls getReferralInfo() on open, so a missed toast
    // still surfaces the applied state.
    try {
      if (win && !win.isDestroyed()) {
        win.webContents.send('referral-auto-applied', { code, bonus: reg.bonus || 0 });
      }
    } catch {}
  } catch {}
}

const SUBSCRIPTION_OFFLINE_GRACE_MS = 72 * 60 * 60 * 1000;

function normalizeEmailHint(value) {
  const email = String(value || '').trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : '';
}

function readCheckoutEmailHint() {
  const hintFile = path.join(appRoot, '.merlin-checkout-email');
  try {
    const raw = readSecureFile(hintFile, { requireIntegrity: true });
    return normalizeEmailHint(raw);
  } catch { return ''; }
}

function writeCheckoutEmailHint(email) {
  const normalized = normalizeEmailHint(email);
  if (!normalized) return false;
  try {
    writeSecureFile(path.join(appRoot, '.merlin-checkout-email'), normalized);
    return true;
  } catch { return false; }
}

function resolveLicenseRecoveryEmail() {
  const sub = getSubscriptionState();
  const cfg = readConfig();
  return normalizeEmailHint(sub?.email) || normalizeEmailHint(cfg?._userEmail) || readCheckoutEmailHint();
}

function isSubscriptionVerificationFresh(sub) {
  return !!(
    sub &&
    sub.subscribed &&
    Number.isFinite(sub.lastVerifiedAt) &&
    sub.lastVerifiedAt > 0 &&
    Date.now() - sub.lastVerifiedAt <= SUBSCRIPTION_OFFLINE_GRACE_MS
  );
}

function getSubscriptionState() {
  const subFile = path.join(appRoot, '.merlin-subscription');
  let recoveryNeeded = false;
  try {
    if (fs.existsSync(subFile)) {
      // REGRESSION GUARD (2026-04-14, codex enterprise review fix #5):
      // The previous implementation fell back to
      // `fs.readFileSync(subFile, 'utf8')` if readSecureFile returned
      // null. readSecureFile itself already handles every legacy format
      // (plaintext on macOS, safeStorage blob on Win/Linux, new AES-GCM
      // envelope) and returns the recovered plaintext — so a raw
      // readFileSync fallback would only re-surface the exact file
      // shape readSecureFile already rejected (e.g. an AES-GCM envelope
      // whose auth tag failed). Dropping the fallback eliminates a
      // footgun where a corrupted/tampered file would be silently
      // parsed as JSON and trusted.
      const raw = readSecureFile(subFile, { requireIntegrity: true });
      if (raw) {
        const data = JSON.parse(raw);
        if (data.subscribed) {
          const lastVerifiedAt = Number(data.lastVerifiedAt || data.activatedAt || 0) || 0;
          const offlineGraceUntil = lastVerifiedAt > 0 ? lastVerifiedAt + SUBSCRIPTION_OFFLINE_GRACE_MS : null;
          return {
            subscribed: true,
            tier: data.tier || 'pro',
            key: data.key || '',
            status: data.status || 'active',
            email: data.email || '',
            gracePeriodUntil: data.gracePeriodUntil || null,
            currentPeriodEnd: data.currentPeriodEnd || null,
            lastVerifiedAt: lastVerifiedAt || null,
            offlineGraceUntil,
            serverVerifiedFresh: !!(offlineGraceUntil && offlineGraceUntil >= Date.now()),
          };
        }
      } else {
        // File exists but can't be read (keychain reset, migration).
        // Flag for reconciliation so the UI can fall back to the server.
        recoveryNeeded = true;
      }
    }
  } catch {}

  // Trial: 7-day from first launch
  const trialFile = path.join(appRoot, '.merlin-trial');
  let trialStart;
  if (fs.existsSync(trialFile)) {
    trialStart = parseInt(fs.readFileSync(trialFile, 'utf8'));
  } else {
    trialStart = Date.now();
    try { fs.writeFileSync(trialFile, String(trialStart)); } catch {}
  }
  // Add referral bonus days (max 21 = 3 friends × 7 days = 1 month total free trial)
  let bonusDays = 0;
  try { bonusDays = parseInt(fs.readFileSync(path.join(appRoot, '.merlin-referral-bonus'), 'utf8')) || 0; } catch {}
  bonusDays = Math.min(Math.max(bonusDays, 0), 21);
  const totalTrialDays = 7 + bonusDays;
  const daysLeft = Math.max(0, totalTrialDays - Math.floor((Date.now() - trialStart) / (1000 * 60 * 60 * 24)));
  return {
    subscribed: false,
    daysLeft,
    bonusDays,
    trialStart,
    expired: daysLeft === 0,
    recoveryNeeded,
    lastVerifiedAt: null,
    offlineGraceUntil: null,
    serverVerifiedFresh: false,
  };
}

// Persist the server's view of the subscription to the encrypted local
// file. Called by the activation poller AND by reconcileSubscriptionWithServer.
//
// REGRESSION GUARD (2026-04-14, codex enterprise review fix #5):
// Historically this function had a plaintext fallback "so recovery
// still works" if the encrypted write failed. That defeats the purpose
// of encrypting the subscription file — if writeSecureFile fails, it's
// because we genuinely cannot protect the data, and silently writing
// it plaintext to .merlin-subscription drops every downstream user in
// the "unprotected subscription state" bucket. The fix: if
// writeSecureFile fails, report the failure and leave the old file
// intact. The activation poller will retry on the next tick and the
// user will see the subscription update in memory anyway.
function persistSubscription(data) {
  const subFile = path.join(appRoot, '.merlin-subscription');
  const payload = JSON.stringify({
    subscribed: true,
    tier: data.tier || 'pro',
    status: data.status || 'active',
    email: data.email || '',
    gracePeriodUntil: data.gracePeriodUntil || null,
    currentPeriodEnd: data.currentPeriodEnd || null,
    activatedAt: Date.now(),
    lastVerifiedAt: Number.isFinite(data.lastVerifiedAt) ? data.lastVerifiedAt : Date.now(),
    via: data.via || 'stripe',
  });
  try {
    writeSecureFile(subFile, payload);
  } catch (err) {
    console.error('[persistSubscription] encrypted write failed:', err?.message || err);
    // Do NOT fall back to plaintext — see regression guard above.
  }
}

// Clear the local subscription file (called on cancel/refund).
function clearSubscription(opts = {}) {
  const { preserveToken = true } = opts;
  const subFile = path.join(appRoot, '.merlin-subscription');
  try { fs.unlinkSync(subFile); } catch {}
  if (!preserveToken) {
    try { fs.unlinkSync(path.join(appRoot, '.merlin-license-token')); } catch {}
  }
}

// ── License token (dormant — codex enterprise review fix #2) ───────
//
// DORMANT INFRASTRUCTURE — not wired into any request yet.
//
// The server already issues and stores a 64-hex-char licenseToken in
// the KV license record on first checkout (see handleCheckoutCompleted
// in worker-payments.js). These client helpers are staged for a future
// release that adds a Stripe success_url → deep-link → IPC handoff so
// the token can reach the app. Until that path exists, /api/portal and
// /api/delete-my-data authenticate via email+machineId instead (see
// the REGRESSION GUARD on open-manage above for the full reasoning).
//
// The helpers are kept here so a follow-up release can:
//   1. Add a merlin://activate?token=... protocol handler
//   2. Route the token through set-license-token below
//   3. Flip open-manage to forward the token
// without having to re-land the read/write/IPC plumbing.
//
// Active entitlement proof path:
// this token now gates the billing portal and server-held OAuth/BFF
// integrations. It must come from an integrity-protected local file or
// a verified server recovery flow; forged plaintext state is rejected.
function readLicenseToken() {
  const tokenFile = path.join(appRoot, '.merlin-license-token');
  try {
    const raw = readSecureFile(tokenFile, { requireIntegrity: true });
    if (!raw) return '';
    const hex = String(raw).trim().replace(/[^0-9a-f]/gi, '').slice(0, 64).toLowerCase();
    return hex.length === 64 ? hex : '';
  } catch { return ''; }
}

function writeLicenseToken(token) {
  const tokenFile = path.join(appRoot, '.merlin-license-token');
  const hex = String(token || '').trim().replace(/[^0-9a-f]/gi, '').slice(0, 64).toLowerCase();
  if (hex.length !== 64) return false;
  try {
    writeSecureFile(tokenFile, hex);
    return true;
  } catch { return false; }
}

ipcMain.handle('set-license-token', (_evt, token) => {
  const ok = writeLicenseToken(token);
  return { ok };
});

async function postJson(url, payload, timeout = 10000) {
  const https = require('https');
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout,
    }, (res) => {
      let chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
        resolve({ status: res.statusCode || 500, data });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(body);
    req.end();
  });
}

async function claimLicenseTokenFromServer(opts = {}) {
  const machineId = opts.machineId || getMachineId();
  const email = normalizeEmailHint(opts.email || resolveLicenseRecoveryEmail());
  if (!machineId) return { ok: false, error: 'machine id unavailable' };
  if (!email) return { ok: false, error: 'email unavailable' };

  writeCheckoutEmailHint(email);

  try {
    const { status, data } = await postJson('https://merlingotme.com/api/claim-license-token', {
      machineId,
      email,
    });
    if (status >= 200 && status < 300 && data.licenseToken) {
      writeLicenseToken(data.licenseToken);
      if (data.activated === true) {
        persistSubscription({
          tier: data.tier || 'pro',
          status: data.status || 'active',
          email: data.email || email,
          gracePeriodUntil: data.gracePeriodUntil || null,
          currentPeriodEnd: data.currentPeriodEnd || null,
          lastVerifiedAt: Date.now(),
          via: opts.via || 'claim',
        });
      }
      return { ok: true, token: data.licenseToken, email: data.email || email, data };
    }
    return { ok: false, error: data.error || `Server returned ${status}`, status, data };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function ensureLicenseToken(opts = {}) {
  const existing = readLicenseToken();
  if (existing) return { ok: true, token: existing };
  return claimLicenseTokenFromServer(opts);
}

async function maybeHydrateBinaryLicenseToken(via) {
  const sub = getSubscriptionState();
  if (!sub.subscribed && !sub.recoveryNeeded) return;
  await ensureLicenseToken({ machineId: getMachineId(), via });
}

// Throttle server reconciliation so we never hammer /api/check-license.
let _lastReconcileAt = 0;

// Reconcile the local subscription state with the server. This is the
// backbone of P1-6, P1-7 and the P1-8 recovery story:
//   - At launch, if the local file says "trial" or is unreadable, we ask
//     the server whether the same machineId has an active license. If yes,
//     we write the file and unlock Pro.
//   - After a cancellation webhook fires, the server returns
//     {activated:false, canceled:true} and we clear the local file.
//   - If the server says the license is in a grace period, we keep Pro
//     active but the UI can surface a "payment failed" banner.
//
// Opts:
//   force: skip the throttle window
//   reason: free-form string for logging
async function reconcileSubscriptionWithServer(opts = {}) {
  const now = Date.now();
  if (!opts.force && now - _lastReconcileAt < 60 * 1000) {
    return { reconciled: false, reason: 'throttled' };
  }
  _lastReconcileAt = now;

  const machineId = getMachineId();
  const current = getSubscriptionState();
  try {
    const raw = await httpsGet(`https://merlingotme.com/api/check-license?id=${machineId}`);
    let data;
    try { data = JSON.parse(raw.toString()); } catch { return { reconciled: false, reason: 'parse' }; }

    if (data.activated === true) {
      let email = current.email || '';
      if (!readLicenseToken()) {
        const claimed = await ensureLicenseToken({ machineId, via: opts.via || 'reconcile' });
        if (claimed.ok && claimed.email) email = claimed.email;
      }
      persistSubscription({
        tier: data.tier || 'pro',
        status: data.status || 'active',
        email,
        gracePeriodUntil: data.gracePeriodUntil || null,
        currentPeriodEnd: data.currentPeriodEnd || null,
        lastVerifiedAt: now,
        via: opts.via || 'reconcile',
      });
      if (!current.subscribed && win && !win.isDestroyed()) {
        win.webContents.send('subscription-activated', { tier: data.tier || 'pro' });
      }
      return { reconciled: true, subscribed: true, changed: !current.subscribed || !current.serverVerifiedFresh };
    }

    if (current.subscribed) {
      clearSubscription({ preserveToken: true });
      if (win && !win.isDestroyed()) {
        win.webContents.send('subscription-canceled', { reason: data.status || 'inactive' });
      }
      return { reconciled: true, subscribed: false, changed: true };
    }
    return { reconciled: true, subscribed: false, changed: false };
  } catch (err) {
    return {
      reconciled: false,
      reason: 'network',
      error: err?.message || String(err),
      subscribed: isSubscriptionVerificationFresh(current),
    };
  }
}

async function ensureSubscriptionAccess(opts = {}) {
  let sub = getSubscriptionState();
  if (sub.subscribed && isSubscriptionVerificationFresh(sub)) {
    return { allowed: true, sub, source: 'cached' };
  }

  const shouldReconcile = sub.subscribed || sub.expired || sub.recoveryNeeded;
  if (shouldReconcile) {
    const before = sub;
    const result = await reconcileSubscriptionWithServer({ force: true, via: opts.via || 'session' });
    sub = getSubscriptionState();
    if (sub.subscribed) return { allowed: true, sub, source: 'reconciled' };
    if (result.reason === 'network' && before.subscribed && isSubscriptionVerificationFresh(before)) {
      return { allowed: true, sub: before, source: 'offline-grace' };
    }
  }

  if (sub.subscribed) return { allowed: false, sub, reason: 'verification_required' };
  if (sub.expired) return { allowed: false, sub, reason: 'trial_expired' };
  return { allowed: true, sub, source: 'trial' };
}

ipcMain.handle('get-subscription', () => getSubscriptionState());
ipcMain.handle('check-subscription-status', async () => {
  // User-triggered path uses the 60-second throttle to avoid hammering
  // the server if the button is clicked repeatedly. Automated callers
  // (launch reconcile, hourly reconcile, activation poller) pass
  // force:true to bypass the throttle.
  await reconcileSubscriptionWithServer();
  return getSubscriptionState();
});

ipcMain.handle('activate-key', async (_, key) => {
  if (!key || typeof key !== 'string') return { success: false, error: 'Invalid key' };
  try {
    const { status, data } = await postJson('https://merlingotme.com/api/activate-key', {
      machineId: getMachineId(),
      key,
    });
    if (status >= 200 && status < 300 && data.success) {
      if (!writeLicenseToken(data.licenseToken || '')) {
        return { success: false, error: 'Activation succeeded but the device token could not be saved.' };
      }
      persistSubscription({
        tier: data.tier || 'pro',
        status: data.status || 'active',
        email: '',
        gracePeriodUntil: data.gracePeriodUntil || null,
        currentPeriodEnd: data.currentPeriodEnd || null,
        lastVerifiedAt: Date.now(),
        via: 'activation-key',
      });
      if (win && !win.isDestroyed()) {
        win.webContents.send('subscription-activated', { tier: data.tier || 'pro' });
      }
      return { success: true, tier: data.tier || 'pro' };
    }
    // REGRESSION GUARD (2026-06-30, Rule 6 sweep): the three "Invalid Key"
    // modal sinks render this verbatim. Never return the raw `Server returned N`
    // jargon or (in the catch) a raw `fetch failed` / `getaddrinfo ENOTFOUND`
    // network string — offline users saw those under an "Invalid Key" title.
    console.error('[activate-key] server error:', status, data && data.error);
    return { success: false, error: data.error || 'That key could not be activated. Please check for typos and try again.' };
  } catch (err) {
    console.error('[activate-key] network error:', err && err.message ? err.message : err);
    return { success: false, error: 'Could not reach the activation server. Check your internet connection and try again.' };
  }
});

// Stripe payment link ID — this is the PRODUCTION Payment Link, not the
// Customer Portal login ID. The old code re-used this ID in the billing
// portal URL, which resolved to a 404 (P1-1). The billing portal now
// hits /api/portal and receives a one-time Stripe-generated session URL.
const STRIPE_CHECKOUT_ID = '5kQfZggqt73f7MMca85wI00';
const STRIPE_CHECKOUT_URL = `https://buy.stripe.com/${STRIPE_CHECKOUT_ID}`;

let _activationPoller = null;
let _activationPollerMachineId = null;

function startActivationPoller(machineId) {
  // P1-6: extend window from 10 to 30 minutes and make the poller
  // idempotent so the renderer can restart it via check-subscription-status.
  if (_activationPoller) {
    clearInterval(_activationPoller);
    _activationPoller = null;
  }
  _activationPollerMachineId = machineId;
  let attempts = 0;
  const MAX_ATTEMPTS = 180; // 180 × 10s = 30 minutes
  _activationPoller = setInterval(async () => {
    attempts++;
    if (attempts > MAX_ATTEMPTS) {
      clearInterval(_activationPoller);
      _activationPoller = null;
      _activationPollerMachineId = null;
      if (win && !win.isDestroyed()) {
        win.webContents.send('activation-timeout');
      }
      return;
    }
    const result = await reconcileSubscriptionWithServer({ force: true, via: 'stripe' });
    if (result.reconciled && result.subscribed) {
      clearInterval(_activationPoller);
      _activationPoller = null;
      _activationPollerMachineId = null;
    }
  }, 10000);
}

ipcMain.handle('open-subscribe', async () => {
  const machineId = getMachineId();
  // Pre-fill email from Claude account if available
  let email = '';
  try {
    if (activeQuery) {
      const info = await activeQuery.accountInfo();
      if (info?.email) email = normalizeEmailHint(info.email);
    }
  } catch {}
  if (!email) email = normalizeEmailHint(readConfig()?._userEmail);
  if (email) writeCheckoutEmailHint(email);
  const emailParam = email ? `&prefilled_email=${encodeURIComponent(email)}` : '';
  // Append attribution if present
  let attrSuffix = '';
  const attr = getAppliedAttribution();
  if (attr && attr.code && /^[0-9a-z-]{1,32}$/.test(String(attr.code))) {
    const safeCode = encodeURIComponent(attr.code);
    if (attr.type === 'affiliate') attrSuffix = `__aff_${safeCode}`;
    else if (attr.type === 'referral') attrSuffix = `__ref_${safeCode}`;
  }
  openExternalSafe(
    `${STRIPE_CHECKOUT_URL}?client_reference_id=${machineId}${attrSuffix}${emailParam}`,
  );

  startActivationPoller(machineId);
  return { ok: true };
});

// P1-1: Billing portal URL is generated server-side via /api/portal,
// which creates a per-customer Stripe Customer Portal session. The old
// code opened a hard-coded URL that reused the payment link ID and
// resolved to a 404 for every existing customer.
//
// REGRESSION GUARD (2026-04-14, codex enterprise review fix #2 — loop 2):
// The call now forwards the subscriber's EMAIL from the local
// subscription state file. The server compares it constant-time
// against the email on the license record and returns 403
// unauthorized on mismatch. machineId + email together is a
// meaningful bar raise over machineId alone (SHA256 of
// hostname|username|platform|arch, derivable by any process that
// knows the user's workstation identity). See the REGRESSION GUARD
// in worker-payments.js handlePortalSession for the full rationale
// and why this replaced the licenseToken approach that couldn't be
// migrated onto existing paying users without breaking their portal
// access.
// Billing portal access is now authenticated with machineId +
// licenseToken. The token is recovered from a verified email session
// only when needed, then reused as the independent proof-of-possession
// for privileged billing actions on this device.
ipcMain.handle('open-manage', async () => {
  const machineId = getMachineId();
  try {
    const ensured = await ensureLicenseToken({ machineId, via: 'portal' });
    if (!ensured.ok || !ensured.token) {
      const errMsg = 'Billing access could not be verified on this device. Re-sync your subscription or contact support@merlingotme.com.';
      if (win && !win.isDestroyed()) {
        win.webContents.send('inline-message', { kind: 'error', text: errMsg });
      }
      return { ok: false, error: errMsg };
    }

    const { status, data } = await postJson('https://merlingotme.com/api/portal', {
      machineId,
      licenseToken: ensured.token,
    });

    if (status >= 200 && status < 300 && data.url) {
      if (!openExternalSafe(data.url)) {
        // Server returned a URL with an unsupported scheme. Refuse rather
        // than silently dropping the open — user gets a clear error so
        // they can re-auth and get a fresh portal URL.
        const errMsg = 'Billing portal returned an unexpected link type. Re-sync your subscription or contact support@merlingotme.com.';
        if (win && !win.isDestroyed()) {
          win.webContents.send('inline-message', { kind: 'error', text: errMsg });
        }
        return { ok: false, error: errMsg };
      }
      return { ok: true };
    }

    // Map server errors to user-facing copy. `email required` means
    // the local subscription file lost its email field — the user
    // needs to re-reconcile (launch reconcile will populate it) or
    // contact support. `unauthorized` means the email on the local
    // record no longer matches the email on the server record — this
    // happens if the user changed their Stripe email without the
    // Electron app catching the update yet; a reconcile will fix it.
    // Prefer device-token wording even if older comments above still
    // mention the previous email-based recovery flow.
    // REGRESSION GUARD (2026-06-30, Rule 6 sweep): default to a friendly generic
    // and ONLY override for specifically-mapped cases. The prior default
    // (`data.error || 'Server returned N'`) leaked raw worker codes ('license
    // corrupt', 'rate limited', 'invalid body') into the chat bubble for any
    // unmapped status. Log the raw code for diagnostics.
    console.error('[billing-portal] server error:', status, data && data.error);
    let errMsg = 'Could not open the billing portal right now. Please try again, or email support@merlingotme.com.';
    if (status === 401 && data.error === 'reauth_required') {
      errMsg = 'Your billing credential needs to be recovered. Relaunch Merlin online, or contact support@merlingotme.com.';
    } else if (status === 403 && data.error === 'unauthorized') {
      errMsg = 'Billing access was rejected for this device token. Re-sync your subscription, or contact support@merlingotme.com.';
    } else if (status === 404 && (data.error === 'license not found' || data.error === 'no subscription on file')) {
      errMsg = 'No billing subscription was found for this device. Re-sync your subscription, or contact support@merlingotme.com.';
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send('inline-message', {
        kind: 'error',
        text: errMsg.includes('merlingotme.com') || errMsg.includes('support@merlingotme.com')
          ? errMsg
          : `Could not open billing portal: ${errMsg}. Email support@merlingotme.com if this persists.`,
      });
    }
    return { ok: false, error: errMsg };
  } catch (err) {
    // Rule 6: no raw network error (`getaddrinfo ENOTFOUND …`) in the bubble.
    console.error('[billing-portal] network error:', err && err.message ? err.message : err);
    if (win && !win.isDestroyed()) {
      win.webContents.send('inline-message', {
        kind: 'error',
        text: 'Could not reach the billing portal. Check your internet connection and try again.',
      });
    }
    return { ok: false, error: 'network error' };
  }
});

// ── Referral System ────────────────────────────────────────
ipcMain.handle('get-referral-info', async () => {
  const machineId = getMachineId();
  const attribution = getAppliedAttribution();
  const appliedReferralCode = attribution && attribution.type === 'referral' ? attribution.code : null;
  try {
    const raw = await httpsGet(`https://merlingotme.com/api/check-referral?id=${machineId}`);
    const info = JSON.parse(raw.toString());
    return {
      referralCode: info.referralCode || machineId.slice(0, 8),
      referralCount: info.referralCount || 0,
      subscribedCount: info.subscribedCount || 0,
      trialExtensionDays: info.trialExtensionDays || 0,
      referredBy: info.referredBy || null,
      appliedReferralCode,
    };
  } catch {
    return {
      referralCode: machineId.slice(0, 8),
      referralCount: 0,
      subscribedCount: 0,
      trialExtensionDays: 0,
      referredBy: null,
      appliedReferralCode,
    };
  }
});

ipcMain.handle('apply-referral-code', async (_, code) => {
  if (!code || typeof code !== 'string') return { success: false, error: 'Invalid code' };
  const trimmed = code.trim().toLowerCase().slice(0, 8);
  if (!/^[0-9a-f]{8}$/.test(trimmed)) {
    return { success: false, error: 'Invalid code format — should be 8 characters (0-9 and a-f)' };
  }

  // Block applying a code you've already applied (idempotent error).
  const existing = getAppliedAttribution();
  if (existing && existing.type === 'referral' && existing.code === trimmed) {
    return { success: true, bonus: 0, alreadyApplied: true };
  }

  const machineId = getMachineId();
  // Refuse to apply your own code locally — saves a round trip and gives
  // a clearer error than the server's "cannot self-refer".
  if (trimmed === machineId.slice(0, 8)) {
    return { success: false, error: "That's your own referral code — share it with a friend" };
  }

  try {
    const https = require('https');
    const payload = JSON.stringify({ referrer: trimmed, referred: machineId });
    const raw = await new Promise((resolve, reject) => {
      const req = https.request('https://merlingotme.com/api/register-referral', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 10000,
      }, (res) => {
        let body = [];
        res.on('data', c => body.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(body) }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.write(payload);
      req.end();
    });

    let result = {};
    try { result = JSON.parse(raw.body.toString()); } catch {}

    if (raw.status === 200 && result.ok) {
      // Save attribution for the next Stripe checkout so the referrer gets
      // credit at the paid conversion event.
      try {
        const attrFile = path.join(appRoot, '.merlin-attribution');
        fs.writeFileSync(attrFile, JSON.stringify({ type: 'referral', code: trimmed, appliedAt: Date.now() }));
      } catch {}
      // R2-1: immediately refresh the local bonus cache so the UI counter
      // updates without waiting for the 1-hour poll.
      try {
        const check = await httpsGet(`https://merlingotme.com/api/check-referral?id=${machineId}`);
        const data = JSON.parse(check.toString());
        if (Number.isFinite(data.trialExtensionDays) && data.trialExtensionDays >= 0) {
          fs.writeFileSync(path.join(appRoot, '.merlin-referral-bonus'), String(data.trialExtensionDays));
        }
      } catch {}
      return { success: true, bonus: result.bonus || 0 };
    }

    // Friendly error messages for known server responses
    const serverError = result.error || '';
    if (raw.status === 404) return { success: false, error: 'No user found with that referral code' };
    if (raw.status === 400 && serverError.includes('self-refer')) {
      return { success: false, error: "That's your own code — share it with a friend" };
    }
    if (raw.status === 429) return { success: false, error: 'Too many tries — wait a minute and retry' };
    return { success: false, error: serverError || 'Could not register referral' };
  } catch (err) {
    return { success: false, error: 'Network error — check your connection and try again' };
  }
});

ipcMain.handle('apply-update', async () => {
  // Best practice: packaged shell updates should go through the signed
  // installer/DMG, not an in-place network mutation of app.asar/resources.
  // The legacy downloadAndApplyUpdate path is kept for dev/unpackaged builds.
  if (app.isPackaged) return installUpdateFromLatestRelease();
  await downloadAndApplyUpdate();
  return { ok: true };
});
ipcMain.handle('restart-app', () => {
  // If an asar update was staged, run the swap script instead of plain relaunch.
  // asar hot-swap is Windows-only (macOS disabled to preserve code signature).
  if (process.platform === 'win32') {
    const swapScript = path.join(appInstall, 'update-swap.cmd');
    if (fs.existsSync(swapScript)) {
      const { spawn } = require('child_process');
      spawn('cmd.exe', ['/c', swapScript], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      app.exit(0);
      return;
    }
  }
  // Standard relaunch (macOS always, Windows when no swap script)
  app.relaunch();
  app.exit(0);
});

// REGRESSION GUARD (2026-04-20): fetchAndVerifyChecksums is the single
// trust gate for every auto-update and in-app installer flow. It fetches
// checksums.txt AND its detached Ed25519 signature asset
// (`checksums.txt.sig`), verifies the signature against the pinned
// pubkey in update-verifier.js, and only THEN returns the parsed map.
//
// A caller that builds its own checksum map without going through this
// helper bypasses signature enforcement. If you're tempted to inline a
// `httpsGet('checksums.txt')` somewhere else in the update flow, stop
// and use this helper instead — otherwise a GitHub release compromise
// silently ships malware to every paying user.
async function fetchAndVerifyChecksums(assets) {
  const checksumAsset = (assets || []).find(a => a && a.name === 'checksums.txt');
  if (!checksumAsset) {
    throw new Error('checksums.txt missing from release — update aborted for security.');
  }
  const sigAsset = (assets || []).find(a => a && a.name === 'checksums.txt.sig');

  const checksumsText = (await httpsGet(checksumAsset.browser_download_url)).toString();

  let sigText = '';
  if (sigAsset) {
    sigText = (await httpsGet(sigAsset.browser_download_url)).toString();
  }

  const result = verifyChecksumsSignature(checksumsText, sigText);
  if (!result.ok) {
    // Any failure with enforcement ON is a hard-fail. An attacker who
    // swapped checksums.txt cannot produce a valid signature for it
    // without the offline private key; a missing signature when the
    // pubkey is pinned means the release is incomplete or tampered.
    throw new Error(`Update integrity check failed: ${result.reason}. Update aborted for security.`);
  }
  if (!result.enforced) {
    // Bootstrap state — pubkey not yet configured in source. Still
    // better than today (SHA256 continues to enforce), so we log but
    // don't block. Once the production key is baked in, this branch
    // becomes unreachable.
    console.warn('[update-verifier] Signature enforcement not yet active:', result.reason);
  } else {
    console.log('[update-verifier] checksums.txt signature verified against pinned pubkey.');
  }

  const checksumMap = new Map();
  for (const line of checksumsText.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && /^[0-9a-f]{64}$/i.test(parts[0])) {
      checksumMap.set(parts.slice(1).join(' ').replace(/^\*/, ''), parts[0].toLowerCase());
    }
  }
  return { checksumsText, checksumMap };
}

// Full auto-install: download the new installer from GitHub releases, spawn
// it detached, then quit. The installer's customInit kills any leftover
// Merlin processes, installs over the old build, and customInstall launches
// the new version. Net effect: a one-click in-app update for shell changes.
async function installUpdateFromLatestRelease() {
  try {
    const raw = await httpsGet('https://api.github.com/repos/oathgames/Merlin/releases/latest');
    const data = JSON.parse(raw.toString());
    if (!data || !data.assets) throw new Error('No release data');

    let assetName, runner;
    if (process.platform === 'win32') {
      const a = data.assets.find(x => /^Merlin\.Setup\..*\.exe$/i.test(x.name));
      if (!a) throw new Error('No Windows installer in release');
      assetName = a.name;
      runner = (filePath) => {
        const { spawn } = require('child_process');
        // REGRESSION GUARD (2026-04-18 terminal-visibility): an earlier fix
        // today that added retry/logging left a minimized cmd window on
        // screen and — worse — let Merlin.exe inherit stdio from that
        // window, so the user saw a full terminal full of `[workspace-sync]`
        // / `[WS+HTTP] Server listening on port …` / `[setup-probe]` /
        // `[auth]` / `[update]` log lines right after clicking Install.
        // Three compounding causes:
        //   1. `cmd.exe /c start /min "" batPath` — the outer cmd was hidden
        //      via windowsHide, but `start /min` then created a NEW, visible
        //      (minimized) console window for the batch. Minimized ≠ hidden.
        //      The batch's cwd inherits from the spawning Electron process
        //      (the install dir), so the title read "C:\…\Programs\Merlin>".
        //   2. `start "" "${appExe}"` inside that visible console — for GUI
        //      subsystem apps `start` does NOT allocate a new console, so
        //      the child inherits the parent cmd's console and stdio. Every
        //      `console.log` from main.js streamed into the minimized
        //      window, which any click surfaced as a full terminal.
        //   3. `timeout /t 2 /nobreak` requires a console and exits
        //      immediately with an input-redirection error when the cmd has
        //      CREATE_NO_WINDOW — so the retry loop's 2s backoff would have
        //      become a busy spin on disk, defeating the AV/disk-flush grace
        //      window this loop exists for. `ping -n 3 127.0.0.1 >nul`
        //      works in any console or no-console context.
        // Fix (all three must hold, see update-runner.test.js):
        //   A. Spawn the batch directly via `cmd.exe /c batPath` — never
        //      wrap it in `start /min` or any `start` invocation that creates
        //      a new window. `windowsHide: true` + `stdio: 'ignore'` +
        //      `detached: true` keeps the batch's cmd fully hidden.
        //   B. Redirect Merlin's stdio to nul on the launch line
        //      (`start "" "${appExe}" >nul 2>&1`) so even if a future edit
        //      reintroduces a visible cmd, the child inherits nul handles.
        //   C. Use `ping -n N 127.0.0.1 >nul` for every sleep — never
        //      `timeout`. Silent in no-console context.
        // Retry/logging semantics from the earlier guard still hold:
        //   - exit /b at the end so the cmd window always closes.
        //   - All output redirected to %TEMP%\merlin-update.log.
        //   - Relaunch retries up to 5× with ~2s backoff on appExe presence.
        const installDir = path.dirname(app.getPath('exe'));
        const appExe = path.join(installDir, 'Merlin.exe');
        const logPath = path.join(os.tmpdir(), 'merlin-update.log');
        const splashPs1 = path.join(os.tmpdir(), 'merlin-update-splash.ps1');
        const splashPid = path.join(os.tmpdir(), 'merlin-update-splash.pid');
        // Branded "Updating Merlin" splash shown while the silent NSIS
        // installer runs. Without it the app quits and ~60s of dead air
        // reads as a hang (2026-09-11 user report). The splash is a WPF
        // window driven by PowerShell — no extra binary to ship. It writes
        // its own PID to splashPid so the batch can kill it deterministically
        // when the installer exits. If PowerShell/WPF fails (policy, .NET
        // missing), the install still proceeds — the splash is cosmetic.
        // Icon: prefer resources/update-splash.png (shipped by the NEW
        // installer, so only available from the update AFTER this one);
        // fall back to the icon embedded in the running Merlin.exe.
        const splashPng = path.join(installDir, 'resources', 'update-splash.png');
        fs.writeFileSync(splashPs1, [
          '$ErrorActionPreference = "Stop"',
          `[System.IO.File]::WriteAllText('${splashPid}', "$PID")`,
          'Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Drawing',
          `$appExe = '${appExe.replace(/'/g, "''")}'`,
          `$splashPng = '${splashPng.replace(/'/g, "''")}'`,
          '$imgSource = $null',
          'if (Test-Path $splashPng) {',
          '  $imgSource = New-Object System.Windows.Media.Imaging.BitmapImage (New-Object Uri $splashPng)',
          '} else {',
          '  $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($appExe)',
          '  $bmp = $ico.ToBitmap()',
          '  $h = $bmp.GetHbitmap()',
          '  $imgSource = [System.Windows.Interop.Imaging]::CreateBitmapSourceFromHBitmap($h, [IntPtr]::Zero, [System.Windows.Int32Rect]::Empty, [System.Windows.Media.Imaging.BitmapSizeOptions]::FromEmptyOptions())',
          '}',
          '[xml]$xaml = @"',
          '<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"',
          '  Width="360" Height="200" WindowStyle="None" AllowsTransparency="True"',
          '  Background="Transparent" Topmost="True" ShowInTaskbar="False"',
          '  WindowStartupLocation="CenterScreen" ResizeMode="NoResize">',
          '  <Border CornerRadius="14" Background="#FF0F0B1D" BorderBrush="#FF6D28D9" BorderThickness="1" Padding="24">',
          '    <StackPanel VerticalAlignment="Center">',
          '      <Image Name="logo" Width="56" Height="56" HorizontalAlignment="Center"/>',
          '      <TextBlock Text="Updating Merlin" Foreground="#FFF5F3FF" FontSize="18" FontWeight="SemiBold" HorizontalAlignment="Center" Margin="0,14,0,4"/>',
          '      <TextBlock Text="Installing the latest version — this takes about a minute." Foreground="#FFA78BFA" FontSize="12" HorizontalAlignment="Center" TextWrapping="Wrap" TextAlignment="Center"/>',
          '      <ProgressBar Height="6" Margin="0,18,0,0" IsIndeterminate="True" Foreground="#FFA78BFA" Background="#FF2A2140" BorderThickness="0"/>',
          '    </StackPanel>',
          '  </Border>',
          '</Window>',
          '"@',
          '$win = [System.Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $xaml))',
          'if ($imgSource) { $win.FindName("logo").Source = $imgSource; $win.Icon = $imgSource }',
          '$win.ShowDialog() | Out-Null',
        ].join('\r\n'));
        const script = [
          '@echo off',
          // REGRESSION GUARD (2026-09-11 installer-vs-running-app race):
          // This batch is spawned BEFORE the app quits (the runner returns,
          // then app.quit() fires ~1.5s later, and quit is async — WSS server,
          // MCP sidecar and SDK children take seconds to die). The old script
          // ran the NSIS installer immediately, so it tried to overwrite
          // Merlin.exe while every process still held it open. NSIS /S
          // stalls on locked files with no exit code and no relaunch —
          // observed 4 dead installs in one day on a live machine, each
          // leaving the app closed and the user stranded on the old build.
          // Fix: poll tasklist until zero Merlin.exe remain (grace window
          // for the async quit), then force-kill whatever is left, then
          // install. Never remove the wait — the race is guaranteed, not
          // occasional.
          'set WAIT_TRIES=0',
          ':wait_exit',
          `for /f %%a in ('tasklist /fi "imagename eq Merlin.exe" /nh 2^>nul ^| find /c "Merlin.exe"') do set MERLIN_PROCS=%%a`,
          'if "%MERLIN_PROCS%"=="0" goto procs_gone',
          'set /a WAIT_TRIES+=1',
          // ~30s grace for the async quit, then force-kill. Every remaining
          // process is the OLD build by definition — this batch only exists
          // during an update.
          'if %WAIT_TRIES% geq 15 goto force_kill',
          'ping -n 3 127.0.0.1 >nul 2>&1',
          'goto wait_exit',
          ':force_kill',
          `echo [%DATE% %TIME%] Merlin still running after wait — force-killing >> "${logPath}"`,
          'taskkill /F /IM Merlin.exe >nul 2>&1',
          'ping -n 3 127.0.0.1 >nul 2>&1',
          ':procs_gone',
          `echo [%DATE% %TIME%] all Merlin processes exited — starting installer "${filePath}" >> "${logPath}"`,
          // Launch the splash detached; it records its own PID. Failure is
          // non-fatal — the installer runs regardless.
          `start "" /min powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${splashPs1}" >> "${logPath}" 2>&1`,
          `"${filePath}" /S >> "${logPath}" 2>&1`,
          `echo [%DATE% %TIME%] installer exit code=%ERRORLEVEL% >> "${logPath}"`,
          // Kill the splash now that the install is done.
          `if exist "${splashPid}" (set /p SPLASH_PID=<"${splashPid}") else (set SPLASH_PID=)`,
          'if defined SPLASH_PID taskkill /PID %SPLASH_PID% /F >nul 2>&1',
          `del /q "${splashPid}" "${splashPs1}" >nul 2>&1`,
          'set RELAUNCH_TRIES=0',
          ':retry_launch',
          `if exist "${appExe}" goto launch_now`,
          'set /a RELAUNCH_TRIES+=1',
          'if %RELAUNCH_TRIES% geq 5 goto launch_failed',
          'ping -n 3 127.0.0.1 >nul 2>&1',
          'goto retry_launch',
          ':launch_now',
          `echo [%DATE% %TIME%] launching "${appExe}" (tries=%RELAUNCH_TRIES%) >> "${logPath}"`,
          `start "" "${appExe}" >nul 2>&1`,
          'goto cleanup',
          ':launch_failed',
          `echo [%DATE% %TIME%] ERROR: appExe not found after 5 retries: "${appExe}" >> "${logPath}"`,
          ':cleanup',
          'exit /b 0',
        ].join('\r\n') + '\r\n';
        const batPath = path.join(os.tmpdir(), 'merlin-update.bat');
        fs.writeFileSync(batPath, script);
        const child = spawn('cmd.exe', ['/c', batPath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      };
    } else if (process.platform === 'darwin') {
      // Arch-aware asset pick (§2.8): arm64 Macs must not get x64 DMGs.
      assetName = pickMacInstallerAssetName(data.assets);
      if (!assetName) throw new Error(`No Mac installer in release for ${process.arch}`);
      runner = (filePath) => {
        // §2.5: hdiutil attach + ditto (in-place replace) — no user drag required.
        // Prior version: `spawn('open', [dmg])` displayed Finder window, relied on
        // user to drag icon to Applications. Non-technical users left the window
        // open and never completed the update, running stale versions for weeks.
        //
        // New flow:
        //   1. hdiutil attach -nobrowse -readonly -mountpoint <tmp> <dmg>
        //   2. ditto <mount>/Merlin.app /Applications/Merlin.app  (or wherever the
        //      current bundle lives — we resolve it from app.getPath('exe')).
        //   3. hdiutil detach -force <mount>
        //   4. spawn `open -n /Applications/Merlin.app` to relaunch, then exit.
        //
        // Errors fall back to the legacy `open <dmg>` behaviour so users can
        // complete the drag manually rather than get stuck.
        const { spawnSync, spawn } = require('child_process');
        if (win && !win.isDestroyed()) {
          win.webContents.send('update-progress', 'Installing update in place...');
        }
        // Mount point under tmpdir — unique per run to avoid collisions.
        const mountDir = path.join(os.tmpdir(), `merlin-dmg-${Date.now()}`);
        let mountedAt = null;
        let targetAppPath = null;
        try {
          fs.mkdirSync(mountDir, { recursive: true });
          // Attach DMG. stdout contains mount point on last line; we also passed
          // -mountpoint explicitly so we already know it.
          const attach = spawnSync('hdiutil', [
            'attach', filePath,
            '-nobrowse', '-readonly',
            '-mountpoint', mountDir,
            '-noautoopen',
          ], { encoding: 'utf8', timeout: 60000 });
          if (attach.status !== 0) {
            throw new Error(`hdiutil attach failed (${attach.status}): ${attach.stderr || attach.stdout || ''}`);
          }
          mountedAt = mountDir;
          // Locate Merlin.app inside the mount. DMGs typically have exactly one
          // .app at the root, but guard against multiple by picking the one
          // whose name matches the current app.
          const mountEntries = fs.readdirSync(mountDir, { withFileTypes: true });
          const appDir = mountEntries.find((d) => d.isDirectory() && /\.app$/i.test(d.name) && /merlin/i.test(d.name));
          if (!appDir) throw new Error('Merlin.app not found inside DMG');
          const srcAppPath = path.join(mountDir, appDir.name);
          // Resolve the CURRENT app bundle to overwrite. app.getPath('exe') is
          //   /Applications/Merlin.app/Contents/MacOS/Merlin
          // so we walk up three levels.
          targetAppPath = path.resolve(path.dirname(app.getPath('exe')), '..', '..');
          if (!targetAppPath.endsWith('.app')) {
            throw new Error(`Could not resolve current .app bundle from ${app.getPath('exe')}`);
          }
          // `ditto` preserves xattrs, resource forks, and codesigning metadata.
          // `cp -R` loses some of this on older macOS versions. --rsrc is default.
          const ditto = spawnSync('ditto', [srcAppPath, targetAppPath], {
            encoding: 'utf8',
            timeout: 120000,
          });
          if (ditto.status !== 0) {
            throw new Error(`ditto failed (${ditto.status}): ${ditto.stderr || ''}`);
          }
          // Detach before relaunch (force in case Finder is holding a handle).
          try { spawnSync('hdiutil', ['detach', '-force', mountedAt], { timeout: 30000 }); } catch {}
          mountedAt = null;
          // Clear any quarantine attribute on the freshly copied bundle.
          try { spawnSync('xattr', ['-dr', 'com.apple.quarantine', targetAppPath], { timeout: 15000 }); } catch {}
          // Relaunch the updated bundle detached from this process.
          spawn('open', ['-n', targetAppPath], { detached: true, stdio: 'ignore' }).unref();
          return; // installation succeeded — outer handler will quit the app
        } catch (err) {
          console.error('[update][mac]', err && err.message);
          // Telemetry — log the full failure reason so future debugging
          // doesn't have to re-derive it from console output.
          try {
            appendErrorLog(`${new Date().toISOString()} [update][mac] in-place ditto failed: ${err && err.message}\n`);
          } catch {}
          // Cleanup mount if we got that far.
          if (mountedAt) {
            try { spawnSync('hdiutil', ['detach', '-force', mountedAt], { timeout: 30000 }); } catch {}
          }
          // REGRESSION GUARD (2026-05-10, mac-app-bundle-cleanup):
          // Before falling back to the manual-drag flow, pre-clean any
          // existing /Applications/Merlin*.app duplicates so Finder
          // doesn't hit the "Keep Both" dialog when the user drags. The
          // running app is preserved (cleanupOrphanMacAppBundles refuses
          // to delete it). After the user drags the new bundle, Finder
          // sees an empty slot at /Applications/Merlin.app and just
          // copies in cleanly — no duplicate creation.
          //
          // This pre-clean is the difference between "user gets one
          // unified Merlin.app on disk" and "user accumulates Merlin 2,
          // 3, 4, … .app on every fallback fire." Without it, the
          // fallback path is itself the bug source.
          try {
            const preCleanup = binaryPaths.cleanupOrphanMacAppBundles({
              runningExePath: app.getPath('exe'),
              log: (msg) => {
                console.log(msg);
                try { appendErrorLog(`${new Date().toISOString()} ${msg}\n`); } catch {}
              },
            });
            if (preCleanup && preCleanup.deleted && preCleanup.deleted.length > 0) {
              console.log('[update][mac] pre-cleaned', preCleanup.deleted.length, 'orphan .app bundle(s) before manual-drag fallback');
            }
          } catch (cleanErr) {
            console.warn('[update][mac] pre-clean failed (non-fatal):', cleanErr && cleanErr.message);
          }
          if (win && !win.isDestroyed()) {
            win.webContents.send('update-progress', 'Automatic install failed — opening the installer. Drag Merlin to Applications to finish.');
          }
          // Fallback to the old behaviour so the user isn't stranded.
          spawn('open', [filePath], { detached: true, stdio: 'ignore' }).unref();
        }
      };
    } else {
      throw new Error('Auto-install not supported on this platform');
    }

    const asset = data.assets.find(x => x.name === assetName);
    // Signature-verified checksums. Throws on any integrity failure.
    const { checksumMap } = await fetchAndVerifyChecksums(data.assets);
    const expectedInstallerHash = checksumMap.get(assetName);
    if (!expectedInstallerHash) {
      throw new Error(`Installer ${assetName} is not listed in checksums.txt`);
    }

    if (win && !win.isDestroyed()) win.webContents.send('update-progress', 'Downloading installer...');
    // PERF/OOM (2026-07-04): stream the ~300-400MB installer straight to the
    // temp file with an incremental sha256 (see httpsDownloadToFile) instead
    // of buffering it whole, hashing it synchronously, and writeFileSync-ing
    // it on the main process. Same tmp path, same size floor, same checksum
    // verification and error messages as the buffered version.
    const tmpFile = path.join(os.tmpdir(), assetName);
    const downloaded = await httpsDownloadToFile(asset.browser_download_url, tmpFile);
    if (downloaded.bytes < 1024 * 1024) {
      try { fs.unlinkSync(tmpFile); } catch {}
      throw new Error('Installer download too small');
    }
    const actualInstallerHash = downloaded.sha256;
    if (actualInstallerHash !== expectedInstallerHash) {
      try { fs.unlinkSync(tmpFile); } catch {}
      throw new Error(`Installer checksum mismatch: expected ${expectedInstallerHash.slice(0, 12)}..., got ${actualInstallerHash.slice(0, 12)}...`);
    }
    if (process.platform !== 'win32') fs.chmodSync(tmpFile, 0o755);

    if (win && !win.isDestroyed()) win.webContents.send('update-progress', 'Installing update — a Merlin window will appear while it finishes (~1 min)…');
    setTimeout(() => {
      try { runner(tmpFile); } catch (e) { console.error('[install-update] runner failed', e); }
      // Give the batch script a moment to start before we exit
      setTimeout(() => { forceQuit = true; app.quit(); }, 1500);
    }, 500);

    return { ok: true };
  } catch (err) {
    console.error('[install-update]', err);
    if (win && !win.isDestroyed()) win.webContents.send('update-error', err.message || 'Install failed');
    return { ok: false, error: err.message };
  }
}

ipcMain.handle('install-update', async () => installUpdateFromLatestRelease());
// Manual "check for updates" trigger from the UI. Returns the result so the
// caller can show a toast like "You're on the latest version" when no update
// exists, instead of the auto-check's silent no-op behavior.
ipcMain.handle('check-for-updates', async () => {
  try {
    const currentVersion = getCurrentVersion();
    const raw = await httpsGet('https://api.github.com/repos/oathgames/Merlin/releases/latest');
    const data = JSON.parse(raw.toString());
    if (!data || !data.tag_name) return { ok: false, error: 'Could not reach GitHub' };
    const latestVersion = data.tag_name.replace(/^v/, '');
    const hasNewer = isNewerVersion(latestVersion, currentVersion);
    const hasInstaller = releaseHasInstallerForPlatform(data.assets);
    const hasUpdate = hasNewer && hasInstaller;
    if (hasUpdate && win && !win.isDestroyed()) {
      win.webContents.send('update-available', { current: currentVersion, latest: latestVersion });
    }
    return { ok: true, current: currentVersion, latest: latestVersion, hasUpdate };
  } catch (err) {
    return { ok: false, error: err.message || 'Update check failed' };
  }
});

// ── Auto-Update ─────────────────────────────────────────────

// REGRESSION GUARD (2026-04-16): httpsGet MUST validate byte count against
// Content-Length and reject on the response stream's `error` event. The
// prior version resolved with whatever data had arrived when `end` fired,
// with no length check. A TCP connection closed early by a proxy, flaky
// wifi, or TLS renegotiation drop produced a truncated buffer that the
// downstream sha256 check correctly rejected as "checksum mismatch" —
// which the UI surfaced as "The update file looks corrupted" to users
// whose networks were only mildly unreliable. The truncation was
// invisible to monitoring (no HTTP error, no exception) so it looked
// like a release integrity issue. DO NOT drop the length check or the
// response-stream error handler.
function httpsGet(url, _depth = 0) {
  if (_depth > 10) return Promise.reject(new Error('Too many redirects'));
  const https = require('https');
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Merlin-Desktop' }, timeout: 15000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); // drain the redirect body so the socket can be reused
        return httpsGet(res.headers.location, _depth + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const expectedLen = Number.parseInt(res.headers['content-length'], 10);
      const hasExpectedLen = Number.isFinite(expectedLen) && expectedLen > 0;
      let received = 0;
      const body = [];
      res.on('data', (c) => { body.push(c); received += c.length; });
      res.on('error', (e) => reject(new Error(`Download stream error: ${e.message}`)));
      res.on('end', () => {
        // Node treats `end` as "the server closed the connection." For a
        // chunked response that means the server said it was done, but
        // for a Content-Length response a short byte count means the
        // connection closed early — surface that as a hard error so the
        // downstream checksum check doesn't see a truncated buffer.
        if (hasExpectedLen && received !== expectedLen) {
          return reject(new Error(`Incomplete download: expected ${expectedLen} bytes, received ${received}`));
        }
        resolve(Buffer.concat(body, received));
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

// Streaming sibling of httpsGet for large artifacts (the ~300-400MB
// installer). Buffering the whole download via httpsGet meant a chunk array
// plus Buffer.concat (about 2x peak RAM), a synchronous full-buffer sha256,
// and a synchronous writeFileSync on the main process: a multi-second UI
// freeze and an OOM risk on low-RAM machines. This helper pipes the response
// into a fs.createWriteStream at destPath while feeding the same chunks to
// an incremental sha256, so peak memory stays at one chunk.
//
// It mirrors httpsGet's redirect + status handling exactly, and carries the
// SAME two invariants as httpsGet's REGRESSION GUARD (2026-04-16): byte
// count is validated against Content-Length, and the response stream's
// `error` event rejects. A truncated download must fail loudly here, not
// surface downstream as a bogus "checksum mismatch". Any failure deletes
// the partial file so a corrupt installer never lingers at a predictable
// temp path. Resolves { bytes, sha256 } for the caller to verify.
function httpsDownloadToFile(url, destPath, _depth = 0) {
  if (_depth > 10) return Promise.reject(new Error('Too many redirects'));
  const https = require('https');
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Merlin-Desktop' }, timeout: 15000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); // drain the redirect body so the socket can be reused
        return httpsDownloadToFile(res.headers.location, destPath, _depth + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const expectedLen = Number.parseInt(res.headers['content-length'], 10);
      const hasExpectedLen = Number.isFinite(expectedLen) && expectedLen > 0;
      const hash = require('crypto').createHash('sha256');
      let received = 0;
      let settled = false;
      const out = fs.createWriteStream(destPath);
      const fail = (e) => {
        if (settled) return;
        settled = true;
        try { out.destroy(); } catch {}
        try { fs.unlinkSync(destPath); } catch {}
        reject(e);
      };
      res.on('data', (c) => { hash.update(c); received += c.length; });
      res.on('error', (e) => fail(new Error(`Download stream error: ${e.message}`)));
      out.on('error', (e) => fail(new Error(`Download write error: ${e.message}`)));
      out.on('finish', () => {
        if (settled) return;
        if (hasExpectedLen && received !== expectedLen) {
          return fail(new Error(`Incomplete download: expected ${expectedLen} bytes, received ${received}`));
        }
        settled = true;
        resolve({ bytes: received, sha256: hash.digest('hex').toLowerCase() });
      });
      res.pipe(out);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

function readVersionManifest() {
  const installedVersion = (() => {
    try { return app.isPackaged ? app.getVersion() : null; } catch { return null; }
  })();

  const candidatePaths = [];
  if (app.isPackaged) candidatePaths.push(path.join(appInstall, 'version.json'));
  candidatePaths.push(path.join(appRoot, 'version.json'));
  candidatePaths.push(path.join(__dirname, '..', 'version.json'));

  let fallback = null;
  for (const candidate of candidatePaths) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (!fallback) fallback = parsed;
      if (!installedVersion || parsed.version === installedVersion) return parsed;
    } catch {}
  }

  if (installedVersion) {
    return { version: installedVersion, whatsNew: fallback?.whatsNew || [] };
  }
  return fallback;
}

function normalizeManifestEntry(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function syncWorkspaceFromInstalledResources() {
  if (!app.isPackaged) return { ok: true, skipped: true, reason: 'dev-build' };

  let installedManifest = null;
  try {
    installedManifest = JSON.parse(fs.readFileSync(path.join(appInstall, 'version.json'), 'utf8'));
  } catch {
    return { ok: false, skipped: true, reason: 'missing-installed-manifest' };
  }

  const installedVersion = String(installedManifest.version || app.getVersion() || '').trim();
  let workspaceVersion = '';
  try {
    workspaceVersion = String(JSON.parse(fs.readFileSync(path.join(appRoot, 'version.json'), 'utf8')).version || '').trim();
  } catch {}

  if (installedVersion && workspaceVersion === installedVersion) {
    return { ok: true, skipped: true, reason: 'already-synced', version: installedVersion };
  }

  const updatables = Array.isArray(installedManifest.updatable) ? installedManifest.updatable : [];
  const versionEntry = updatables.find(entry => normalizeManifestEntry(entry) === 'version.json');
  const primaryEntries = updatables.filter(entry => normalizeManifestEntry(entry) !== 'version.json');

  const copyEntry = (relPath) => {
    const src = path.join(appInstall, relPath);
    const dest = path.join(appRoot, relPath);
    if (!fs.existsSync(src)) {
      console.warn('[workspace-sync] installed entry missing:', relPath);
      return false;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true, force: true });
    return true;
  };

  let copied = 0;
  for (const relPath of primaryEntries) {
    if (copyEntry(relPath)) copied += 1;
  }
  if (versionEntry && copyEntry(versionEntry)) copied += 1;

  console.log(`[workspace-sync] synced ${copied} entry(s) from installed ${installedVersion || 'unknown'} to workspace`);
  return { ok: true, copied, version: installedVersion };
}

function getCurrentVersion() {
  // Packaged apps should report the version of the RUNNING shell, not the
  // workspace mirror. The workspace copy can move ahead during a staged update
  // before app.asar or the installer has actually been applied, which creates a
  // misleading "new version label, old UI" state.
  try {
    if (app.isPackaged) {
      const installed = app.getVersion();
      if (installed) return installed;
    }
  } catch {}

  const manifest = readVersionManifest();
  if (manifest?.version) return manifest.version;

  // Fallback: asar package.json (first install before any update)
  if (app.isPackaged) {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version; } catch {}
  }
  try { return JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).version; } catch {}
  return '0.0.0';
}

// Semver comparison: returns true if a > b (e.g. "0.4.0" > "0.3.8")
function isNewerVersion(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

// Download the Merlin engine binary from the latest GitHub release.
// FALLBACK ONLY — the binary is normally bundled in the installer at the
// install location. This runs only when the install copy is missing AND
// the workspace copy is missing. Writes to the workspace because the
// install location may be read-only (Mac) or AV-watched.
// Minimum binary version this Electron release requires. If the user's
// installed engine is below this, refresh-perf produces dashboard files in
// the WRONG directory (.claude/tools/results/ instead of results/{brand}/)
// because the cwd-aware outputDir fix shipped in 1.0.7. Without an enforced
// floor, a user on 1.0.6 who installs the new Electron would click "run a
// check now" and see no improvement — making the fix look broken.
//
// This constant lives in code rather than version.json because the Electron
// app and the engine binary are separate artifacts that can be on different
// versions briefly during rollout, and we want the app to know its own hard
// dependency without reading a file that's updatable.
const MIN_BINARY_VERSION = '1.0.7';

// Compare two dotted-number version strings (e.g. "1.0.7" vs "1.0.6").
// Returns -1, 0, or 1. Non-numeric or missing fields compare as 0.
function compareVersions(a, b) {
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

// Shell out to the binary's `--version` flag and parse the version string.
// The binary prints "Merlin Pipeline vX.Y.Z" to stdout. Returns null on any
// failure (binary missing, bad exit, unparseable output).
//
// NOTE: we use the `--version` FLAG, not `--cmd '{"action":"version"}'`,
// because the flag short-circuits before loadConfig runs. The cmd path
// requires a valid config file on disk, which we can't assume during the
// version check — especially during forced-update recovery after a failed
// install where config may be missing or corrupted.
async function getBinaryVersion() {
  return getBinaryVersionAt(getBinaryPath());
}

// §2.1 — Probe a specific binary path for its reported version. Used by
// ensureBinaryMinVersion to prefer the bundled install-local copy over a
// stale workspace copy before deciding to download.
async function getBinaryVersionAt(binaryPath) {
  if (!binaryPath) return null;
  try { fs.accessSync(binaryPath); } catch { return null; }
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    const child = execFile(binaryPath, ['--version'], { timeout: 10000 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const m = String(stdout).match(/Merlin Pipeline v(\d+\.\d+\.\d+)/);
      resolve(m ? m[1] : null);
    });
    // Resource hygiene: track the probe so the before-quit sweep can kill it.
    activeChildProcesses.add(child);
    child.on('exit', () => activeChildProcesses.delete(child));
  });
}

// Tracks whether the binary is below MIN_BINARY_VERSION after the startup
// check. Consulted by refresh-perf and the perf-bar empty-state button so
// the user sees a clear "engine updating" message instead of a confusing
// failure when the fix can't apply yet.
let _binaryTooOld = false;
function isBinaryTooOld() { return _binaryTooOld; }

// Promise that resolves once the startup binary ensure+version check has
// completed. refresh-perf and MCP runBinary await this to prevent a request
// that slips into the startup window (before the check runs) from executing
// against a stale binary that writes dashboards to the wrong directory.
//
// kickoffStartupChecks schedules the work behind a setTimeout so window
// creation isn't blocked, but returns the promise immediately so callers
// can await it instead of racing it.
//
// Safety: the whole body is wrapped so the promise is GUARANTEED to resolve.
// If it didn't, every subsequent refresh-perf call would hang forever
// (deadlock). A failed startup check must still resolve the promise — with
// _binaryTooOld=true — so downstream callers see the refusal message
// instead of silent infinite-await.
let _startupChecksPromise = null;
function kickoffStartupChecks(onProgress) {
  if (_startupChecksPromise) return _startupChecksPromise;
  _startupChecksPromise = new Promise((resolve) => {
    const finish = (result) => {
      try { resolve(result); } catch {}
    };
    // Hard safety net: if for any reason the async body never resolves
    // within 5 minutes, force-resolve so we don't deadlock downstream
    // callers. 5 minutes is generous — ensureBinary is 30-60s worst case,
    // the version check is <1s.
    const deadlineTimer = setTimeout(() => {
      _binaryTooOld = true;
      finish({ ok: false, error: 'startup check deadline exceeded' });
    }, 5 * 60 * 1000);

    setTimeout(async () => {
      try {
        try {
          await ensureBinary({ onProgress });
        } catch (err) {
          console.error('[ensureBinary]', err.message);
          if (win && !win.isDestroyed()) {
            win.webContents.send('engine-status', `Engine download failed: ${err.message}`);
          }
          // Swallow — the version check below still runs and sets _binaryTooOld
          // if we can't read a version, which is the correct refusal state.
        }
        let result;
        try {
          result = await ensureBinaryMinVersion(onProgress);
          if (!result.ok && win && !win.isDestroyed()) {
            win.webContents.send('engine-status', `Engine is out of date (need ≥${MIN_BINARY_VERSION}). Performance tracking is disabled until update completes.`);
          }
        } catch (err) {
          console.error('[ensureBinaryMinVersion]', err.message);
          _binaryTooOld = true;
          result = { ok: false, error: err.message };
        }
        clearTimeout(deadlineTimer);
        finish(result);
      } catch (err) {
        // Last-resort catch — nothing above should throw since each step
        // has its own try/catch, but belt-and-braces to prevent deadlock.
        console.error('[startup-checks] unexpected error:', err && err.message);
        _binaryTooOld = true;
        clearTimeout(deadlineTimer);
        finish({ ok: false, error: err && err.message });
      }
    }, 1500);
  });
  return _startupChecksPromise;
}

// Verify the installed binary is new enough. If not, force-download from
// GitHub releases (ensureBinary with force:true). Sets _binaryTooOld if the
// update fails so downstream code can react.
async function ensureBinaryMinVersion(onProgress = null) {
  const current = await getBinaryVersion();
  if (current && compareVersions(current, MIN_BINARY_VERSION) >= 0) {
    _binaryTooOld = false;
    return { ok: true, version: current };
  }

  // §2.1 — Prefer the bundled install-local binary before falling back to a
  // network download. Historical Mac pain: installer shipped a fresh Merlin
  // binary under .app/Contents/Resources/.claude/tools/, but because the
  // previous run had left a stale copy at <ContentDir>/.claude/tools/,
  // `getBinaryPath()` would prefer the workspace copy (incorrect lookup
  // order in older builds), return an outdated version, and trigger a full
  // engine download every launch — ~40s of progress bar for no reason.
  //
  // `getBinaryPath()` has since been fixed to prefer install-local. This
  // block is a belt-and-braces second check: explicitly ask for the
  // install-local version by path. If it satisfies MIN, return OK without
  // touching the network or workspace. A mismatch here means the bundled
  // binary genuinely is too old and a download is warranted.
  try {
    const binaryName = process.platform === 'win32' ? 'Merlin.exe' : 'Merlin';
    const installLocalPath = path.join(appInstall, '.claude', 'tools', binaryName);
    if (fs.existsSync(installLocalPath)) {
      const installLocalVersion = await getBinaryVersionAt(installLocalPath);
      if (installLocalVersion && compareVersions(installLocalVersion, MIN_BINARY_VERSION) >= 0) {
        _binaryTooOld = false;
        console.log(`[engine] using bundled install-local binary v${installLocalVersion} (workspace copy was stale)`);
        return { ok: true, version: installLocalVersion, source: 'install-local' };
      }
    }
  } catch (e) {
    console.warn('[engine] install-local probe failed:', e.message);
  }

  console.log(`[engine] current=${current || 'unknown'} requires=>=${MIN_BINARY_VERSION} — updating`);
  if (onProgress) onProgress(`Updating engine to v${MIN_BINARY_VERSION}...`);
  try {
    await ensureBinary({ force: true, onProgress });
  } catch (err) {
    console.error('[engine] forced update failed:', err.message);
    _binaryTooOld = true;
    appendErrorLog(`${new Date().toISOString()} [binary-version] current=${current || 'unknown'} required=${MIN_BINARY_VERSION} update failed: ${err.message}\n`);
    return { ok: false, version: current, error: err.message };
  }

  // Re-check after download
  const updated = await getBinaryVersion();
  if (updated && compareVersions(updated, MIN_BINARY_VERSION) >= 0) {
    _binaryTooOld = false;
    return { ok: true, version: updated };
  }
  _binaryTooOld = true;
  appendErrorLog(`${new Date().toISOString()} [binary-version] after forced update: current=${updated || 'unknown'} still below ${MIN_BINARY_VERSION}\n`);
  return { ok: false, version: updated };
}

async function ensureBinary(opts = {}) {
  const { force = false, onProgress = null } = opts;

  // Fast path: install or workspace already has the binary
  if (!force) {
    try { fs.accessSync(getBinaryPath(), fs.constants.F_OK); return true; } catch {}
  }

  // REGRESSION GUARD (2026-05-09, binary-update-rsi):
  // ensureBinary now writes to the CANONICAL user-writable location
  // (~/Library/Application Support/Merlin/bin on Mac,
  //  %LOCALAPPDATA%\Merlin\bin on Windows,
  //  $XDG_DATA_HOME/Merlin/bin on Linux).
  //
  // Pre-fix wrote to workspace (<appRoot>/.claude/tools/) with the
  // comment "install location may not be writable" — true on Mac, but
  // the spawn path (getBinaryPath) preferred install-local, so the
  // workspace copy was never actually read. The new canonical layer
  // is what BOTH /update writes to AND getBinaryPath reads from,
  // closing the desync.
  const binaryPath = binaryPaths.getCanonicalBinaryPath();

  // Make sure the canonical tools directory exists
  try { fs.mkdirSync(path.dirname(binaryPath), { recursive: true }); } catch {}

  if (onProgress) onProgress('Fetching engine...');
  const raw = await httpsGet('https://api.github.com/repos/oathgames/Merlin/releases/latest');
  const data = JSON.parse(raw.toString());
  if (!data || !data.assets) throw new Error('No release data available');

  const assetName = process.platform === 'win32' ? 'Merlin-windows-amd64.exe'
    : (process.platform === 'darwin' && process.arch === 'arm64') ? 'Merlin-darwin-arm64'
    : process.platform === 'darwin' ? 'Merlin-darwin-amd64'
    : 'Merlin-linux-amd64';

  const asset = (data.assets || []).find(a => a.name === assetName);
  if (!asset) throw new Error(`Engine binary ${assetName} not found in latest release`);

  if (onProgress) onProgress('Downloading engine...');
  const binary = await httpsGet(asset.browser_download_url);

  if (binary.length < 1024 * 1024) {
    throw new Error('Downloaded engine too small — possible corrupted download');
  }

  // REGRESSION GUARD (2026-09-04, engine-update-fail-open): verification is
  // MANDATORY, not "if published". This block used to be wrapped in
  // `if (checksumAsset)` with an inner `if (expectedHash)`, so a release with
  // no checksums.txt — or a manifest missing this platform's line — installed
  // unverified bytes over the engine that holds every user's ad-account
  // credentials. Hard-Won Security Rule 15 requires the bootstrapper to
  // SHA-verify every asset against a pinned manifest; this path writes the
  // same executable and now holds the same line. resolveExpectedHash throws
  // (with "integrity" in the message, so renderer.js humanizeUpdateError
  // routes it to the corrupted-download branch) rather than proceeding.
  // See app/engine-install.js for the full rationale.
  const checksumAsset = (data.assets || []).find(a => a.name === 'checksums.txt');
  const expectedHash = await engineInstall.resolveExpectedHash({
    checksumAsset,
    assetName,
    httpsGet,
  });
  const preWriteHash = require('crypto').createHash('sha256').update(binary).digest('hex').toLowerCase();
  if (preWriteHash !== expectedHash) {
    throw new Error(`Engine checksum mismatch: expected ${expectedHash.slice(0, 12)}..., got ${preWriteHash.slice(0, 12)}...`);
  }

  // REGRESSION GUARD (2026-09-04, non-atomic-swap): this was
  // `unlinkSync(binaryPath)` followed by `renameSync(tmp, binaryPath)`. A
  // rename failure between the two left the user with NO engine and no
  // recovery short of reinstalling. atomicReplaceBinary stages a `.new`,
  // re-hashes it on disk, moves the incumbent to `.bak`, renames into place,
  // and restores the `.bak` on any failure.
  engineInstall.atomicReplaceBinary({
    fs,
    crypto: require('crypto'),
    targetPath: binaryPath,
    buffer: binary,
    expectedHash,
  });

  if (process.platform !== 'win32') {
    fs.chmodSync(binaryPath, 0o755);
    const { execSync } = require('child_process');
    try { execSync(`xattr -d com.apple.quarantine "${binaryPath}" 2>/dev/null`); } catch {}
    try {
      execSync(`codesign --force --sign - "${binaryPath}"`);
    } catch (signErr) {
      console.error('[ensureBinary] macOS ad-hoc codesign failed:', signErr.message);
      if (onProgress) onProgress('Engine downloaded — codesign failed. You may need to allow it in System Settings > Privacy.');
    }
  }

  console.log(`[ensureBinary] Downloaded ${assetName} (${(binary.length / 1024 / 1024).toFixed(1)} MB) to ${binaryPath}`);
  if (onProgress) onProgress('Engine ready');
  return true;
}

// Returns true if the release contains an installer asset for THIS platform
// AND architecture. Used to skip update toasts for releases that didn't ship
// a Mac DMG for the user's arch (arm64 user on an Intel-only release, or
// vice versa) — a mismatch would download an installer that refuses to open.
//
// Mac asset naming (per release.yml): Merlin-mac-arm64.dmg, Merlin-mac-x64.dmg,
// plus the legacy universal Merlin-mac.dmg (pre-arch-split releases). If a
// universal DMG is present we treat it as a match for either arch.
// REGRESSION GUARD (2026-07-03, mac-compat): the Mac installer matcher used
// regexes (`-mac-arm64.*.dmg`, `-mac-x64.*.dmg`, universal `Merlin-mac.dmg`)
// that matched ZERO real release assets. electron-builder's actual output,
// verified against every release since 2026-04-23, is:
//   arm64 DMG:  Merlin-<v>-arm64.dmg
//   x64 DMG:    Merlin-<v>.dmg           (NO arch marker: builder default)
//   arm64 zip:  Merlin-<v>-arm64-mac.zip
//   x64 zip:    Merlin-<v>-mac.zip
// Because nothing matched, BOTH arches fell through to a `-mac.*.zip` catch-all
// whose first hit in asset order is the arm64 zip, so Intel clients auto-
// updated onto an arm64 app they cannot launch, and arm64 clients lost the
// in-place DMG update. A .dmg containing arm64/aarch64 is the Apple Silicon
// build; a .dmg WITHOUT that marker is the Intel x64 build. NEVER return a
// wrong-arch asset: return null so the caller skips the update instead of
// bricking the install.
function macAssetIsArm64(name) {
  return /(arm64|aarch64)/i.test(name);
}

// Pick the single Mac asset name that matches this platform + arch, or null if
// no arch-correct asset exists. Preference: native-arch DMG, then native-arch
// auto-update zip. Never falls back to a wrong-arch asset.
function pickMacInstallerAssetName(assets) {
  if (!Array.isArray(assets)) return null;
  const names = assets.map((a) => (a && a.name) || '').filter(Boolean);
  const wantArm = process.arch === 'arm64';
  const archOk = (n) => (wantArm ? macAssetIsArm64(n) : !macAssetIsArm64(n));
  const dmg = names.find((n) => /\.dmg$/i.test(n) && archOk(n));
  if (dmg) return dmg;
  const zip = names.find((n) => /-mac.*\.zip$/i.test(n) && archOk(n));
  if (zip) return zip;
  return null;
}

function releaseHasInstallerForPlatform(assets) {
  if (!Array.isArray(assets)) return false;
  if (!assets.some(a => a && a.name === 'checksums.txt')) return false;
  if (process.platform === 'win32') return assets.some(a => /^Merlin\.Setup\..*\.exe$/i.test(a.name));
  if (process.platform === 'darwin') return pickMacInstallerAssetName(assets) !== null;
  return true;
}

async function checkForUpdates() {
  try {
    const currentVersion = getCurrentVersion();
    const raw = await httpsGet('https://api.github.com/repos/oathgames/Merlin/releases/latest');
    const data = JSON.parse(raw.toString());
    if (!data || !data.tag_name) return;
    const latestVersion = data.tag_name.replace(/^v/, '');
    console.log(`[update] current=${currentVersion} latest=${latestVersion} newer=${isNewerVersion(latestVersion, currentVersion)}`);
    if (!latestVersion || !isNewerVersion(latestVersion, currentVersion)) return;
    // Skip the toast if the release doesn't ship an installer for this OS
    if (!releaseHasInstallerForPlatform(data.assets)) {
      console.log('[update] release has no installer for this platform, skipping toast');
      return;
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send('update-available', { current: currentVersion, latest: latestVersion });
    }
  } catch (err) { console.log('[update] check failed:', err.message); }
}

async function downloadAndApplyUpdate() {
  try {
    const currentVersion = getCurrentVersion();
    const raw = await httpsGet('https://api.github.com/repos/oathgames/Merlin/releases/latest');
    const data = JSON.parse(raw.toString());
    if (!data || !data.tag_name) throw new Error('Invalid release data');
    const latestVersion = data.tag_name.replace(/^v/, '');
    // REGRESSION GUARD (2026-05-01, silent-update-drift self-heal):
    // The original short-circuit returned early when latestVersion ===
    // currentVersion, assuming "same version → up to date." That was
    // unsafe in combination with the Phase 1 silent-skip bug below: a
    // partial Phase 1 in a previous run could leave the install with
    // version.json bumped but most files missing, and every subsequent
    // /update would then short-circuit here forever. Now, when the
    // remote release matches our recorded version, we sample-check the
    // updatable manifest on disk; if any listed file is missing, we
    // re-run the full update against the current tag as a self-heal
    // (refetches the gap, no version bump since version is already
    // correct). The Phase 1 hard-fail below ensures self-heal can't
    // itself partial-succeed.
    let needsSelfHeal = false;
    if (latestVersion && !isNewerVersion(latestVersion, currentVersion)) {
      try {
        const localManifestRaw = fs.readFileSync(path.join(appRoot, 'version.json'), 'utf8');
        const localManifest = JSON.parse(localManifestRaw);
        const updatables = Array.isArray(localManifest.updatable) ? localManifest.updatable : [];
        const missing = [];
        for (const rel of updatables) {
          if (typeof rel !== 'string' || rel.length === 0) continue;
          if (path.isAbsolute(rel) || /(^|[/\\])\.\.([/\\]|$)/.test(rel)) continue;
          if (!fs.existsSync(path.join(appRoot, rel))) missing.push(rel);
        }
        if (missing.length > 0) {
          console.warn(`[update] integrity gap: ${missing.length} of ${updatables.length} updatable files missing on disk — self-healing against ${data.tag_name}`);
          if (win && !win.isDestroyed()) win.webContents.send('update-progress', `Repairing ${missing.length} missing files...`);
          needsSelfHeal = true;
        }
      } catch (e) {
        console.warn('[update] integrity check skipped:', e.message);
      }
    }
    if (!latestVersion || (!isNewerVersion(latestVersion, currentVersion) && !needsSelfHeal)) return;

    if (win && !win.isDestroyed() && !needsSelfHeal) win.webContents.send('update-progress', 'Downloading...');

    const versionJson = JSON.parse((await httpsGet(`https://raw.githubusercontent.com/oathgames/Merlin/${data.tag_name}/version.json`)).toString());

    // REGRESSION GUARD (2026-04-14, codex enterprise review fix #6):
    // Fetch the signed checksums.txt BEFORE touching anything on disk
    // and build a lookup from filename → expected SHA256. Every artifact
    // the updater is willing to overwrite — binary, app.asar, each file
    // in versionJson.updatable — must have an entry in this map, and
    // must verify byte-for-byte, or the update aborts with the user's
    // on-disk state untouched.
    //
    // Previously, the "updatable" files (CLAUDE.md, settings.json, the
    // merlin.md command file, hook scripts) were downloaded from
    // raw.githubusercontent.com with NO verification and written
    // straight over local files. A GitHub account compromise on a
    // single repo with write access, a CDN cache poisoning, or a
    // network-level attack with a valid merlin.local TLS cert would
    // let an attacker silently swap the shipped settings.json or
    // hook scripts — both of which run shell commands on every
    // Bash/Edit call. That's a full RCE-on-update primitive.
    //
    // The fix: pull the SAME checksums.txt we use for the binary,
    // parse it once into a map, and demand a match for every file we
    // write during the update flow. For legacy releases without
    // checksum entries for updatable files, we log and skip rather
    // than silently overwriting — the worst case is an older release
    // serves new binaries but stale commands, which is a strictly
    // safer failure mode than the current "overwrite anything that
    // fetches 200 OK" path.
    //
    // DO NOT reintroduce an unverified httpsGet+writeFileSync pair
    // inside the updatable loop. DO NOT relax the checksum lookup to
    // a "trust if missing" default.
    // Signature-verified checksums. Throws on any integrity failure,
    // including a missing checksums.txt (which was previously tolerated
    // as an empty map — a GitHub release without a checksums file is
    // either malformed or tampered with, and either way we should not
    // touch disk on the user's machine).
    const { checksumMap } = await fetchAndVerifyChecksums(data.assets);
    const sha256 = (buf) => require('crypto').createHash('sha256').update(buf).digest('hex');

    // Phase 1 (download-only): fetch every updatable file into memory,
    // verify its checksum if one is listed, and stage it for atomic
    // write in phase 2. If a listed checksum MISMATCHES, abort without
    // touching disk. If no checksum is listed, still apply the file
    // but log a warning — the file is already pinned to a git tag on
    // raw.githubusercontent.com, which is effectively immutable (tag
    // force-push requires admin access + is audit-logged) and is the
    // same trust level our release assets rely on.
    //
    // REGRESSION GUARD (2026-04-14, codex enterprise review fix #6 — loop 2):
    // The first version of this fix hard-failed on missing checksums,
    // which would have orphaned every updatable file (CLAUDE.md,
    // settings.json, command files) whenever CI hadn't been updated
    // yet to emit their hashes. That broke auto-updates end-to-end
    // because CI emits checksums only for the Go binaries + app.asar,
    // not for raw.githubusercontent.com-fetched files. Soft-miss
    // behavior preserves auto-update utility while still HARD-failing
    // on an actual checksum mismatch.
    //
    // DO NOT change the soft-miss to a hard-fail without also
    // extending release.yml to emit checksums for every entry in
    // versionJson.updatable.
    // Reject any manifest entry that could resolve outside appRoot. A hostile
    // or corrupted version.json must never let the updater write /etc/passwd,
    // ../../something, or an absolute path. GitHub tag immutability is the
    // first line of defense; this is the second. Applied before network fetch
    // so we don't waste bandwidth on a doomed entry.
    const rootResolved = path.resolve(appRoot);
    // REGRESSION GUARD (2026-08-30, update-manifest-dir-entry): a manifest
    // entry that names a DIRECTORY can never be fetched. raw.githubusercontent
    // returns 404 for a directory path, the 404 lands in fetchFailures, and the
    // 2026-05-01 guard below then hard-aborts the WHOLE update before any disk
    // write or version bump. The install therefore stays on its old version and
    // retries forever: the user sees files download, nothing install, repeat.
    //
    // This is not hypothetical. "assets/brands/example/" sat in the updatable
    // array from v1.32.0 through v1.39.0 and broke auto-update for every
    // bootstrapper (unpackaged) install across all eight releases. Nothing
    // caught it: the manifest is data, no build step resolved it, and
    // updatable-coverage.test.js only checked the forward direction (every
    // shipped file is listed) and never the reverse (every listed entry is a
    // real, fetchable FILE).
    //
    // Skipping the entry here rather than failing is deliberate. A directory
    // entry is a manifest authoring bug, never an integrity problem, and
    // aborting on it is what caused the outage. Genuine fetch failures on real
    // files must still hard-abort: do NOT widen this skip to swallow those.
    // The paired test in updatable-manifest-shape.test.js stops such an entry
    // from shipping in the first place; this is the runtime backstop for a
    // manifest that is already out there on a user's disk.
    const isSafeUpdatablePath = (entry) => {
      if (typeof entry !== 'string' || entry.length === 0) return false;
      if (/[/\\]$/.test(entry)) return false;
      if (path.isAbsolute(entry)) return false;
      if (/(^|[/\\])\.\.([/\\]|$)/.test(entry)) return false;
      const resolved = path.resolve(appRoot, entry);
      return resolved === rootResolved || resolved.startsWith(rootResolved + path.sep);
    };

    const stagedUpdatables = [];
    const fetchFailures = [];
    for (const filePath of (versionJson.updatable || [])) {
      if (!isSafeUpdatablePath(filePath)) {
        console.warn('[update] refusing unsafe manifest entry:', filePath);
        continue;
      }
      try {
        const content = await httpsGet(`https://raw.githubusercontent.com/oathgames/Merlin/${data.tag_name}/${filePath}`);
        const expected = checksumMap.get(filePath) || checksumMap.get(path.basename(filePath));
        if (expected) {
          const actual = sha256(content).toLowerCase();
          if (actual !== expected) {
            throw new Error(`Checksum mismatch on ${filePath}: expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...`);
          }
        } else {
          console.warn(`[update] no checksum listed for ${filePath}, relying on tag immutability`);
        }
        stagedUpdatables.push({ filePath, content });
      } catch (e) {
        if (e.message && e.message.includes('Checksum mismatch')) throw e;
        // REGRESSION GUARD (2026-05-01, silent-update-drift fix):
        // Pre-2026-05-01 this catch console.warn'd and continued, so a
        // partial Phase 1 (AV quarantining mcp-*.js, raw.githubusercontent
        // rate-limiting on a hot release, transient network blip) would
        // ship the surviving subset to disk in Phase 2 + bump version.json,
        // leaving the install at a fake "latest" version forever (every
        // subsequent /update saw same version, short-circuited at the top
        // of downloadAndApplyUpdate, never retried). Live incident:
        // Ryan's own install at v1.21.0 was missing 57 of 70 updatable
        // files including every MCP module — Claude Code reported zero
        // mcp__merlin__* tools because main.js's `require('./mcp-server.js')`
        // threw silently at boot. Fix: collect every fetch failure and
        // abort the entire update before any disk write; the user sees
        // a friendly error, version.json stays accurate, and the next
        // /update retries cleanly. The companion self-heal block at the
        // top of downloadAndApplyUpdate unsticks installs already in the
        // bad state.
        fetchFailures.push({ filePath, message: e.message || String(e) });
        console.warn('[update] updatable fetch failed:', filePath, e.message);
      }
    }
    if (fetchFailures.length > 0) {
      const sample = fetchFailures.slice(0, 5).map(f => `  - ${f.filePath}: ${f.message}`).join('\n');
      const more = fetchFailures.length > 5 ? `\n  ... and ${fetchFailures.length - 5} more` : '';
      throw new Error(
        `Update aborted: ${fetchFailures.length} of ${(versionJson.updatable || []).length} files failed to download. ` +
        `Your install is unchanged — try /update again when your network/antivirus is clear.\n${sample}${more}`
      );
    }
    // Phase 2: write each verified file. Each write is preceded by a
    // one-file backup so we can roll back the entire update on failure.
    //
    // REGRESSION GUARD (2026-05-09, binary-update-rsi):
    // Track which writes hit a JS module that's already in
    // require.cache. Such modules CANNOT be reloaded without a process
    // restart — Node's require.cache locks them at first load. Pre-fix,
    // a /update could write a fresh app/main.js or
    // app/oauth-provider-config.js to disk, the renderer would read
    // the new version.json and show "v1.21.28" to the user, but every
    // OAuth click + every spawn would still execute the OLD code from
    // memory. This was THE failure mode behind the 2026-05-08 → 05-09
    // 8-hour Google scope debugging tour: users had auto-updated, but
    // their running process was still on the old fast-open scope set.
    // Live anchor: every paying user who ran /update without then
    // restarting was silently affected.
    const rollbackList = [];
    const cachedModuleWrites = []; // <-- set by stale-cache tracker
    try {
      for (const { filePath, content } of stagedUpdatables) {
        // Re-check at write time — belt and braces. If something bypassed the
        // staging guard (it can't today, but the invariant is load-bearing),
        // refuse the write rather than let it escape appRoot.
        if (!isSafeUpdatablePath(filePath)) {
          throw new Error(`Refusing to write outside appRoot: ${filePath}`);
        }
        const fullPath = path.resolve(appRoot, filePath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        if (fs.existsSync(fullPath)) {
          const backup = fullPath + '.rollback';
          try { fs.copyFileSync(fullPath, backup); rollbackList.push({ fullPath, backup }); } catch {}
        }
        // Stale-cache tracker: BEFORE the write, ask the binary-paths
        // helper whether this file path corresponds to a module already
        // in require.cache. If yes, log it for the post-write marker.
        // Done before write so we capture the pre-overwrite state — the
        // require.cache key is keyed on the path that was originally
        // loaded, which doesn't change just because we replace its file
        // content. Done inside the loop (not after) so a write that
        // throws halfway through still produces an accurate cached-set.
        try {
          if (binaryPaths.isCachedJsModulePath(fullPath)) {
            cachedModuleWrites.push(filePath);
          }
        } catch {}
        fs.writeFileSync(fullPath, content);
      }
    } catch (writeErr) {
      // Roll back any partial writes before surfacing the error.
      for (const { fullPath, backup } of rollbackList) {
        try { fs.copyFileSync(backup, fullPath); } catch {}
        try { fs.unlinkSync(backup); } catch {}
      }
      throw new Error(`Update rolled back after write failure: ${writeErr.message}`);
    }
    // Clean up backups once all writes succeeded.
    for (const { backup } of rollbackList) {
      try { fs.unlinkSync(backup); } catch {}
    }

    // REGRESSION GUARD (2026-05-09, binary-update-rsi):
    // If the Phase 2 write replaced any JS module currently in
    // require.cache, we MUST surface a restart-required banner — the
    // old code is still in memory and will silently keep running until
    // the next process launch. The marker file is read at startup AND
    // immediately after this update completes (next IPC frame), so
    // the renderer can render a non-dismissable "Restart to apply"
    // banner. The marker is cleared the next time main.js boots —
    // because once we're in a new process, the new module IS loaded.
    if (cachedModuleWrites.length > 0) {
      try {
        binaryPaths.writePendingRestartMarker(stateDir, {
          fromVersion: getCurrentVersion(),
          toVersion: latestVersion,
          files: cachedModuleWrites,
        });
        console.log('[update] pending-restart marker written; cached modules touched:', cachedModuleWrites.length);
      } catch (e) {
        console.warn('[update] could not write pending-restart marker:', e.message);
      }
      // Notify the renderer immediately — don't wait for next launch
      // to surface the banner. The renderer's ipc handler can show a
      // toast / banner / modal based on UX rules; the marker exists
      // as a fallback so a user who closes the toast without restarting
      // still sees the banner on their next launch.
      //
      // REGRESSION GUARD (2026-05-10, BUG-F008): the marker write above
      // uses `binaryPaths.writePendingRestartMarker(stateDir, ...)` —
      // a stable path under StateDir resolved via the same
      // appRoot+config convention as the binary uses. Do NOT inline the
      // marker path here; drift between this site and the marker reader
      // at startup leaves stale "Restart to apply" banners or, worse,
      // a banner that survives an actual restart because the reader
      // looks at a different path. The companion renderer fix hides the
      // dismiss button on this banner (the marker is non-dismissable by
      // design — users WILL run on stale code if they can dismiss it).
      try {
        if (win && !win.isDestroyed()) {
          win.webContents.send('update-pending-restart', {
            fromVersion: getCurrentVersion(),
            toVersion: latestVersion,
            files: cachedModuleWrites,
          });
        }
      } catch {}
    }

    // Phase 3: delete files that a previous version shipped but the new
    // release has retired. Every entry passes the same appRoot-confined
    // safety check as updatable/ — `versionJson.removed` is hostile-input
    // to this process and must never walk outside the install. Deletes are
    // idempotent: a missing file is a no-op (the user already upgraded
    // through a version that dropped it, or manually removed it).
    //
    // REGRESSION GUARD (2026-04-18): the v1.6.0 skill-routing migration
    // retired .claude/commands/merlin-platforms.md and merlin-setup.md.
    // Without this phase, /update would leave orphan prose copies on
    // every existing install — they carry no routing authority (SDK only
    // reads SKILL.md) but a future contributor grepping .claude/commands
    // would see stale files. If you ever add a path-pattern entry (e.g.
    // `".claude/skills/old-name/"`) consider recursive removal semantics
    // carefully — today we only support explicit file paths.
    const removedEntries = Array.isArray(versionJson.removed) ? versionJson.removed : [];
    for (const entry of removedEntries) {
      if (!isSafeUpdatablePath(entry)) {
        console.warn('[update] refusing unsafe removed entry:', entry);
        continue;
      }
      const fullPath = path.resolve(appRoot, entry);
      try {
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
          console.log('[update] removed retired file:', entry);
        }
      } catch (e) {
        console.warn('[update] removed-file delete failed (non-fatal):', entry, e.message);
      }
    }

    const binaryName = process.platform === 'win32' ? 'Merlin-windows-amd64.exe'
      : (process.platform === 'darwin' && process.arch === 'arm64') ? 'Merlin-darwin-arm64'
      : process.platform === 'darwin' ? 'Merlin-darwin-amd64'
      : 'Merlin-linux-amd64';

    const binaryAsset = (data.assets || []).find(a => a.name === binaryName);
    if (binaryAsset) {
      if (win && !win.isDestroyed()) win.webContents.send('update-progress', 'Downloading binary...');
      const binary = await httpsGet(binaryAsset.browser_download_url);
      // Verify binary is valid (at least 1MB, not an error page)
      if (binary.length < 1024 * 1024) {
        throw new Error('Downloaded binary too small — possible corrupted download');
      }
      // REGRESSION GUARD (2026-04-14, codex enterprise review fix #6):
      // The binary checksum check USED to be soft-failing: if
      // checksums.txt was missing or the binary wasn't listed, the
      // update proceeded without verification. That was already caught
      // in an earlier hardening pass (see the "3 attempts" retry), but
      // the implementation relied on a per-binary checksum fetch inside
      // this block. We now reuse the checksumMap populated at the top
      // of this function — single source of truth, same failure path
      // as app.asar / updatable files. A missing entry is a HARD abort.
      const expectedBinaryHash = checksumMap.get(binaryName);
      if (!expectedBinaryHash) {
        throw new Error('Cannot verify update integrity — binary not listed in checksums.txt. Update aborted for security.');
      }
      const actualBinaryHash = sha256(binary).toLowerCase();
      if (actualBinaryHash !== expectedBinaryHash) {
        throw new Error(`Binary checksum mismatch: expected ${expectedBinaryHash.slice(0, 12)}..., got ${actualBinaryHash.slice(0, 12)}...`);
      }
      // REGRESSION GUARD (2026-05-09, binary-update-rsi):
      // Write the new binary to the CANONICAL location (user-writable
      // per-OS), not workspace. See app/binary-paths.js for the full
      // architectural rationale. cleanupOrphanBinaries() runs on next
      // launch to delete any stale workspace binary so the fallback
      // doesn't shadow the canonical one.
      const binaryPath = binaryPaths.getCanonicalBinaryPath();
      try { fs.mkdirSync(path.dirname(binaryPath), { recursive: true }); } catch {}
      if (fs.existsSync(binaryPath)) fs.copyFileSync(binaryPath, binaryPath + '.backup');
      try {
        fs.writeFileSync(binaryPath, binary);
      } catch (writeErr) {
        // Roll back the binary before surfacing the error so the app
        // doesn't boot from a half-written artifact on next launch.
        try { fs.copyFileSync(binaryPath + '.backup', binaryPath); } catch {}
        throw writeErr;
      }
      if (process.platform !== 'win32') {
        fs.chmodSync(binaryPath, 0o755);
        // macOS: clear quarantine + ad-hoc sign so Gatekeeper allows execution
        const { execSync } = require('child_process');
        try { execSync(`xattr -d com.apple.quarantine "${binaryPath}" 2>/dev/null`); } catch {}
        try { execSync(`codesign --force --sign - "${binaryPath}" 2>/dev/null`); } catch {}
      }
      try { fs.unlinkSync(binaryPath + '.backup'); } catch {}
    }

    // Update version in BOTH version.json and package.json
    // version.json is the source of truth (always writable, included in updatable list)
    const vjPath = path.join(appRoot, 'version.json');
    try {
      const vj = JSON.parse(fs.readFileSync(vjPath, 'utf8'));
      vj.version = latestVersion;
      fs.writeFileSync(vjPath, JSON.stringify(vj, null, 2));
    } catch {}

    const pkgPath = path.join(appRoot, 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      pkg.version = latestVersion;
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    } catch {} // may fail in asar — that's OK, version.json is the source of truth

    console.log(`[update] Version updated to ${latestVersion}`);

    // Stage the new asar for swap on restart.
    // macOS: DISABLED — mutating files inside a signed .app bundle invalidates the
    // code signature, causing "The application Merlin is not open anymore" on relaunch.
    // Ad-hoc re-signing loses hardened runtime entitlements. Mac users update via DMG only.
    // Windows: asar hot-swap works because Windows doesn't enforce code signatures on apps.
    //
    // REGRESSION GUARD (2026-04-14, codex enterprise review fix #6):
    // The app.asar download USED to trust any artifact over 500 KB as
    // valid — no checksum, no signature, just a size heuristic. An
    // attacker with write access to the release assets (compromised
    // PAT, branch-protection bypass, CDN cache poison) could ship an
    // arbitrary JS payload that runs with full Electron main-process
    // privileges on the next launch. app.asar IS the application — an
    // unverified swap is a full remote code execution primitive.
    //
    // The fix: require an app.asar checksum entry in checksums.txt,
    // verify byte-for-byte before writing the staged file, and delete
    // the staged file + abort staging on any failure (so the next
    // launch boots from the existing asar instead of a half-downloaded
    // one).
    // REGRESSION GUARD (2026-04-16): app.asar MUST stay under ~300 MB.
    // httpsGet buffers the entire download in memory before checksum
    // verification. v1.3.0 ballooned the asar to 568 MB because voice
    // tools (ffmpeg, whisper-cli, ggml model) staged into .claude/tools/
    // during the Windows CI build were double-packed — once inside the
    // asar via electron-builder's default "**/*" include, once outside
    // via extraResources. A 568 MB stream over consumer wifi truncates
    // or desyncs often enough that almost every user's auto-update to
    // v1.3.0 failed the post-download sha256 check, surfacing as
    // "The update file looks corrupted" (see humanizeUpdateError in
    // renderer.js — any /checksum|hash|integrity/ match lands there)
    // and blocking upgrades entirely.
    //
    // Fix lives in autoCMO/package.json `build.files`: explicit
    // "!.claude${/*}", "!assets${/*}" etc. exclusions. IMPORTANT:
    // electron-builder's glob negations DO NOT work with the "/**/*"
    // suffix for dot-prefixed or sibling directories — they only work
    // with the "${/*}" macro form. A CI guard in release.yml ("Verify
    // app.asar size") hard-fails the build if the asar exceeds 300 MB.
    // If you touch build.files, re-run `npx electron-builder --win --dir`
    // locally and confirm dist/win-unpacked/resources/app.asar stays
    // under ~300 MB before tagging a release. Voice tools belong in
    // extraResources ONLY. DO NOT add a ".claude/**" or "assets/**"
    // entry back to the `files` list — extraResources already ships
    // them unpacked at runtime (see appInstall reads in getBinaryPath
    // and the voice-tools lookup in .claude/tools/).
    let asarStaged = false;
    if (app.isPackaged && process.platform === 'win32') {
      const asarAsset = (data.assets || []).find(a => a.name === 'app.asar');
      if (asarAsset) {
        const asarPath = path.join(appInstall, 'app.asar');
        const stagedPath = asarPath + '.update';
        try {
          if (win && !win.isDestroyed()) win.webContents.send('update-progress', 'Downloading update...');
          const asarData = await httpsGet(asarAsset.browser_download_url);
          if (asarData.length <= 500000) {
            throw new Error(`app.asar too small (${asarData.length} bytes) — possible corrupted download`);
          }
          const expectedAsarHash = checksumMap.get('app.asar');
          if (!expectedAsarHash) {
            throw new Error('Cannot verify app.asar — not listed in checksums.txt. Update aborted for security.');
          }
          const actualAsarHash = sha256(asarData).toLowerCase();
          if (actualAsarHash !== expectedAsarHash) {
            throw new Error(`app.asar checksum mismatch: expected ${expectedAsarHash.slice(0, 12)}..., got ${actualAsarHash.slice(0, 12)}...`);
          }
          fs.writeFileSync(stagedPath, asarData);
          asarStaged = true;
          console.log(`[update] asar staged (${(asarData.length / 1024 / 1024).toFixed(1)} MB) → ${stagedPath}`);
          const swapScript = path.join(appInstall, 'update-swap.cmd');
          const exePath = process.execPath;
          // See REGRESSION GUARD in installUpdateFromLatestRelease (runner):
          // `ping` instead of `timeout` so the 2s wait survives a cmd with
          // CREATE_NO_WINDOW, and `>nul 2>&1` on start "" so Merlin inherits
          // nul stdio instead of the spawning cmd's console.
          fs.writeFileSync(swapScript, [
            '@echo off',
            // Wait for the old process to fully release the asar before
            // moving — this script is spawned while the app is still
            // exiting (see REGRESSION GUARD 2026-09-11 in
            // installUpdateFromLatestRelease). A bare ping sleep raced
            // the file lock and the move silently failed.
            'set WAIT_TRIES=0',
            ':wait_exit',
            `for /f %%a in ('tasklist /fi "imagename eq Merlin.exe" /nh 2^>nul ^| find /c "Merlin.exe"') do set MERLIN_PROCS=%%a`,
            'if "%MERLIN_PROCS%"=="0" goto do_swap',
            'set /a WAIT_TRIES+=1',
            'if %WAIT_TRIES% geq 15 goto force_kill',
            'ping -n 3 127.0.0.1 >nul 2>&1',
            'goto wait_exit',
            ':force_kill',
            'taskkill /F /IM Merlin.exe >nul 2>&1',
            'ping -n 3 127.0.0.1 >nul 2>&1',
            ':do_swap',
            `move /Y "${stagedPath}" "${asarPath}"`,
            `start "" "${exePath}" >nul 2>&1`,
            `del "%~f0"`,
          ].join('\r\n'));
          console.log('[update] swap script written:', swapScript);
        } catch (e) {
          console.error('[update] asar staging failed:', e.message);
          // Clean up any partial stage so the safety net at launch
          // doesn't try to apply a corrupt / tampered asar.
          try { fs.unlinkSync(stagedPath); } catch {}
          asarStaged = false;
        }
      }
      // Stage install-dir binary copy for the swap script (Mac: avoid writing to
      // the signed .app bundle while running — defer to swap script instead).
      if (binaryAsset) {
        try {
          const workspaceBinary = path.join(appRoot, '.claude', 'tools', process.platform === 'win32' ? 'Merlin.exe' : 'Merlin');
          const installBinaryPath = path.join(appInstall, '.claude', 'tools', process.platform === 'win32' ? 'Merlin.exe' : 'Merlin');
          if (fs.existsSync(path.dirname(installBinaryPath)) && fs.existsSync(workspaceBinary)) {
            if (process.platform === 'darwin' && asarStaged) {
              // On Mac, the swap script will handle this AFTER codesign
              const stagedBinary = installBinaryPath + '.update';
              fs.copyFileSync(workspaceBinary, stagedBinary);
              console.log('[update] install-dir binary staged for swap script');
            } else {
              // Windows: write directly (no code signing concern)
              fs.copyFileSync(workspaceBinary, installBinaryPath);
              console.log('[update] install-dir binary synced');
            }
          }
        } catch (e) {
          console.error('[update] install-dir binary sync failed:', e.message);
        }
      }
    }

    // Packaged macOS builds must finish through the installer path because we
    // cannot mutate a signed .app bundle in place. Windows can restart directly
    // only when the shell asar was successfully staged for swap.
    const needsReinstall = app.isPackaged && (process.platform !== 'win32' || !asarStaged);
    if (win && !win.isDestroyed()) win.webContents.send('update-ready', { latest: latestVersion, needsReinstall });
  } catch (err) {
    if (win && !win.isDestroyed()) win.webContents.send('update-error', err.message || String(err));
  }
}

// ── App Lifecycle ───────────────────────────────────────────

// Deep-link buffer: merlin:// URLs may arrive before the window is ready
// (macOS: open-url can fire before app.whenReady; Windows: second-instance
// may fire while the first instance is still bootstrapping). Buffer them
// and flush once the window is available.
//
// REGRESSION GUARD (2026-04-29, codex enterprise review fix #10):
// Validate the URL with WHATWG URL parsing before forwarding. The previous
// regex check `/^merlin:\/\//i.test(url)` was a prefix-only sanity check —
// it accepted `merlin://anything-here-including-newlines-and-quotes`. The
// renderer was given the raw string, and the only thing keeping that safe
// was the renderer not yet implementing any deep-link actions (preload.js
// `onMerlinDeepLink` comment: "URL schema TBD"). That dormant state is the
// risky kind: a future renderer feature lands, and the input it acts on
// has no guarantees about shape. Now we hard-fail anything that doesn't
// parse as a URL with `merlin:` scheme; cap the total length so a 100 MB
// IPC string can't be sent as a "deep link"; drop URLs with embedded
// newlines or control chars; and only forward the canonical `url.href`
// (which the URL parser has already normalized) instead of the raw input.
const DEEP_LINK_MAX_LEN = 4096;
function deepLinkIsSafe(url) {
  if (typeof url !== 'string') return null;
  if (url.length === 0 || url.length > DEEP_LINK_MAX_LEN) return null;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c < 0x20 || c === 0x7F) return null;
  }
  // Node's URL parser trims leading whitespace before validating the
  // scheme, so `new URL(' merlin://x')` would silently pass. Hard-reject
  // any input that doesn't begin with the literal scheme.
  if (!/^merlin:\/\//i.test(url)) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'merlin:') return null;
  return parsed.href;
}
let _pendingDeepLink = null;
function deliverDeepLink(url) {
  const safe = deepLinkIsSafe(url);
  if (!safe) return;
  if (win && !win.isDestroyed() && win.webContents && !win.webContents.isLoading()) {
    try { win.webContents.send('merlin-deep-link', safe); } catch {}
    return;
  }
  _pendingDeepLink = safe;
}
function flushPendingDeepLink() {
  if (!_pendingDeepLink) return;
  const url = _pendingDeepLink;
  _pendingDeepLink = null;
  deliverDeepLink(url);
}

// Register Merlin as the default handler for merlin:// URLs. Electron writes
// the registration to:
//   Windows: HKCU\Software\Classes\merlin (idempotent; re-registers every launch
//            so a repair/rebuild picks up new protocol bindings without an
//            installer run).
//   macOS:   Info.plist via electron-builder `protocols` block (below in
//            package.json). setAsDefaultProtocolClient reinforces it at runtime
//            so dev builds also resolve merlin:// without a full reinstall.
// Guarded: OS registration only makes sense when the binary is stable (packaged
// builds or when invoked with an explicit exe path). In dev the call is a no-op
// because electron.exe shouldn't be the OS default handler.
if (app.isPackaged) {
  try { app.setAsDefaultProtocolClient('merlin'); } catch {}
} else if (process.platform === 'win32' && process.argv.length >= 2) {
  // Dev on Windows: register against the current launcher so local testing works.
  try { app.setAsDefaultProtocolClient('merlin', process.execPath, [path.resolve(process.argv[1])]); } catch {}
}

// ── Claude Desktop autoconfig prompt (sidecar mode) ──────────────
//
// On first launch (or after a major version bump), offer the user a
// one-click way to register Merlin as an MCP server in Claude Desktop's
// claude_desktop_config.json. The dialog has three options:
//   * Add now      — atomically merges the merlin entry and persists 'added'
//   * Skip         — persists 'skipped' for this major version (re-asks on next major)
//   * Don't ask    — persists 'never'; suppressed forever
//
// All filesystem I/O is wrapped — a missing config dir, corrupt JSON, or
// unwritable disk all degrade gracefully without crashing the app. The
// claude-desktop-config.js module owns the merge logic + atomic write;
// this function is just the wiring + Electron dialog UX.
//
// The shim is launched via the bundled Node binary (the same one
// getBundledNodePath returns for the in-app SDK). In dev mode we fall
// back to a system `node` — Claude Desktop will only succeed if `node`
// is on the user's PATH, which is the same constraint as any dev MCP
// server.

// Single source of truth for sidecar path resolution. Used by the
// autoprompt + the IPC handlers below. Gitar PR #150 follow-up
// (2026-04-29): previously this block was copy-pasted across three
// call sites; if the asar layout ever changes, all three would have
// needed updating in lockstep — exactly the kind of drift Hard-Won
// Security Rule N+1 (DRY) prevents.
//
// v1.20.4 (2026-04-29): extended to expose Claude Code's two-file
// model (~/.claude.json + <project>/.mcp.json) alongside Claude
// Desktop's single config. Both clients share the SAME merlin entry
// shape (command + args targeting the bundled Node + the same shim);
// they differ only in WHERE that entry gets written and whether a
// per-project allowlist gates loading.
function resolveSidecarPaths() {
  let cdcMod;
  try { cdcMod = require('./claude-desktop-config'); }
  catch { return null; }
  // codex-config.js is optional — sidecar paths still resolve if it
  // fails to load (we just won't surface Codex config in the result).
  let codexMod = null;
  try { codexMod = require('./codex-config'); }
  catch { codexMod = null; }

  // Path-resolution overrides for enterprise / MDM deployments. When
  // Merlin is shipped via Intune / Jamf / Workspace ONE, IT sets these
  // env vars (or the Electron --js-flags equivalent) to pin the shim
  // and Node binary to known-good paths instead of relying on asar
  // layout heuristics. Useful when:
  //   * The bundled Node has been replaced with a corp-signed runtime.
  //   * The shim is mirrored to a managed location for AV exclusion.
  //   * A multi-version install (per-machine + per-user) needs the
  //     autoconfig to point at a specific build.
  // Env vars must resolve to absolute paths or they are ignored
  // (defensive — relative paths in MCP server entries break Codex /
  // Claude Code on directory changes).
  const envShim = process.env.MERLIN_SHIM_PATH_OVERRIDE;
  const envNode = process.env.MERLIN_NODE_OVERRIDE;
  const overrideShim = (envShim && path.isAbsolute(envShim)) ? envShim : null;
  const overrideNode = (envNode && path.isAbsolute(envNode)) ? envNode : null;

  // The shim ships unpacked from asar (see asarUnpack in package.json).
  // Packaged: <appInstall>/app.asar.unpacked/app/merlin-mcp-shim.js
  // Dev:      <repo>/app/merlin-mcp-shim.js
  const shimPath = overrideShim || (app.isPackaged
    ? path.join(appInstall, 'app.asar.unpacked', 'app', 'merlin-mcp-shim.js')
    : path.join(__dirname, 'merlin-mcp-shim.js'));
  const nodePath = overrideNode || getBundledNodePath() || 'node';
  const merlinEntry = cdcMod.buildMerlinEntry({ nodePath, shimPath });
  const configPath = cdcMod.claudeDesktopConfigPath();
  const claudeJsonPath = cdcMod.claudeCodeConfigPath();
  // Codex shares the same merlin{command,args} pair as Claude. The
  // codex-config buildCodexMerlinEntry returns the TOML body shape
  // (which is byte-identical to the JSON entry for command + args; the
  // only difference is the surrounding TOML vs JSON syntax).
  const codexMerlinBody = codexMod
    ? codexMod.buildCodexMerlinEntry({ nodePath, shimPath })
    : null;
  const codexConfigPath = codexMod ? codexMod.codexConfigPath() : '';
  return {
    cdcMod, codexMod,
    shimPath, nodePath, merlinEntry,
    configPath, claudeJsonPath,
    codexMerlinBody, codexConfigPath,
    overridesActive: !!(overrideShim || overrideNode),
  };
}

// Show a directory picker for the Claude Code project the user wants
// to enable Merlin in. Returns the chosen absolute path, or null if
// the user cancelled / picker errored. Defaults to the
// most-recently-registered project, then ~/Documents, then homedir.
async function pickClaudeCodeProjectDir(cdcMod) {
  const { dialog } = require('electron');
  let defaultPath;
  try {
    const remembered = cdcMod.readClaudeCodeProjects(stateDir);
    if (remembered.length) defaultPath = remembered[remembered.length - 1];
  } catch {}
  if (!defaultPath) {
    const docs = path.join(os.homedir(), 'Documents');
    try { if (fs.statSync(docs).isDirectory()) defaultPath = docs; } catch {}
  }
  if (!defaultPath) defaultPath = os.homedir();

  let result;
  try {
    result = await dialog.showOpenDialog(win || null, {
      title: 'Pick the project folder to enable Merlin in',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Enable Merlin here',
    });
  } catch (err) {
    console.warn('[mcp-autoconfig] dir picker failed:', err && err.message);
    return null;
  }
  if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths.length) {
    return null;
  }
  return result.filePaths[0];
}

// Run the Claude Code registration flow: pick a project dir, write
// .mcp.json + ~/.claude.json atomically, surface any error to the
// user. Used by the autoprompt and the IPC handler below.
async function applyClaudeCodeFlow(cdcMod, paths) {
  const { dialog } = require('electron');
  const projectRoot = await pickClaudeCodeProjectDir(cdcMod);
  if (!projectRoot) return { ok: false, error: 'cancelled' };

  const out = cdcMod.applyRegistrationClaudeCode({
    stateDir,
    claudeJsonPath: paths.claudeJsonPath,
    projectRoot,
    merlinEntry: paths.merlinEntry,
  });
  if (!out.ok) {
    try {
      await dialog.showMessageBox(win || null, {
        type: 'warning',
        title: 'Could not update Claude Code config',
        message: 'Merlin was unable to register itself with Claude Code.',
        detail: out.error || 'Unknown error.',
        buttons: ['OK'],
      });
    } catch {}
  }
  return out;
}

async function maybePromptClaudeDesktopAutoconfig() {
  if (!app.isPackaged) return; // Dev: don't pollute the user's real Claude config from a session worktree.

  const paths = resolveSidecarPaths();
  if (!paths) { console.warn('[mcp-autoconfig] module load failed'); return; }
  const { cdcMod, codexMod, merlinEntry, configPath, codexMerlinBody, codexConfigPath } = paths;

  // Compute the major version from package.json. If unparseable, skip.
  let currentMajor = 0;
  try { currentMajor = parseInt(String(getCurrentVersion() || '').split('.')[0], 10) || 0; } catch {}

  // Decision precedence: shouldPrompt's existing rules cover the global
  // sentinel + Claude Desktop matching state. If shouldPrompt says
  // "fire", we still need to detect which client(s) are installed and
  // tailor the dialog accordingly.
  //
  // Codex has its OWN decision sentinel (.mcp-codex-prompt) so the
  // Claude shouldPrompt() result is irrelevant to whether we offer
  // Codex. We compute both gates independently and union the result —
  // a user who chose "never" for Claude can still see the Codex offer
  // on a major bump if Codex is newly installed.
  const claudeGate = cdcMod.shouldPrompt({ stateDir, configPath, merlinEntry, currentMajor });
  const codexDecision = codexMod ? codexMod.readCodexDecision(stateDir) : null;
  const codexBlocked = codexDecision && (
    codexDecision.decision === 'never'
    || (codexDecision.decision === 'skipped' && codexDecision.major === currentMajor)
    || (codexDecision.decision === 'added' && codexDecision.major === currentMajor)
  );

  const installed = cdcMod.detectInstalledClients();
  // If NO client is detected, suppress — no point prompting a user who
  // has none of the supported hosts.
  if (!installed.desktop && !installed.code && !installed.codex) return;
  // If Claude side says "don't fire" AND Codex is either not installed,
  // already blocked by its own sentinel, or the codex module failed to
  // load, suppress entirely.
  const codexEligible = installed.codex && codexMod && !codexBlocked && !!codexMerlinBody;
  if (!claudeGate.fire && !codexEligible) return;

  const { dialog } = require('electron');

  // Build the dialog buttons dynamically based on which clients are
  // installed AND eligible. Order: Desktop, Code, Codex, All, Skip,
  // Don't ask again. `actions` is parallel to `buttons` and tells the
  // response handler which apply-flow to invoke. The "Add to All"
  // button only appears when ≥2 eligible hosts are present, matching
  // the prior Desktop+Code "Both" UX scaled up.
  const buttons = [];
  const actions = [];
  const claudeEligible = claudeGate.fire;
  if (installed.desktop && claudeEligible) { buttons.push('Add to Claude Desktop'); actions.push('desktop'); }
  if (installed.code    && claudeEligible) { buttons.push('Add to Claude Code');    actions.push('code'); }
  if (codexEligible)                       { buttons.push('Add to Codex');           actions.push('codex'); }
  // Count eligible hosts to decide whether to offer "All".
  const eligibleCount = (installed.desktop && claudeEligible ? 1 : 0)
                      + (installed.code    && claudeEligible ? 1 : 0)
                      + (codexEligible ? 1 : 0);
  if (eligibleCount >= 2) { buttons.push('Add to All'); actions.push('all'); }
  buttons.push('Skip');             actions.push('skip');
  buttons.push("Don't ask again");  actions.push('never');

  let response;
  try {
    // Compose a detail string that names exactly the hosts the user
    // can choose from. Hosts in declared install order: Desktop, Code,
    // Codex. Fall back to a generic phrasing only if the eligibility
    // calculation surprises us.
    const eligibleHosts = [];
    if (installed.desktop && claudeEligible) eligibleHosts.push('Claude Desktop');
    if (installed.code    && claudeEligible) eligibleHosts.push('Claude Code');
    if (codexEligible)                       eligibleHosts.push('Codex');
    let messageDetail;
    if (eligibleHosts.length >= 2) {
      messageDetail = 'Merlin can register itself as a tool in '
        + eligibleHosts.slice(0, -1).join(', ') + ' and ' + eligibleHosts[eligibleHosts.length - 1]
        + '.\n\nClaude Desktop and Codex register globally. Claude Code asks you to pick a project folder (its security model requires per-project opt-in).';
    } else if (eligibleHosts[0] === 'Claude Desktop') {
      messageDetail = 'Merlin can register itself as a tool in Claude Desktop.\n\nAfter this, you can ask Claude Desktop things like "create a Meta ad" or "show me my Stripe revenue" and Claude will call Merlin\'s tools directly.';
    } else if (eligibleHosts[0] === 'Claude Code') {
      messageDetail = 'Merlin can register itself as a tool in Claude Code.\n\nClaude Code requires per-project opt-in for security, so we\'ll ask you to pick the project folder to enable Merlin in.\n\nAfter this, Claude Code can call Merlin\'s tools directly from that project.';
    } else if (eligibleHosts[0] === 'Codex') {
      messageDetail = 'Merlin can register itself as a tool in the OpenAI Codex CLI.\n\nAfter this, you can ask Codex to "make a Meta ad" or "show last week\'s revenue" and Codex will call Merlin\'s tools directly. Your config is at ~/.codex/config.toml.';
    } else {
      messageDetail = 'Merlin can register itself with your installed MCP clients.';
    }

    const result = await dialog.showMessageBox(win || null, {
      type: 'question',
      title: 'Use Merlin from your AI client?',
      message: 'Connect Merlin to ' + (eligibleHosts.length >= 2 ? 'your AI clients.' : eligibleHosts[0] + '.'),
      detail: messageDetail + '\n\nYour API keys never leave Merlin\'s encrypted vault — the AI client only sees tool inputs and outputs, the same boundary as the in-app chat.',
      buttons,
      defaultId: 0,
      cancelId: actions.indexOf('skip'),
      noLink: true,
    });
    response = result && result.response;
  } catch (err) {
    console.warn('[mcp-autoconfig] dialog failed:', err && err.message);
    return;
  }

  const action = actions[response];
  let didAnyApply = false;
  let didAnyClaudeApply = false;
  let didCodexApply = false;

  if (action === 'desktop' || action === 'both' || action === 'all') {
    // applyRegistration writes the 'added' decision sentinel internally
    // on success — we don't need to also call writeDecision below.
    const out = cdcMod.applyRegistration({ stateDir, configPath, merlinEntry });
    if (out.ok) { didAnyApply = true; didAnyClaudeApply = true; }
    if (!out.ok) {
      try {
        await dialog.showMessageBox(win || null, {
          type: 'warning',
          title: 'Could not update Claude Desktop config',
          message: 'Merlin was unable to register itself with Claude Desktop.',
          detail: out.error || 'Unknown error.',
          buttons: ['OK'],
        });
      } catch {}
    }
  }

  if (action === 'code' || action === 'both' || action === 'all') {
    const ccOut = await applyClaudeCodeFlow(cdcMod, paths);
    if (ccOut && ccOut.ok) { didAnyApply = true; didAnyClaudeApply = true; }
  }

  if ((action === 'codex' || action === 'all') && codexEligible) {
    const codexOut = codexMod.applyCodexRegistration({
      stateDir,
      configPath: codexConfigPath,
      merlinBody: codexMerlinBody,
    });
    if (codexOut && codexOut.ok) { didAnyApply = true; didCodexApply = true; }
    if (codexOut && !codexOut.ok) {
      try {
        await dialog.showMessageBox(win || null, {
          type: 'warning',
          title: 'Could not update Codex config',
          message: 'Merlin was unable to register itself with Codex.',
          detail: codexOut.error || 'Unknown error.',
          buttons: ['OK'],
        });
      } catch {}
    }
  }

  // Gitar PR #163 follow-up (2026-04-29, two findings landed together):
  //
  // (a) Code-only success must persist an 'added' decision so the
  //     autoprompt doesn't re-fire every launch within this major
  //     (Desktop installed but unregistered → shouldPrompt would
  //     fire forever otherwise). The original 2026-04-29 attempt
  //     gated this on `action === 'code'` only, which left a hole:
  //     `action === 'both'` with Desktop-write-failure + Code-write-
  //     success would also write no sentinel.
  // (b) applyRegistration writes 'added' without a major stamp.
  //     Combined with the new `already-added-this-major` rule's
  //     legacy-fallback (treats missing major as currentMajor), a
  //     v1.20.5+ Desktop-only registration would PERMANENTLY suppress
  //     the prompt — even on a major bump where we WANT to re-offer
  //     enablement.
  //
  // Both issues fixed by broadening the writeDecision guard here to
  // `didAnyApply` (covers code-only, both, AND desktop-only) and
  // always stamping the major. writeDecision is last-writer-wins:
  // applyRegistration's un-stamped decision gets overwritten by this
  // stamped one on the desktop path.
  // Stamp per-client decision sentinels so the autoprompt doesn't
  // re-fire within the same major. Claude and Codex use SEPARATE
  // sentinels — a user may add Codex now and Claude later (or vice
  // versa) on a future launch.
  if (didAnyClaudeApply) {
    try { cdcMod.writeDecision(stateDir, 'added', { major: currentMajor }); } catch {}
  }
  if (didCodexApply) {
    try { codexMod.writeCodexDecision(stateDir, 'added', { major: currentMajor }); } catch {}
  }

  if (action === 'skip') {
    // Skip applies to whatever offer is on screen — both Claude and
    // Codex sentinels get the same skipped-this-major mark so we don't
    // re-pester the user this version. They re-prompt on the next
    // major bump.
    cdcMod.recordSkip(stateDir, currentMajor, false);
    if (codexMod) try { codexMod.recordCodexSkip(stateDir, currentMajor, false); } catch {}
  } else if (action === 'never') {
    cdcMod.recordSkip(stateDir, currentMajor, true);
    if (codexMod) try { codexMod.recordCodexSkip(stateDir, currentMajor, true); } catch {}
  }
}

// No invoker yet: reserved for the MCP autoconfig UI. Remove if still unwired at the next audit.
// IPC: renderer-driven "Add to Claude Desktop" button (Sidecar status
// panel in the magic tab). Same merge logic as the autoprompt; never
// asks for consent again. Returns { ok, changed?, error?, registered }.
ipcMain.handle('mcp-autoconfig-add', async () => {
  if (!app.isPackaged) {
    return { ok: false, error: 'Sidecar autoconfig is only available in packaged builds.' };
  }
  const paths = resolveSidecarPaths();
  if (!paths) return { ok: false, error: 'autoconfig module not available' };
  const { cdcMod, merlinEntry, configPath } = paths;
  const out = cdcMod.applyRegistration({ stateDir, configPath, merlinEntry });
  out.registered = cdcMod.isRegistered({ configPath, merlinEntry });
  return out;
});

// IPC: renderer-driven "Add to Claude Code" button. Opens the
// directory picker so the user picks which project folder to enable
// Merlin in, then writes BOTH .mcp.json AND ~/.claude.json atomically.
// Returns { ok, changed?, mcpJsonPath?, claudeJsonPath?, projectKey?, error? }.
ipcMain.handle('mcp-autoconfig-add-claude-code', async () => {
  if (!app.isPackaged) {
    return { ok: false, error: 'Sidecar autoconfig is only available in packaged builds.' };
  }
  const paths = resolveSidecarPaths();
  if (!paths) return { ok: false, error: 'autoconfig module not available' };
  return await applyClaudeCodeFlow(paths.cdcMod, paths);
});

// IPC: renderer-driven "Add to Codex" button. Atomically merges the
// Merlin entry into ~/.codex/config.toml. Same merge-or-no-op semantics
// as the Claude Desktop handler. Returns { ok, changed?, configPath?, error? }.
ipcMain.handle('mcp-autoconfig-add-codex', async () => {
  if (!app.isPackaged) {
    return { ok: false, error: 'Sidecar autoconfig is only available in packaged builds.' };
  }
  const paths = resolveSidecarPaths();
  if (!paths) return { ok: false, error: 'autoconfig module not available' };
  if (!paths.codexMod || !paths.codexMerlinBody) {
    return { ok: false, error: 'Codex autoconfig module not available in this build.' };
  }
  return paths.codexMod.applyCodexRegistration({
    stateDir,
    configPath: paths.codexConfigPath,
    merlinBody: paths.codexMerlinBody,
  });
});

// IPC: renderer query — what's the sidecar status across BOTH clients?
//
// Return shape (v1.20.4 — extended for Claude Code):
//   {
//     desktop: { configured: bool, configPath: string },
//     code:    { configured: bool, claudeJsonPath: string,
//                projects: [{ path: string, enabled: bool }, ...] },
//     socketAlive: bool,
//     shimPath:    string,
//     // Backward compat with v1.20.0 callers (a v1.20.0 renderer still
//     // looks for `registered`):
//     registered:  bool,   // alias for desktop.configured
//     configPath:  string, // alias for desktop.configPath
//   }
ipcMain.handle('mcp-autoconfig-status', async () => {
  const paths = resolveSidecarPaths();
  if (!paths) {
    return {
      desktop: { configured: false, configPath: '' },
      code: { configured: false, claudeJsonPath: '', projects: [] },
      codex: { configured: false, configPath: '', installed: false },
      socketAlive: false,
      shimPath: '',
      registered: false,
      configPath: '',
      overridesActive: false,
    };
  }
  const {
    cdcMod, codexMod, shimPath, merlinEntry, configPath, claudeJsonPath,
    codexMerlinBody, codexConfigPath, overridesActive,
  } = paths;
  const desktopRegistered = cdcMod.isRegistered({ configPath, merlinEntry });
  let codeProjects = [];
  try {
    codeProjects = cdcMod.listClaudeCodeProjectsStatus({ stateDir, claudeJsonPath, merlinEntry });
  } catch (err) {
    console.warn('[mcp-autoconfig] listClaudeCodeProjectsStatus failed:', err && err.message);
  }
  const codeConfigured = codeProjects.some((p) => p.enabled);
  let codexConfigured = false;
  let codexInstalled = false;
  if (codexMod && codexMerlinBody) {
    try {
      codexConfigured = codexMod.isRegisteredCodex({ configPath: codexConfigPath, merlinBody: codexMerlinBody });
      codexInstalled = codexMod.detectInstalledCodex();
    } catch (err) {
      console.warn('[mcp-autoconfig] codex status check failed:', err && err.message);
    }
  }
  const socketAlive = !!(_mcpIpcEndpoint && _mcpIpcEndpoint.server && _mcpIpcEndpoint.server.listening);
  return {
    desktop: { configured: desktopRegistered, configPath },
    code: { configured: codeConfigured, claudeJsonPath, projects: codeProjects },
    codex: { configured: codexConfigured, configPath: codexConfigPath, installed: codexInstalled },
    socketAlive,
    shimPath,
    overridesActive,
    // Backward-compat aliases for v1.20.0 callers.
    registered: desktopRegistered,
    configPath,
  };
});

// Single instance lock — prevent multiple windows
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.exit(0); } // exit(0) is synchronous — quit() is async and flashes a taskbar icon before closing

// macOS delivers merlin://… via open-url. This fires BEFORE whenReady on cold
// start when the user clicks a deep-link that launches the app, so we buffer.
app.on('open-url', (event, url) => {
  event.preventDefault();
  deliverDeepLink(url);
});

app.on('second-instance', (_event, argv) => {
  // Windows / Linux deliver merlin://… as the last argv entry when the OS
  // hands the URL to an already-running instance.
  try {
    const urlArg = Array.isArray(argv) ? argv.find((a) => typeof a === 'string' && /^merlin:\/\//i.test(a)) : null;
    if (urlArg) deliverDeepLink(urlArg);
  } catch {}
  if (win && !win.isDestroyed()) {
    win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(async () => {
  installApplicationMenu();
  // Prewarm Kokoro TTS immediately — spawns the utility process and loads
  // the model + weights so the first user-triggered speak skips the
  // ~700 ms-to-2 s init cost and goes straight to synthesis. Fires NOW
  // (no setTimeout) because the utility process runs on its own thread and
  // does not contend with first-paint work on the main thread; the old
  // 1.5 s delay was just unused warmup runway. The filler-cache prewarm
  // still runs below in the main lifecycle block — that one chains
  // onto ensureTtsReady(), which is idempotent, so the second call
  // converges on this same worker without double-spawning.
  // Errors are swallowed; if prewarm fails the on-demand speak-text handler
  // surfaces the real error when the user actually invokes voice.
  ensureTtsReady().catch(() => {});
  // First-launch auto-claim of a pending referral (stashed under the
  // user's download-click IP by the landing page). One-shot + gated by
  // a sentinel file — see tryAutoClaimPendingReferral for gating logic.
  // Delayed to let the renderer load first so the success toast lands.
  setTimeout(() => { tryAutoClaimPendingReferral().catch(() => {}); }, 3000);
  // ── Deferred-update safety net (Windows only) ───────────────
  //
  // Auto-update stages `app.asar.update` and writes `update-swap.cmd`, then
  // fires an in-toast "Restart" button that runs the swap script via the
  // `restart-app` IPC. If the user dismisses the toast and restarts Merlin
  // some other way (taskbar/desktop shortcut/Ctrl+Q), the swap never runs
  // and the app boots with the OLD asar while version.json reads the NEW
  // version — producing a half-updated install where new features (mic
  // button, fixed perf-bar copy, etc.) are missing but the titlebar says
  // they're there.
  //
  // This safety net detects a staged asar at launch, spawns the swap
  // script, and exits immediately. The swap script waits 2s (during which
  // this process releases its file handles), moves the .update file over
  // app.asar, and relaunches Merlin — completing the update transparently.
  //
  // Mac disabled: mutating files inside a signed .app bundle breaks the
  // code signature. Mac updates go through a DMG reinstall path instead.
  if (process.platform === 'win32' && app.isPackaged) {
    try {
      const stagedAsar = path.join(appInstall, 'app.asar.update');
      let stagedStat = null;
      try { stagedStat = fs.statSync(stagedAsar); } catch {}
      // Minimum size guard: a truncated download (< 500 KB) is garbage.
      // Nuke it so the next auto-update check can re-stage a clean copy.
      if (stagedStat && stagedStat.size < 500 * 1024) {
        try { fs.unlinkSync(stagedAsar); } catch {}
        stagedStat = null;
      }
      if (stagedStat) {
        let swapScript = path.join(appInstall, 'update-swap.cmd');
        const asarPath = path.join(appInstall, 'app.asar');
        const exePath = process.execPath;
        // If the original swap script got deleted somehow, regenerate it
        // inline so the safety net still works on its own.
        if (!fs.existsSync(swapScript)) {
          try {
            // Same shape as the main swap script — see REGRESSION GUARD
            // in installUpdateFromLatestRelease for the rationale behind
            // `ping` over `timeout` and `>nul 2>&1` on the start line.
            fs.writeFileSync(swapScript, [
              '@echo off',
              // Same wait-for-exit gate as the primary swap script — this
              // runs while the app is still exiting, so the move must not
              // fire until zero Merlin.exe remain.
              'set WAIT_TRIES=0',
              ':wait_exit',
              `for /f %%a in ('tasklist /fi "imagename eq Merlin.exe" /nh 2^>nul ^| find /c "Merlin.exe"') do set MERLIN_PROCS=%%a`,
              'if "%MERLIN_PROCS%"=="0" goto do_swap',
              'set /a WAIT_TRIES+=1',
              'if %WAIT_TRIES% geq 15 goto force_kill',
              'ping -n 3 127.0.0.1 >nul 2>&1',
              'goto wait_exit',
              ':force_kill',
              'taskkill /F /IM Merlin.exe >nul 2>&1',
              'ping -n 3 127.0.0.1 >nul 2>&1',
              ':do_swap',
              `move /Y "${stagedAsar}" "${asarPath}"`,
              `start "" "${exePath}" >nul 2>&1`,
              `del "%~f0"`,
            ].join('\r\n'));
          } catch (e) {
            console.error('[update-safety-net] regenerate swap script failed:', e.message);
            swapScript = null;
          }
        }
        if (swapScript) {
          const { spawn } = require('child_process');
          console.log('[update-safety-net] staged asar detected, running swap script');
          try {
            spawn('cmd.exe', ['/c', swapScript], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
            app.exit(0);
            return;
          } catch (e) {
            console.error('[update-safety-net] swap spawn failed:', e.message);
            // Fall through to normal startup — better degraded v1.0.6 than crashed boot
          }
        }
      }
    } catch (err) {
      console.error('[update-safety-net]', err.message);
    }
  }

  // macOS About panel
  if (process.platform === 'darwin') {
    app.setAboutPanelOptions({
      applicationName: 'Merlin',
      applicationVersion: getCurrentVersion(),
      copyright: '© Oath Games',
    });
  }

  // Kick off the engine ensure + version check BEFORE createWindow. This
  // sets _startupChecksPromise so the very first refresh-perf IPC from the
  // renderer (which could fire as soon as the window's HTML loads) can
  // await it instead of racing past it onto a stale binary. The onProgress
  // callback is safe to invoke before `win` exists — it null-checks — so
  // any engine-status messages produced before window creation are quietly
  // dropped (acceptable: they're toast notifications, not load-bearing).
  kickoffStartupChecks((msg) => {
    if (win && !win.isDestroyed()) win.webContents.send('engine-status', msg);
  });

  // Workspace sync MUST run before createWindow / pre-warm. It copies the
  // installed versions of .claude/commands/*.md, .claude/settings.json, and
  // .claude/hooks/block-api-bypass.js into appRoot on upgrade. The SDK
  // subprocess reads those files when it spawns (pre-warm fires ~100–300 ms
  // after the window paints, see renderer.js init()) — if sync hasn't run,
  // an upgrade-day launch would spin up against stale commands and hook
  // rules until the next restart. Common case is a ~5 ms version-match
  // no-op, so keeping this synchronous costs nothing on non-upgrade days.
  try {
    syncWorkspaceFromInstalledResources();
  } catch (err) {
    console.error('[workspace-sync]', err.message);
  }

  // REGRESSION GUARD (2026-05-03, mac-persistence-rsi): bootstrapWorkspace
  // MUST run BEFORE createWindow so the window's ready-to-show handler
  // (line ~1710) sees the canonical post-bootstrap state when computing
  // isFirstRun. The prior shape — `await createWindow(); setTimeout(boot, 500)`
  // — left a 500ms race window during which a fast-clicking user (or a
  // cached-window-paint launch) could trip the welcome flow against an
  // un-bootstrapped workspace and land in the re-onboarding loop. Move
  // bootstrap UP. It's now synchronous + verified (Node-native cpSync, no
  // child-process callback chain) so it costs ~5-50 ms on a return launch
  // (skip-existing) and ~200-800 ms on a true first launch. Both are
  // well under the prior 500ms timeout, so the "Not Responding" comment
  // the old code carried is no longer applicable.
  try { bootstrapWorkspace(); } catch (e) {
    console.error('[workspace] bootstrap threw:', e.message);
    try { appendErrorLog(`${new Date().toISOString()} [workspace] bootstrap threw: ${e.message}\n`); } catch {}
  }

  // REGRESSION GUARD (2026-05-09, binary-update-rsi):
  // Hydrate the canonical user-writable binary location from
  // install-local on every launch (idempotent; no-op when canonical is
  // already at-or-above install-local's version). Then sweep stale
  // binaries from legacy locations (workspace, os.tmpdir orphans,
  // installer-stage tmp files). Both run AFTER bootstrapWorkspace so
  // appInstall is guaranteed to be valid, BEFORE createWindow so
  // getBinaryPath() returns the right answer for any spawn the
  // window's first paint triggers (SDK preflight, connection probe,
  // etc.). Either failing is non-fatal — getBinaryPath() falls
  // through to install-local and the user still launches.
  try {
    const hydrateResult = await binaryPaths.hydrateCanonicalBinary({
      appInstall,
      getBinaryVersionAt,
      log: (msg) => {
        console.log(msg);
        try { appendErrorLog(`${new Date().toISOString()} ${msg}\n`); } catch {}
      },
    });
    if (hydrateResult && hydrateResult.hydrated) {
      console.log('[binary-paths] canonical hydrated:', hydrateResult.target);
    }
  } catch (e) {
    console.error('[binary-paths] hydration threw (non-fatal):', e.message);
    try { appendErrorLog(`${new Date().toISOString()} [binary-paths] hydration threw: ${e.message}\n`); } catch {}
  }

  try {
    const cleanupResult = binaryPaths.cleanupOrphanBinaries({
      appRoot,
      log: (msg) => {
        console.log(msg);
        try { appendErrorLog(`${new Date().toISOString()} ${msg}\n`); } catch {}
      },
    });
    if (cleanupResult && cleanupResult.deleted.length > 0) {
      console.log('[binary-paths] orphan-cleanup deleted', cleanupResult.deleted.length, 'file(s)');
    }
  } catch (e) {
    console.error('[binary-paths] orphan-cleanup threw (non-fatal):', e.message);
    try { appendErrorLog(`${new Date().toISOString()} [binary-paths] orphan-cleanup threw: ${e.message}\n`); } catch {}
  }

  // REGRESSION GUARD (2026-05-10, mac-app-bundle-cleanup):
  // Mac users reported every update produces /Applications/Merlin 2.app,
  // Merlin 3.app, etc. instead of replacing the existing bundle.
  // Two failure modes feed the same UX: (a) /update's hdiutil+ditto
  // in-place replace fails for some reason and falls back to `open <dmg>`,
  // user drags Merlin.app → Finder "Keep Both" → Merlin 2.app; (b) user
  // downloads from merlingotme.com manually and drags every time, same
  // Keep Both behavior. Self-healing fix: scan /Applications for the
  // strict pattern `^Merlin( \d+)?\.app$` on every launch, keep the
  // running app, delete the rest. Bundle-identifier match guards against
  // any unrelated third-party "Merlin"-named app.
  // No-op on Windows / Linux. Best-effort — never blocks app launch.
  try {
    const macCleanupResult = binaryPaths.cleanupOrphanMacAppBundles({
      runningExePath: app.getPath('exe'),
      log: (msg) => {
        console.log(msg);
        try { appendErrorLog(`${new Date().toISOString()} ${msg}\n`); } catch {}
      },
    });
    if (macCleanupResult && macCleanupResult.deleted && macCleanupResult.deleted.length > 0) {
      console.log('[binary-paths] mac-app cleanup deleted', macCleanupResult.deleted.length, 'orphan bundle(s)');
    }
  } catch (e) {
    console.error('[binary-paths] mac-app cleanup threw (non-fatal):', e.message);
    try { appendErrorLog(`${new Date().toISOString()} [binary-paths] mac-app cleanup threw: ${e.message}\n`); } catch {}
  }

  await createWindow();

  // REGRESSION GUARD (2026-05-09, binary-update-rsi):
  // If a previous /update wrote to a JS module that's loaded into
  // require.cache, it left behind a pending-restart marker. Now that
  // we're in a fresh process, the just-written module IS loaded —
  // clear the marker. Until we clear it, surface a banner to the
  // renderer so the user knows the previous /update applied; this
  // closes the case where a user ran /update in a previous session,
  // closed Merlin without restarting, and now reopens — they'd
  // otherwise see no indication that the prior update is now active.
  try {
    const pending = binaryPaths.readPendingRestartMarker(stateDir);
    if (pending) {
      // We're in a fresh process — the cached modules are no longer
      // stale. Clear the marker. Best-effort; if delete fails, the
      // marker hangs around until next launch (idempotent: re-clearing
      // is fine).
      binaryPaths.clearPendingRestartMarker(stateDir);
      // Optional one-time toast: "Update applied: vX.Y.Z is now
      // running". The renderer subscribes to update-applied IPC and
      // renders a brief success toast. If the renderer ignores it,
      // no harm done.
      try {
        if (win && !win.isDestroyed()) {
          win.webContents.send('update-applied', {
            toVersion: pending.toVersion,
            fromVersion: pending.fromVersion,
            files: pending.files,
          });
        }
      } catch {}
      console.log('[update] cleared pending-restart marker; running v' + pending.toVersion);
    }
  } catch (e) {
    console.warn('[update] pending-restart marker check failed (non-fatal):', e.message);
  }

  // Warmup-perf: move the idempotent migrations off the critical path. These
  // only touch user state files (tokens, vault, legacy skills/results, stray
  // brand files) — nothing the SDK preflight reads — so they're safe to run
  // after the window paints. Fast no-op on return launches (each has its own
  // "already migrated" guard); real first-run cost is ~50–300 ms aggregate.
  setTimeout(() => {
    // Migrate global tokens to per-brand (runs once, idempotent)
    try { migratePerBrand(); } catch (err) { console.error('[migration]', err.message); }
    // Migrate plaintext tokens to vault (runs once, idempotent)
    try { migrateTokensToVault(); } catch (err) { console.error('[vault-migration]', err.message); }
    // Rewrite legacy SKILL.md files to the brand-locked v2 format
    try { migrateLegacySkills(); } catch (err) { console.error('[skill-migration]', err.message); }
    // Move orphaned dashboard files from legacy .claude/tools/results/
    try { migrateLegacyResultsDir(); } catch (err) { console.error('[legacy-results-migration]', err.message); }
    // Recover brand files stranded by the tmp-config projectRoot bug
    try { migrateStrayBrandFiles(); } catch (err) { console.error('[stray-brand-migration]', err.message); }
    // Vault-or-delete stale plaintext brand configs stranded in StateDir by
    // the workspace split migration (every boot, see brand-config-sweep.js)
    try { sweepStaleBrandConfigsOnBoot(); } catch (err) { console.error('[brand-config-sweep]', err.message); }
    // Same boot slot, same reasoning: a vault repair that runs before any
    // platform call, so the first TrendTrack/fal/Slack call of the session
    // resolves against a corrected _global rather than failing empty.
    try { migrateUniversalKeysToGlobal(); } catch (err) { console.error('[vault]', err.message); }
    // Sidecar IPC endpoint at boot, AFTER the vault migrations so the first
    // external tool call resolves against migrated credentials. Not gated on
    // a chat session. REGRESSION GUARD (2026-10-05, ipc-boot) above
    // buildMcpCtx.
    bootMcpIpcEndpoint();
  }, 600);

  // Start the briefing watcher now that appRoot is guaranteed to exist and
  // `win` is set (notification click handlers focus it). Cheap, non-blocking:
  // one fs.watch on appRoot plus a ~50-byte Map per tracked briefing.
  try { startBriefingNotifier(); } catch (err) {
    appendErrorLog(`${new Date().toISOString()} [briefing-notifier] startup failed: ${err.message}\n`);
  }

  // Claude Desktop / MCP-client autoconfig prompt. Fires once per
  // major version (or "never" if the user opted out). Delayed 4s so
  // the chat UI has finished its first paint before a modal grabs
  // focus. Dialog runs on the renderer's win, but degrades gracefully
  // if win is gone.
  setTimeout(() => {
    maybePromptClaudeDesktopAutoconfig().catch((err) => {
      console.warn('[mcp-autoconfig] prompt failed (non-fatal):', err && err.message);
    });
  }, 4000);

  // Chain filler-cache prewarm onto the TTS-ready promise kicked off at the
  // top of app.whenReady(). ensureTtsReady() is idempotent — this call
  // converges on the same worker without double-spawning the utility
  // process. Fires immediately (no setTimeout): the TTS worker is already
  // loading on its own thread by now, and prewarmFillers just awaits that
  // promise before synthing a handful of ≤200-byte fillers whose output
  // lives in the same on-disk kokoro-cache that real speech will hit —
  // there is no main-thread first-paint contention to protect against.
  ensureTtsReady()
    .then(() => prewarmFillers())
    .catch((err) => {
      // First-launch network failure is expected and non-fatal — the next
      // actual speak-text call will retry with the full error surface.
      // Fillers are optional; a missing cache degrades gracefully to silence.
      console.warn('[tts] prewarm failed (will retry on first speak):', err && err.message ? err.message : err);
    });

  // macOS: Cmd+Q should actually quit (set forceQuit so close handler allows it)
  app.on('before-quit', () => {
    forceQuit = true;
    // Kill any running Merlin.exe child processes to prevent zombies
    for (const child of activeChildProcesses) {
      try { child.kill(); } catch {}
    }
    activeChildProcesses.clear();
    if (briefingWatcher) { try { briefingWatcher.close(); } catch {} briefingWatcher = null; }
    if (resultsWatcher) { try { resultsWatcher.stop(); } catch {} resultsWatcher = null; }
    // Clear long-lived update-check timers so teardown doesn't race with
    // a late tick. Pre-fix the raw setInterval handle was leaked through
    // quit teardown and could race with HTTPS teardown (EPIPE in logs).
    if (_updateCheckFirstTimeout) { clearTimeout(_updateCheckFirstTimeout); _updateCheckFirstTimeout = null; }
    if (_updateCheckInterval)     { clearInterval(_updateCheckInterval);   _updateCheckInterval = null; }
    // Same teardown-race rationale: a late watchdog/poll/reconcile tick during a
    // prolonged quit spawns children or fires HTTPS mid-teardown (EPIPE, hung quit).
    if (_tokenWatchdogInterval)    { clearInterval(_tokenWatchdogInterval);    _tokenWatchdogInterval = null; }
    if (_oauthPendingPollInterval) { clearInterval(_oauthPendingPollInterval); _oauthPendingPollInterval = null; }
    if (_reconcileInterval)        { clearInterval(_reconcileInterval);        _reconcileInterval = null; }
    // §G7 — Stop the JobStore's periodic prune timer so the event loop
    // doesn't hold the process open past before-quit. Safe to call
    // multiple times (JobStore.shutdown is idempotent) and safe when
    // there's no jobStore (tests, failed MCP init) — the guarded chain
    // returns undefined.
    try {
      if (_lastMcpCtx && _lastMcpCtx.jobStore && typeof _lastMcpCtx.jobStore.shutdown === 'function') {
        _lastMcpCtx.jobStore.shutdown();
      }
    } catch (e) {
      console.error('[before-quit] jobStore.shutdown failed:', e && e.message);
    }
    // Tear down the sidecar IPC endpoint (closes socket, removes the
    // socket file on Unix, deletes the token file). Stale tokens from
    // a crashed previous run are also cleaned up by start() on the next
    // launch — this is just the clean-shutdown path.
    try {
      if (_mcpIpcEndpoint && typeof _mcpIpcEndpoint.stop === 'function') {
        _mcpIpcEndpoint.stop();
      }
    } catch (e) {
      console.error('[before-quit] mcp-ipc stop failed:', e && e.message);
    }
    _mcpIpcEndpoint = null;
    _lastMcpCtx = null;
    // Chat threads are held in memory with a debounced async flush
    // (threads.js, 2026-07-11 audit fix). The event loop may never run
    // that pending flush once quit starts: persist synchronously NOW so
    // the last debounce window of bubbles / sessionId updates survives.
    try { threads.flushSync(appRoot); } catch (e) {
      console.error('[before-quit] threads flush failed:', e && e.message);
    }
  });

  // REGRESSION GUARD (2026-04-14, Codex P2 #4 — silent auto-start):
  // First-install default is OFF. A previous version defaulted new
  // installs to openAtLogin=true, which silently enrolled every
  // freshly-installed Merlin into persistent background behavior
  // before the user had even finished the ToS screen. Combined with
  // the close-to-tray handler below, that meant a brand-new Mac or
  // Windows user shut the window, restarted their machine, and found
  // Merlin quietly running in their tray with no memory of opting in.
  //
  // Opt-in only: the user must explicitly enable "Start at login" from
  // the tray menu or settings panel. If you are tempted to "help new
  // users" by defaulting this to true again, read the Codex report
  // first — this is a consent-pattern rule, not a convenience toggle.
  if (app.isPackaged) {
    try {
      const startupPref = readConfig().startAtLogin;
      const shouldStart = startupPref === true; // explicit opt-in only
      app.setLoginItemSettings({ openAtLogin: shouldStart, openAsHidden: true });
    } catch {}
  }

  // PERF/HYGIENE: track the timer handles so before-quit can clear them.
  // Without cleanup, a 30-min interval continues firing during a prolonged
  // quit (unfinished IPC drains, tray-close → menu-quit races) and can
  // trigger an outbound HTTPS request to GitHub while Electron is tearing
  // down — surfacing as an EPIPE in logs and, occasionally, a hung quit.
  _updateCheckFirstTimeout = setTimeout(checkForUpdates, 10000);
  // Check every 30 minutes — short enough that users on the demo path see
  // new releases within half an hour without needing to restart.
  _updateCheckInterval = setInterval(checkForUpdates, 30 * 60 * 1000);

  // ── Token auto-refresh watchdog ──────────────────────────────────────
  // Every 4 hours, fire a `watchdog-check` against each brand's config.
  // Binary init runs MaybeRenewAllTokens for us — that sweeps Meta (via
  // fb_exchange_token) plus every refresh-token platform (TikTok, Google,
  // LinkedIn, Reddit, Etsy, Amazon) and rotates any token inside its
  // renewal threshold. This is the safety net for idle users who launch
  // the app, leave it open overnight, and don't fire any ad-management
  // action — without the heartbeat those tokens would expire silently and
  // the next morning's dashboard pull would see no platforms connected.
  //
  // 4h is the cadence we landed on: Meta's `fb_exchange_token` still
  // refuses requests once the original token expires, so we need to beat
  // the 60-day window by at least one sweep; Google/Reddit/Etsy/Amazon
  // all have 1h access tokens — in the idle-user scenario the reactive
  // 401 path covers those, so 4h is "cheap insurance" rather than the
  // primary defense.
  const runTokenWatchdog = async () => {
    const binaryPath = getBinaryPath();
    try { fs.accessSync(binaryPath); } catch { return; }
    const globalConfigPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
    try { fs.accessSync(globalConfigPath); } catch { return; }
    const { execFile } = require('child_process');

    // Enumerate brand directories. The global scope (no brand) is swept
    // too because service-level OAuth tokens (Slack bot, Discord bot) and
    // pre-brand connections live there under "_global".
    const brandsDir = path.join(appRoot, 'assets', 'brands');
    let brands = [];
    try {
      // REGRESSION GUARD (2026-08-29, ghost-brand-directory incident): the
      // watchdog used to sweep EVERY directory here, so it fired
      // watchdog-check against a ghost brand every 4 hours and the
      // resulting activity.jsonl heartbeat kept the ghost's mtime as fresh
      // as the real brand's for nine days. Only real brands get swept.
      brands = listBrandDirs(brandsDir);
    } catch {}

    const scopes = [null, ...brands]; // null = global config sweep
    for (const brand of scopes) {
      let configPath = globalConfigPath;
      let isTmpConfig = false;
      if (brand) {
        try {
          // REGRESSION GUARD (2026-06-30, cross-brand leak sweep): STRICT config
          // only. readBrandConfig would merge the global legacy Meta/TikTok/etc.
          // token into THIS brand's watchdog-check, and the Go binary's
          // MaybeRenewAllTokens would then treat another brand's (or a legacy
          // global) token as this brand's and persist the renewed value into the
          // wrong brand's vault namespace — actively propagating Brand A's
          // credential into Brand B. buildStrictBrandConfig strips all BRAND_KEYS
          // from the global base so a brand only ever renews tokens it actually owns.
          const cfg = buildStrictBrandConfig(brand);
          if (!cfg || Object.keys(cfg).length === 0) continue;
          // Follows the same tmp-config placement rule as refresh-live-ads
          // — must live inside .claude/tools/ so the binary's projectRoot
          // derivation resolves back to appRoot. See the REGRESSION GUARD
          // comment in refresh-live-ads for the full incident.
          const toolsDir = path.join(appRoot, '.claude', 'tools');
          try { fs.mkdirSync(toolsDir, { recursive: true }); } catch {}
          const tmpPath = path.join(toolsDir, `.merlin-config-tmp-${require('crypto').randomBytes(16).toString('hex')}.json`);
          fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
          configPath = tmpPath;
          isTmpConfig = true;
        } catch { continue; }
      }
      const cmdObj = { action: 'watchdog-check' };
      if (brand) cmdObj.brand = brand;
      try {
        await new Promise((resolve) => {
          const child = execFile(binaryPath, ['--config', configPath, '--cmd', JSON.stringify(cmdObj)], {
            timeout: 60000, cwd: appRoot, windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
          }, () => resolve());
          activeChildProcesses.add(child);
          child.on('exit', () => activeChildProcesses.delete(child));
        });
      } catch {}
      if (isTmpConfig) { try { fs.unlinkSync(configPath); } catch {} }
    }
  };

  setTimeout(runTokenWatchdog, 60 * 1000);
  _tokenWatchdogInterval = setInterval(runTokenWatchdog, 4 * 60 * 60 * 1000);

  // §3.9 — OAuth pending-flow chip poller. Cluster-D landed the persistence
  // + `oauth-pending-list` / `oauth-resume` actions (7f00e6e). Here we poll
  // every 30s while the window is visible and push the result to the
  // renderer on the `oauth-pending` IPC channel. Renderer renders a chip
  // row in the connections panel; click invokes `oauth-resume` via the
  // existing mcp tool surface.
  //
  // Poll semantics:
  //   - Only poll when the window exists and is visible. No-ops otherwise
  //     (hidden window, post-quit, first 3s after launch).
  //   - Errors are swallowed — missing binary / first-launch / no config
  //     all produce an empty pending list via the Go binary. A failure
  //     means we just don't emit this tick.
  //   - A single inflight poll is guarded via `_oauthPendingInflight` so a
  //     slow 30s tick never overlaps the next.
  // REGRESSION GUARD (2026-05-10, BUG-H006): runOAuthPendingPoll AUDITED.
  // This poll is a SINGLE binary invocation (`oauth-pending-list`) — the Go
  // binary aggregates all platforms in-process and returns one consolidated
  // `pending[]` payload. There is no client-side per-platform fan-out here,
  // so no Promise.all parallelism is needed. The 30s cadence is fine: the
  // chip UI is only rendered when the connections panel is open (data is
  // free if the user never looks). The `_oauthPendingInflight` flag below
  // guards against overlapping ticks if a single poll exceeds 30s.
  // If a future refactor splits this into per-platform calls, switch to
  // Promise.all per the BATCH > PARALLEL > SERIAL standard in CLAUDE.md.
  let _oauthPendingInflight = false;
  // Cheap stat-gate (2026-07-11 audit fix): the 30s cadence alone meant
  // ~2,880 binary spawns/day even with zero pending flows. The gate stats
  // the binary's pending-state file (.merlin-oauth-pending.json: flat
  // StateDir on new installs, legacy .claude/tools nesting on old ones) and
  // skips the spawn when the file is absent, or when its mtime is unchanged
  // since the last empty result after 3 consecutive empty polls. Forced
  // polls (oauth-pending-refresh IPC, OAuth flow start via runOAuthFlow)
  // always punch through. Visibility gating below is unchanged.
  _oauthPendingGate = require('./oauth-pending-gate').createOAuthPendingGate({
    candidates: [
      stateFile('.merlin-oauth-pending.json'),
      path.join(appRoot, '.claude', 'tools', '.merlin-oauth-pending.json'),
    ],
  });
  const runOAuthPendingPoll = async (opts) => {
    if (opts && opts.force && _oauthPendingGate) _oauthPendingGate.force();
    if (_oauthPendingInflight) return;
    if (!win || win.isDestroyed() || !win.isVisible || !win.isVisible()) return;
    const binaryPath = getBinaryPath();
    try { fs.accessSync(binaryPath); } catch { return; }
    // Match the watchdog's config path convention so the binary resolves the
    // same projectRoot + StateDir. Cluster-D writes `.merlin-oauth-pending.json`
    // next to this config so the readback lives under StateDir automatically.
    const globalConfigPath = path.join(appRoot, '.claude', 'tools', 'merlin-config.json');
    try { fs.accessSync(globalConfigPath); } catch {
      // No config yet → no possible pending OAuth. Still push an empty
      // result so the renderer can clear any stale chips.
      try { win.webContents.send('oauth-pending', { pending: [], checkedAt: Date.now() }); } catch {}
      return;
    }
    const gateDecision = _oauthPendingGate.shouldSpawn();
    if (!gateDecision.spawn) {
      // Pending file absent, or provably unchanged since the last empty
      // result: no possible pending OAuth. Push an empty result so the
      // renderer clears stale chips, exactly like the missing-config branch.
      try { win.webContents.send('oauth-pending', { pending: [], checkedAt: Date.now() }); } catch {}
      return;
    }
    _oauthPendingInflight = true;
    const { execFile } = require('child_process');
    const cmdObj = { action: 'oauth-pending-list' };
    try {
      const stdout = await new Promise((resolve) => {
        const child = execFile(
          binaryPath,
          ['--config', globalConfigPath, '--cmd', JSON.stringify(cmdObj)],
          { timeout: 15000, cwd: appRoot, windowsHide: true, maxBuffer: 1 * 1024 * 1024 },
          (err, out) => resolve(err ? '' : (out || '')),
        );
        activeChildProcesses.add(child);
        child.on('exit', () => activeChildProcesses.delete(child));
      });
      let payload = { pending: [] };
      if (stdout && stdout.trim()) {
        try {
          const parsed = JSON.parse(stdout.trim());
          if (parsed && Array.isArray(parsed.pending)) payload = parsed;
        } catch (_) { /* malformed stdout — treat as empty */ }
      }
      _oauthPendingGate.record(!payload.pending || payload.pending.length === 0, gateDecision.mtimeMs);
      if (win && !win.isDestroyed() && win.webContents) {
        try { win.webContents.send('oauth-pending', { ...payload, checkedAt: Date.now() }); } catch {}
      }
    } finally {
      _oauthPendingInflight = false;
    }
  };
  // First poll ~5s after launch (give the binary time to land), then
  // every 30s thereafter. The chip UI is only rendered when connections
  // panel is open so the data is free if the user never looks.
  setTimeout(() => { runOAuthPendingPoll().catch(() => {}); }, 5000);
  _oauthPendingPollInterval = setInterval(() => { runOAuthPendingPoll().catch(() => {}); }, 30000);

  // Expose a handle so the renderer can force an immediate poll after the
  // user clicks "Resume sign-in" or dismisses a chip — the caller awaits
  // the promise so the UI can reflect the fresh state without waiting for
  // the next scheduled tick. force:true punches through the stat-gate so a
  // renderer-requested refresh always reaches the binary.
  ipcMain.handle('oauth-pending-refresh', async () => {
    await runOAuthPendingPoll({ force: true });
    return { ok: true };
  });

  // Lightweight telemetry: one ping on launch, no PII. Routed through the
  // Go engine so the ping carries X-Merlin-Sig (unsigned posts 401 at the
  // worker). See sendSignedPing.
  setTimeout(() => {
    try {
      const sub = getSubscriptionState();
      const cfg = readConfig();
      sendSignedPing({
        id: getMachineId(),
        v: getCurrentVersion(),
        p: process.platform,
        e: 'launch',
        vt: cfg.vertical || '',
        t: sub.subscribed ? 'pro' : 'trial',
      });
    } catch {}
  }, 5000);

  // Register referral code on startup + hourly bonus check
  setTimeout(async () => {
    try {
      const machineId = getMachineId();
      const https = require('https');
      // Register our referral code
      const req = https.request('https://merlingotme.com/api/register-referral-code', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: 5000,
      });
      req.write(JSON.stringify({ machineId }));
      req.end();
      req.on('error', () => {});

      // Check for bonus days
      const raw = await httpsGet(`https://merlingotme.com/api/check-referral?id=${machineId}`);
      const data = JSON.parse(raw.toString());
      if (Number.isFinite(data.trialExtensionDays) && data.trialExtensionDays >= 0) {
        fs.writeFileSync(path.join(appRoot, '.merlin-referral-bonus'), String(data.trialExtensionDays));
      }
    } catch {}
  }, 8000);

  // P1-6 / P1-7: reconcile subscription state with the server at launch so
  // users who paid on another install (or whose local file was wiped) get
  // their Pro status restored automatically. Also catches cancellations
  // that happened while the app was closed.
  setTimeout(() => {
    reconcileSubscriptionWithServer({ force: true, via: 'launch' }).catch(() => {});
  }, 4000);

  // P1-5 support: persist the machine ID into merlin-config.json so the
  // Go binary's `subscribe` CLI action can use it as client_reference_id.
  // Without this, a user who runs Merlin.exe subscribe standalone would
  // complete checkout but the webhook would reject with "missing
  // client_reference_id" and the license would never get written.
  setTimeout(() => {
    try {
      const cfg = readConfig();
      const id = getMachineId();
      if (id && cfg.machineId !== id) {
        cfg.machineId = id;
        writeConfig(cfg);
      }
    } catch {}
  }, 2000);

  // Hourly referral bonus refresh + subscription reconcile. The combined
  // tick means a canceled subscription is reflected in the app at most an
  // hour after the webhook fires, and a newly-subscribed device flips to
  // Pro without needing a relaunch.
  _reconcileInterval = setInterval(async () => {
    try {
      const raw = await httpsGet(`https://merlingotme.com/api/check-referral?id=${getMachineId()}`);
      const data = JSON.parse(raw.toString());
      if (Number.isFinite(data.trialExtensionDays) && data.trialExtensionDays >= 0) {
        fs.writeFileSync(path.join(appRoot, '.merlin-referral-bonus'), String(data.trialExtensionDays));
      }
    } catch {}
    reconcileSubscriptionWithServer({ force: true, via: 'hourly' }).catch(() => {});
  }, 60 * 60 * 1000);
});
app.on('window-all-closed', () => { if (!tray) app.quit(); /* tray keeps app alive; without tray, quit normally */ });
app.on('activate', () => {
  if (win && !win.isDestroyed()) { win.show(); win.focus(); }
  else if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
