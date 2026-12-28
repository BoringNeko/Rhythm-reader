'use strict';
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

function locations(dataDir, role = 'service') {
  const dir = path.resolve(dataDir);
  const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const name = 'rr-' + role + '-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(os.tmpdir(), name + '.sock');
  return { file: path.join(dir, role + '-pids.json'), pipe };
}

function readRecord(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// A PID from disk is never a kill target. The running instance compares the
// complete request with its own identity before closing its resources.
function shutdownServer(record, shutdown) {
  return net.createServer(socket => {
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    let request = '';
    socket.on('data', chunk => {
      request += chunk;
      if (request.length > 4096) return socket.destroy();
      if (!request.endsWith('\n')) return;
      if (request !== JSON.stringify({ command: 'shutdown', ...record() }) + '\n') return socket.end('mismatch');
      socket.pause();
      shutdown().then(() => socket.end('stopped'), () => socket.destroy());
    });
  });
}

module.exports = { locations, readRecord, shutdownServer };
