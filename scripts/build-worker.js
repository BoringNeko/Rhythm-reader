'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { parseArgs, promisify } = require('node:util');

const pluginDir = path.resolve(__dirname, '../plugins/phigros');
const windows = process.env.SystemRoot || 'C:/Windows';
const compiler = path.join(windows, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
const sources = ['WinCap.cs', 'PhiVisionFast.cs', 'WindowCapture.cs', 'WindowRecognition.cs', 'WindowWorker.cs'];

async function buildWorker({ outFile = path.join(pluginDir, 'bin/WindowWorker.exe') } = {}) {
  const exePath = path.resolve(outFile);
  fs.mkdirSync(path.dirname(exePath), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(exePath), '.worker-'));
  const output = path.join(staging, path.basename(exePath));
  const metadata = ['Foundation', 'Graphics', 'Media', 'Globalization', 'Storage']
    .map(name => path.join(windows, 'System32', 'WinMetadata', 'Windows.' + name + '.winmd'));
  try {
    await promisify(execFile)(compiler, [
      '/nologo', '/utf8output', '/target:exe', '/platform:x64', '/optimize+', '/unsafe', '/codepage:65001',
      '/out:' + output,
      '/r:System.Runtime.dll,System.Runtime.InteropServices.WindowsRuntime.dll,System.Runtime.WindowsRuntime.dll,System.Threading.Tasks.dll,System.Drawing.dll,System.Web.Extensions.dll',
      '/r:' + metadata.join(','), ...sources
    ], { cwd: pluginDir, windowsHide: true, timeout: 30000 });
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
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  buildWorker({ outFile: values.out }).then(console.log).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildWorker, compiler };
