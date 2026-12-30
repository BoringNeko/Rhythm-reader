'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { resolveDataDir } = require('../service/src/config');
const { locations, readRecord } = require('../service/src/ownership');

const root = path.resolve(__dirname, '..');
const entry = path.join(root, 'service/src/index.js');
const samePath = (left, right) => path.relative(path.resolve(root, left), right) === '';

function identity(pid) {
  if (process.platform === 'win32') {
    const exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const script = [
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      '$p = Get-CimInstance Win32_Process -Filter "ProcessId = ' + pid + '" -ErrorAction Stop',
      'if ($p) {',
      '  @{ exe = $p.ExecutablePath; line = $p.CommandLine;',
      '     started = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress',
      '}'
    ].join('\n');
    const output = execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 20000, windowsHide: true });
    if (!output.trim()) return null;
    const info = JSON.parse(output);
    info.args = Array.from(info.line?.matchAll(/"([^"]*)"|([^\s"]+)/g) ?? [], match => match[1] ?? match[2]);
    return info;
  }
  const dir = '/proc/' + pid;
  if (!fs.existsSync(dir)) return null;
  const args = fs.readFileSync(dir + '/cmdline', 'utf8').split('\0');
  const stat = fs.readFileSync(dir + '/stat', 'utf8');
  // /proc/<pid>/stat field 22 counts ticks since boot, after the parenthesized process name.
  const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
  const boot = Number(fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)/m)?.[1]);
  return { exe: fs.readlinkSync(dir + '/exe'), args, started: (boot + ticks / hz) * 1000 };
}

function verify(pid, startedAt) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(startedAt) || startedAt <= 0) {
    throw new Error('归属记录格式无效');
  }
  const info = identity(pid);
  const script = info?.args[1];
  if (!script || !info.exe || !samePath(info.exe, process.execPath) || !samePath(script, entry) ||
      !Number.isFinite(info.started) || Math.abs(info.started - startedAt) > 3000) {
    throw new Error('进程身份、启动时间或命令行与归属记录不匹配');
  }
}

async function stopOwned(dataDir, portableOnly = false) {
  const { file, pipe } = locations(dataDir);
  const record = readRecord(file);
  if (!record || (portableOnly && record.portableRoot !== root)) return false;
  verify(record.servicePid, record.serviceStartedAt);
  const socket = net.connect(pipe);
  socket.setTimeout(10000, () => socket.destroy(new Error('等待进程退出超时')));
  socket.write(JSON.stringify({ command: 'shutdown', ...record }) + '\n');
  let result = '';
  for await (const chunk of socket) result += chunk;
  if (result !== 'stopped') throw new Error('归属记录已变化，请重新核对运行实例');
  return true;
}

if (require.main === module) {
  const { values } = parseArgs({ options: { 'data-dir': { type: 'string' } } });
  stopOwned(resolveDataDir(values['data-dir'])).then(stopped => {
    console.log(stopped ? '识别服务已停止' : '未找到自有识别服务');
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { stopOwned };
