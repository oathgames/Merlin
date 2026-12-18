// Regression test for the Windows in-app update runner (app/update-runner.js)
// and its wiring in main.js. Platform-independent: scans source and exercises
// the pure helpers. The REAL execution test (runs the generated PowerShell
// against a dummy installer and fake app) is update-runner-exec.test.js.
//
// Incident history this file locks:
//
// 2026-04-18 terminal-visibility: a paying user saw a terminal full of Merlin
// startup logs during an update. Causes: the batch ran under `start /min` (a
// visible minimized console), Merlin was launched from it and inherited its
// stdio, and sleeps used `timeout /t`, which fails without a console.
//
// 2026-09-11 installer-vs-running-app race: the installer ran while Merlin was
// still exiting and NSIS /S stalled on locked files. The runner must wait.
//
// 2026-12-18 update-runner-rewrite (.claude/audit/update-loop-2026-12-18.md):
// every Windows in-app update from v1.40.2 to v1.44.0 installed nothing.
//   1. The splash `start` line redirected to merlin-update.log; the splash held
//      the handle, cmd skipped every later `>> log` line on the sharing
//      violation, INCLUDING the installer line, then relaunched the old app.
//   2. cmd was spawned detached (no console), so each tasklist/find/ping child
//      opened its own visible console window (~45 flashes per update).
//   3. Wait and `taskkill /F /IM Merlin.exe` matched by name, which also hits
//      the Go engine (%LOCALAPPDATA%\Merlin\bin\Merlin.exe) mid-write.
//   4. The installer result was never checked; the old build was relaunched
//      silently and the same update was offered again 10 s later.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const runner = require('./update-runner');

const APP_DIR = __dirname;
const MAIN_RAW = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
const RUNNER_SRC = fs.readFileSync(path.join(APP_DIR, 'update-runner.js'), 'utf8');
const RENDERER_RAW = fs.readFileSync(path.join(APP_DIR, 'renderer.js'), 'utf8');
const PRELOAD_RAW = fs.readFileSync(path.join(APP_DIR, 'preload.js'), 'utf8');

function stripComments(src) {
  let out = src.replace(/\/\*[\s\S]*?\*\//g, '');
  out = out.split('\n').map((line) => {
    const idx = line.indexOf('//');
    if (idx < 0) return line;
    const before = line.slice(0, idx);
    const sq = (before.match(/'/g) || []).length;
    const dq = (before.match(/"/g) || []).length;
    const bt = (before.match(/`/g) || []).length;
    if (sq % 2 === 1 || dq % 2 === 1 || bt % 2 === 1) return line;
    return before;
  }).join('\n');
  return out;
}
const MAIN = stripComments(MAIN_RAW);

// PowerShell code lines (comments removed) of both generated scripts.
function psCode(script) {
  return script.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
}
const RUNNER_CODE = psCode(runner.RUNNER_PS1);
const SPLASH_CODE = psCode(runner.SPLASH_PS1);

const CONSOLE_PROGRAMS = ['cmd', 'cmd.exe', 'tasklist', 'find', 'findstr', 'ping', 'taskkill', 'timeout', 'choice', 'schtasks', 'wmic', 'conhost', 'start-process'];

test('guard markers are kept', () => {
  assert.ok(MAIN_RAW.includes('REGRESSION GUARD (2026-04-18 terminal-visibility)'), 'main.js lost the 2026-04-18 terminal-visibility guard');
  assert.ok(RUNNER_SRC.includes('REGRESSION GUARD (2026-12-18, update-runner-rewrite)'), 'update-runner.js lost its guard block');
  assert.ok(MAIN_RAW.includes('REGRESSION GUARD (2026-12-18, update-runner-rewrite)'), 'main.js safety net lost its guard block');
});

// ── Defect 1: logging can never skip a step ─────────────────────
test('defect 1: no shell redirection anywhere in the generated scripts', () => {
  for (const [name, code] of [['runner', RUNNER_CODE], ['splash', SPLASH_CODE]]) {
    assert.doesNotMatch(code, /(^|[^-\w])\d?>>?\s*["$\w]/m, `${name} script uses shell redirection`);
    assert.doesNotMatch(code, /Out-File|Add-Content|Set-Content|Start-Transcript|Tee-Object/i, `${name} script writes files through a cmdlet that can lock or throw`);
  }
});

test('defect 1: the log writer opens per line with shared access, retries, falls back, and never throws', () => {
  const fn = RUNNER_CODE.match(/function Write-Log[\s\S]*?\n}\n/);
  assert.ok(fn, 'Write-Log not found');
  const body = fn[0];
  assert.match(body, /FileShare\]::ReadWrite|\$script:LogShare/, 'log must be opened with FileShare.ReadWrite');
  assert.match(RUNNER_CODE, /\$script:LogShare = \[System\.IO\.FileShare\]::ReadWrite/);
  assert.match(body, /\.Dispose\(\)/, 'log handle must be closed after every line');
  assert.match(body, /for \(\$i = 0; \$i -lt 5; \$i\+\+\)/, 'bounded retry');
  assert.match(body, /\.alt'/, 'fallback side file when the main log is locked');
  assert.match(body, /catch \{/, 'write errors are caught');
  assert.doesNotMatch(body, /\bthrow\b/, 'Write-Log must never throw');
});

test('defect 1: the splash child never receives a log handle', () => {
  const fn = RUNNER_CODE.match(/function Start-Splash[\s\S]*?\n}\n/)[0];
  assert.doesNotMatch(fn, /RedirectStandard/, 'splash must not redirect into the log');
  assert.match(fn, /CreateNoWindow = \$true/);
  assert.match(fn, /UseShellExecute = \$false/);
});

// ── Defect 2: no visible console window ─────────────────────────
test('defect 2: the runner and splash start no console program', () => {
  for (const [name, code] of [['runner', RUNNER_CODE], ['splash', SPLASH_CODE]]) {
    const lower = code.toLowerCase();
    for (const prog of CONSOLE_PROGRAMS) {
      const re = new RegExp(`(^|[\\s'"(&|;])${prog.replace('.', '\\.')}(\\.exe)?([\\s'"]|$)`, 'm');
      assert.doesNotMatch(lower, re, `${name} script invokes console program "${prog}"`);
    }
  }
  // The only children it creates: the splash (CreateNoWindow), the installer,
  // and the app (CreateNoWindow).
  const starts = RUNNER_CODE.match(/\[System\.Diagnostics\.Process\]::Start\(/g) || [];
  assert.strictEqual(starts.length, 3, 'unexpected extra process start in the runner');
  assert.match(RUNNER_CODE, /Start-Sleep/, 'sleeps use Start-Sleep');
});

test('defect 2: spawn is stage-1 hidden PowerShell, never cmd.exe, never detached', () => {
  const env = runner.buildRunnerEnv({
    mode: 'install', installDir: 'C:\\P\\Merlin', appExe: 'C:\\P\\Merlin\\Merlin.exe',
    logPath: 'C:\\T\\merlin-update.log', installer: 'C:\\T\\Merlin.Setup.1.2.3.exe', targetVersion: '1.2.3',
  });
  const a = runner.runnerSpawnArgs('C:\\T\\merlin-update-runner.ps1', env, { SystemRoot: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1', MERLIN_UPD_STALE: 'x' });
  assert.strictEqual(a.file, path.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  assert.deepStrictEqual(a.args.slice(0, 6), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden']);
  assert.strictEqual(a.args[6], '-Command');
  assert.strictEqual(a.options.windowsHide, true, 'windowsHide gives stage 1 a hidden console');
  assert.strictEqual(a.options.stdio, 'ignore');
  assert.strictEqual(a.options.detached, false, 'DETACHED_PROCESS means no console: console children become visible windows');
  assert.strictEqual(a.options.env.ELECTRON_RUN_AS_NODE, undefined, 'relaunched app must not inherit run-as-node');
  assert.strictEqual(a.options.env.MERLIN_UPD_STALE, undefined);
  assert.strictEqual(a.options.env.MERLIN_UPD_RUNNER_SCRIPT, 'C:\\T\\merlin-update-runner.ps1');
  // Stage 1 re-launches the runner with CreateNoWindow (escapes libuv's job).
  const boot = a.args[7];
  assert.match(boot, /CreateNoWindow = \$true/);
  assert.match(boot, /UseShellExecute = \$false/);
  assert.match(boot, /\$env:MERLIN_UPD_RUNNER_SCRIPT/);
  assert.doesNotMatch(boot, /C:\\T/, 'no path is interpolated into the bootstrap command');
});

test('defect 2 + 2026-04-18: main.js spawns no cmd.exe update script, and no `start /min` / `timeout /t` anywhere', () => {
  assert.doesNotMatch(MAIN, /spawn\s*\(\s*['"]cmd\.exe['"][^)]*(batPath|swapScript)/, 'cmd.exe update-script spawn is back');
  assert.doesNotMatch(MAIN, /merlin-update\.bat|update-swap\.cmd['"]\s*\)\s*;\s*\n\s*(const|let) exePath/, 'batch runner generator is back');
  assert.doesNotMatch(MAIN, /timeout\s+\/t\b/i);
  assert.doesNotMatch(MAIN, /['"]start['"][^\]]*['"]\/(?:min|max)['"]/i);
  const mainCodeLines = MAIN_RAW.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(mainCodeLines, /imagename eq Merlin|\/IM Merlin|taskkill/i, 'no name-based Merlin process match or taskkill in main.js');
});

test('2026-04-18 part B: the relaunched app gets no live console', () => {
  const fn = RUNNER_CODE.match(/function Start-App[\s\S]*?\n}\n/)[0];
  assert.match(fn, /CreateNoWindow = \$true/);
  assert.match(fn, /UseShellExecute = \$false/);
  assert.doesNotMatch(fn, /RedirectStandard/);
  assert.match(fn, /MERLIN_UPD_\*/, 'MERLIN_UPD_* is cleared before relaunch');
  assert.match(fn, /if \(\$script:Launched\) \{ return \}/, 'relaunch happens at most once');
});

// ── Defect 3: path, never name ──────────────────────────────────
test('defect 3: processes are matched by executable path inside the install dir, never by name', () => {
  assert.doesNotMatch(RUNNER_CODE, /\/IM\b|imagename|Get-Process\s+-Name|ProcessName\s*-eq|GetProcessesByName/i);
  const fn = RUNNER_CODE.match(/function Get-InstallDirProcesses[\s\S]*?\n}\n/)[0];
  assert.match(fn, /MainModule\.FileName/);
  assert.match(fn, /StartsWith\(\$script:InstallPrefix, \[System\.StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(RUNNER_CODE, /\$script:InstallPrefix = \[System\.IO\.Path\]::GetFullPath\(\$script:InstallDir\)\.TrimEnd\('\\'\) \+ '\\'/,
    'prefix ends with a separator so C:\\P\\Merlin does not match C:\\P\\MerlinX');
  const wait = RUNNER_CODE.match(/function Wait-InstallDirExit[\s\S]*?\n}\n/)[0];
  assert.match(wait, /CloseMainWindow\(\)/, 'graceful close before any kill (installer.nsh 2026-04-23 guard)');
  assert.ok(wait.indexOf('CloseMainWindow') < wait.indexOf('.Kill()'), 'graceful close comes first');
  assert.match(wait, /Exit-IfCancelled/);
});

test('defect 3 / 2026-09-11: installer only starts after the install-dir wait', () => {
  const fn = RUNNER_CODE.match(/function Invoke-Install[\s\S]*?\n}\n/)[0];
  const waitIdx = fn.indexOf('Wait-InstallDirExit');
  const startIdx = fn.indexOf("$psi.Arguments = '/S'");
  assert.ok(waitIdx > 0 && startIdx > waitIdx, 'installer must start after the wait');
});

test('appExe must live inside installDir (the relaunch target is the app, never anything else)', () => {
  assert.throws(() => runner.buildRunnerEnv({
    mode: 'install', installDir: 'C:\\P\\Merlin', appExe: 'C:\\Users\\x\\AppData\\Local\\Merlin\\bin\\Merlin.exe',
    logPath: 'C:\\T\\l.log', installer: 'C:\\T\\i.exe',
  }), /inside installDir/);
  assert.throws(() => runner.buildRunnerEnv({
    mode: 'install', installDir: 'C:\\P\\Merlin', appExe: 'C:\\P\\MerlinX\\Merlin.exe', logPath: 'C:\\T\\l.log', installer: 'C:\\T\\i.exe',
  }), /inside installDir/);
});

// ── Defect 4: installer awaited, result checked, failure recorded ─
test('defect 4: installer is awaited, exit code captured, version verified, failure recorded', () => {
  const fn = RUNNER_CODE.match(/function Invoke-Install[\s\S]*?\n}\n/)[0];
  assert.match(fn, /\.WaitForExit\(\$script:InstallTimeoutMs\)/);
  assert.match(fn, /\$code = \$proc\.ExitCode/);
  assert.match(fn, /installer exit code=/);
  assert.match(fn, /\$reason = 'installer-exit-' \+ \$code/);
  assert.match(fn, /installed-version-mismatch/);
  assert.match(fn, /Write-Result 'failed' \$reason \$code\s*\n\s*Start-App 'previous'/);
  assert.match(fn, /Write-Result 'ok' '' \$code\s*\n\s*Start-App 'updated'/);
});

test('defect 4: asar swap failure moves the staged file aside (no relaunch loop)', () => {
  const fn = RUNNER_CODE.match(/function Invoke-Swap[\s\S]*?\n}\n/)[0];
  assert.match(fn, /\.failed'/);
  assert.match(fn, /Write-Result 'failed'/);
});

test('defect 4: failure marker drives a one-time notice and a 24 h auto-offer backoff', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const m = { status: 'failed', targetVersion: '1.44.0', at: '2026-12-18T11:00:00.000Z' };
  assert.strictEqual(runner.shouldSuppressAutoOffer(m, '1.44.0', now), true);
  assert.strictEqual(runner.shouldSuppressAutoOffer(m, 'v1.44.0', now), true);
  assert.strictEqual(runner.shouldSuppressAutoOffer(m, '1.44.1', now), false, 'a newer release is still offered');
  assert.strictEqual(runner.shouldSuppressAutoOffer(m, '1.44.0', now + runner.AUTO_OFFER_BACKOFF_MS), false, 'backoff expires');
  assert.strictEqual(runner.shouldSuppressAutoOffer(null, '1.44.0', now), false);
  // main.js wiring
  assert.match(MAIN, /surfaceUpdateFailureMarker\(currentVersion\)/);
  assert.match(MAIN, /updateRunner\.shouldSuppressAutoOffer\(failedInstall, latestVersion\)/);
  assert.match(MAIN, /webContents\.send\('update-install-failed'/);
  assert.match(PRELOAD_RAW, /onUpdateInstallFailed:[\s\S]*?'update-install-failed'/);
  // Renderer: plain English through humanizeUpdateError, manual download link.
  assert.match(RENDERER_RAW, /merlin\.onUpdateInstallFailed\(/);
  assert.match(RENDERER_RAW, /humanizeUpdateError\('update-install-failed'\)/);
  assert.match(RENDERER_RAW, /merlingotme\.com\/download/);
});

test('readResultMarker only accepts failed markers and tolerates garbage', () => {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-marker-'));
  try {
    const p = path.join(dir, 'm.json');
    fs.writeFileSync(p, '\uFEFF{"status":"failed","targetVersion":"1.2.3"}');
    assert.strictEqual(runner.readResultMarker(p).targetVersion, '1.2.3');
    fs.writeFileSync(p, '{"status":"ok"}');
    assert.strictEqual(runner.readResultMarker(p), null);
    fs.writeFileSync(p, 'not json');
    assert.strictEqual(runner.readResultMarker(p), null);
    assert.strictEqual(runner.readResultMarker(path.join(dir, 'missing.json')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installer flow: main.js quits only after the runner proved it started', () => {
  const fnStart = MAIN.indexOf('async function installUpdateFromLatestRelease');
  const body = MAIN.slice(fnStart, fnStart + 20000);
  const launchIdx = body.indexOf('await launchWindowsInstallerRunner(tmpFile');
  const quitIdx = body.indexOf('app.quit()', launchIdx);
  assert.ok(launchIdx > 0, 'Windows branch must await launchWindowsInstallerRunner');
  assert.ok(quitIdx > launchIdx, 'quit comes after the awaited launch');
  // SHA-256 verification still precedes the hand-off.
  const shaIdx = body.indexOf('actualInstallerHash !== expectedInstallerHash');
  assert.ok(shaIdx > 0 && shaIdx < launchIdx, 'installer checksum check must precede the runner launch');
  assert.match(body, /fetchAndVerifyChecksums\(data\.assets\)/);
});

test('swap flow: restart-app and the safety net both use the runner; leftover cmd scripts are deleted, never run', () => {
  assert.match(MAIN_RAW, /ipcMain\.handle\('restart-app'[\s\S]{0,600}launchWindowsAsarSwap\(stagedAsar\)/);
  // Raw source: the comment stripper's /* */ pass eats this region (a glob
  // like 'app/*' earlier in main.js opens a false block comment).
  const net = MAIN_RAW.slice(MAIN_RAW.indexOf('for (const leftover'));
  assert.match(net.slice(0, 1500), /'update-swap\.cmd'/);
  assert.match(net.slice(0, 1500), /fs\.unlinkSync/);
  assert.match(net.slice(0, 1500), /await launchWindowsAsarSwap\(stagedAsar\)/);
});

test('no user-controlled string is interpolated into script code', () => {
  // The generated scripts are static: String.raw templates with no ${...}.
  const runnerTpl = RUNNER_SRC.match(/const RUNNER_PS1 = String\.raw`([\s\S]*?)`;/)[1];
  const splashTpl = RUNNER_SRC.match(/const SPLASH_PS1 = String\.raw`([\s\S]*?)`;/)[1];
  assert.doesNotMatch(runnerTpl, /\$\{/);
  assert.doesNotMatch(splashTpl, /\$\{/);
  assert.match(runner.RUNNER_PS1, /Get-Setting 'MERLIN_UPD_INSTALLER'/);
  assert.match(runner.SPLASH_PS1, /GetEnvironmentVariable\('MERLIN_UPD_APP_EXE'/);
  // Pure ASCII, so Windows PowerShell 5.1 can never misdecode them.
  assert.ok(/^[\x00-\x7F]*$/.test(runner.RUNNER_PS1), 'runner script must be ASCII');
  assert.ok(/^[\x00-\x7F]*$/.test(runner.SPLASH_PS1), 'splash script must be ASCII');
  // Paths with spaces, quotes in names, and non-ASCII users go through env.
  const env = runner.buildRunnerEnv({
    mode: 'swap', installDir: 'C:\\Users\\Zoë O\'Brien\\AppData\\Local\\Programs\\Merlin',
    appExe: 'C:\\Users\\Zoë O\'Brien\\AppData\\Local\\Programs\\Merlin\\Merlin.exe',
    logPath: 'C:\\Users\\Zoë O\'Brien\\AppData\\Local\\Temp\\merlin-update.log',
    stagedAsar: 'C:\\x\\app.asar.update', asarPath: 'C:\\x\\app.asar',
  });
  assert.strictEqual(env.MERLIN_UPD_APP_EXE, 'C:\\Users\\Zoë O\'Brien\\AppData\\Local\\Programs\\Merlin\\Merlin.exe');
  assert.throws(() => runner.buildRunnerEnv({ mode: 'swap', installDir: 'relative', appExe: 'relative\\x.exe', logPath: 'C:\\l', stagedAsar: 'C:\\a', asarPath: 'C:\\b' }), /absolute/);
  assert.throws(() => runner.buildRunnerEnv({ mode: 'install', installDir: 'C:\\P', appExe: 'C:\\P\\M.exe', logPath: 'C:\\l\nx', installer: 'C:\\i' }), /invalid character/);
  assert.throws(() => runner.buildRunnerEnv({ mode: 'install', installDir: 'C:\\P', appExe: 'C:\\P\\M.exe', logPath: 'C:\\l', installer: 'C:\\i', targetVersion: '1.0; rm' }), /malformed/);
});

test('scripts are written with a UTF-8 BOM and CRLF', () => {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-runner-'));
  try {
    const { runnerPath, splashPath } = runner.writeRunnerScripts(dir);
    for (const p of [runnerPath, splashPath]) {
      const b = fs.readFileSync(p);
      assert.deepStrictEqual([...b.slice(0, 3)], [0xEF, 0xBB, 0xBF]);
      const t = b.toString('utf8');
      assert.ok(!/[^\r]\n/.test(t), 'CRLF only');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Mac update flow is untouched: still ditto + open -n', () => {
  const fnStart = MAIN.indexOf('async function installUpdateFromLatestRelease');
  const body = MAIN.slice(fnStart, fnStart + 20000);
  assert.match(body, /process\.platform === 'darwin'/);
  assert.match(body, /spawnSync\('ditto', \[srcAppPath, targetAppPath\]/);
  assert.match(body, /spawn\('open', \['-n', targetAppPath\]/);
});
