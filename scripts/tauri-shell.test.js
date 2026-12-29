'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const appVersion = require('../package.json').version;
const zip = path.join(root, 'dist/Rhythm-Reader-' + appVersion + '-win-x64.zip');
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
const powershell = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
const systemPath = [path.join(systemRoot, 'System32'), systemRoot].join(';');
const run = promisify(execFile);
const samePath = (left, right) => typeof left === 'string' &&
  path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
const commandContainsPath = (line, file) => typeof line === 'string' &&
  line.replaceAll('/', '\\').toLowerCase().includes(file.replaceAll('/', '\\').toLowerCase());
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

function environment(dir, session, gui = false) {
  const env = { ...process.env };
  // Windows environment names are case insensitive. Do not leave a second Path
  // entry or inherited Node/service overrides that defeat the isolation.
  for (const key of Object.keys(env)) {
    if (/^(path|node_.*|rhythm_reader_.*|data_dir|datadir|obs_.*|sessionname|localappdata|appdata|temp|tmp|webview2_.*)$/i.test(key)) {
      delete env[key];
    }
  }
  for (const name of ['LocalAppData', 'AppData', 'Temp', 'WebView2 数据']) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
  }
  return { ...env, PATH: gui ? systemPath : '', SESSIONNAME: session,
    LOCALAPPDATA: path.join(dir, 'LocalAppData'), APPDATA: path.join(dir, 'AppData'),
    TEMP: path.join(dir, 'Temp'), TMP: path.join(dir, 'Temp'),
    WEBVIEW2_USER_DATA_FOLDER: path.join(dir, 'WebView2 数据'),
    RHYTHM_READER_TEST_PLUGINS: '1' };
}

async function until(label, operation, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await operation();
    if (value) return value;
    await delay(100);
  }
  assert.fail(label + '，等待超时 ' + timeout + ' ms');
}

async function json(base, endpoint) {
  const res = await fetch(base + '/api/v1/' + endpoint, {
    signal: AbortSignal.timeout(1500), redirect: 'error', headers: { Connection: 'close' }
  });
  assert.equal(res.status, 200, endpoint);
  return res.json();
}

async function patchConfig(base, input) {
  const res = await fetch(base + '/api/v1/config', {
    method: 'PATCH', signal: AbortSignal.timeout(2000),
    headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify(input)
  });
  assert.equal(res.status, 200, '更新测试服务配置');
  return res.json();
}

async function ready(base, expectedPid) {
  return until('自有服务就绪 ' + base, async () => {
    let status;
    try { status = await json(base, 'status'); }
    catch (error) {
      if (error.cause?.code === 'ECONNREFUSED' || error.name === 'TimeoutError') return false;
      throw error;
    }
    assert.equal(status.service, 'rhythm-reader');
    assert.equal(status.protocolVersion, 1);
    assert.equal(status.version, appVersion);
    assert.ok(Number.isSafeInteger(status.pid) && status.pid > 0);
    if (expectedPid !== undefined) assert.equal(status.pid, expectedPid);
    return status;
  });
}

// A persistent helper avoids compiling P/Invoke for every visibility poll. It
// enumerates hidden top-level windows too; Process.MainWindowHandle does not.
// No UI Automation, keyboard injection, global window close or process-name kill.
const nativeScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class RrWindow {
  public long hwnd; public uint pid; public string title;
  public bool visible; public bool foreground;
  public long iconBig; public long iconSmall;
}
public static class RrNative {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr state);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", SetLastError=true)] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] static extern uint ExtractIconEx(string file, int index, IntPtr[] large, IntPtr[] small, uint count);
  public static uint IconCount(string file) {
    return ExtractIconEx(file, -1, null, null, 0);
  }
  public static RrWindow[] Windows(uint wanted) {
    var found = new List<RrWindow>();
    EnumWindows((hwnd, state) => {
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      if (pid == wanted) {
        var title = new StringBuilder(1024); GetWindowText(hwnd, title, title.Capacity);
        if (title.ToString() == "Rhythm Reader") found.Add(new RrWindow {
          hwnd=hwnd.ToInt64(), pid=pid, title=title.ToString(),
          visible=IsWindowVisible(hwnd), foreground=GetForegroundWindow()==hwnd,
          iconBig=SendMessage(hwnd, 0x007F, new IntPtr(1), IntPtr.Zero).ToInt64(),
          iconSmall=SendMessage(hwnd, 0x007F, IntPtr.Zero, IntPtr.Zero).ToInt64() });
      }
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  public static void Close(uint pid, long handle) {
    foreach (var window in Windows(pid)) {
      if (window.hwnd == handle) {
        if (!PostMessage(new IntPtr(handle), 0x0010, IntPtr.Zero, IntPtr.Zero))
          throw new Exception("WM_CLOSE failed");
        return;
      }
    }
    throw new Exception("WM_CLOSE target identity changed");
  }
}
'@
while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    $q = $line | ConvertFrom-Json
    $value = $null
    switch ($q.op) {
      'processes' {
        $items = if ($q.pid) { Get-CimInstance Win32_Process -Filter ("ProcessId = " + [int]$q.pid) }
                 else { Get-CimInstance Win32_Process }
        $value = @($items | ForEach-Object {
          @{ pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; exe=$_.ExecutablePath; name=$_.Name;
             line=$_.CommandLine; started=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
        })
      }
      'windows' { $value = @([RrNative]::Windows([uint32]$q.pid)) }
      'iconCount' { $value = [int][RrNative]::IconCount([string]$q.path) }
      'close' { [RrNative]::Close([uint32]$q.pid, [long]$q.hwnd); $value = $true }
      'kill' {
        $p = Get-Process -Id ([int]$q.pid) -ErrorAction SilentlyContinue
        if ($p) {
          try {
            $null = $p.Handle
            $started = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()
            if ($p.Path -ne $q.exe -or [Math]::Abs($started - [long]$q.started) -gt 1) {
              throw 'Refusing to kill: process identity changed'
            }
            $p.Kill()
            if (!$p.WaitForExit(5000)) { throw 'Owned process did not exit' }
          } finally { $p.Dispose() }
        }
        $value = $true
      }
      default { throw 'Unknown native operation' }
    }
    @{ id=$q.id; value=$value } | ConvertTo-Json -Depth 8 -Compress | ForEach-Object { [Console]::WriteLine($_) }
  } catch {
    @{ id=$q.id; error=$_.Exception.Message } | ConvertTo-Json -Compress | ForEach-Object { [Console]::WriteLine($_) }
  }
}
`;

function launch(exe, args, options) {
  const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  let stdout = '', stderr = '';
  child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const tracked = { child, get stdout() { return stdout; }, get stderr() { return stderr; } };
  tracked.done = new Promise(resolve => {
    child.once('error', error => { tracked.error = error; resolve({ error }); });
    child.once('exit', (code, signal) => { tracked.exit = { code, signal }; resolve(tracked.exit); });
  });
  return tracked;
}

async function exited(tracked, timeout = 10000) {
  await until('子进程退出 PID ' + tracked.child.pid + ': ' + tracked.stderr,
    () => tracked.exit || tracked.error, timeout);
  assert.ifError(tracked.error);
  return tracked.exit;
}

async function nativeHelper(t, dir, env) {
  const file = path.join(dir, 'native-helper.ps1');
  fs.writeFileSync(file, '\uFEFF' + nativeScript); // Windows PowerShell 5.1 needs a BOM.
  const helper = launch(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
    cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  let counter = 0;
  const lines = readline.createInterface({ input: helper.child.stdout });
  lines.on('line', line => {
    try {
      const response = JSON.parse(line);
      const entry = pending.get(response.id);
      if (!entry) return;
      pending.delete(response.id);
      clearTimeout(entry.timer);
      if (response.error) entry.reject(new Error(response.error));
      else entry.resolve(response.value);
    } catch (error) {
      for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
      pending.clear();
    }
  });
  helper.child.stdin.on('error', () => {});
  helper.done.then(() => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Win32/CIM helper exited: ' + helper.stderr));
    }
    pending.clear();
  });
  t.after(async () => {
    helper.child.stdin.end();
    try { assert.equal((await exited(helper)).code, 0, helper.stderr); }
    finally {
      if (!helper.exit) { helper.child.kill(); await helper.done; }
      lines.close();
    }
  });
  return (op, args = {}) => new Promise((resolve, reject) => {
    if (helper.exit || helper.error) return reject(new Error('Win32/CIM helper is not running: ' + helper.stderr));
    const id = ++counter;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Win32/CIM helper timeout: ' + helper.stderr)); }, 15000);
    pending.set(id, { resolve, reject, timer });
    helper.child.stdin.write(JSON.stringify({ id, op, ...args }) + '\n');
  });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function sessionEndpoint(session) {
  const pipe = '\\\\.\\pipe\\rhythm-reader-' + os.userInfo().username + '-' + session;
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipe);
    let value = '';
    socket.setTimeout(3000, () => socket.destroy(new Error('测试会话地址读取超时')));
    socket.on('error', reject);
    socket.setEncoding('utf8').on('data', chunk => { value += chunk; });
    socket.on('end', () => { socket.destroy(); resolve(value); });
  });
}

function scope(t, suite, name) {
  const dir = path.join(suite.dir, name);
  fs.mkdirSync(dir);
  const dataDir = path.join(dir, '隔离 数据');
  const session = 'rr-tauri-' + randomUUID();
  const env = environment(dir, session);
  const guiEnv = { ...env, PATH: systemPath };
  const children = [];
  const known = new Map();
  const started = Date.now();
  const recordFile = path.join(dataDir, 'service-pids.json');
  const ownRows = async () => {
    const rows = await suite.native('processes');
    // Every allowed path was freshly allocated by this scope. Executable names
    // alone, the default port, and a PID read from disk never grant ownership.
    const owned = rows.filter(row => row.started >= started - 1000 && (
      ((samePath(row.exe, suite.exe) || samePath(row.exe, suite.node)) && commandContainsPath(row.line, dataDir)) ||
      commandContainsPath(row.line, path.join(dir, 'WebView2 数据')) ||
      commandContainsPath(row.line, path.join(dir, 'LocalAppData'))
    ));
    for (const row of owned) known.set(row.pid, row);
    return owned;
  };
  const start = (exe, args, options = {}) => {
    const child = launch(exe, args, { cwd: suite.packageDir, env, ...options });
    children.push(child);
    return child;
  };
  const stop = async () => {
    const child = start(suite.node, [path.join(suite.packageDir, 'scripts/portable.js'), 'stop', '--data-dir', dataDir]);
    assert.deepEqual(await exited(child, 20000), { code: 0, signal: null }, child.stderr);
  };
  const gone = pid => until('进程应退出 PID ' + pid, async () => !(await suite.native('processes', { pid })).length);
  t.after(async () => {
    const errors = [];
    try { await ownRows(); } catch (error) { errors.push(error); }
    // Kill only direct GUI children. Leave their service alive so the portable
    // ownership shutdown can clean it gracefully even after a failed assertion.
    for (const child of children) {
      if (!child.exit && !child.error && samePath(child.child.spawnfile, suite.exe)) {
        child.child.kill('SIGKILL');
        try { await exited(child); } catch (error) { errors.push(error); }
      }
    }
    if (fs.existsSync(recordFile)) {
      try { await stop(); } catch (error) { errors.push(error); }
    }
    for (const child of children) {
      if (!child.exit && !child.error) {
        child.child.kill('SIGKILL');
        try { await exited(child); } catch (error) { errors.push(error); }
      }
    }
    try {
      await ownRows();
      for (const row of known.values()) {
        const [current] = await suite.native('processes', { pid: row.pid });
        if (current && current.started === row.started && samePath(current.exe, row.exe)) {
          await suite.native('kill', row);
        }
      }
      await until('测试进程必须全部清理', async () => (await ownRows()).length === 0);
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, name + ' 清理失败');
    t.diagnostic(name + '：自有进程已清理');
  });
  return { dir, dataDir, session, env, guiEnv, recordFile, start, stop, gone, ownRows,
    shell: (args, gui = false) => start(suite.exe, [...args, '--data-dir', dataDir], { env: gui ? guiEnv : env }) };
}

async function inspectService(suite, s, status, parentPid) {
  const record = readJson(s.recordFile);
  assert.equal(record.servicePid, status.pid);
  assert.ok(samePath(record.portableRoot, suite.packageDir));
  const [info] = await suite.native('processes', { pid: status.pid });
  assert.ok(info, '服务必须独立存活');
  assert.ok(samePath(info.exe, suite.node), 'CIM ExecutablePath 必须指向解压包 runtime\\node\\node.exe');
  assert.ok(commandContainsPath(info.line, path.join(suite.packageDir, 'service/src/index.js')), info.line);
  assert.ok(commandContainsPath(info.line, s.dataDir), '命令行必须使用测试数据目录');
  assert.ok(Math.abs(info.started - record.serviceStartedAt) < 3000);
  if (parentPid !== undefined) assert.equal(info.parent, parentPid);
  await s.ownRows();
  return info;
}

async function windowState(suite, child, visible) {
  return until('主窗口可见性应为 ' + visible, async () => {
    assert.ifError(child.error);
    assert.equal(child.exit, undefined, 'GUI 不应提前退出：' + child.stderr);
    const windows = await suite.native('windows', { pid: child.child.pid });
    assert.ok(windows.length <= 1, '同一 GUI 只能有一个主窗口');
    return windows.length === 1 && windows[0].visible === visible && windows[0];
  }, 25000);
}

async function stableWindow(suite, child, visible) {
  await windowState(suite, child, visible);
  const end = Date.now() + 1000;
  do {
    const windows = await suite.native('windows', { pid: child.child.pid });
    assert.equal(windows.length, 1);
    assert.equal(windows[0].visible, visible, '可见性必须稳定');
    await delay(100);
  } while (Date.now() < end);
}

async function portReleased(base) {
  await until('服务端口必须释放', async () => {
    try { await fetch(base + '/api/v1/status', { signal: AbortSignal.timeout(1000) }); return false; }
    catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') return true;
      throw error;
    }
  });
  const server = net.createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(new URL(base).port), '127.0.0.1', resolve);
    });
  } finally { if (server.listening) await new Promise(resolve => server.close(resolve)); }
}

test('Release Tauri 原生壳：隔离的 Windows x64 实机集成', { timeout: 240000 }, async t => {
  if (process.platform !== 'win32' || process.arch !== 'x64') return t.skip('仅在 Windows x64 验证 Release 原生壳');
  if (!fs.existsSync(zip)) return t.skip('缺少已构建的 ' + path.relative(root, zip));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-tauri-shell-中文 空格-'));
  t.after(() => {
    // Parent hooks run after child hooks, including process/helper shutdown.
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('rr-tauri-shell-中文 空格-'));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    assert.equal(fs.existsSync(dir), false, '必须完整清理本测试分配的临时目录');
    t.diagnostic('已清理临时目录 ' + dir);
  });
    await t.test('发布包准备与自动清理', { timeout: 230000 }, async suiteTest => {
      const packageDir = path.join(dir, '发布 便携包');
      const env = environment(path.join(dir, '工具 隔离环境'), 'rr-tauri-tools-' + randomUUID(), true);
      await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', [
        "$ErrorActionPreference = 'Stop'",
        'Add-Type -AssemblyName System.IO.Compression.FileSystem',
        '[IO.Compression.ZipFile]::ExtractToDirectory($env:RR_TEST_ZIP, $env:RR_TEST_DEST)'
      ].join('\n')], { cwd: dir, windowsHide: true, timeout: 30000,
        env: { ...env, RR_TEST_ZIP: zip, RR_TEST_DEST: packageDir } });
      const manifest = readJson(path.join(packageDir, 'version-manifest.json'));
      if (manifest.desktopShell !== 'tauri') return suiteTest.skip('desktopShell=' + manifest.desktopShell + '，不是 Tauri 发布包');
      const suite = { dir, packageDir, exe: path.join(packageDir, 'Rhythm Reader.exe'),
        node: path.join(packageDir, 'runtime/node/node.exe'), native: await nativeHelper(suiteTest, dir, env) };

      await suiteTest.test('A：发布清单与 x64 GUI PE 二进制', async () => {
        assert.equal(manifest.desktopShell, 'tauri');
        assert.equal(manifest.appVersion, appVersion);
        const pe = fs.readFileSync(suite.exe);
        assert.ok(pe.length >= 64);
        assert.equal(pe.toString('ascii', 0, 2), 'MZ');
        const offset = pe.readUInt32LE(0x3c);
        assert.ok(offset >= 64 && offset + 24 + 70 <= pe.length, 'PE 头必须在文件范围内');
        assert.equal(pe.toString('binary', offset, offset + 4), 'PE\0\0');
        assert.equal(pe.readUInt16LE(offset + 4), 0x8664);
        assert.ok(pe.readUInt16LE(offset + 20) >= 70);
        assert.equal(pe.readUInt16LE(offset + 24), 0x20b, 'PE32+');
        assert.equal(pe.readUInt16LE(offset + 24 + 68), 2, 'IMAGE_SUBSYSTEM_WINDOWS_GUI');
        const workerExe = path.join(suite.packageDir, manifest.worker.path);
        assert.ok((await suite.native('iconCount', { path: suite.exe })) >= 1, 'Rhythm Reader.exe 应嵌入应用图标');
        assert.ok((await suite.native('iconCount', { path: workerExe })) >= 1, 'WindowWorker.exe 应嵌入应用图标');
      });

      await suiteTest.test('B1：PATH 为空、端口 0、独立服务与包内 Node、仅正式插件、优雅停止', async b => {
        const s = scope(b, suite, 'B1 无界面');
        assert.equal(s.env.PATH, '');
        const launcher = s.shell(['--service-only', '--port', '0']);
        assert.deepEqual(await exited(launcher, 15000), { code: 0, signal: null }, launcher.stderr);
        const base = await sessionEndpoint(s.session);
        assert.match(base, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
        const status = await ready(base);
        await inspectService(suite, s, status, launcher.child.pid);
        assert.deepEqual(await suite.native('windows', { pid: launcher.child.pid }), []);
        assert.deepEqual((await json(base, 'games')).map(game => game.id), ['phigros']);
        b.diagnostic('服务 PID ' + status.pid + '；CIM 已验证包内 runtime\\node\\node.exe；PATH 为空');
        await s.stop();
        await s.gone(status.pid);
        assert.equal(fs.existsSync(s.recordFile), false);
        await portReleased(base);
      });

      for (const code of [200, 404]) {
        await suiteTest.test('B2：不兼容 HTTP ' + code + ' 端口冲突不误杀', async b => {
          const s = scope(b, suite, 'B2 冲突 ' + code);
          const script = "const http=require('node:http'); const server=http.createServer((req,res)=>{res.writeHead(" + code + ",{'Content-Type':'application/json','Content-Length':'2'});res.end('{}');}); server.listen(0,'127.0.0.1',()=>process.send({port:server.address().port})); process.on('message',()=>server.close(()=>process.disconnect()));";
          const fake = s.start(suite.node, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
          const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('伪造 HTTP 服务未就绪')), 10000);
            fake.child.once('message', msg => { clearTimeout(timer); resolve(msg.port); });
            fake.done.then(() => { clearTimeout(timer); reject(new Error('伪造 HTTP 服务提前退出')); });
          });
          const launcher = s.shell(['--service-only', '--port', String(port)]);
          assert.notEqual((await exited(launcher)).code, 0);
          assert.match(launcher.stderr, /端口.*已.*占用/);
          assert.match(launcher.stderr, /--port/);
          assert.ok(launcher.stderr.includes(String(port)));
          assert.equal(fake.exit, undefined, '伪造服务不得被结束');
          const response = await fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(1500) });
          assert.equal(response.status, code);
          assert.deepEqual(await response.json(), {});
          assert.equal(fs.existsSync(s.recordFile), false);
          fake.child.send('stop');
          assert.deepEqual(await exited(fake), { code: 0, signal: null });
        });
      }

      await suiteTest.test('C/D：托盘、单实例、预览与服务进程归属', { timeout: 150000 }, async gui => {
        const running = (await suite.native('processes')).filter(info =>
          /^(rhythm reader|rhythm-reader-desktop)\.exe$/i.test(info.name));
        if (running.length) {
          gui.diagnostic('检测到已有桌面实例，避免干扰全局 io.rhythmreader.desktop-sim 互斥量：' +
            running.map(info => 'PID ' + info.pid + ' ' + info.exe).join('；'));
          return gui.skip('已有 Rhythm Reader 桌面进程，跳过 GUI 用例');
        }
        const s = scope(gui, suite, 'CD 桌面生命周期');
        assert.equal(s.guiEnv.PATH, systemPath);
        const port = await freePort();
        assert.notEqual(port, 3722);
        const base = 'http://127.0.0.1:' + port;
        const args = ['--port', String(port)];
        let first, service, completeC = false;
        const assertSingleService = async () => {
          const rows = await s.ownRows();
          assert.deepEqual(rows.filter(info => samePath(info.exe, suite.node) &&
            commandContainsPath(info.line, path.join(suite.packageDir, 'service/src/index.js'))).map(info => info.pid), [service.pid]);
          assert.equal(readJson(s.recordFile).servicePid, service.pid);
        };

        await gui.test('C：托盘静默、二次托盘不唤醒、普通启动唤醒、WM_CLOSE 暂停预览', async c => {
          first = s.shell(['--tray', ...args], true);
          service = await ready(base);
          await inspectService(suite, s, service, first.child.pid);
          await stableWindow(suite, first, false);
          for (const tray of [true, false]) {
            const start = Date.now();
            const next = s.shell([...(tray ? ['--tray'] : []), ...args], true);
            assert.deepEqual(await exited(next, 8000), { code: 0, signal: null }, next.stderr);
            assert.ok(Date.now() - start < 8000, '第二、第三进程应快速退出');
            await stableWindow(suite, first, !tray);
            await assertSingleService();
          }
          const visible = await windowState(suite, first, true);
          assert.notEqual(visible.iconBig, 0, '主窗口 WM_GETICON(ICON_BIG) 必须非零');
          assert.notEqual(visible.iconSmall, 0, '主窗口 WM_GETICON(ICON_SMALL) 必须非零');
          c.diagnostic('主窗口已被普通二次启动显示，HWND ' + visible.hwnd + '，ICON_BIG=' + visible.iconBig + '，ICON_SMALL=' + visible.iconSmall);
          await until('WebView2 前端连接服务', async () => (await json(base, 'metrics')).connectedClients > 0);
          await suite.native('close', { pid: first.child.pid, hwnd: visible.hwnd });
          await stableWindow(suite, first, false);
          await until('隐藏后暂停预览', async () => {
            const metrics = await json(base, 'metrics');
            return metrics.previewEnabled === false && metrics.previewClients === 0;
          });
          assert.equal(first.exit, undefined);
          await ready(base, service.pid);
          await assertSingleService();
          completeC = true;
        });

        if (!completeC) return gui.test('D：服务归属', d => d.skip('C 未完成，无法建立同一生命周期的前置条件'));
        await gui.test('D1：GUI 崩溃后原服务保活', async d => {
          await s.ownRows();
          assert.equal(first.child.kill('SIGKILL'), true, '仅模拟自有 GUI 崩溃');
          await exited(first);
          await s.gone(first.child.pid);
          await ready(base, service.pid);
          await inspectService(suite, s, service);
          await until('崩溃 GUI 的客户端应断开', async () => (await json(base, 'metrics')).connectedClients === 0);
          d.diagnostic('强杀 GUI 后原服务继续存活，PID ' + service.pid);
        });
        await gui.test('D2：复用服务，经 API 将关闭策略设为 false 后 WM_CLOSE 显式退出且保留原服务', async d => {
          const configFile = path.join(s.dataDir, 'config.json');
          const config = await patchConfig(base, { minimizeToTray: false });
          assert.equal(config.minimizeToTray, false);
          assert.equal(readJson(configFile).minimizeToTray, false);
          const reused = s.shell(args, true);
          d.after(async () => {
            if (!reused.exit && !reused.error) {
              await s.ownRows();
              reused.child.kill('SIGKILL');
              await exited(reused);
            }
          });
          const window = await windowState(suite, reused, true);
          await until('重启 GUI 连接原服务', async () => (await json(base, 'metrics')).connectedClients > 0);
          await ready(base, service.pid);
          await assertSingleService();
          await suite.native('close', { pid: reused.child.pid, hwnd: window.hwnd });
          assert.deepEqual(await exited(reused), { code: 0, signal: null }, reused.stderr);
          await s.gone(reused.child.pid);
          await ready(base, service.pid);
          await inspectService(suite, s, service);
          d.diagnostic('GUI 正常退出，复用的外部服务仍存活，PID ' + service.pid);
        });
        await gui.test('D3：portable stop 优雅停止原服务', async () => {
          await s.stop();
          await s.gone(service.pid);
          assert.equal(fs.existsSync(s.recordFile), false);
          await portReleased(base);
        });
        await gui.test('D4：全新 GUI 显式退出清理自有服务、归属记录、端口及 WebView2', async d => {
          const configFile = path.join(s.dataDir, 'config.json');
          fs.writeFileSync(configFile, JSON.stringify({ ...readJson(configFile), minimizeToTray: false }));
          const fresh = s.shell(args, true);
          const owned = await ready(base);
          await inspectService(suite, s, owned, fresh.child.pid);
          const freshWindow = await windowState(suite, fresh, true);
          await until('全新 GUI 连接自有服务', async () => (await json(base, 'metrics')).connectedClients > 0);
          await suite.native('close', { pid: fresh.child.pid, hwnd: freshWindow.hwnd });
          assert.deepEqual(await exited(fresh, 15000), { code: 0, signal: null }, fresh.stderr);
          await s.gone(fresh.child.pid);
          await s.gone(owned.pid);
          assert.equal(fs.existsSync(s.recordFile), false, '优雅退出必须移除归属记录');
          await portReleased(base);
          await until('GUI、服务与 WebView2 不得残留', async () => (await s.ownRows()).length === 0);
          d.diagnostic('全新自有服务、归属记录和端口均已清理');
        });
      });
    });
});
