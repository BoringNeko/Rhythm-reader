'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { buildWorker } = require('./build-worker');
const { version } = require('../package.json');
const plugin = require('../plugins/phigros/manifest.json');
const songs = require('../plugins/phigros/songs.json');

const root = path.resolve(__dirname, '..');
const name = 'Rhythm-Reader-' + version + '-win-x64';
const uiDir = path.join(root, 'desktop/dist');
const desktopExe = path.join(root, 'desktop/src-tauri/target/release/rhythm-reader-desktop.exe');
const workerPath = 'plugins/phigros/bin/WindowWorker.exe';
const production = {
  'service/src': ['config.js', 'diagnostics.js', 'index.js', 'logger.js', 'migration.js', 'ownership.js',
    'plugin-manager.js', 'server.js', 'service.js', 'snapshot.js', 'ws.js'],
  scripts: ['portable.js', 'stop-service.js'],
  'plugins/phigros': ['break-tracker.js', 'catalog.js', 'chart-parser.js', 'chart-store.js', 'chart-timeline.js',
    'index.js', 'manifest.json', 'note-tracker.js',
    'obs-ws.js', 'ocr-worker.ps1', 'reader.js', 'score-decoder.js', 'songs.json', 'window-worker.js'],
  '': ['LICENSE', 'THIRD_PARTY_NOTICES.txt']
};

function ensureUi(skipUiBuild) {
  const index = path.join(uiDir, 'index.html');
  if (!skipUiBuild || !fs.existsSync(index)) {
    execFileSync('cmd.exe', ['/d', '/c', 'npm --prefix desktop run build'], { cwd: root, windowsHide: true, stdio: 'inherit' });
  }
  if (!fs.statSync(index, { throwIfNoEntry: false })?.isFile()) throw new Error('缺少桌面端离线页面 desktop/dist/index.html');
}

function copyFile(source, dest) {
  if (!fs.lstatSync(source).isFile()) throw new Error('发布文件必须是普通文件 ' + source);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
}

function copyUi(dest) {
  // Only the generated web assets belong in this tree. Never follow junctions
  // or collect build caches, test fixtures, source maps or user configuration.
  fs.cpSync(uiDir, dest, { recursive: true, filter(source) {
    const stat = fs.lstatSync(source);
    const base = path.basename(source);
    if (stat.isSymbolicLink() || base.startsWith('.') || /^(test|tests|fixtures|mock-plugins|data|node_modules)$/i.test(base)) return false;
    if (stat.isDirectory()) return true;
    if (!stat.isFile() || /\.(test|spec|fixture)\.js$/i.test(base)) return false;
    return /\.(html|js|css|woff2?|ttf|svg|png|ico|webp|jpe?g)$/i.test(base);
  } });
  const files = fs.readdirSync(dest, { recursive: true });
  for (const font of ['material-symbols', 'roboto', 'jetbrains-mono']) {
    if (!files.some(file => path.basename(file).startsWith(font) && file.endsWith('.woff2'))) {
      throw new Error('离线字体缺失 ' + font);
    }
  }
}

function writeLaunchers(dir) {
  const commands = { 'Rhythm Reader': 'app', 'start-service': 'service', 'stop-all': 'stop' };
  for (const [file, action] of Object.entries(commands)) {
    const lines = [
      '@echo off', 'setlocal DisableDelayedExpansion', 'chcp 65001 >nul',
      '"%~dp0runtime\\node\\node.exe" "%~dp0scripts\\portable.js" ' + action + ' %*',
      'exit /b %errorlevel%', ''
    ];
    fs.writeFileSync(path.join(dir, file + '.cmd'), lines.join('\r\n'));
  }
}

function zip(dir, target) {
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    "$archive = [IO.Compression.ZipFile]::Open($env:RR_ZIP_TARGET, 'Create')",
    'try {',
    '  foreach ($file in [IO.Directory]::EnumerateFiles($env:RR_ZIP_SOURCE, "*", "AllDirectories")) {',
    "    $name = $file.Substring($env:RR_ZIP_SOURCE.Length + 1).Replace('\\', '/')",
    '    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file, $name)',
    '  }',
    '} finally { $archive.Dispose() }'
  ].join('\n');
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, env: { ...process.env, RR_ZIP_SOURCE: dir, RR_ZIP_TARGET: target }
  });
}

function publish(stage, packageDir, zipPath) {
  const previous = packageDir + '.previous-' + randomUUID();
  const current = path.join(stage, name);
  const replacing = fs.existsSync(packageDir);
  if (replacing) {
    if (!fs.lstatSync(packageDir).isDirectory() || !fs.existsSync(path.join(packageDir, 'portable.marker'))) {
      throw new Error('输出位置已包含其他文件，请用 --out-dir 选择其他目录 ' + packageDir);
    }
    fs.renameSync(packageDir, previous);
  }
  try {
    fs.renameSync(current, packageDir);
    fs.renameSync(current + '.zip', zipPath);
  } catch (error) {
    if (fs.existsSync(packageDir)) fs.renameSync(packageDir, current);
    if (replacing) fs.renameSync(previous, packageDir);
    throw error;
  }
  if (replacing) {
    const extra = fs.readdirSync(previous, { recursive: true }).some(file => !fs.existsSync(path.join(packageDir, file)));
    if (extra) console.log('旧目录包含额外文件，已保留在 ' + previous);
    else fs.renameSync(previous, path.join(stage, 'previous'));
  }
}

async function buildPortable({ outDir = path.join(root, 'dist'), skipUiBuild = false } = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请使用 Windows x64 Node.js 构建便携包');
  outDir = path.resolve(outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const packageDir = path.join(outDir, name);
  const zipPath = packageDir + '.zip';
  const stage = fs.mkdtempSync(path.join(outDir, '.rr-build-'));
  const dir = path.join(stage, name);
  try {
    const worker = await buildWorker({ outFile: path.join(dir, workerPath) });
    ensureUi(skipUiBuild);
    for (const [folder, files] of Object.entries(production)) {
      for (const file of files) copyFile(path.join(root, folder, file), path.join(dir, folder, file));
    }
    copyFile(process.execPath, path.join(dir, 'runtime/node/node.exe'));
    copyUi(path.join(dir, 'ui'));
    const tauri = fs.existsSync(desktopExe);
    if (tauri) copyFile(desktopExe, path.join(dir, 'Rhythm Reader.exe'));
    writeLaunchers(dir);
    fs.writeFileSync(path.join(dir, 'portable.marker'), '');
    const metadata = { name: 'rhythm-reader', version, private: true, license: 'GPL-3.0-only' };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(metadata, null, 2) + '\n');
    const dependencies = worker.dependencies.map(file => ({
      ...file, path: path.posix.join(path.posix.dirname(workerPath), file.path)
    }));
    const manifest = {
      appVersion: version, protocolVersion: plugin.protocolVersion, platform: 'win32-x64', nodeVersion: process.version,
      desktopShell: tauri ? 'tauri' : 'edge-app',
      plugins: [{ id: plugin.id, version: plugin.version, catalogSongs: songs.length }],
      worker: {
        path: workerPath, size: worker.size, sha256: worker.sha256,
        config: dependencies.find(file => file.path === workerPath + '.config'),
        opencv: { version: worker.opencvVersion, files: dependencies.filter(file => file.path.endsWith('.dll')) }
      },
      builtAt: new Date().toISOString()
    };
    fs.writeFileSync(path.join(dir, 'version-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    zip(dir, dir + '.zip');
    publish(stage, packageDir, zipPath);
    return { packageDir, zipPath, size: fs.statSync(zipPath).size, manifest };
  } finally {
    if (path.dirname(stage) === outDir) fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const { values } = parseArgs({ options: { 'out-dir': { type: 'string' }, 'skip-ui-build': { type: 'boolean' } } });
  buildPortable({ outDir: values['out-dir'], skipUiBuild: values['skip-ui-build'] }).then(({ zipPath, size }) => {
    console.log(zipPath + ' (' + size + ' bytes)');
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildPortable };
