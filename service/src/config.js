'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
// Only a change to the on-disk schema requires a configuration backup.
const schemaVersion = '0.1.0';

const defaults = {
  theme: 'system', targetFps: 60, previewFps: 15, pausePreviewWhenHidden: true,
  showRoi: false, rememberSource: true, source: null, autoReconnect: true, autoFallback: true,
  minimizeToTray: true, startMinimized: false, autoStartRecognition: false,
  obsUrl: 'ws://127.0.0.1:4455', fallbackObsSource: '',
  pluginSettings: { phigros: { fixedTotalNotes: 0, chartTimelineEnabled: true } }
};

function normalizeSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const { type } = source;
  const keys = Object.keys(source);
  if (type === 'wgc') {
    if (keys.some(key => !['type', 'hwnd', 'title', 'obsSourceName'].includes(key))) return null;
    const { hwnd = 0, title = '', obsSourceName = '' } = source;
    if (!Number.isSafeInteger(hwnd) || hwnd < 0) return null;
    if (typeof title !== 'string' || typeof obsSourceName !== 'string') return null;
    if (!hwnd && !title.trim()) return null;
    return { type, hwnd, title, obsSourceName };
  }
  if (type === 'obs') {
    if (keys.some(key => !['type', 'name', 'obsSourceName'].includes(key))) return null;
    const { name, obsSourceName = name } = source;
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) return null;
    if (typeof obsSourceName !== 'string' || !obsSourceName.trim()) return null;
    return { type, name: obsSourceName };
  }
  return null;
}

function sanitizeSavedSource(config) {
  const source = config.rememberSource === false ? null : normalizeSource(config.source);
  if (source) config.source = source;
  else delete config.source;
}

function valid(key, value) {
  switch (key) {
    case 'source': return value === null || normalizeSource(value) !== null;
    case 'theme': return ['system', 'light', 'dark'].includes(value);
    case 'targetFps': return Number.isInteger(value) && value >= 2 && value <= 60;
    case 'previewFps': return [15, 30].includes(value);
    case 'obsPassword': case 'fallbackObsSource': return typeof value === 'string';
    case 'obsUrl': {
      if (typeof value !== 'string' || !/^wss?:\/\/[^\s/]/i.test(value) || !URL.canParse(value)) return false;
      const url = new URL(value);
      return ['ws:', 'wss:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
    }
    case 'pluginSettings': {
      const plugin = value?.phigros;
      if (!plugin || Object.keys(value).length !== 1) return false;
      const keys = Object.keys(plugin);
      return keys.length > 0 && keys.every(field => {
        if (field === 'fixedTotalNotes') return Number.isSafeInteger(plugin[field]) && plugin[field] >= 0;
        return field === 'chartTimelineEnabled' && typeof plugin[field] === 'boolean';
      });
    }
    default: return Object.hasOwn(defaults, key) && typeof defaults[key] === 'boolean' && typeof value === 'boolean';
  }
}

// DPAPI binds this file to the current Windows user. Pass raw bytes through
// anonymous pipes so neither the command line nor stderr contains a password.
function dpapi(operation, input) {
  const exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes = New-Object IO.MemoryStream',
    '[Console]::OpenStandardInput().CopyTo($bytes)',
    '$result = [Security.Cryptography.ProtectedData]::' + operation + '($bytes.ToArray(), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::OpenStandardOutput().Write($result, 0, $result.Length)'
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'buffer', windowsHide: true, timeout: 20000 }, (error, output) => {
        if (error || !output.length) reject(new Error('无法访问 Windows 用户凭据'));
        else resolve(output);
      });
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

function defaultMode() {
  return process.env.RHYTHM_READER_MODE === 'standard' || process.argv.includes('--standard') ? 'standard' : 'portable';
}

function resolveDataDir(dataDir, mode = defaultMode()) {
  const override = dataDir || process.env.RHYTHM_READER_DATA_DIR || process.env.DATA_DIR || process.env.dataDir;
  if (override) return path.resolve(override);
  if (mode === 'standard') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.resolve(local, 'Rhythm Reader');
  }
  return path.resolve(__dirname, '../../data');
}

function probeDataDir(dataDir) {
  const probe = path.join(dataDir, '.write-' + randomUUID());
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(probe, 'ok', { flag: 'wx', flush: true });
    fs.unlinkSync(probe);
  } catch (cause) {
    if (cause.code !== 'EEXIST') {
      try { fs.rmSync(probe, { force: true }); } catch {}
    }
    throw new Error('数据目录不可写，请用 --data-dir 或 RHYTHM_READER_DATA_DIR 选择其他可写位置。当前路径 ' + dataDir, { cause });
  }
}

function readConfig(file) {
  const raw = fs.readFileSync(file, 'utf8');
  let value;
  try { value = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.version !== undefined && typeof value.version !== 'string') return null;
  if (value.userModifiedFields !== undefined && (!Array.isArray(value.userModifiedFields) ||
      value.userModifiedFields.some(key => typeof key !== 'string'))) return null;
  if (value.obsSecretId !== undefined && (typeof value.obsSecretId !== 'string' || !/^[0-9a-f-]{36}$/.test(value.obsSecretId))) return null;
  for (const key of Object.keys(defaults)) {
    if (Object.hasOwn(value, key) && !valid(key, value[key])) return null;
  }
  return value;
}

function latestBackup(dataDir) {
  const backups = fs.readdirSync(dataDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^config\.json\..+\.bak$/.test(entry.name))
    .map(entry => {
      const file = path.join(dataDir, entry.name);
      const time = Number(entry.name.slice('config.json.'.length, -4)) || fs.statSync(file).mtimeMs;
      return { file, time };
    }).sort((a, b) => b.time - a.time);
  for (const { file } of backups) {
    try {
      const value = readConfig(file);
      if (value) return value;
    } catch { /* Try earlier readable backups. */ }
  }
  throw new Error('配置损坏且没有可用备份，请修复或移走 ' + path.join(dataDir, 'config.json'));
}

function writeAtomic(file, bytes) {
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function openConfig(dataDir, mode = defaultMode()) {
  dataDir = resolveDataDir(dataDir, mode);
  probeDataDir(dataDir);
  const file = path.join(dataDir, 'config.json');
  const exists = fs.existsSync(file);
  let config = exists ? readConfig(file) : {};
  const recoveredFromBackup = config === null;
  if (recoveredFromBackup) {
    config = latestBackup(dataDir);
    fs.copyFileSync(file, file + '.corrupt.' + Date.now(), fs.constants.COPYFILE_EXCL);
  }
  sanitizeSavedSource(config);
  const secretFile = id => path.join(dataDir, 'obs-' + id + '.dpapi');
  function savedSecret() {
    if (!/^[0-9a-f-]{36}$/.test(config.obsSecretId)) return null;
    const name = secretFile(config.obsSecretId);
    return fs.existsSync(name) ? name : null;
  }
  function settings() {
    const result = {};
    for (const [key, fallback] of Object.entries(defaults)) {
      if (key === 'pluginSettings') {
        result.pluginSettings = { phigros: { ...fallback.phigros, ...config.pluginSettings?.phigros } };
      } else if (key === 'source') {
        result.source = config.source ? { ...config.source } : null;
      } else result[key] = valid(key, config[key]) ? config[key] : fallback;
    }
    result.obsPasswordConfigured = Boolean(process.env.OBS_PASSWORD || savedSecret());
    return result;
  }
  async function obsOptions() {
    const obsUrl = process.env.OBS_URL || settings().obsUrl;
    const saved = savedSecret();
    const obsPassword = process.env.OBS_PASSWORD || (saved ? (await dpapi('Unprotect', fs.readFileSync(saved))).toString() : '');
    return { obsUrl, obsPassword };
  }

  function save(fields) {
    const next = { ...config, ...fields, version: schemaVersion };
    delete next.obsPassword;
    sanitizeSavedSource(next);
    if (!next.obsSecretId) delete next.obsSecretId;
    writeAtomic(file, JSON.stringify(next, null, 2));
    config = next;
  }
  async function applyFields(input, userEdit, beforeSave) {
    for (const [key, value] of Object.entries(input)) {
      if (!valid(key, value)) throw Object.assign(new Error('配置字段或取值无效'), { status: 400 });
    }
    const { obsPassword, ...fields } = input;
    if (fields.pluginSettings) {
      const previous = config.pluginSettings;
      fields.pluginSettings = { ...previous, phigros: { ...previous?.phigros, ...fields.pluginSettings.phigros } };
    }
    // Commit the secret reference and the rest of the settings in one rename.
    const old = savedSecret();
    let changePassword = obsPassword !== undefined;
    if (!userEdit && old && obsPassword) {
      const previous = await dpapi('Unprotect', fs.readFileSync(old));
      changePassword = !previous.equals(Buffer.from(obsPassword));
    }
    let staged;
    if (changePassword) {
      fields.obsSecretId = obsPassword ? randomUUID() : null;
    }
    let rollback;
    try {
      if (changePassword && obsPassword) {
        const encrypted = await dpapi('Protect', Buffer.from(obsPassword));
        staged = secretFile(fields.obsSecretId);
        fs.writeFileSync(staged, encrypted, { flag: 'wx', flush: true, mode: 0o600 });
      }
      if (userEdit) fields.userModifiedFields = [...new Set([...(config.userModifiedFields || []), ...Object.keys(input)])];
      rollback = beforeSave?.();
      if (Object.keys(fields).length) save(fields);
    } catch (error) {
      if (staged) fs.rmSync(staged, { force: true });
      rollback?.();
      throw error;
    }
    if (old && changePassword) {
      // The rename has committed. A locked obsolete file must not make the
      // caller retry an already applied configuration change.
      try { fs.rmSync(old, { force: true }); } catch {}
    }
    if (userEdit) return settings();
    return Object.keys(input).filter(key => key !== 'obsPassword' || changePassword);
  }
  if (recoveredFromBackup || config.version !== schemaVersion) {
    if (exists && !recoveredFromBackup) fs.copyFileSync(file, file + '.' + Date.now() + '.bak', fs.constants.COPYFILE_EXCL);
    save({});
  }
  return { dataDir, mode, recoveredFromBackup, save, settings, obsOptions,
    patch: input => applyFields(input, true),
    importFields: (input, beforeSave) => applyFields(input, false, beforeSave),
    get value() { return config; } };
}
module.exports = { openConfig, defaultMode, resolveDataDir, probeDataDir, normalizeSource, valid, writeAtomic };
