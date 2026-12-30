'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { defaultMode, resolveDataDir, probeDataDir } = require('./config');
const { maxDays, maxBytes } = require('./logger');
const { resolvePrecompiledWorker, canCompileWorker } = require('../../plugins/phigros/window-worker');
const { ObsWsClient } = require('../../plugins/phigros/obs-ws');

const windows = process.env.SystemRoot || 'C:/Windows';
const system = path.join(windows, 'System32');
const run = promisify(execFile);
const options = { windowsHide: true, timeout: 8000, encoding: 'utf8' };

function item(id, name, status, detail, impact = null, recovery = null) {
  return { id, name, status, detail, impact, recovery };
}

async function registry(key, name) {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await run(path.join(system, 'reg.exe'), ['query', key, '/v', name], options);
    return stdout.match(/REG_(?:SZ|DWORD)\s+(\S+)/)?.[1] ?? null;
  } catch { return null; }
}

async function webview() {
  const client = '\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  for (const root of ['HKCU\\SOFTWARE', 'HKLM\\SOFTWARE\\WOW6432Node', 'HKLM\\SOFTWARE']) {
    const version = await registry(root + client, 'pv');
    if (version && /^[1-9]\d*\.\d+\.\d+\.\d+$/.test(version)) {
      return item('webview2', 'WebView2 Runtime', 'ok', version);
    }
  }
  return item('webview2', 'WebView2 Runtime', 'error', '未检测到 WebView2 Runtime',
    '无法启动桌面图形窗口', '安装 Microsoft Edge WebView2 Runtime');
}

function wgc() {
  const supported = process.platform === 'win32' && process.arch === 'x64' && Number(os.release().split('.')[2]) >= 18362;
  const metadata = fs.existsSync(path.join(system, 'WinMetadata/Windows.Graphics.winmd'));
  const detail = [process.platform, process.arch, os.release()].join(' ');
  if (supported && metadata) return item('wgc', '窗口直采', 'ok', detail);
  return item('wgc', '窗口直采', 'error', supported ? '缺少 Windows.Graphics.winmd' : detail,
    '窗口直采不可用', '升级或修复 Windows 11 x64，或改用 OBS 来源');
}

async function ocr() {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]',
    '[Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }'
  ].join('\n');
  let tags = [];
  if (process.platform === 'win32') {
    try {
      const exe = path.join(system, 'WindowsPowerShell/v1.0/powershell.exe');
      const { stdout } = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { ...options, timeout: 20000 });
      tags = stdout.trim().split(/\s+/).filter(Boolean);
    } catch { /* Report an unavailable WinRT API like an empty language list. */ }
  }
  const detail = tags.join('、') || '未检测到可用的 OCR 语言';
  if (!tags.some(tag => /^en(-|$)/i.test(tag))) {
    return item('ocr', 'WinRT OCR', 'error', detail, '无法可靠识别分数和连击',
      '在设置 → 时间和语言 → 语言和区域中添加英语（美国），在语言选项中安装英语 OCR 语言包');
  }
  if (!tags.some(tag => /^(zh|ja)(-|$)/i.test(tag))) {
    return item('ocr', 'WinRT OCR', 'warn', detail, '中日文曲名识别精度降低', '安装中文或日语 OCR 语言包');
  }
  return item('ocr', 'WinRT OCR', 'ok', detail);
}

async function dotnet() {
  const release = Number(await registry('HKLM\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full', 'Release'));
  const runtime = path.join(windows, 'Microsoft.NET/Framework64/v4.0.30319');
  if (release >= 394802 || (!release && fs.existsSync(runtime))) {
    return item('dotnet', '.NET Framework', 'ok', release ? 'Release ' + release : 'Framework64 v4.0.30319');
  }
  return item('dotnet', '.NET Framework', 'error', '未检测到兼容的 .NET Framework 4.x',
    '无法运行识别进程', '安装或修复 .NET Framework 4.8');
}

function worker() {
  const exe = resolvePrecompiledWorker();
  if (exe && fs.statSync(exe).size > 0) return item('worker', '识别进程', 'ok', '预编译就绪');
  if (!exe && canCompileWorker()) return item('worker', '识别进程', 'warn', '开发模式将在运行时编译',
    '首次启动窗口直采需要等待编译', '运行 npm run build:worker');
  return item('worker', '识别进程', 'error', '缺少有效的 WindowWorker.exe',
    '无法启动识别进程', '重新解压完整便携包');
}

async function obs(obsOptions, checkObs) {
  const enabled = checkObs === true || obsOptions?.source?.type === 'obs' || obsOptions?.captureType === 'obs' ||
    obsOptions?.fallbackObsSource || obsOptions?.source?.obsSourceName || obsOptions?.obsSourceName;
  if (!enabled) return item('obs', 'OBS WebSocket', 'skipped', '未启用 OBS 来源');
  const client = new ObsWsClient();
  try {
    const connection = typeof obsOptions === 'function' ? await obsOptions() : obsOptions;
    await client.connect(connection?.obsUrl, connection?.obsPassword, 3000);
    return item('obs', 'OBS WebSocket', 'ok', '已连接');
  } catch {
    return item('obs', 'OBS WebSocket', 'error', '连接或认证失败', 'OBS 来源不可用',
      '在 OBS 工具菜单中启用 WebSocket 服务器，核对地址、端口和密码');
  } finally { client.disconnect(); }
}

async function checkEnvironment({ dataDir, mode = defaultMode(), obsOptions, checkObs } = {}) {
  dataDir = resolveDataDir(dataDir, mode);
  let directory;
  try {
    probeDataDir(dataDir);
    directory = item('dataDir', '数据目录', 'ok', dataDir);
  } catch {
    directory = item('dataDir', '数据目录', 'error', dataDir, '无法保存配置和曲库', '使用 --data-dir 选择可写数据目录');
  }
  const checks = await Promise.all([webview(), wgc(), ocr(), dotnet(), worker(), directory, obs(obsOptions, checkObs)]);
  return { platform: process.platform, arch: process.arch, mode, dataDir, dataDirWritable: directory.status === 'ok',
    telemetryEnabled: false, debugScreenshotsEnabled: false, rawFrameSaveEnabled: false,
    logRetention: { maxDays, maxBytes }, checks };
}

module.exports = { checkEnvironment };
