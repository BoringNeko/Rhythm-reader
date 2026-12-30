'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const { execFile, fork, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { buildPortable } = require('./build-portable');
const workerBuilder = require('./build-worker');
const { WindowWorker, canCompileWorker } = require('../plugins/phigros/window-worker');
const { openConfig } = require('../service/src/config');
const { createServer } = require('../service/src/server');
const { locations, readRecord } = require('../service/src/ownership');

const root = path.resolve(__dirname, '..');
const appVersion = require('../package.json').version;
const run = promisify(execFile);
const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const windowsOnly = { skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 120000 };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function scope(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-m4-'));
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    try {
      // Only remove this test's freshly allocated tree, including on Windows.
      assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
      assert.ok(path.basename(dir).startsWith('rr-m4-'));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      assert.equal(fs.existsSync(dir), false, '测试临时目录必须完全清理');
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'M4 测试清理失败');
  });
  const s = { dir, defer: cleanup => cleanups.push(cleanup), file: (...parts) => path.join(dir, ...parts) };
  environment(s, { SESSIONNAME: 'rr-m4-' + randomUUID() });
  return s;
}

function environment(s, values) {
  const previous = Object.entries(values).map(([key]) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  s.defer(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

// fetch/new URL would normalize ../ before transmission. Send the request
// target verbatim so traversal assertions exercise the actual server.
function request(base, target, { method = 'GET', input } = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: target, method, agent: false,
      headers: input === undefined ? {} : { 'Content-Type': 'application/json' } }, res => {
      const chunks = [];
      res.on('error', reject);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('M4 HTTP 请求超时')));
    req.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

async function api(base, target, options) {
  const response = await request(base, '/api/v1/' + target, options);
  assert.equal(response.status, 200, target + ': ' + response.text);
  assert.match(response.headers['content-type'], /application\/json/);
  return response.json();
}

async function server(s) {
  environment(s, { OBS_PASSWORD: undefined, OBS_URL: undefined, RHYTHM_READER_TEST_PLUGINS: '0' });
  const dataDir = s.file('data');
  const app = createServer({ dataDir, mode: 'portable' });
  s.defer(async () => {
    await app.close();
    assert.equal(app.server.listening, false);
  });
  app.server.listen({ port: 0, host: '127.0.0.1' });
  await once(app.server, 'listening');
  return { ...app, dataDir, base: 'http://127.0.0.1:' + app.server.address().port };
}

function assertEnvironment(value, dataDir) {
  assert.equal(value.platform, process.platform);
  assert.equal(value.arch, process.arch);
  assert.equal(value.mode, 'portable');
  assert.equal(value.dataDir, dataDir);
  assert.equal(value.dataDirWritable, true);
  for (const key of ['telemetryEnabled', 'debugScreenshotsEnabled', 'rawFrameSaveEnabled']) {
    assert.equal(value[key], false, key);
  }
  assert.deepEqual(value.logRetention, { maxDays: 7, maxBytes: 50 * 1024 * 1024 });
  assert.equal(value.checks.length, 7);
  assert.deepEqual(value.checks.map(check => check.id).sort(),
    ['webview2', 'wgc', 'ocr', 'dotnet', 'worker', 'dataDir', 'obs'].sort());
  for (const check of value.checks) {
    assert.deepEqual(Object.keys(check).sort(), ['id', 'name', 'status', 'detail', 'impact', 'recovery'].sort());
    assert.ok(['ok', 'warn', 'error', 'skipped'].includes(check.status), check.id);
    assert.ok(typeof check.name === 'string' && check.name.length > 0, check.id);
    assert.ok(typeof check.detail === 'string' && check.detail.length > 0, check.id);
    for (const key of ['impact', 'recovery']) assert.ok(check[key] === null || typeof check[key] === 'string', check.id);
  }
  assert.equal(value.checks.find(check => check.id === 'dataDir').status, 'ok');
  assert.equal(value.checks.find(check => check.id === 'obs').status, 'skipped');
  assert.equal(value.recoveredFromBackup, false);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function trackChild(s, child, shutdown = () => child.kill()) {
  let error;
  child.on('error', value => { error = value; });
  // A portable fork deliberately disconnects IPC before shutdown. Wait for the
  // process exit itself; 'close' can remain pending on that disconnected channel.
  const closed = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', error => resolve({ error }));
  });
  let stopped;
  function stop() {
    return stopped ??= (async () => {
      const timer = setTimeout(() => child.kill(), 5000);
      try {
        if (child.exitCode === null && child.signalCode === null && child.pid) shutdown();
        const result = await closed;
        if (child.pid) assert.equal(alive(child.pid), false, '测试子进程必须已退出');
        return result;
      } finally {
        clearTimeout(timer);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    })();
  }
  s.defer(stop);
  return { stop, closed, get error() { return error; } };
}

async function exited(tracked, timeout = 15000) {
  let timer;
  try {
    return await Promise.race([tracked.closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('测试子进程未按时退出')), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

function command(s, executable, args, env, cwd = s.dir) {
  const child = spawn(executable, args, { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const tracked = trackChild(s, child);
  return { ...tracked, child, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

async function stopScript(s, dataDir, env, expected = 0) {
  const proc = command(s, process.execPath, [path.join(root, 'scripts/stop-service.js'), '--data-dir', dataDir], env);
  const result = await exited(proc, 30000);
  assert.equal(result.code, expected, proc.stderr);
  assert.equal(result.signal, null);
  return proc;
}

async function portReleased(base) {
  const probe = net.createServer();
  try {
    probe.listen(Number(new URL(base).port), '127.0.0.1');
    await once(probe, 'listening');
  } finally { if (probe.listening) await new Promise(resolve => probe.close(resolve)); }
}

async function ownedService(s) {
  const dataDir = s.file('隔离 服务数据');
  const env = { ...portableEnvironment(s), RHYTHM_READER_DATA_DIR: dataDir, RHYTHM_READER_PORTABLE_LAUNCH: 'service' };
  const child = fork(path.join(root, 'service/src/index.js'),
    ['--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
    { execArgv: [], cwd: s.dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stderr = '';
  child.stdout.resume();
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const tracked = trackChild(s, child);
  const file = locations(dataDir).file;
  let record;
  s.defer(async () => {
    if (record && child.exitCode === null && child.signalCode === null) {
      // Restore only this child's original identity after forgery tests.
      fs.writeFileSync(file, JSON.stringify(record));
      await stopScript(s, dataDir, env);
      assert.deepEqual(await exited(tracked), { code: 0, signal: null }, stderr);
    }
  });
  const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(15000) });
  assert.equal(ready.type, 'ready', stderr);
  assert.equal(ready.pid, child.pid);
  assert.match(ready.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  child.disconnect(); // Portable ownership, rather than the test IPC, controls shutdown.
  record = readRecord(file);
  assert.deepEqual(record, { servicePid: child.pid, serviceStartedAt: ready.startedAt, portableRoot: root });
  assert.equal((await api(ready.url, 'status')).pid, child.pid);
  return { child, tracked, ready, dataDir, env, file, record };
}

test('M4 停止服务：自有便携实例优雅退出、清理归属记录并释放端口', windowsOnly, async t => {
  const s = scope(t);
  const service = await ownedService(s);
  assert.match((await stopScript(s, service.dataDir, service.env)).stdout, /识别服务已停止/);
  assert.deepEqual(await exited(service.tracked), { code: 0, signal: null });
  assert.equal(alive(service.child.pid), false);
  assert.equal(readRecord(service.file), null);
  await assert.rejects(request(service.ready.url, '/api/v1/status'), error => error.code === 'ECONNREFUSED');
  await portReleased(service.ready.url);
});

test('M4 停止服务：无归属记录时安全返回且不影响其他实例', windowsOnly, async t => {
  const s = scope(t);
  const service = await ownedService(s);
  const dataDir = s.file('没有 归属记录');
  assert.match((await stopScript(s, dataDir, service.env)).stdout, /未找到自有识别服务/);
  assert.equal(fs.existsSync(dataDir), false);
  assert.equal(alive(service.child.pid), true);
  assert.equal((await api(service.ready.url, 'status')).pid, service.child.pid);
  assert.deepEqual(readRecord(service.file), service.record);
});

for (const kind of ['测试进程 PID', '无关子进程/错误脚本', '篡改启动时间']) {
  test('M4 停止服务安全：拒绝' + kind + '，服务和无关进程均存活', windowsOnly, async t => {
    const s = scope(t);
    const service = await ownedService(s);
    let forged;
    let unrelated;
    if (kind === '测试进程 PID') {
      forged = { ...service.record, servicePid: process.pid, serviceStartedAt: performance.timeOrigin };
    } else if (kind === '无关子进程/错误脚本') {
      const script = s.file('无关 入口.js');
      fs.writeFileSync(script, "process.send({ pid: process.pid, startedAt: performance.timeOrigin }); setInterval(() => {}, 1000);");
      unrelated = fork(script, [], { execArgv: [], env: { ...service.env, SESSIONNAME: 'rr-m4-unrelated-' + randomUUID() },
        cwd: s.dir, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      trackChild(s, unrelated);
      const [ready] = await once(unrelated, 'message', { signal: AbortSignal.timeout(10000) });
      assert.equal(ready.pid, unrelated.pid);
      forged = { ...service.record, servicePid: unrelated.pid, serviceStartedAt: ready.startedAt };
    } else {
      forged = { ...service.record, serviceStartedAt: service.record.serviceStartedAt - 60000 };
    }
    const text = JSON.stringify(forged);
    fs.writeFileSync(service.file, text);
    const rejected = await stopScript(s, service.dataDir, service.env, 1);
    assert.match(rejected.stderr, /身份|启动时间|命令行/);
    assert.equal(alive(process.pid), true);
    assert.equal(alive(service.child.pid), true);
    if (unrelated) assert.equal(alive(unrelated.pid), true, '错误脚本进程不得被停止');
    assert.equal((await api(service.ready.url, 'status')).pid, service.child.pid);
    assert.equal(fs.readFileSync(service.file, 'utf8'), text, '拒绝停止时不得删除或改写归属证据');
  });
}

const opencvVersion = '4.14.0.20261127';
const dllVersions = {
  'OpenCvSharp.dll': opencvVersion, 'OpenCvSharpExtern.dll': opencvVersion,
  'System.Memory.dll': '4.6.3', 'System.Buffers.dll': '4.6.1',
  'System.Numerics.Vectors.dll': '4.6.1', 'System.Runtime.CompilerServices.Unsafe.dll': '6.1.2'
};

function assertWorkerFiles(dir, files, prefix = '') {
  const names = ['WindowWorker.exe.config', ...Object.keys(dllVersions)];
  assert.deepEqual(files.map(file => file.path).sort(), names.map(name => prefix + name).sort());
  assert.deepEqual(fs.readdirSync(path.join(dir, prefix)).sort(), ['WindowWorker.exe', ...names].sort());
  for (const file of files) {
    const bytes = fs.readFileSync(path.join(dir, file.path));
    assert.equal(file.size, bytes.length, file.path);
    assert.equal(file.sha256, sha256(bytes), file.path);
    if (file.path.endsWith('.dll')) assert.equal(file.version, dllVersions[path.basename(file.path)]);
  }
}

test('M4 Worker：真实构建的 PE 文件和 SHA-256 有效，预编译加载优先于开发态编译', windowsOnly, async t => {
  const s = scope(t);
  const built = await workerBuilder.buildWorker({ outFile: s.file('构建 输出', 'WindowWorker.exe') });
  const bytes = fs.readFileSync(built.exePath);
  assert.ok(built.size > 0);
  assert.equal(built.size, bytes.length);
  assert.match(built.sha256, /^[0-9a-f]{64}$/);
  assert.equal(built.sha256, sha256(bytes));
  assert.equal(bytes.toString('ascii', 0, 2), 'MZ');
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.toString('ascii', pe, pe + 4), 'PE\0\0');
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, 'Worker 必须是 x64');
  assert.equal(built.opencvVersion, opencvVersion);
  assertWorkerFiles(path.dirname(built.exePath), built.dependencies);

  // Resolve installation paths against an actual module copy; never rename
  // or replace a developer-owned Worker in the checkout.
  const pluginDir = s.file('安装 副本', 'plugins', 'phigros');
  fs.mkdirSync(path.join(pluginDir, 'bin'), { recursive: true });
  const moduleFile = path.join(pluginDir, 'window-worker.js');
  fs.copyFileSync(path.join(root, 'plugins/phigros/window-worker.js'), moduleFile);
  const installed = require(moduleFile);
  s.defer(() => delete require.cache[moduleFile]);
  const bin = path.join(pluginDir, 'bin/WindowWorker.exe');
  const fallback = path.resolve(pluginDir, '../../WindowWorker.exe');
  fs.copyFileSync(built.exePath, bin);
  fs.copyFileSync(built.exePath, fallback);
  environment(s, { RHYTHM_READER_WORKER_EXE: built.exePath });
  assert.equal(installed.resolvePrecompiledWorker(), built.exePath);
  process.env.RHYTHM_READER_WORKER_EXE = path.dirname(built.exePath);
  assert.equal(installed.resolvePrecompiledWorker(), bin, '目录不能被误识别为可执行文件');
  delete process.env.RHYTHM_READER_WORKER_EXE;
  assert.equal(installed.resolvePrecompiledWorker(), bin);
  fs.unlinkSync(bin);
  assert.equal(installed.resolvePrecompiledWorker(), fallback);
  fs.unlinkSync(fallback);
  assert.equal(installed.resolvePrecompiledWorker(), null);

  process.env.RHYTHM_READER_WORKER_EXE = built.exePath;
  assert.equal(canCompileWorker(), true, '同时保留可用的开发态编译路径');
  const compile = t.mock.method(workerBuilder, 'buildWorker', () => { throw new Error('不应调用开发态编译'); });
  const worker = new WindowWorker();
  s.defer(() => worker.stop());
  const starting = worker.start({ windowTitle: '不存在的 M4 窗口 ' + randomUUID(), targetFps: 2 }, () => {}, () => {});
  const child = worker.child;
  assert.ok(child, '应立即启动预编译 Worker');
  const tracked = trackChild(s, child, () => worker.stop());
  await starting;
  assert.equal(worker.usingPrecompiled, true);
  assert.equal(child.spawnfile, built.exePath);
  assert.equal(compile.mock.callCount(), 0);
  await once(child, 'spawn', { signal: AbortSignal.timeout(10000) });
  assert.equal(tracked.error, undefined);
  await tracked.stop();
});

test('M4 Worker：OBS 同帧输出候选，独立开关、缺库与源码模式可回退', windowsOnly, async t => {
  const s = scope(t);
  const built = await workerBuilder.buildWorker({ outFile: s.file('含 OpenCV', 'WindowWorker.exe') });
  const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing',
    '$bmp = [Drawing.Bitmap]::new(768,480)',
    '$g = [Drawing.Graphics]::FromImage($bmp)',
    '$g.Clear([Drawing.Color]::Black)',
    '$g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit',
    "$font = [Drawing.Font]::new('Segoe UI',22,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)",
    "$combo = [Drawing.Font]::new('Segoe UI',32,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)",
    "$g.DrawString('0000000',$font,[Drawing.Brushes]::White,640,12,[Drawing.StringFormat]::GenericTypographic)",
    "$g.DrawString('123',$combo,[Drawing.Brushes]::White,358,3,[Drawing.StringFormat]::GenericTypographic)",
    '$g.FillRectangle([Drawing.Brushes]::Cyan,681,0,1,60)',
    '$g.FillRectangle([Drawing.Brushes]::DarkRed,324,170,72,10)',
    '$g.FillRectangle([Drawing.Brushes]::SteelBlue,410,210,54,6)',
    '$g.FillRectangle([Drawing.Brushes]::White,60,300,640,3)',
    '$g.Dispose()', '$font.Dispose()', '$combo.Dispose()',
    '$stream = [IO.MemoryStream]::new()',
    '$bmp.Save($stream,[Drawing.Imaging.ImageFormat]::Png)',
    '[Convert]::ToBase64String($stream.ToArray())', '$stream.Dispose()', '$bmp.Dispose()'
  ].join('\n')], { windowsHide: true, timeout: 30000 });
  const request = { cmd: 'analyze_base64', id: 1, img: stdout.trim(), opts: { scanJudges: true, scanLineColor: true } };
  async function observe(exe, overrides = {}, failure) {
    const env = { ...process.env, RHYTHM_READER_OPENCV: '1', RHYTHM_READER_OPENCV_DIGITS: '1',
      RHYTHM_READER_OPENCV_EFFECTS: '1', ...overrides };
    const proc = run(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(root, 'plugins/phigros/ocr-worker.ps1'), exe], { env, cwd: s.dir, windowsHide: true, timeout: 30000 });
    proc.child.stdin.end(JSON.stringify(request) + '\n{"cmd":"quit"}\n');
    const output = await proc;
    assert.equal(output.stderr, '');
    const [ready, frame] = output.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(ready.ready, true);
    assert.equal(frame.ok, true, frame.error);
    for (const message of [ready, frame]) {
      assert.equal(message.opencvAvailable, !failure, message.opencvError);
      assert.equal(message.visionPath, failure ? 'fallback+winrt' : 'opencv+winrt');
      if (failure) assert.match(message.opencvError, failure);
      else assert.equal(message.opencvError, null);
    }
    assert.equal(frame.capMethod, 'obs');
    assert.equal(frame.templateScoreText, '0000000');
    assert.ok(frame.timingMs.baseMs > 0);
    assert.equal(frame.timingMs.opencvTotalMs > 0, !failure);
    assert.ok(frame.timingMs.totalMs >= frame.timingMs.baseMs);
    return frame;
  }

  const full = await observe(built.exePath);
  assert.equal(full.opencvScoreText, '0000000');
  assert.equal(full.opencvScoreDigitConfidences.length, 7);
  assert.deepEqual(full.opencvScoreOccluded, [3]);
  assert.equal(full.opencvScoreAlt.length, 2);
  assert.equal(full.opencvComboText, '123');
  assert.equal(full.opencvComboGroups, 3);
  assert.equal(full.opencvComboDigitConfidences.length, 3);
  assert.equal(full.opencvLineColor, 'white');
  assert.equal(full.opencvBadMarks.length, 1);
  assert.equal(full.opencvRedCandidates.length, 1);
  assert.equal(full.opencvFadeMarks.length, 1);
  const digits = await observe(built.exePath, { RHYTHM_READER_OPENCV_EFFECTS: '0' });
  assert.equal(digits.opencvScoreText, full.opencvScoreText);
  assert.equal(digits.timingMs.opencvEffectsMs, 0);
  assert.equal(digits.opencvBadMarks, undefined);
  const effects = await observe(built.exePath, { RHYTHM_READER_OPENCV_DIGITS: '0' });
  assert.deepEqual(effects.opencvBadMarks, full.opencvBadMarks);
  assert.equal(effects.timingMs.opencvHudMs, 0);
  assert.equal(effects.opencvScoreText, undefined);
  await observe(built.exePath, { RHYTHM_READER_OPENCV: '0' }, /RHYTHM_READER_OPENCV=0/);
  for (const name of ['OpenCvSharpExtern.dll', 'OpenCvSharp.dll']) {
    const file = path.join(path.dirname(built.exePath), name);
    fs.renameSync(file, file + '.isolated');
    try { await observe(built.exePath, {}, new RegExp(name)); }
    finally { fs.renameSync(file + '.isolated', file); }
  }
  const plain = await workerBuilder.buildWorker({ outFile: s.file('纯模板', 'WindowWorker.exe'), enableOpenCv: false });
  assert.deepEqual(plain.dependencies, []);
  assert.equal(plain.opencvVersion, null);
  await observe(plain.exePath, {}, /HAS_OPENCV/);
  await observe('', {}, /No precompiled worker/);
});

test('M4 配置：损坏文件保留为 .corrupt.，跳过无效备份并恢复最新合法 .bak', t => {
  const s = scope(t);
  const config = openConfig(s.dir, 'portable');
  const file = s.file('config.json');
  const backups = [
    ['1000', { ...config.value, targetFps: 15, theme: 'light' }],
    ['2000', { ...config.value, targetFps: 30, theme: 'dark', userModifiedFields: ['targetFps'] }],
    ['3000', { ...config.value, targetFps: 999 }],
    ['4000', '{broken backup']
  ];
  for (const [stamp, value] of backups) {
    fs.writeFileSync(file + '.' + stamp + '.bak', typeof value === 'string' ? value : JSON.stringify(value));
  }
  const corrupt = '{broken config: 测试损坏';
  fs.writeFileSync(file, corrupt);
  const recovered = openConfig(s.dir, 'portable');
  assert.equal(recovered.recoveredFromBackup, true);
  assert.equal(recovered.settings().targetFps, 30);
  assert.equal(recovered.settings().theme, 'dark');
  assert.deepEqual(recovered.value, backups[1][1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), backups[1][1]);
  const copies = fs.readdirSync(s.dir).filter(name => name.startsWith('config.json.corrupt.'));
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(s.file(copies[0]), 'utf8'), corrupt);
  for (const [stamp, value] of backups) {
    assert.equal(fs.readFileSync(file + '.' + stamp + '.bak', 'utf8'), typeof value === 'string' ? value : JSON.stringify(value));
  }
  assert.equal(openConfig(s.dir, 'portable').recoveredFromBackup, false);
});

test('M4 配置：没有合法备份时明确报错并保留损坏原文', t => {
  const s = scope(t);
  fs.writeFileSync(s.file('config.json'), '{broken');
  fs.writeFileSync(s.file('config.json.1000.bak'), 'null');
  assert.throws(() => openConfig(s.dir, 'portable'), /配置损坏且没有可用备份/);
  assert.equal(fs.readFileSync(s.file('config.json'), 'utf8'), '{broken');
});

test('M4 环境 API：返回平台、隐私默认值、7 天/50 MB 日志和七项检查，未启用 OBS 时跳过', { timeout: 60000 }, async t => {
  const app = await server(scope(t));
  assertEnvironment(await api(app.base, 'environment'), app.dataDir);
});

function snapshotTree(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map(name => {
    const stat = fs.statSync(path.join(dir, name));
    return { name, mtimeMs: stat.mtimeMs, size: stat.size,
      hash: stat.isFile() ? sha256(fs.readFileSync(path.join(dir, name))) : null };
  });
}

function legacySource(s, invalidCatalog = false) {
  const dir = s.file('旧版 只读来源', 'data');
  fs.mkdirSync(dir, { recursive: true });
  const password = 'm4-fictional-secret-' + randomUUID();
  const song = { id: 'm4-local-song', title: 'M4 本地导入测试曲', composer: 'M4', aliases: ['M4 import fixture'],
    notes: { IN: 1000 }, constants: { IN: 15.2 }, levels: { IN: 15 }, bpm: 160, durationSec: 120,
    coverPath: 'C:/旧版 缓存/private-cover.png', obsPassword: password };
  const state = { roomId: 'fictional-room', liveToken: 'fictional-token', rhythm: { sessionSongs: 99 },
    obsPassword: 'unrelated-top-level-secret', phigros: { captureType: 'window', windowHwnd: '123',
      windowTitle: 'M4 投屏 (1920×1080)', targetFps: 30, obsSourceName: 'M4 备用来源',
      obsUrl: 'ws://127.0.0.1:4455', obsPassword: password, roomId: 'nested-room',
      theme: 'dark', pluginSettings: { phigros: { fixedTotalNotes: 9999 } } } };
  const catalog = { catalogVersion: 2, lastSyncAt: 1234, songs: [invalidCatalog ? { ...song, title: null } : song] };
  for (const [name, value] of [['state.json', state], ['phigros-catalog.json', catalog]]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
    fs.chmodSync(file, 0o444);
    s.defer(() => fs.chmodSync(file, 0o666));
  }
  return { dir, sourceDir: path.dirname(dir), password, song, before: snapshotTree(dir) };
}

test('M4 迁移 API：白名单、真实 DPAPI、只读曲库副本及重复导入保留用户 FPS', windowsOnly, async t => {
  const s = scope(t);
  const legacy = legacySource(s);
  const app = await server(s);
  const result = await api(app.base, 'import-legacy', { method: 'POST', input: { sourceDir: legacy.sourceDir } });
  assert.equal(result.ok, true);
  assert.equal(result.importedConfig, true);
  assert.equal(result.importedObsPassword, true);
  assert.equal(result.importedCatalogCount, 1);
  assert.deepEqual(result.importedFields.sort(), ['source', 'targetFps', 'fallbackObsSource', 'obsUrl', 'obsPassword'].sort());
  assert.deepEqual(result.preservedFields, []);
  const settings = await api(app.base, 'config');
  assert.deepEqual(settings.source, { type: 'wgc', hwnd: 123, title: 'M4 投屏', obsSourceName: '' });
  assert.equal(settings.targetFps, 30);
  assert.equal(settings.fallbackObsSource, 'M4 备用来源');
  assert.equal(settings.obsPasswordConfigured, true);
  assert.equal(settings.theme, 'system');
  assert.equal(settings.pluginSettings.phigros.fixedTotalNotes, 0);
  const configFile = path.join(app.dataDir, 'config.json');
  const raw = fs.readFileSync(configFile, 'utf8');
  const saved = JSON.parse(raw);
  assert.deepEqual(Object.keys(saved).sort(), ['version', 'source', 'targetFps', 'fallbackObsSource', 'obsUrl', 'obsSecretId'].sort());
  for (const forbidden of [legacy.password, 'obsPassword', 'roomId', 'liveToken', 'rhythm', 'fictional-token']) {
    assert.equal(raw.includes(forbidden), false, 'config.json 不得包含旧版无关字段或明文密码');
  }
  const secret = path.join(app.dataDir, 'obs-' + saved.obsSecretId + '.dpapi');
  const encrypted = fs.readFileSync(secret);
  assert.ok(encrypted.length > 0);
  assert.equal(encrypted.includes(Buffer.from(legacy.password)), false);
  const reopened = openConfig(app.dataDir, 'portable');
  assert.equal(reopened.settings().obsPasswordConfigured, true);
  assert.equal((await reopened.obsOptions()).obsPassword, legacy.password, '必须经 DPAPI 解密恢复密码');
  assert.equal(JSON.stringify(settings).includes(legacy.password), false);

  const catalogFile = path.join(app.dataDir, 'phigros-catalog.json');
  const imported = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  const { coverPath, obsPassword, ...expectedSong } = legacy.song;
  assert.deepEqual(imported, { catalogVersion: 2, lastSyncAt: 1234, count: 1, songs: [expectedSong] });
  const matches = await api(app.base, 'catalog?q=' + encodeURIComponent(legacy.song.title));
  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0].notes, { IN: 1000 });
  assert.notEqual(fs.realpathSync(catalogFile), fs.realpathSync(path.join(legacy.dir, 'phigros-catalog.json')));

  await api(app.base, 'config', { method: 'PATCH', input: { targetFps: 24 } });
  const beforeRepeat = fs.readFileSync(configFile, 'utf8');
  const catalogBeforeRepeat = fs.readFileSync(catalogFile, 'utf8');
  const repeated = await api(app.base, 'import-legacy', { method: 'POST', input: { sourceDir: legacy.sourceDir } });
  assert.ok(repeated.preservedFields.includes('targetFps'));
  assert.equal(repeated.importedConfig, false);
  assert.equal(repeated.importedObsPassword, false);
  assert.equal(repeated.importedCatalogCount, 0);
  assert.deepEqual(repeated.importedFields, []);
  assert.equal((await api(app.base, 'config')).targetFps, 24);
  assert.equal(fs.readFileSync(configFile, 'utf8'), beforeRepeat);
  assert.equal(fs.readFileSync(catalogFile, 'utf8'), catalogBeforeRepeat);
  assert.deepEqual(fs.readFileSync(secret), encrypted);
  assert.equal(fs.readdirSync(app.dataDir).filter(name => name.endsWith('.dpapi')).length, 1);
  assert.deepEqual(snapshotTree(legacy.dir), legacy.before, '旧版源文件内容、清单和修改时间必须保持不变');
});

test('M4 迁移 API：无效曲库拒绝导入，配置、凭据和来源均不被部分修改', { timeout: 10000 }, async t => {
  const s = scope(t);
  const legacy = legacySource(s, true);
  const app = await server(s);
  const file = path.join(app.dataDir, 'config.json');
  const before = fs.readFileSync(file, 'utf8');
  const response = await request(app.base, '/api/v1/import-legacy', { method: 'POST', input: { sourceDir: legacy.sourceDir } });
  assert.equal(response.status, 400);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(app.dataDir, 'phigros-catalog.json')), false);
  assert.equal(fs.readdirSync(app.dataDir).some(name => name.endsWith('.dpapi')), false);
  assert.deepEqual(snapshotTree(legacy.dir), legacy.before);
});

function uiFixture(s) {
  const uiDir = s.file('离线 页面');
  fs.mkdirSync(path.join(uiDir, 'assets'), { recursive: true });
  const html = '<!doctype html><html lang="zh-CN"><title>M4 离线测试</title><script src="/assets/app.js"></script></html>';
  fs.writeFileSync(path.join(uiDir, 'index.html'), html);
  fs.writeFileSync(path.join(uiDir, 'assets/app.js'), 'globalThis.m4Offline = true;');
  environment(s, { RHYTHM_READER_UI_DIR: uiDir });
  return { uiDir, html };
}

test('M4 离线 UI：指定目录的首页、静态资源及 HEAD 无需网络即可返回', async t => {
  const s = scope(t);
  const ui = uiFixture(s);
  const app = await server(s);
  const response = await request(app.base, '/');
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^text\/html/);
  assert.equal(response.text, ui.html);
  const asset = await request(app.base, '/assets/app.js?v=offline');
  assert.equal(asset.status, 200);
  assert.match(asset.headers['content-type'], /javascript/);
  assert.equal(asset.text, 'globalThis.m4Offline = true;');
  const head = await request(app.base, '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.equal(Number(head.headers['content-length']), Buffer.byteLength(ui.html));
});

test('M4 离线 UI：原始/编码路径穿越、非法路径和目录链接越界均被拒绝', async t => {
  const s = scope(t);
  const { uiDir } = uiFixture(s);
  const outside = s.file('私有 文件');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'package.json'), '{"private":"M4-outside-secret"}');
  fs.writeFileSync(s.file('package.json'), '{"private":"M4-outside-secret"}');
  fs.symlinkSync(outside, path.join(uiDir, 'assets/escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const app = await server(s);
  for (const target of ['/../../package.json', '/../package.json', '/%2e%2e/package.json',
    '/%2e%2e%2fpackage.json', '/..%5cpackage.json', '/C:%5cWindows%5cwin.ini',
    '/%00index.html', '/%ZZ', '/assets/escape/package.json']) {
    const response = await request(app.base, target);
    assert.ok([403, 404].includes(response.status), target + ': ' + response.status);
    assert.equal(response.text.includes('M4-outside-secret'), false, target);
  }
});

async function zipEntries(zipPath) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$archive = [IO.Compression.ZipFile]::OpenRead($env:RR_M4_ZIP)',
    'try { ConvertTo-Json -Compress -InputObject @($archive.Entries | ForEach-Object { $_.FullName }) } finally { $archive.Dispose() }'
  ].join('\n');
  const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 30000, encoding: 'utf8', env: { ...process.env, RR_M4_ZIP: zipPath }
  });
  return JSON.parse(stdout.replace(/^\uFEFF/, ''));
}

function portableEnvironment(s) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(path|node_.*|data_dir|datadir|obs_.*|sessionname|localappdata|appdata|temp|tmp)$/i.test(key) || /^RHYTHM_READER_/i.test(key)) delete env[key];
  }
  for (const dir of ['LocalAppData', 'AppData', 'Temp']) fs.mkdirSync(s.file('隔离 环境', dir), { recursive: true });
  return { ...env, PATH: '', LOCALAPPDATA: s.file('隔离 环境', 'LocalAppData'),
    APPDATA: s.file('隔离 环境', 'AppData'), TEMP: s.file('隔离 环境', 'Temp'), TMP: s.file('隔离 环境', 'Temp'),
    RHYTHM_READER_MODE: 'portable',
    // The release marker must exclude fixtures even under explicit opt-in.
    RHYTHM_READER_TEST_PLUGINS: '1', SESSIONNAME: 'rr-m4-' + randomUUID() };
}

test('M4 ZIP：发布清单无开发/用户数据，中文空格路径用包内 Node 独立运行并干净退出', windowsOnly, async t => {
  const s = scope(t);
  // skipUiBuild can build on a missing index; refuse that side effect here
  // because this release test is explicitly forbidden to modify desktop/.
  assert.ok(fs.statSync(path.join(root, 'desktop/dist/index.html'), { throwIfNoEntry: false })?.isFile(),
    '请先提供 desktop/dist 离线构建；本测试不修改 desktop/');
  const { zipPath } = await buildPortable({ skipUiBuild: true, outDir: s.file('临时 构建输出') });
  assert.equal(path.dirname(zipPath), s.file('临时 构建输出'));
  t.diagnostic('已在独立临时目录构建并校验本次源码发布包');
  const entries = await zipEntries(zipPath);
  assert.ok(entries.length > 0);
  const names = entries.map(name => name.replaceAll('\\', '/'));
  assert.equal(new Set(names.map(name => name.toLowerCase())).size, names.length, '禁止重名覆盖文件');
  for (const name of names) {
    assert.equal(path.win32.isAbsolute(name), false, name);
    assert.equal(name.includes(':'), false, name);
    assert.equal(name.split('/').some(part => part === '..' || part === '.'), false, name);
    assert.doesNotMatch(name, /(^|\/)(test|tests|fixtures|mock-plugins|node_modules|data)(\/|$)/i);
    assert.doesNotMatch(name, /\.test\.js$/i);
  }
  for (const name of names) {
    assert.doesNotMatch(name, /^adapters(?:\/|$)/i);
    assert.notEqual(name.toLowerCase(), 'start-companion.cmd');
    assert.notEqual(name.toLowerCase(), 'scripts/stop-companion.js');
  }
  for (const required of ['runtime/node/node.exe', 'plugins/phigros/bin/WindowWorker.exe', 'ui/index.html',
    'LICENSE', 'THIRD_PARTY_NOTICES.txt', 'version-manifest.json', 'portable.marker', 'scripts/portable.js',
    'scripts/stop-service.js', 'Rhythm Reader.cmd', 'start-service.cmd', 'stop-all.cmd']) {
    assert.ok(names.includes(required), required);
  }
  const packageDir = s.file('临时 测试', '节奏 读取 便携包');
  await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '[IO.Compression.ZipFile]::ExtractToDirectory($env:RR_M4_ZIP, $env:RR_M4_DEST)'
  ].join('\n')], { windowsHide: true, timeout: 30000,
    env: { ...process.env, RR_M4_ZIP: zipPath, RR_M4_DEST: packageDir } });
  const extracted = fs.readdirSync(packageDir, { recursive: true });
  const files = extracted.filter(name => fs.statSync(path.join(packageDir, name)).isFile()).map(name => name.split(path.sep).join('/'));
  assert.deepEqual(files.sort(), names.filter(name => !name.endsWith('/')).sort());
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'version-manifest.json'), 'utf8'));
  assert.equal(manifest.appVersion, appVersion);
  assert.equal(manifest.platform, 'win32-x64');
  assert.equal(manifest.protocolVersion, 1);
  assert.deepEqual(manifest.plugins.map(plugin => plugin.id), ['phigros']);
  assert.equal(manifest.worker.path, 'plugins/phigros/bin/WindowWorker.exe');
  assert.match(manifest.worker.sha256, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(path.join(packageDir, manifest.worker.path)).size, manifest.worker.size);
  assert.equal(sha256(fs.readFileSync(path.join(packageDir, manifest.worker.path))), manifest.worker.sha256);
  assert.equal(manifest.worker.config.path, manifest.worker.path + '.config');
  assert.equal(manifest.worker.opencv.version, opencvVersion);
  assertWorkerFiles(packageDir, [manifest.worker.config, ...manifest.worker.opencv.files], 'plugins/phigros/bin/');
  for (const font of ['material-symbols', 'roboto', 'jetbrains-mono']) {
    assert.ok(files.some(name => path.basename(name).startsWith(font) && name.endsWith('.woff2')), font);
  }
  assert.equal(fs.existsSync(path.join(packageDir, 'scripts/build-worker.js')), false);
  assert.equal(files.some(name => name.endsWith('.cs')), false);
  const dataDir = path.join(packageDir, 'data');
  assert.equal(fs.existsSync(dataDir), false);
  const node = path.join(packageDir, 'runtime/node/node.exe');
  const env = { ...portableEnvironment(s), RHYTHM_READER_PORTABLE_LAUNCH: 'service' };
  assert.equal(env.PATH, '');
  const child = fork(path.join(packageDir, 'service/src/index.js'), ['--host', '127.0.0.1', '--port', '0'], {
    execPath: node, execArgv: [], cwd: packageDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const tracked = trackChild(s, child);
  const stop = () => command(s, node, [path.join(packageDir, 'scripts/portable.js'), 'stop'], env, packageDir);
  s.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopping = stop();
      assert.deepEqual(await exited(stopping), { code: 0, signal: null }, stopping.stderr);
      await exited(tracked);
    }
  });
  const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(15000) });
  assert.equal(ready.type, 'ready', stderr);
  assert.equal(ready.pid, child.pid);
  assert.equal(child.spawnfile, node);
  child.disconnect();
  assert.match(ready.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  assert.equal(fs.statSync(dataDir).isDirectory(), true);
  assert.equal(fs.statSync(path.join(dataDir, 'config.json')).isFile(), true);
  const recordFile = path.join(dataDir, 'service-pids.json');
  assert.deepEqual(readRecord(recordFile), { servicePid: child.pid, serviceStartedAt: ready.startedAt, portableRoot: packageDir });
  const page = await request(ready.url, '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.match(page.text, /<html[\s>]/i);
  const games = await api(ready.url, 'games');
  assert.equal(games.length, 1);
  assert.equal(games[0].id, 'phigros');
  const status = await api(ready.url, 'status');
  assert.equal(status.service, 'rhythm-reader');
  assert.equal(status.pid, child.pid);
  assert.equal(status.version, appVersion);
  const diagnostics = await api(ready.url, 'environment');
  assertEnvironment(diagnostics, dataDir);
  const worker = diagnostics.checks.find(check => check.id === 'worker');
  assert.equal(worker.status, 'ok');
  assert.match(worker.detail, /预编译/);
  const stopping = stop();
  assert.deepEqual(await exited(stopping), { code: 0, signal: null }, stopping.stderr);
  const exit = await exited(tracked);
  assert.deepEqual(exit, { code: 0, signal: null }, stderr);
  assert.equal(tracked.error, undefined);
  assert.equal(alive(child.pid), false);
  assert.equal(fs.existsSync(recordFile), false);
  await assert.rejects(request(ready.url, '/api/v1/status'), error => error.code === 'ECONNREFUSED');
  await portReleased(ready.url);
});

test('M4 版本同步：package.json、desktop/package.json、Cargo.toml、tauri.conf.json 与锁文件一致', () => {
  const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
  assert.match(appVersion, semver);
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));
  const desktopLock = JSON.parse(fs.readFileSync(path.join(root, 'desktop/package-lock.json'), 'utf8'));
  const tauriConf = JSON.parse(fs.readFileSync(path.join(root, 'desktop/src-tauri/tauri.conf.json'), 'utf8'));
  const cargoToml = fs.readFileSync(path.join(root, 'desktop/src-tauri/Cargo.toml'), 'utf8');
  const cargoMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
  assert.ok(cargoMatch, 'Cargo.toml 应声明版本号');
  const cargoLock = fs.readFileSync(path.join(root, 'desktop/src-tauri/Cargo.lock'), 'utf8');
  const lockMatch = cargoLock.match(/\[\[package\]\]\r?\nname = "rhythm-reader-desktop"\r?\nversion = "([^"]+)"/);
  assert.ok(lockMatch, 'Cargo.lock 应包含 rhythm-reader-desktop 版本');
  assert.equal(desktopPkg.version, appVersion);
  assert.equal(tauriConf.version, appVersion);
  assert.equal(cargoMatch[1], appVersion);
  assert.equal(desktopLock.version, appVersion);
  assert.equal(desktopLock.packages?.['']?.version, appVersion);
  assert.equal(lockMatch[1], appVersion);
});
