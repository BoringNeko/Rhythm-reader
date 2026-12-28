'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('./src/server');
const { snapshot, validateSnapshot } = require('./src/snapshot');
const manifest = require('../plugins/phigros/manifest.json');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-protocol-'));
  const app = createServer({ dataDir: dir });
  const calls = { starts: 0, stops: 0, reconnects: 0 };
  let callbacks;
  app.service.plugin.session = options => {
    callbacks = options;
    return {
      fixedTotalNotes: options.fixedTotalNotes, config: {}, status: {},
      async start(config) { calls.starts++; this.config = config; },
      stop() { calls.stops++; },
      reconnect() { calls.reconnects++; },
      getStatus() { return { config: this.config }; },
      setTargetFps(fps) { this.config.targetFps = fps; }
    };
  };
  t.after(async () => {
    try { await app.close(); assert.equal(app.server.listening, false); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
    assert.equal(fs.existsSync(dir), false);
  });
  app.server.listen({ port: 0, host: '127.0.0.1' });
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + app.server.address().port;
  async function api(route, body) {
    const response = await fetch(base + '/api/v1/' + route, body === undefined ? {} :
      { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
    assert.match(response.headers.get('content-type'), /application\/json/);
    return { status: response.status, data: await response.json() };
  }
  return { ...app, calls, api, base, connection: () => callbacks.connection() };
}
const input = { game: 'phigros', source: { type: 'wgc', title: 'isolated-test' } };
function metrics(value) {
  for (const key of ['captureFps', 'recognitionFps', 'previewFps', 'captureMs', 'processingMs', 'droppedFrames', 'reconnects']) {
    assert.equal(typeof value[key], 'number', key);
    assert.ok(Number.isFinite(value[key]) && value[key] >= 0, key);
  }
  for (const key of ['targetFps', 'latencyP95Ms']) assert.ok(value[key] === null || typeof value[key] === 'number', key);
  for (const key of ['connected', 'fallback']) assert.equal(typeof value[key], 'boolean', key);
  assert.ok(value.activeSource === null || typeof value.activeSource === 'string');
}

test('GET status/games/catalog/metrics/state contracts and catalog filters', { timeout: 10000 }, async t => {
  const { api } = await fixture(t);
  const get = async route => { const r = await api(route); assert.equal(r.status, 200); return r.data; };
  const status = await get('status');
  assert.equal(status.service, 'rhythm-reader');
  assert.match(status.version, /^\d+\.\d+\.\d+/);
  assert.equal(status.protocolVersion, 1);
  assert.ok(Number.isSafeInteger(status.pid) && status.pid > 0);
  assert.equal(status.running, false);
  assert.equal(status.activeGame, 'phigros');
  assert.equal(status.source, null);
  metrics(status.metrics);
  metrics(await get('metrics'));
  assert.deepEqual(await get('games'), [manifest]);
  const state = await get('state');
  assert.ok(validateSnapshot(state, manifest));
  assert.equal(state.version, 1);
  assert.equal(state.seq, 0);
  assert.ok(state.judgements.every(j => j.value === null && j.source === 'unknown'));
  const catalog = await get('catalog');
  assert.ok(catalog.length > 0);
  for (const song of catalog) {
    for (const key of ['id', 'title', 'composer']) assert.equal(typeof song[key], 'string', key);
    for (const key of ['notes', 'levels', 'constants']) assert.equal(typeof song[key], 'object', key);
    assert.equal(typeof song.bpm, 'string');
    assert.ok(song.durationSec === null || typeof song.durationSec === 'number');
  }
  const song = catalog.find(s => Object.keys(s.levels).length);
  const difficulty = Object.keys(song.levels)[0];
  const matches = await get('catalog?' + new URLSearchParams({ game: 'phigros', q: song.title.toUpperCase(), difficulty: difficulty.toLowerCase() }));
  assert.ok(matches.some(s => s.id === song.id));
  const ids = new Set((await get('catalog?' + new URLSearchParams({ q: song.title }))).map(s => s.id));
  assert.deepEqual(matches, catalog.filter(s => ids.has(s.id) && (Object.hasOwn(s.levels, difficulty) || Object.hasOwn(s.notes, difficulty))));
  assert.deepEqual(await get('catalog?q=__no_such_song_81f0__'), []);
  assert.deepEqual(await get('catalog?difficulty=INVALID'), []);
});

test('start rejects invalid JSON and unknown game without changing state', { timeout: 10000 }, async t => {
  const { api, calls } = await fixture(t);
  const before = (await api('state')).data;
  for (const body of ['{', 'null', '[]', { ...input, game: 'missing-game' }]) {
    const response = await api('start', body);
    assert.ok(response.status >= 400 && response.status < 500);
    assert.equal(typeof response.data.error, 'string');
    assert.ok(response.data.error.length);
    assert.deepEqual((await api('state')).data, before);
  }
  assert.equal(calls.starts, 0);
  assert.equal((await api('start', input)).status, 200);
});

test('duplicate starts reuse reader; reconnect coalesces until connection; stop preserves snapshot', { timeout: 10000 }, async t => {
  const { api, service, calls, connection } = await fixture(t);
  const first = await api('start', input);
  const reader = service.reader;
  for (const response of await Promise.all(Array.from({ length: 8 }, () => api('start', input)))) {
    assert.equal(response.status, 200); assert.deepEqual(response.data, first.data);
  }
  assert.equal(service.reader, reader);
  assert.equal(calls.starts, 1);
  service.publish({ phase: 'playing', runId: 'test-run', score: 12345, combo: 12 });
  for (const r of await Promise.all(Array.from({ length: 8 }, () => api('reconnect', {})))) assert.equal(r.status, 200);
  assert.equal(calls.reconnects, 1);
  await api('reconnect', {});
  assert.equal(calls.reconnects, 1);
  connection();
  await api('reconnect', {});
  assert.equal(calls.reconnects, 2);
  const previous = (await api('state')).data;
  const stopped = await api('stop', {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.phase, 'stopped');
  assert.equal(stopped.data.seq, previous.seq + 1);
  for (const key of ['runId', 'score', 'combo', 'song', 'judgements']) assert.deepEqual(stopped.data[key], previous[key]);
  for (const r of await Promise.all([api('stop', {}), api('stop', {})])) assert.deepEqual(r, stopped);
  assert.equal(calls.stops, 1);
  assert.equal((await api('status')).data.running, false);
});

test('snapshot v1 distinguishes unknown, confirmed zero and estimates and rejects illegal sources', () => {
  const initial = snapshot(manifest, 0);
  assert.equal(initial.version, 1);
  for (const source of ['direct', 'calculated', 'estimated', 'confirmed']) {
    const judgements = initial.judgements.map(j => ({ ...j, value: 0, source }));
    assert.ok(validateSnapshot(snapshot(manifest, 1, { judgements }), manifest));
  }
  const judgements = initial.judgements.map((j, i) => ({ ...j, value: i ? 3 : 0, source: i ? 'estimated' : 'confirmed' }));
  assert.deepEqual(snapshot(manifest, 2, { judgements }).judgements, judgements);
  for (const invalid of [{ value: null, source: 'confirmed' }, { value: 0, source: 'unknown' },
    { value: 1, source: 'invalid' }, { value: -1, source: 'direct' }, { value: 0.5, source: 'estimated' }]) {
    const fields = { judgements: initial.judgements.map((j, i) => i ? j : { ...j, ...invalid }) };
    assert.equal(validateSnapshot({ ...initial, ...fields }, manifest), false);
    assert.throws(() => snapshot(manifest, 3, fields));
  }
  assert.equal(validateSnapshot({ ...initial, version: 2 }, manifest), false);
});

// Raw RFC 6455 client: the built-in WebSocket API does not expose Ping/Pong.
async function socketClient(t, base) {
  const req = http.get(base + '/api/v1/events', { headers: { Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } });
  t.after(() => req.destroy());
  const [response, socket, head] = await once(req, 'upgrade');
  assert.equal(response.statusCode, 101);
  t.after(() => socket.destroy());
  let pending = Buffer.alloc(0);
  const frames = [];
  let waiter;
  function receive(chunk) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      let size = pending[1] & 127, offset = 2;
      if (size === 126) { if (pending.length < 4) return; size = pending.readUInt16BE(2); offset = 4; }
      if (size === 127) { if (pending.length < 10) return; size = Number(pending.readBigUInt64BE(2)); offset = 10; }
      if (pending.length < offset + size) return;
      assert.equal(pending[1] & 128, 0);
      frames.push({ op: pending[0] & 15, body: pending.subarray(offset, offset + size) });
      pending = pending.subarray(offset + size);
      if (waiter) { waiter(); waiter = null; }
    }
  }
  socket.on('data', receive);
  receive(head);
  async function next() {
    if (!frames.length) await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiter = null; reject(new Error('WebSocket frame timeout')); }, 2000);
      waiter = () => { clearTimeout(timer); resolve(); };
    });
    return frames.shift();
  }
  function send(op, body) {
    const mask = randomBytes(4);
    const payload = Buffer.from(body);
    assert.ok(payload.length <= 125);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    socket.write(Buffer.concat([Buffer.from([128 | op, 128 | payload.length]), mask, payload]));
  }
  return { socket, next, send };
}

test('WebSocket snapshot, monotonic state events, Ping/Pong and normal close cleanup', { timeout: 10000 }, async t => {
  const { base, api, service, server } = await fixture(t);
  const upgraded = once(server, 'upgrade');
  const client = await socketClient(t, base);
  const [, serverSocket] = await upgraded;
  const serverClosed = once(serverSocket, 'close');
  const initial = await client.next();
  assert.equal(initial.op, 1);
  assert.deepEqual(JSON.parse(initial.body), { type: 'snapshot', data: (await api('state')).data });
  await api('start', input);
  service.publish({ phase: 'playing', runId: 'ws-run', score: 42 });
  await api('stop', {});
  let seq = 0;
  while (seq < service.state.seq) {
    const frame = await client.next();
    assert.equal(frame.op, 1);
    const event = JSON.parse(frame.body);
    assert.equal(event.type, 'state');
    assert.equal(event.data.seq, ++seq);
    assert.ok(validateSnapshot(event.data, manifest));
  }
  client.send(9, Buffer.from('ping-test'));
  assert.deepEqual(await client.next(), { op: 10, body: Buffer.from('ping-test') });
  const closed = once(client.socket, 'close');
  const code = Buffer.from([3, 232]);
  client.send(8, code);
  assert.deepEqual(await client.next(), { op: 8, body: code });
  client.socket.end();
  await closed;
  await serverClosed;
  assert.equal(serverSocket.destroyed, true);
  service.publish({ phase: 'stopped', score: 99 });
  const second = await socketClient(t, base);
  assert.deepEqual(JSON.parse((await second.next()).body), { type: 'snapshot', data: service.state });
  second.socket.destroy();
});
