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
const sources = ['WinCap.cs', 'PhiVisionFast.cs', 'PhiOpenCv.cs', 'WindowCapture.cs', 'WindowRecognition.cs', 'WindowWorker.cs'];
const opencvVersion = '4.14.0.20261127';
const cache = path.resolve(__dirname, '../.cache/opencv-' + opencvVersion);
const run = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Pin both the NuGet archive and its selected payload independently of the writable cache.
const packages = [
  { id: 'OpenCvSharp4', version: opencvVersion, file: 'OpenCvSharp.dll',
    packageSha256: '8a7ae66bf1a44f4a5bfe84e1f197299821fbea63fae6f35ff94874a4ea2b37d9',
    sha256: 'ed96cc405aac8fbb186e8f8eaf07960cf2048a4073ac634b94df1f17ad42af0b' },
  { id: 'OpenCvSharp4.runtime.win.slim', version: opencvVersion, file: 'OpenCvSharpExtern.dll', native: true,
    packageSha256: '0f19b42428d04fe4956cf0b5149cb4bb7be2f9740aa62f30e76df8685d9e9bc8',
    sha256: 'eef5e6934ee47d53b4985c5248dc259cb9d6228d433c41568c4a3e2e203cf8d1' },
  { id: 'System.Memory', version: '4.6.3', binding: '4.0.2.0', token: 'cc7b13ffcd2ddd51',
    packageSha256: '26078aeb758c9ae985e8bf851f973026061da6a5eb4837204d0c2d2204c72955',
    sha256: '9052f3b6f64b7b70e54fa417e46027de1320de0713881fccbcb427ecedda287a' },
  { id: 'System.Buffers', version: '4.6.1', binding: '4.0.2.0', token: 'cc7b13ffcd2ddd51',
    packageSha256: 'b00451e91d016fbec091ad1e361f3a7015e1d91d4047f7e48a74455b2a673d79',
    sha256: 'aa4d023d710b7dab42ccce349491a4f5e2cee51ee858fac5e4856a72f174d433' },
  { id: 'System.Numerics.Vectors', version: '4.6.1', binding: '4.1.3.0', token: 'b03f5f7f11d50a3a',
    packageSha256: '2bc500a86dcb02f2032d6d877f9e2d6e9e4a79080e57239b4198679d4031f2c7',
    sha256: 'a87fc942c07846ca9b53119dc300a935d67f05578909987d19645f1d02764417' },
  { id: 'System.Runtime.CompilerServices.Unsafe', version: '6.1.2', binding: '6.0.0.0', token: 'b03f5f7f11d50a3a',
    packageSha256: '5f6a7f53af3465f92beb6da873ebe0e496206c313313b98badee4355a6b25937',
    sha256: 'fd67abc4c4af10affbcd42fd68a2a7bc361b26714afe6965d4d0d139459d8297' }
].map(pkg => ({ file: pkg.id + '.dll', license: pkg.binding ? 'MIT' : 'Apache-2.0', ...pkg }));

function matches(file, digest) {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() && sha256(fs.readFileSync(file)) === digest;
}

async function preparePackage(pkg, stage) {
  const dest = path.join(cache, pkg.file);
  if (matches(dest, pkg.sha256)) return;
  const id = pkg.id.toLowerCase();
  const name = id + '.' + pkg.version + '.nupkg';
  const archive = path.join(cache, name);
  if (!matches(archive, pkg.packageSha256)) {
    const url = ['https://api.nuget.org/v3-flatcontainer', id, pkg.version, name].join('/');
    const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error(name + ' HTTP ' + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== pkg.packageSha256) throw new Error(name + ' SHA-256 校验失败');
    fs.writeFileSync(path.join(stage, name), bytes);
    fs.renameSync(path.join(stage, name), archive);
  }
  const entry = (pkg.native ? 'runtimes/win-x64/native/' : 'lib/netstandard2.0/') + pkg.file;
  const spec = pkg.id + '.nuspec';
  await run(path.join(windows, 'System32/tar.exe'), ['-xf', archive, entry, spec], {
    cwd: stage, windowsHide: true, timeout: 30000
  });
  const metadata = fs.readFileSync(path.join(stage, spec), 'utf8');
  if (!metadata.includes('<license type="expression">' + pkg.license + '</license>')) {
    throw new Error(name + ' 许可信息不匹配');
  }
  const file = path.join(stage, entry);
  if (!matches(file, pkg.sha256)) throw new Error(pkg.file + ' SHA-256 校验失败');
  fs.renameSync(file, dest);
}

async function ensureOpenCvDeps() {
  fs.mkdirSync(cache, { recursive: true });
  const stage = fs.mkdtempSync(path.join(cache, '.nuget-'));
  try {
    for (const pkg of packages) await preparePackage(pkg, stage);
    const dependencies = packages.map(pkg => ({ ...pkg, size: fs.statSync(path.join(cache, pkg.file)).size }));
    const manifest = JSON.stringify({ opencvVersion, dependencies }, null, 2) + '\n';
    const dest = path.join(cache, 'manifest.json');
    if (!fs.existsSync(dest) || fs.readFileSync(dest, 'utf8') !== manifest) {
      fs.writeFileSync(path.join(stage, 'manifest.json'), manifest);
      fs.renameSync(path.join(stage, 'manifest.json'), dest);
    }
    return dependencies;
  } finally {
    if (path.dirname(stage) === cache) fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

function workerConfig() {
  const bindings = packages.filter(pkg => pkg.binding).map(({ id, binding, token }) =>
    '      <dependentAssembly>\n' +
    '        <assemblyIdentity name="' + id + '" publicKeyToken="' + token + '" culture="neutral" />\n' +
    '        <bindingRedirect oldVersion="0.0.0.0-' + binding + '" newVersion="' + binding + '" />\n' +
    '      </dependentAssembly>');
  return [
    '<?xml version="1.0" encoding="utf-8"?>', '<configuration>', '  <runtime>',
    '    <assemblyBinding xmlns="urn:schemas-microsoft-com:asm.v1">', ...bindings,
    '    </assemblyBinding>', '  </runtime>', '</configuration>', ''
  ].join('\n');
}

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

async function buildWorker({ outFile = path.join(pluginDir, 'bin/WindowWorker.exe'), iconFile = defaultIcon,
  enableOpenCv = true } = {}) {
  const exePath = path.resolve(outFile);
  const dir = path.dirname(exePath);
  fs.mkdirSync(dir, { recursive: true });
  const metadata = resolveMetadata();
  const staging = fs.mkdtempSync(path.join(dir, '.worker-'));
  try {
    const output = path.join(staging, path.basename(exePath));
    const dependencies = [];
    const args = [
      '/nologo', '/utf8output', '/target:exe', '/platform:x64', '/optimize+', '/unsafe', '/codepage:65001',
      '/warnaserror+', '/out:' + output,
      '/r:System.Runtime.dll,System.Runtime.InteropServices.WindowsRuntime.dll,System.Runtime.WindowsRuntime.dll,System.Threading.Tasks.dll,System.Drawing.dll,System.Web.Extensions.dll',
      '/r:' + metadata.join(',')
    ];
    if (iconFile && fs.statSync(iconFile, { throwIfNoEntry: false })?.isFile()) {
      args.push('/win32icon:' + path.resolve(iconFile));
    }
    if (enableOpenCv) {
      const config = Buffer.from(workerConfig());
      fs.writeFileSync(output + '.config', config);
      dependencies.push({ path: path.basename(output) + '.config', size: config.length, sha256: sha256(config) });
      args.push('/define:HAS_OPENCV', '/r:netstandard.dll', '/appconfig:' + output + '.config');
      for (const pkg of await ensureOpenCvDeps()) {
        const target = path.join(staging, pkg.file);
        fs.copyFileSync(path.join(cache, pkg.file), target);
        if (!pkg.native) args.push('/r:' + target);
        dependencies.push({ path: pkg.file, size: pkg.size, sha256: pkg.sha256, version: pkg.version });
      }
    }
    await run(compiler, [...args, ...sources], { cwd: pluginDir, windowsHide: true, timeout: 30000 });
    const bytes = fs.readFileSync(output);
    for (const dep of dependencies) {
      const dest = path.join(dir, dep.path);
      if (!matches(dest, dep.sha256)) fs.renameSync(path.join(staging, dep.path), dest);
    }
    fs.renameSync(output, exePath);
    return { exePath, sha256: sha256(bytes), size: bytes.length, dependencies,
      opencvVersion: enableOpenCv ? opencvVersion : null };
  } catch (error) {
    const hint = error.stdout?.trim() || error.message;
    throw new Error('WGC 识别进程编译失败 ' + hint);
  } finally {
    if (path.dirname(staging) === dir) fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (require.main === module) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, icon: { type: 'string' } } });
  buildWorker({ outFile: values.out, iconFile: values.icon ?? defaultIcon }).then(console.log).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildWorker, compiler, defaultIcon, resolveMetadata, ensureOpenCvDeps };
