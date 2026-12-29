'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { parseArgs, promisify } = require('node:util');

const pluginDir = path.resolve(__dirname, '../plugins/phigros');
const defaultIcon = path.resolve(__dirname, '../desktop/src-tauri/icons/icon.ico');
const windows = process.env.SystemRoot || 'C:/Windows';
const compiler = path.join(windows, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
const sources = ['WinCap.cs', 'PhiVisionFast.cs', 'WindowCapture.cs', 'WindowRecognition.cs', 'WindowWorker.cs'];

function resolveMetadata() {
  const systemMetadata = ['Foundation', 'Graphics', 'Media', 'Globalization', 'Storage']
    .map(name => path.join(windows, 'System32', 'WinMetadata', 'Windows.' + name + '.winmd'));
  if (systemMetadata.every(file => fs.existsSync(file))) return systemMetadata;

  const kitsRoot = path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Windows Kits/10/UnionMetadata');
  if (fs.existsSync(kitsRoot)) {
    const versions = fs.readdirSync(kitsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const ver of versions) {
      const candidate = path.join(kitsRoot, ver, 'Windows.winmd');
      if (fs.existsSync(candidate)) return [candidate];
    }
    const facade = path.join(kitsRoot, 'Facade', 'Windows.WinMD');
    if (fs.existsSync(facade)) return [facade];
  }
  return systemMetadata;
}

async function buildWorker({ outFile = path.join(pluginDir, 'bin/WindowWorker.exe'), iconFile = defaultIcon } = {}) {
  const exePath = path.resolve(outFile);
  fs.mkdirSync(path.dirname(exePath), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(exePath), '.worker-'));
  const output = path.join(staging, path.basename(exePath));
  const metadata = resolveMetadata();
  const args = [
    '/nologo', '/utf8output', '/target:exe', '/platform:x64', '/optimize+', '/unsafe', '/codepage:65001',
    '/out:' + output
  ];
  if (iconFile && fs.statSync(iconFile, { throwIfNoEntry: false })?.isFile()) {
    args.push('/win32icon:' + path.resolve(iconFile));
  }
  args.push(
    '/r:System.Runtime.dll,System.Runtime.InteropServices.WindowsRuntime.dll,System.Runtime.WindowsRuntime.dll,System.Threading.Tasks.dll,System.Drawing.dll,System.Web.Extensions.dll',
    '/r:' + metadata.join(','),
    ...sources
  );
  try {
    await promisify(execFile)(compiler, args, { cwd: pluginDir, windowsHide: true, timeout: 30000 });
    const bytes = fs.readFileSync(output);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    fs.renameSync(output, exePath);
    return { exePath, sha256, size: bytes.length };
  } catch (error) {
    const hint = error.stdout?.trim() || error.message;
    throw new Error('WGC 识别进程编译失败 ' + hint);
  } finally {
    fs.rmSync(output, { force: true });
    fs.rmdirSync(staging);
  }
}

if (require.main === module) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, icon: { type: 'string' } } });
  buildWorker({ outFile: values.out, iconFile: values.icon ?? defaultIcon }).then(console.log).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildWorker, compiler, defaultIcon, resolveMetadata };
