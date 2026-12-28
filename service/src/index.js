'use strict';
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { parseArgs } = require('node:util');
const { createServer } = require('./server');
const { writeAtomic } = require('./config');
const { locations, readRecord, shutdownServer } = require('./ownership');

async function ownService(dataDir, shutdown) {
  const { file, pipe } = locations(dataDir, 'service');
  const record = { servicePid: process.pid, serviceStartedAt: performance.timeOrigin, portableRoot: path.resolve(__dirname, '../..') };
  const control = shutdownServer(() => record, shutdown);
  control.listen(pipe);
  await once(control, 'listening');
  try { writeAtomic(file, JSON.stringify(record)); }
  catch (error) { control.close(); throw error; }
  return () => {
    control.close();
    const saved = readRecord(file);
    if (saved?.servicePid === process.pid && saved.serviceStartedAt === record.serviceStartedAt) fs.unlinkSync(file);
  };
}

async function existing(url) {
  try {
    const res = await fetch(url + '/api/v1/status', { signal: AbortSignal.timeout(1500), redirect: 'error' });
    const status = await res.json();
    if (res.ok && status.service === 'rhythm-reader' && status.protocolVersion === 1 &&
        Number.isInteger(status.pid) && status.pid > 0) {
      process.kill(status.pid, 0);
      process.send?.({ type: 'reuse', url, pid: status.pid });
      console.log('复用 Rhythm Reader v1 ' + url + ' PID ' + status.pid);
      return true;
    }
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return false;
  }
  throw new Error(url + ' 端口已占用，服务身份或协议不匹配，请用 --port 更换端口');
}

async function main() {
  const { values } = parseArgs({ options: {
    host: { type: 'string' }, port: { type: 'string' }, 'data-dir': { type: 'string' }, standard: { type: 'boolean' }
  } });
  const host = values.host || process.env.RHYTHM_READER_HOST || '127.0.0.1';
  const port = Number(values.port ?? process.env.RHYTHM_READER_PORT ?? 3722);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');
  const base = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':';
  if (port && await existing(base + port)) return;

  const session = os.userInfo().username + '-' + (process.env.SESSIONNAME || 'local');
  const pipe = String.raw`\\.\pipe\rhythm-reader-` + session;
  const ready = Promise.withResolvers();
  const lock = net.createServer(socket => {
    socket.on('error', () => {});
    ready.promise.then(address => socket.end(address));
  });
  try {
    lock.listen(pipe);
    await once(lock, 'listening');
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const socket = net.connect(pipe);
    socket.setTimeout(3000, () => socket.destroy());
    let endpoint = '';
    for await (const chunk of socket) endpoint += chunk;
    if (endpoint && await existing(endpoint)) return;
    throw new Error('本会话的识别服务正在启动，请稍后重试');
  }
  let app;
  let release;
  try {
    app = createServer({ dataDir: values['data-dir'], mode: values.standard ? 'standard' : undefined });
    app.server.listen(port, host);
    await once(app.server, 'listening');
    const address = base + app.server.address().port;
    const portable = process.env.RHYTHM_READER_PORTABLE_LAUNCH === 'service';
    if (portable) release = await ownService(app.service.config.dataDir, shutdown);
    ready.resolve(address);
    console.log('Rhythm Reader v1 ' + address);
    process.send?.({ type: 'ready', url: address, pid: process.pid, startedAt: performance.timeOrigin });
    let closing = false;
    async function shutdown() {
      if (closing) return;
      closing = true;
      await app.close();
      lock.close();
      release?.();
    }
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.once('SIGBREAK', shutdown);
    if (process.connected && !portable) {
      process.once('disconnect', shutdown);
      process.on('message', msg => {
        if (msg === 'shutdown') shutdown().then(() => { if (process.connected) process.disconnect(); });
      });
    }
  } catch (error) {
    ready.resolve('');
    lock.close();
    release?.();
    if (app) await app.close();
    if (error.code === 'EADDRINUSE' && await existing(base + port)) return;
    throw error;
  }
}
main().catch(error => {
  process.send?.({ type: 'error', message: error.message });
  console.error(error.message);
  process.exitCode = 1;
});
