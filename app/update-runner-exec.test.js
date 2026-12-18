// REAL-EXECUTION test for the Windows update runner (app/update-runner.js).
//
// Runs the generated PowerShell runner end to end against a FAKE install:
// a temp directory (spaces + non-ASCII in the path) holding a dummy
// "Merlin.exe", a dummy installer, a decoy "engine" Merlin.exe outside the
// install dir, and a log file another process holds open. Nothing here touches
// the real Merlin install, the real engine, or a real installer: every process
// this test starts or expects to be stopped lives under its own temp root.
//
// Why a real run and not a source scan: the 2026-12-18 incident (every Windows
// in-app update from v1.40.2 to v1.44.0 silently skipped the installer) passed
// every source-scan test. Only executing the script showed cmd skipping the
// installer line on a log sharing violation.
//
// Gated to win32. Runs locally on Windows and in the windows-latest job of
// .github/workflows/app-unit-tests.yml. Skips (does not fail) elsewhere.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const runnerMod = require('./update-runner');

const IS_WIN = process.platform === 'win32';
const skip = IS_WIN ? false : 'Windows-only: executes the PowerShell update runner';

const FAKE_APP_CS = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
public static class FakeApp {
  public static int Main(string[] args) {
    string dir = Environment.GetEnvironmentVariable("FAKE_MARKER_DIR");
    string role = Environment.GetEnvironmentVariable("FAKE_ROLE");
    if (String.IsNullOrEmpty(role)) role = "relaunch";
    string exe = Process.GetCurrentProcess().MainModule.FileName;
    bool leaked = !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("MERLIN_UPD_MODE"));
    if (!String.IsNullOrEmpty(dir)) {
      string body = "{\"role\":\"" + role + "\",\"pid\":" + Process.GetCurrentProcess().Id +
        ",\"leakedEnv\":" + (leaked ? "true" : "false") + ",\"exe\":\"" + exe.Replace("\\", "\\\\") + "\"}";
      File.WriteAllText(Path.Combine(dir, "launch-" + role + "-" + Process.GetCurrentProcess().Id + ".json"), body, new System.Text.UTF8Encoding(false));
    }
    int life;
    string lifeRaw = Environment.GetEnvironmentVariable("FAKE_LIFETIME_MS");
    if (String.IsNullOrEmpty(lifeRaw) || !Int32.TryParse(lifeRaw, out life)) life = 600000;
    Thread.Sleep(life);
    return 0;
  }
}`;

const DUMMY_INSTALLER_CS = String.raw`
using System;
using System.IO;
using System.Threading;
public static class DummyInstaller {
  public static int Main(string[] args) {
    string marker = Environment.GetEnvironmentVariable("DUMMY_MARKER");
    if (!String.IsNullOrEmpty(marker)) File.WriteAllText(marker, "ran args=" + String.Join(" ", args), new System.Text.UTF8Encoding(false));
    Thread.Sleep(1500);
    string from = Environment.GetEnvironmentVariable("DUMMY_COPY_FROM");
    string to = Environment.GetEnvironmentVariable("DUMMY_COPY_TO");
    if (!String.IsNullOrEmpty(from) && !String.IsNullOrEmpty(to)) File.Copy(from, to, true);
    int code;
    if (!Int32.TryParse(Environment.GetEnvironmentVariable("DUMMY_EXIT"), out code)) code = 0;
    return code;
  }
}`;

const PS = IS_WIN ? runnerMod.powershellExe() : 'powershell.exe';

function psRun(script, env) {
  const r = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    env: { ...process.env, ...env }, windowsHide: true, encoding: 'utf8', timeout: 120000,
  });
  if (r.status !== 0) throw new Error(`powershell failed (${r.status}): ${r.stderr || r.stdout}`);
  return r.stdout;
}

// Compile a GUI-subsystem exe (like Electron and the NSIS installer) with a
// chosen product version. Paths travel through env, never through the command.
function compileExe(source, outPath, version) {
  // Assembly attributes must follow the using clauses.
  const src = source.replace(/(public static class)/,
    `[assembly: System.Reflection.AssemblyVersion("${version}")]\n` +
    `[assembly: System.Reflection.AssemblyFileVersion("${version}")]\n` +
    `[assembly: System.Reflection.AssemblyInformationalVersion("${version}")]\n$1`);
  const srcPath = outPath + '.cs';
  fs.writeFileSync(srcPath, src, 'utf8');
  psRun(
    'Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:T_SRC)) -OutputAssembly $env:T_OUT -OutputType WindowsApplication',
    { T_SRC: srcPath, T_OUT: outPath },
  );
  assert.ok(fs.existsSync(outPath), `compiled ${outPath}`);
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killQuiet(pid) {
  try { process.kill(pid); } catch {}
}

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function readLogs(logPath) {
  const dir = path.dirname(logPath);
  const base = path.basename(logPath);
  let main = '';
  let alt = '';
  try { main = fs.readFileSync(logPath, 'utf8'); } catch {}
  for (const f of fs.readdirSync(dir)) {
    if (f.startsWith(base + '.') && f.endsWith('.alt')) alt += fs.readFileSync(path.join(dir, f), 'utf8');
  }
  return { main, alt, all: main + alt };
}

function launches(markerDir, role) {
  return fs.readdirSync(markerDir)
    .filter((f) => f.startsWith(`launch-${role}-`))
    .map((f) => JSON.parse(fs.readFileSync(path.join(markerDir, f), 'utf8')));
}

// Holds a file open with NO sharing, the way cmd's `>>` did in the incident.
async function holdExclusive(filePath) {
  const child = spawn(PS, ['-NoProfile', '-NonInteractive', '-Command',
    '$f = [IO.File]::Open($env:T_HOLD, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); Start-Sleep -Seconds 300'],
  { env: { ...process.env, T_HOLD: filePath }, windowsHide: true, stdio: 'ignore' });
  await waitFor(() => {
    try { const fd = fs.openSync(filePath, 'r'); fs.closeSync(fd); return false; } catch (e) { return e.code === 'EBUSY' || e.code === 'EPERM'; }
  }, 30000, `exclusive hold on ${filePath}`);
  return child;
}

// Records every NEW visible console window (classic conhost, ConPTY pseudo
// console, or a Windows Terminal host) with its owner pid and parent pid, until
// the stop file appears. This is how defect 2 (one visible console per
// tasklist/find/ping child) is caught by execution rather than by source scan.
const CONSOLE_MONITOR_PS1 = String.raw`
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public static class MerlinConsoleMonitor {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static List<string> Consoles() {
    var r = new List<string>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) {
        var sb = new StringBuilder(256); GetClassName(h, sb, 256); var c = sb.ToString();
        if (c == "ConsoleWindowClass" || c == "PseudoConsoleWindow" || c == "CASCADIA_HOSTING_WINDOW_CLASS") {
          uint pid; GetWindowThreadProcessId(h, out pid); r.Add(h.ToInt64() + "|" + c + "|" + pid);
        }
      }
      return true;
    }, IntPtr.Zero);
    return r;
  }
}
'@
$seen = @{}
foreach ($x in [MerlinConsoleMonitor]::Consoles()) { $seen[$x] = 1 }
[IO.File]::WriteAllText($env:T_OUT, "READY" + [Environment]::NewLine)
while (-not [IO.File]::Exists($env:T_STOP)) {
  foreach ($x in [MerlinConsoleMonitor]::Consoles()) {
    if (-not $seen.ContainsKey($x)) {
      $seen[$x] = 1
      $owner = [int]($x.Split('|')[2])
      $pp = ''
      try { $pp = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $owner)).ParentProcessId } catch { }
      [IO.File]::AppendAllText($env:T_OUT, $x + '|' + $pp + [Environment]::NewLine)
    }
  }
  Start-Sleep -Milliseconds 50
}
`;

async function startConsoleMonitor(dir) {
  const script = path.join(dir, 'console-monitor.ps1');
  fs.writeFileSync(script, CONSOLE_MONITOR_PS1, 'utf8');
  const out = path.join(dir, 'console-monitor.txt');
  const stop = path.join(dir, 'console-monitor.stop');
  const child = spawn(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
    env: { ...process.env, T_OUT: out, T_STOP: stop }, windowsHide: true, stdio: 'ignore',
  });
  cleanupChildren.push(child);
  await waitFor(() => { try { return fs.readFileSync(out, 'utf8').startsWith('READY'); } catch { return false; } }, 60000, 'console monitor');
  return {
    stop: async () => {
      fs.writeFileSync(stop, '1');
      await waitFor(() => child.exitCode !== null, 15000, 'console monitor exit');
      return fs.readFileSync(out, 'utf8').split(/\r?\n/).slice(1).filter(Boolean).map((l) => {
        const [hwnd, cls, pid, ppid] = l.split('|');
        return { hwnd, cls, pid: Number(pid), ppid: Number(ppid) };
      });
    },
  };
}

let ROOT;
let BIN;
const cleanupPids = new Set();
const cleanupChildren = [];

before(() => {
  if (!IS_WIN) return;
  // realpath.native expands 8.3 names (CI TEMP is C:\Users\RUNNER~1\...), so
  // the paths we compare match what the OS reports for a running image.
  ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'merlin upd Ünï 名前 '));
  BIN = path.join(ROOT, 'bin');
  fs.mkdirSync(BIN);
  compileExe(FAKE_APP_CS, path.join(BIN, 'app-old.exe'), '1.0.0');
  compileExe(FAKE_APP_CS, path.join(BIN, 'app-new.exe'), '9.9.9');
  compileExe(DUMMY_INSTALLER_CS, path.join(BIN, 'installer.exe'), '9.9.9');
});

after(() => {
  for (const c of cleanupChildren) { try { c.kill(); } catch {} }
  for (const pid of cleanupPids) killQuiet(pid);
  if (ROOT) {
    // Give killed processes a moment to release their images.
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      try { fs.rmSync(ROOT, { recursive: true, force: true }); break; } catch { spawnSync(PS, ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 300'], { windowsHide: true }); }
    }
  }
});

// Lay out one isolated scenario: fake install dir, fake engine dir, temp dir.
function scenario(name) {
  const base = path.join(ROOT, name);
  const installDir = path.join(base, 'Programs Ü', 'Merlin');
  const engineDir = path.join(base, 'Merlin', 'bin');
  const tmpDir = path.join(base, 'Temp dir ñ');
  const markerDir = path.join(base, 'markers');
  const userData = path.join(base, 'AppData Ø', 'Merlin');
  for (const d of [installDir, engineDir, tmpDir, markerDir]) fs.mkdirSync(d, { recursive: true });
  const appExe = path.join(installDir, 'Merlin.exe');
  fs.copyFileSync(path.join(BIN, 'app-old.exe'), appExe);
  const engineExe = path.join(engineDir, 'Merlin.exe');
  fs.copyFileSync(path.join(BIN, 'app-old.exe'), engineExe);
  const installer = path.join(tmpDir, 'Merlin.Setup.9.9.9.exe');
  fs.copyFileSync(path.join(BIN, 'installer.exe'), installer);
  return {
    base, installDir, engineDir, tmpDir, markerDir, appExe, engineExe, installer,
    logPath: path.join(tmpDir, runnerMod.LOG_FILE),
    resultPath: path.join(userData, runnerMod.RESULT_FILE),
    installerMarker: path.join(base, 'installer-ran.txt'),
  };
}

function startFake(exe, role, markerDir, lifetimeMs) {
  const child = spawn(exe, [], {
    env: { ...process.env, FAKE_ROLE: role, FAKE_MARKER_DIR: markerDir, FAKE_LIFETIME_MS: lifetimeMs == null ? '' : String(lifetimeMs) },
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  cleanupPids.add(child.pid);
  return child.pid;
}

// Launch the runner from a SEPARATE node process that exits right after the
// runner reports ready, exactly like Merlin quitting. Proves the runner is not
// tied to its parent's lifetime (libuv job object) and keeps working alone.
function launchFromEphemeralParent(s, opts, extraEnv) {
  const helper = path.join(s.base, 'launch-helper.js');
  fs.writeFileSync(helper, [
    "const m = require(process.env.T_MODULE);",
    "const o = JSON.parse(process.env.T_OPTS);",
    "m.launchWindowsUpdateRunner(o).then((r) => { process.stdout.write(String(r.child.pid)); process.exit(0); },",
    "  (e) => { process.stderr.write(e.message); process.exit(3); });",
  ].join('\n'));
  const r = spawnSync(process.execPath, [helper], {
    env: {
      ...process.env,
      ...extraEnv,
      FAKE_MARKER_DIR: s.markerDir,
      T_MODULE: require.resolve('./update-runner'),
      T_OPTS: JSON.stringify({ tmpDir: s.tmpDir, logPath: s.logPath, resultPath: s.resultPath, installDir: s.installDir, appExe: s.appExe, ...opts }),
    },
    encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  assert.strictEqual(r.status, 0, `launcher failed: ${r.stderr}`);
  const pid = Number(r.stdout.trim());
  assert.ok(pid > 0, 'runner pid reported');
  cleanupPids.add(pid);
  return pid;
}

async function waitForRunnerDone(s, runnerPid) {
  await waitFor(() => /runner finished/.test(readLogs(s.logPath).all) && !isAlive(runnerPid), 120000, 'runner to finish');
}

test('install success: waits, force-stops only the install-dir app, runs installer, verifies version, relaunches the new app', { skip }, async () => {
  const s = scenario('success');
  const enginePid = startFake(s.engineExe, 'engine', s.markerDir, null);
  const appPid = startFake(s.appExe, 'initial', s.markerDir, null); // never exits on its own
  await waitFor(() => launches(s.markerDir, 'initial').length && launches(s.markerDir, 'engine').length, 15000, 'fake app + engine up');
  const monitor = await startConsoleMonitor(s.base);

  const runnerPid = launchFromEphemeralParent(s, {
    mode: 'install', installer: s.installer, targetVersion: '9.9.9', waitMs: 1500, graceMs: 500,
  }, { DUMMY_MARKER: s.installerMarker, DUMMY_EXIT: '0', DUMMY_COPY_FROM: path.join(BIN, 'app-new.exe'), DUMMY_COPY_TO: s.appExe });
  await waitForRunnerDone(s, runnerPid);
  const newConsoles = await monitor.stop();

  const { all } = readLogs(s.logPath);
  // Splash: started by the runner (with the full flow) and gone afterwards.
  const splashPid = Number((all.match(/splash started, pid (\d+)/) || [])[1]);
  assert.ok(splashPid > 0, `splash was started. log:\n${all}`);
  assert.ok(!isAlive(splashPid), 'splash is stopped when the installer exits');
  // No visible console window owned by, or parented to, anything the runner ran.
  const ours = new Set([runnerPid, splashPid]);
  const offenders = newConsoles.filter((w) => ours.has(w.pid) || ours.has(w.ppid));
  assert.deepStrictEqual(offenders, [], 'update runner opened a visible console window');
  if (newConsoles.length) console.log('# unrelated console windows seen during run:', JSON.stringify(newConsoles));
  assert.ok(fs.existsSync(s.installerMarker), `installer did not run. log:\n${all}`);
  assert.match(fs.readFileSync(s.installerMarker, 'utf8'), /args=\/S/);
  assert.match(all, /installer exit code=0/);
  assert.match(all, /installed version verified: 9\.9\.9/);
  assert.match(all, /force-stopping pid \d+/);
  assert.ok(!isAlive(appPid), 'old app in install dir was stopped');
  assert.ok(isAlive(enginePid), 'engine-named process OUTSIDE the install dir must never be killed');
  assert.ok(!all.includes(s.engineExe), 'engine path never appears in a wait/kill line');
  const relaunched = await waitFor(() => launches(s.markerDir, 'relaunch')[0], 15000, 'relaunch');
  cleanupPids.add(relaunched.pid);
  assert.strictEqual(relaunched.exe.toLowerCase(), s.appExe.toLowerCase(), 'relaunch target is the install-dir app');
  assert.strictEqual(relaunched.leakedEnv, false, 'MERLIN_UPD_* is cleared before relaunch');
  assert.match(all, /launched updated app/);
  assert.ok(!fs.existsSync(s.resultPath), 'no failure marker on success');
  assert.strictEqual(launches(s.markerDir, 'relaunch').length, 1, 'exactly one relaunch');
});

test('install failure (exit 1): failure marker written, previous app relaunched once', { skip }, async () => {
  const s = scenario('failure');
  const enginePid = startFake(s.engineExe, 'engine', s.markerDir, null);
  const appPid = startFake(s.appExe, 'initial', s.markerDir, 1500); // exits on its own, like a clean quit
  await waitFor(() => launches(s.markerDir, 'initial').length, 15000, 'fake app up');

  const runnerPid = launchFromEphemeralParent(s, {
    mode: 'install', installer: s.installer, targetVersion: '9.9.9', splash: false,
  }, { DUMMY_MARKER: s.installerMarker, DUMMY_EXIT: '1' });
  await waitForRunnerDone(s, runnerPid);

  const { all } = readLogs(s.logPath);
  assert.ok(fs.existsSync(s.installerMarker), 'installer ran');
  assert.match(all, /installer exit code=1/);
  assert.doesNotMatch(all, /force-stopping/, 'a cleanly exiting app is waited for, not killed');
  assert.ok(!isAlive(appPid));
  assert.ok(isAlive(enginePid), 'engine untouched');
  const marker = runnerMod.readResultMarker(s.resultPath);
  assert.ok(marker, 'failure marker written');
  assert.strictEqual(marker.reason, 'installer-exit-1');
  assert.strictEqual(marker.exitCode, 1);
  assert.strictEqual(marker.targetVersion, '9.9.9');
  assert.ok(runnerMod.shouldSuppressAutoOffer(marker, '9.9.9'), 'same version is not auto-offered again');
  assert.ok(!runnerMod.shouldSuppressAutoOffer(marker, '9.9.10'), 'a newer version is still offered');
  const relaunched = await waitFor(() => launches(s.markerDir, 'relaunch')[0], 15000, 'relaunch');
  cleanupPids.add(relaunched.pid);
  assert.strictEqual(relaunched.exe.toLowerCase(), s.appExe.toLowerCase());
  assert.match(all, /launched previous app/);
  assert.strictEqual(launches(s.markerDir, 'relaunch').length, 1, 'relaunched exactly once, no loop');
});

test('exit 0 but the installed version did not change: treated as failure', { skip }, async () => {
  const s = scenario('mismatch');
  const runnerPid = launchFromEphemeralParent(s, {
    mode: 'install', installer: s.installer, targetVersion: '9.9.9', splash: false,
  }, { DUMMY_MARKER: s.installerMarker, DUMMY_EXIT: '0' });
  await waitForRunnerDone(s, runnerPid);
  const marker = runnerMod.readResultMarker(s.resultPath);
  assert.ok(marker, 'failure marker written');
  assert.strictEqual(marker.reason, 'installed-version-mismatch');
  const relaunched = await waitFor(() => launches(s.markerDir, 'relaunch')[0], 15000, 'relaunch');
  cleanupPids.add(relaunched.pid);
});

test('log file held open exclusively by another process: no step is skipped', { skip }, async () => {
  const s = scenario('locked-log');
  fs.writeFileSync(s.logPath, '');
  const holder = await holdExclusive(s.logPath);
  cleanupChildren.push(holder);
  const runnerPid = launchFromEphemeralParent(s, {
    mode: 'install', installer: s.installer, targetVersion: '9.9.9', splash: false,
  }, { DUMMY_MARKER: s.installerMarker, DUMMY_EXIT: '0', DUMMY_COPY_FROM: path.join(BIN, 'app-new.exe'), DUMMY_COPY_TO: s.appExe });
  await waitFor(() => /runner finished/.test(readLogs(s.logPath).alt) && !isAlive(runnerPid), 120000, 'runner to finish');
  const { main, alt } = readLogs(s.logPath);
  assert.strictEqual(main, '', 'main log was locked the whole time');
  assert.ok(fs.existsSync(s.installerMarker), 'installer ran even though the log was locked');
  assert.match(alt, /installer exit code=0/);
  assert.match(alt, /launched updated app/);
  assert.ok(!fs.existsSync(s.resultPath));
  const relaunched = await waitFor(() => launches(s.markerDir, 'relaunch')[0], 15000, 'relaunch');
  cleanupPids.add(relaunched.pid);
  assert.strictEqual(relaunched.exe.toLowerCase(), s.appExe.toLowerCase());
  holder.kill();
});

test('asar swap: waits for the app, swaps, relaunches; engine untouched', { skip }, async () => {
  const s = scenario('swap');
  const resources = path.join(s.installDir, 'resources');
  fs.mkdirSync(resources);
  const asar = path.join(resources, 'app.asar');
  const staged = asar + '.update';
  fs.writeFileSync(asar, 'OLD');
  fs.writeFileSync(staged, 'NEW');
  const enginePid = startFake(s.engineExe, 'engine', s.markerDir, null);
  startFake(s.appExe, 'initial', s.markerDir, 1500);
  await waitFor(() => launches(s.markerDir, 'initial').length, 15000, 'fake app up');
  const runnerPid = launchFromEphemeralParent(s, { mode: 'swap', stagedAsar: staged, asarPath: asar });
  await waitForRunnerDone(s, runnerPid);
  assert.strictEqual(fs.readFileSync(asar, 'utf8'), 'NEW');
  assert.ok(!fs.existsSync(staged));
  assert.ok(isAlive(enginePid));
  const relaunched = await waitFor(() => launches(s.markerDir, 'relaunch')[0], 15000, 'relaunch');
  cleanupPids.add(relaunched.pid);
  assert.strictEqual(relaunched.exe.toLowerCase(), s.appExe.toLowerCase());
});

test('asar swap failure: staged file moved aside (no relaunch loop), marker written, old app relaunched', { skip }, async () => {
  const s = scenario('swap-fail');
  const resources = path.join(s.installDir, 'resources');
  fs.mkdirSync(resources);
  const asar = path.join(resources, 'app.asar');
  const staged = asar + '.update';
  fs.writeFileSync(asar, 'OLD');
  fs.writeFileSync(staged, 'NEW');
  const holder = await holdExclusive(asar);
  cleanupChildren.push(holder);
  const runnerPid = launchFromEphemeralParent(s, { mode: 'swap', stagedAsar: staged, asarPath: asar });
  await waitForRunnerDone(s, runnerPid);
  holder.kill();
  assert.ok(!fs.existsSync(staged), 'staged asar no longer at the path the safety net checks');
  assert.ok(fs.existsSync(staged + '.failed'));
  const marker = runnerMod.readResultMarker(s.resultPath);
  assert.ok(marker && /^swap-failed/.test(marker.reason));
  const relaunched = await waitFor(() => launches(s.markerDir, 'relaunch')[0], 15000, 'relaunch');
  cleanupPids.add(relaunched.pid);
});

test('runner that cannot start is reported, so the app does not quit', { skip }, async () => {
  const s = scenario('no-start');
  await assert.rejects(
    runnerMod.launchWindowsUpdateRunner({
      tmpDir: s.tmpDir, logPath: s.logPath, resultPath: s.resultPath, installDir: s.installDir, appExe: s.appExe,
      mode: 'install', installer: s.installer, readyTimeoutMs: 1500,
      spawnImpl: () => ({ on() {}, unref() {}, kill() {} }), // never writes the ready file
    }),
    /update-runner-not-started/,
  );
});
