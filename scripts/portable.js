'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { fork, spawn } = require('node:child_process');
const { parseArgs } = require('node:util');
const { resolveDataDir, probeDataDir } = require('../service/src/config');
const { stopOwned } = require('./stop-service');

const root = path.resolve(__dirname, '..');
const runtime = path.join(root, 'runtime/node');
const node = path.join(runtime, 'node.exe');
const env = { ...process.env, RHYTHM_READER_TEST_PLUGINS: '0' };
const detached = { detached: true, windowsHide: true, stdio: 'ignore', cwd: root, env };

// The service reports the actual endpoint, including reuse on another port.
// Only a freshly bound instance creates an ownership record.
async function launchService(args) {
  // Only Node workers need the runtime on PATH. WebView2 inherits the caller's PATH.
  const runtimePath = [runtime, process.env.PATH].filter(Boolean).join(path.delimiter);
  const child = fork(path.join(root, 'service/src/index.js'), args, { ...detached, execPath: node, execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...env, PATH: runtimePath, RHYTHM_READER_PORTABLE_LAUNCH: 'service' } });
  try {
    const message = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error('进程启动失败，请检查端口和数据目录')));
      child.once('message', resolve);
    });
    if (message.type === 'error') throw new Error(message.message);
    if (message.type !== 'ready' && message.type !== 'reuse') throw new Error('无法确认服务身份');
    console.log((message.type === 'reuse' ? '复用 ' : '已启动 ') + message.url + ' PID ' + message.pid);
    return message.url;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

async function openApp(url, dataDir, standard) {
  const shell = path.join(root, 'Rhythm Reader.exe');
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter(Boolean).map(dir => path.join(dir, 'Microsoft/Edge/Application/msedge.exe')).find(file => fs.existsSync(file));
  let child;
  if (fs.existsSync(shell)) {
    const args = ['--port', new URL(url).port || '80', '--data-dir', dataDir];
    if (standard) args.push('--standard');
    child = spawn(shell, args, detached);
  } else if (edge) child = spawn(edge, ['--app=' + url + '/'], detached);
  else child = spawn(path.join(process.env.SystemRoot, 'explorer.exe'), [url + '/'], detached);
  await once(child, 'spawn');
  child.unref();
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    port: { type: 'string' }, 'data-dir': { type: 'string' }, standard: { type: 'boolean' }
  } });
  const [action] = positionals;
  if (positionals.length !== 1 || !['app', 'service', 'stop'].includes(action)) {
    throw new Error('请指定一个操作 app、service 或 stop');
  }
  if (values.standard) env.RHYTHM_READER_MODE = 'standard';
  const dataDir = resolveDataDir(values['data-dir']);
  if (action === 'stop') return stopOwned(dataDir, true);
  probeDataDir(dataDir);
  const args = ['--data-dir', dataDir, '--host', '127.0.0.1'];
  if (values.port) args.push('--port', values.port);
  if (values.standard) args.push('--standard');
  const url = await launchService(args);
  if (action === 'app') await openApp(url, dataDir, values.standard);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
