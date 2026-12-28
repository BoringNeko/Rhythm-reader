'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { createServer } = require('./src/server');
const { snapshot, validateSnapshot } = require('./src/snapshot');
const phigros = require('../plugins/phigros/manifest.json');

const ids = ['phigros', 'mock-3', 'mock-5', 'mock-6'];
const examples = [
  { id: 'phigros', order: ['perfect', 'good', 'bad', 'miss'], statuses: ['AP', 'FC', 'PLAYING'],
    values: [420, 0, null, 0], status: 'AP' },
  { id: 'mock-3', order: ['pure', 'far', 'lost'], statuses: ['PM', 'FR', 'PLAYING'],
    values: [420, 0, null], status: 'PM' },
  { id: 'mock-5', order: ['perfect', 'great', 'good', 'bad', 'miss'], statuses: ['AP', 'FC', 'PLAYING'],
    values: [411, 9, 0, null, 0], status: 'FC' },
  { id: 'mock-6', order: ['max', '300', '200', '100', '50', 'miss'], statuses: ['PFC', 'FC', 'PLAYING'],
    values: [420, 0, 0, 0, 0, 0], status: 'PFC' }
];

async function fixture(t, { testPlugins, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-plugins-'));
  const previous = ['SESSIONNAME', 'RHYTHM_READER_TEST_PLUGINS'].map(key => [key, process.env[key]]);
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
      assert.ok(path.basename(dir).startsWith('rr-plugins-'));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      assert.equal(fs.existsSync(dir), false, '插件测试临时目录必须完全清理');
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, '插件测试清理失败');
  });
  process.env.SESSIONNAME = 'rr-plugins-' + randomUUID();
  if (testPlugins === undefined) delete process.env.RHYTHM_READER_TEST_PLUGINS;
  else process.env.RHYTHM_READER_TEST_PLUGINS = testPlugins;
  const app = createServer({ dataDir: dir, ...options });
  cleanups.push(async () => { await app.close(); assert.equal(app.server.listening, false); });
  const sessions = [];
  // Only capture is replaced for Phigros. Mock plugins run their real fixture
  // sessions; plugin selection, protocol validation, HTTP and WS remain real.
  app.service.plugin.session = callbacks => ({
    config: {}, status: { connected: false }, fixedTotalNotes: callbacks.fixedTotalNotes,
    start(config) {
      this.config = config;
      this.status.connected = true;
      callbacks.publish({ runId: randomUUID(), phase: 'playing', status: 'AP', score: 420000,
        judgements: phigros.judgements.map(({ id }, index) => ({ id, value: examples[0].values[index],
          source: index === 2 ? 'unknown' : 'direct' })) });
    },
    stop() { this.status.connected = false; },
    getStatus() { return { ...this.status, config: this.config }; }
  });
  for (const [id, plugin] of app.service.plugins) {
    const create = plugin.session;
    plugin.session = callbacks => {
      const reader = create(callbacks);
      const session = { id, reader, callbacks, stops: 0 };
      const stop = reader.stop.bind(reader);
      reader.stop = () => { session.stops++; stop(); };
      sessions.push(session);
      return reader;
    };
  }
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + app.server.address().port;
  async function api(route, input, expected = 200) {
    const response = await fetch(base + '/api/v1/' + route, { signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }) });
    const value = await response.json();
    assert.equal(response.status, expected, JSON.stringify(value));
    return value;
  }
  async function websocket() {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/v1/events');
    const packets = [];
    let waiting;
    ws.onmessage = event => {
      const packet = JSON.parse(event.data);
      if (waiting) { const resolve = waiting; waiting = null; resolve(packet); }
      else packets.push(packet);
    };
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = once(ws, 'close', { signal: AbortSignal.timeout(3000) });
      ws.close();
      await closed;
    });
    await once(ws, 'open', { signal: AbortSignal.timeout(3000) });
    return { next() {
      if (packets.length) return Promise.resolve(packets.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting = null; reject(new Error('插件 WS 事件超时')); }, 3000);
        waiting = packet => { clearTimeout(timer); resolve(packet); };
      });
    } };
  }
  return { ...app, sessions, api, websocket };
}

test('插件分发：默认仅暴露 Phigros，拒绝模拟插件且状态不变', { timeout: 10000 }, async t => {
  const app = await fixture(t);
  assert.deepEqual(await app.api('games'), [phigros]);
  const before = await app.api('state');
  for (const id of ids.slice(1)) {
    assert.match((await app.api('start', { game: id }, 400)).error, /游戏不可用/);
    assert.deepEqual(await app.api('state'), before);
  }
  assert.equal(app.sessions.length, 0);
  assert.equal((await app.api('status')).running, false);
});

for (const [name, options] of [
  ['includeTestPlugins: true', { includeTestPlugins: true }],
  ['RHYTHM_READER_TEST_PLUGINS=1', { testPlugins: '1' }]
]) {
  test('插件分发：' + name + ' 暴露全部四个插件', { timeout: 10000 }, async t => {
    const app = await fixture(t, options);
    assert.deepEqual((await app.api('games')).map(game => game.id), ids);
  });
}

for (const { id, order, statuses, values, status } of examples) {
  test('通用协议：' + id + ' 的声明、未知/零/估算、状态和 HTTP/WS 往返', { timeout: 10000 }, async t => {
    const app = await fixture(t, { includeTestPlugins: true });
    const game = (await app.api('games')).find(game => game.id === id);
    assert.deepEqual(game.judgements.map(j => j.id), order);
    assert.deepEqual(game.judgements.map(j => j.order), order.map((_, i) => i + 1));
    assert.deepEqual(game.statuses, statuses);
    const current = await app.api('start', { game: id, source: { type: 'wgc', title: '隔离插件测试' } });
    assert.ok(validateSnapshot(current, game));
    assert.equal(current.game, id);
    assert.ok(current.runId);
    assert.equal(current.status, status);
    assert.deepEqual(current.judgements.map(j => j.id), order);
    assert.deepEqual(current.judgements.map(j => j.value), values);
    if (id === 'mock-5') assert.deepEqual(current.judgements[1], { id: 'great', value: 9, source: 'estimated' });
    const stream = await app.websocket();
    assert.deepEqual(await stream.next(), { type: 'snapshot', data: current });
    const mixed = order.map((judgeId, i) => ({ id: judgeId, value: i === 0 ? null : i === 1 ? 0 : i,
      source: i === 0 ? 'unknown' : i === 1 ? 'confirmed' : 'estimated' }));
    let seq = current.seq;
    for (const status of statuses) {
      app.service.publish({ ...current, status, judgements: mixed });
      const event = await stream.next();
      assert.equal(event.type, 'state');
      assert.equal(event.data.seq, ++seq);
      assert.equal(event.data.status, status);
      assert.deepEqual(event.data.judgements, mixed);
      assert.ok(validateSnapshot(event.data, game));
      assert.deepEqual(await app.api('state'), event.data);
    }
    const before = await app.api('state');
    const foreign = id === 'mock-3' ? 'AP' : 'PM';
    for (const fields of [{ status: foreign },
      { judgements: [...mixed].reverse() },
      { judgements: mixed.map((j, i) => i ? j : { ...j, source: 'confirmed' }) },
      { judgements: mixed.map((j, i) => i === 1 ? { ...j, source: 'unknown' } : j) }]) {
      assert.equal(validateSnapshot({ ...before, ...fields }, game), false);
      assert.throws(() => snapshot(game, seq + 1, { ...before, ...fields }), /无效的 v1 快照/);
      assert.throws(() => app.service.publish({ ...before, ...fields }), /无效的 v1 快照/);
      assert.deepEqual(await app.api('state'), before);
    }
    const stopped = await app.api('stop', {});
    assert.equal(stopped.phase, 'stopped');
    assert.equal(stopped.runId, current.runId);
    assert.deepEqual(stopped.judgements, mixed);
    assert.equal(stopped.seq, seq + 1);
    assert.deepEqual(await stream.next(), { type: 'state', data: stopped }, '非法状态不得产生事件');
  });
}

test('插件切换：Phigros → mock-3 → mock-6 释放会话并隔离全部迟到回调', { timeout: 10000 }, async t => {
  const app = await fixture(t, { includeTestPlugins: true });
  await app.api('start', { game: 'phigros', source: { type: 'wgc', title: '隔离插件测试' } });
  const initial = await app.api('state');
  const first = app.sessions[0];
  const three = await app.api('start', { game: 'mock-3' });
  const second = app.sessions[1];
  const six = await app.api('start', { game: 'mock-6' });
  const third = app.sessions[2];
  assert.deepEqual(app.sessions.map(s => s.id), ['phigros', 'mock-3', 'mock-6']);
  assert.deepEqual(app.sessions.map(s => s.stops), [1, 1, 0]);
  assert.deepEqual(app.sessions.map(s => s.reader.status.connected), [false, false, true]);
  assert.notEqual(three.runId, initial.runId);
  assert.notEqual(six.runId, three.runId);
  assert.equal(six.status, 'PFC');
  assert.deepEqual(six.judgements.map(j => j.id), examples[3].order);
  assert.deepEqual(six.judgements.map(j => j.value), examples[3].values);
  assert.ok(six.seq > three.seq && three.seq > initial.seq);
  const stream = await app.websocket();
  assert.deepEqual(await stream.next(), { type: 'snapshot', data: six });
  const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  app.service.previewEnabled = true;
  app.service.previewClients = 1;
  app.service.previewFrame = frame;
  app.service.reconnecting = true;
  for (const [session, old] of [[first, initial], [second, three]]) {
    session.callbacks.publish({ ...old, runId: '迟到旧局', score: 1 });
    session.callbacks.idle('paused');
    session.callbacks.connection();
    session.callbacks.timing(9999);
    session.callbacks.preview(Buffer.from([0xff, 0xd8, 0, 0xff, 0xd9]));
    session.callbacks.resetPreview();
    assert.deepEqual(await app.api('state'), six);
    assert.equal(app.service.reader, third.reader);
    assert.deepEqual(app.service.times, []);
    assert.equal(app.service.reconnecting, true);
    assert.equal(app.service.previewFrame, frame);
  }
  third.callbacks.publish({ ...six, score: 420001 });
  const event = await stream.next();
  assert.equal(event.data.seq, six.seq + 1, '旧会话不得推送迟到事件');
  assert.equal(event.type, 'state');
  assert.equal(event.data.game, 'mock-6');
  assert.equal(event.data.score, 420001);
  assert.deepEqual(event.data, await app.api('state'));
  await app.api('stop', {});
  assert.deepEqual(app.sessions.map(s => s.stops), [1, 1, 1]);
});
