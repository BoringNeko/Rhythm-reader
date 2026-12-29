'use strict';

const fs = require('node:fs');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function resolvePrecompiledWorker() {
  const candidates = [process.env.RHYTHM_READER_WORKER_EXE, path.join(__dirname, 'bin', 'WindowWorker.exe'),
    path.resolve(__dirname, '../../WindowWorker.exe')];
  for (const file of candidates) {
    if (file && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return path.resolve(file);
  }
  return null;
}

function canCompileWorker() {
  if (!fs.existsSync(path.join(__dirname, 'WindowWorker.cs')) ||
      !fs.existsSync(path.resolve(__dirname, '../../scripts/build-worker.js'))) return false;
  return fs.existsSync(require('../../scripts/build-worker').compiler);
}

// Only development checkouts include the compiler entry and C# sources.
let build;
async function compileWorker() {
  if (!canCompileWorker()) throw new Error('缺少 WindowWorker.exe，请重新解压便携包或运行 npm run build:worker');
  const { buildWorker } = require('../../scripts/build-worker');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phigros-wgc-'));
  const exe = path.join(dir, 'WindowWorker.exe');
  const cleanup = () => {
    if (path.dirname(dir) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('phigros-wgc-')) return;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  };
  try {
    await buildWorker({ outFile: exe });
  } catch (error) {
    cleanup();
    throw error;
  }
  process.once('exit', cleanup);
  return exe;
}

// Named pipes are byte streams. A read can split the length prefix, split
// the JPEG, or contain several complete packets.
function receiveFrames(socket, onPreview) {
  const prefix = Buffer.alloc(4);
  let jpeg = null;
  let offset = 0;
  socket.on('data', chunk => {
    let pos = 0;
    while (pos < chunk.length) {
      const target = jpeg || prefix;
      const bytes = chunk.copy(target, offset, pos);
      pos += bytes;
      offset += bytes;
      if (offset < target.length) return;
      offset = 0;
      if (jpeg) {
        onPreview(jpeg);
        jpeg = null;
      } else {
        const length = prefix.readUInt32BE();
        if (length < 4 || length > 4 * 1024 * 1024) return socket.destroy();
        jpeg = Buffer.allocUnsafe(length);
      }
    }
  });
}

class WindowWorker {
  async start(options, onMessage, onFailure, onPreview) {
    this.stop();
    const attempt = { options, onPreview };
    this.active = attempt;
    const fail = error => {
      if (this.active !== attempt) return;
      this.stop();
      onFailure(error);
    };
    try {
      let exe = resolvePrecompiledWorker();
      this.usingPrecompiled = Boolean(exe);
      if (!exe) {
        build ??= compileWorker().catch(error => {
          build = null;
          throw error;
        });
        exe = await build;
      }
      if (this.active !== attempt) return;
      const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      this.child = child;
      const jacket = path.join(os.tmpdir(), 'cover-' + child.pid + '.png');
      this.jacketPath = jacket;
      child.once('error', fail);
      child.stdin.on('error', fail);
      child.once('close', code => {
        fs.unlink(jacket, () => {});
        fail(new Error('WGC 识别进程已退出 (' + code + ')'));
      });
      this.watchdog = setTimeout(() => fail(new Error('投屏窗口长时间没有新帧')), 8000);
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
        if (this.active !== attempt) return;
        try {
          const message = JSON.parse(line);
          if (message.error) return fail(Object.assign(new Error(message.error), { duplicateWindows: message.duplicateWindows }));
          if (message.ocr) this.watchdog.refresh();
          if (message.id) clearTimeout(this.detailTimeout);
          if (message.details) {
            for (const key of ['resultJacket', 'songSelectJacket']) {
              if (!message.details[key + 'Saved']) continue;
              try { message.details[key] = fs.readFileSync(jacket); } catch {}
              try { fs.unlinkSync(jacket); } catch {}
            }
          }
          onMessage(message);
        } catch (error) { fail(error); }
      });
      this.onTimeout = () => fail(new Error('WGC 后台识别超时'));
      this.send(attempt.options);
    } catch (error) { fail(error); }
  }

  openPreview() {
    const name = 'rhythm-reader-preview-' + process.pid + '-' + randomUUID();
    const server = net.createServer(socket => {
      socket.on('error', () => socket.destroy());
      if (server !== this.previewServer) return socket.destroy();
      this.previewSocket?.destroy();
      this.previewSocket = socket;
      receiveFrames(socket, jpeg => {
        if (this.previewSocket === socket) this.active.onPreview(jpeg);
      });
    });
    server.on('error', () => {
      if (server === this.previewServer) this.closePreview();
    });
    this.previewServer = server;
    this.previewName = name;
    server.listen('\\\\.\\pipe\\' + name);
  }

  closePreview() {
    this.previewSocket?.destroy();
    this.previewSocket = null;
    this.previewServer?.close();
    this.previewServer = null;
    this.previewName = null;
  }

  send(options) {
    if (!this.child && this.active) {
      // The initial compile can overlap a subscription or FPS change.
      Object.assign(this.active.options, options);
      return;
    }
    if (!this.child?.stdin.writable) return;
    const enabled = this.active.onPreview && [15, 30].includes(options.previewFps);
    if (enabled && !this.previewServer) this.openPreview();
    if (!enabled && this.previewServer) this.closePreview();
    options = { ...options, previewFps: enabled ? options.previewFps : 0, previewPipe: this.previewName };
    if (options.id) this.detailTimeout = setTimeout(this.onTimeout, 10000);
    if (options.wantResultCrop || options.wantSongSelectCrop) options.jacketPath = this.jacketPath;
    this.child.stdin.write(JSON.stringify(options) + '\n');
  }

  stop() {
    this.active = null;
    this.closePreview();
    clearTimeout(this.watchdog);
    clearTimeout(this.detailTimeout);
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
  }
}

module.exports = { WindowWorker, resolvePrecompiledWorker, canCompileWorker };
