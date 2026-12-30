'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('./src/server');

// Keep local API requests real while individual tests replace upstream fetch.
const httpFetch = globalThis.fetch;
const defaults = {
  theme: 'system', targetFps: 60, previewFps: 15, pausePreviewWhenHidden: true,
  showRoi: false, rememberSource: true, source: null, autoReconnect: true, autoFallback: true,
  minimizeToTray: true, startMinimized: false, autoStartRecognition: false,
  obsUrl: 'ws://127.0.0.1:4455', fallbackObsSource: '',
  pluginSettings: { phigros: { fixedTotalNotes: 0, chartTimelineEnabled: true } }, obsPasswordConfigured: false
};
const selection = { game: 'phigros', source: { type: 'wgc', title: 'M2 isolated capture' } };
// A locally generated black 1x1 JPEG; no recording or external image is used.
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==',
  'base64'
);

async function fixture(t, seed = () => {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-m2-'));
  const environment = new Map(['OBS_PASSWORD', 'OBS_URL'].map(key => [key, process.env[key]]));
  for (const key of environment.keys()) delete process.env[key];
  const sockets = new Set();
  let app;
  async function shutdown() {
    if (!app) return;
    for (const socket of sockets) socket.destroy();
    await app.close();
    assert.equal(app.server.listening, false);
    app = null;
  }
  t.after(async () => {
    try { await shutdown(); }
    finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      for (const [key, value] of environment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    assert.equal(fs.existsSync(dataDir), false);
  });
  async function open() {
    app = createServer({ dataDir });
    app.server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    app.server.listen({ port: 0, host: '127.0.0.1' });
    await once(app.server, 'listening');
  }
  seed(dataDir);
  await open();
  const context = {
    dataDir,
    get service() { return app.service; },
    get base() { return 'http://127.0.0.1:' + app.server.address().port; },
    async reopen() { await shutdown(); await open(); },
    request(route, { body, headers, timeout = 5000, ...options } = {}) {
      return httpFetch(context.base + '/api/v1/' + route, {
        signal: AbortSignal.timeout(timeout), ...options,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    },
    async api(route, { expected = 200, ...options } = {}) {
      const response = await context.request(route, options);
      assert.equal(response.status, expected, route);
      assert.match(response.headers.get('content-type'), /application\/json/);
      return response.json();
    }
  };
  return context;
}

// Substitute only capture: routing, configuration, plugin catalog and WS stay real.
function capture(context, status = {}) {
  const calls = { starts: [], previewFps: [], stops: 0 };
  const sessions = [];
  context.service.plugin.session = callbacks => {
    const reader = {
      callbacks, fixedTotalNotes: callbacks.fixedTotalNotes, config: {}, status: { ...status },
      async start(config) { this.config = { ...config }; calls.starts.push({ ...config }); },
      setPreviewFps(fps) { this.config.previewFps = fps; calls.previewFps.push(fps); },
      setTargetFps(fps) { this.config.targetFps = fps; },
      getStatus() { return { ...this.status, config: this.config }; },
      stop() { calls.stops++; }
    };
    sessions.push(reader);
    return reader;
  };
  return { calls, sessions, get reader() { return sessions.at(-1); } };
}

async function eventually(predicate, message) {
  const deadline = Date.now() + 3000;
  do {
    if (await predicate()) return;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(message);
}

// A raw RFC 6455 client exposes the opcode hidden by browser WebSocket APIs.
async function socketClient(t, context, endpoint) {
  const req = http.get(context.base + '/api/v1/' + endpoint, { headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', Origin: 'http://tauri.localhost',
    'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64')
  } });
  t.after(() => req.destroy());
  const [response, socket, head] = await once(req, 'upgrade', { signal: AbortSignal.timeout(3000) });
  assert.equal(response.statusCode, 101);
  t.after(() => socket.destroy());
  let pending = Buffer.alloc(0);
  const frames = [];
  let waiter;
  let failure;
  function fail(error) {
    failure = error;
    waiter?.reject(error);
  }
  function receive(chunk) {
    pending = Buffer.concat([pending, chunk]);
    try {
      while (pending.length >= 2) {
        let size = pending[1] & 127, offset = 2;
        if (size === 126) {
          if (pending.length < 4) return;
          size = pending.readUInt16BE(2); offset = 4;
        } else if (size === 127) {
          if (pending.length < 10) return;
          size = Number(pending.readBigUInt64BE(2)); offset = 10;
        }
        assert.equal(pending[0] & 0xf0, 0x80, 'server frame must be final without RSV flags');
        assert.equal(pending[1] & 128, 0, 'server frames must be unmasked');
        if (pending.length < offset + size) return;
        frames.push({ op: pending[0] & 15, body: pending.subarray(offset, offset + size) });
        pending = pending.subarray(offset + size);
        waiter?.resolve();
      }
    } catch (error) { fail(error); }
  }
  socket.on('data', receive);
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('WebSocket closed before the expected frame')));
  receive(head);
  async function next() {
    if (!frames.length) {
      if (failure) throw failure;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => waiter.reject(new Error('WebSocket frame timeout')), 3000);
        waiter = {
          resolve() { clearTimeout(timer); waiter = null; resolve(); },
          reject(error) { clearTimeout(timer); waiter = null; reject(error); }
        };
      });
    }
    return frames.shift();
  }
  function send(op, body) {
    const mask = randomBytes(4);
    const payload = Buffer.from(body);
    assert.ok(payload.length <= 125);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    socket.write(Buffer.concat([Buffer.from([128 | op, 128 | payload.length]), mask, payload]));
  }
  return {
    socket, next,
    async event() {
      const frame = await next();
      assert.equal(frame.op, 1);
      return JSON.parse(frame.body);
    },
    async barrier() {
      const body = Buffer.from('M2 channel barrier');
      send(9, body);
      assert.deepEqual(await next(), { op: 10, body });
    },
    async close() {
      const closed = once(socket, 'close');
      const body = Buffer.from([3, 232]);
      send(8, body);
      assert.deepEqual(await next(), { op: 8, body });
      socket.end();
      await closed;
    }
  };
}

function assertPublicConfig(config, secrets = []) {
  assert.deepEqual(Object.keys(config).sort(), Object.keys(defaults).sort());
  assert.equal(typeof config.obsPasswordConfigured, 'boolean');
  for (const secret of secrets) assert.equal(JSON.stringify(config).includes(secret), false);
}

test('M2 CORS: allowed origins are echoed for GET and OPTIONS preflight', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  for (const origin of ['http://tauri.localhost', 'http://127.0.0.1:5173']) {
    for (const method of ['GET', 'OPTIONS']) {
      const response = await context.request('status', { method, headers: {
        Origin: origin, 'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'Content-Type'
      } });
      assert.equal(response.status, method === 'OPTIONS' ? 204 : 200);
      assert.equal(response.headers.get('access-control-allow-origin'), origin);
      assert.match(response.headers.get('vary'), /(?:^|,\s*)Origin(?:,|$)/i);
      const methods = response.headers.get('access-control-allow-methods').split(/,\s*/);
      for (const allowed of ['GET', 'POST', 'PATCH', 'OPTIONS']) assert.ok(methods.includes(allowed));
      assert.match(response.headers.get('access-control-allow-headers'), /content-type/i);
      if (method === 'OPTIONS') assert.equal(await response.text(), '');
      else assert.equal((await response.json()).service, 'rhythm-reader');
    }
  }
});

test('M2 CORS: hostile and lookalike origins are rejected without reflection', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  for (const origin of ['https://evil.example', 'http://tauri.localhost.evil.example',
    'http://127.0.0.1.evil.example:5173', 'http://127.0.0.1:65536']) {
    for (const method of ['GET', 'OPTIONS']) {
      const response = await context.request('status', { method, headers: { Origin: origin } });
      assert.equal(response.status, 403);
      assert.notEqual(response.headers.get('access-control-allow-origin'), origin);
      assert.notEqual(response.headers.get('access-control-allow-origin'), '*');
      assert.equal(typeof (await response.json()).error, 'string');
    }
  }
});

test('M2 config: defaults expose settings and only credential presence', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const config = await context.api('config');
  assert.deepEqual(config, defaults);
  assertPublicConfig(config);
  const saved = JSON.parse(fs.readFileSync(path.join(context.dataDir, 'config.json'), 'utf8'));
  assert.equal(Object.hasOwn(saved, 'obsPassword'), false);
});

test('P2 partial chart settings keep the existing note count and capture session offline', { timeout: 10000 }, async t => {
  const context = await fixture(t, dataDir => {
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ pluginSettings: { phigros: { fixedTotalNotes: 1000 } } }));
  });
  const upstream = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const plugin = context.service.game('phigros');
  const session = plugin.session;
  t.mock.method(plugin, 'session', options => {
    const reader = session(options);
    reader.start = async config => { reader.config = config; reader.running = true; };
    return reader;
  });
  await context.api('start', { method: 'POST', body: selection });
  const reader = context.service.reader;
  assert.equal(typeof reader.getChartPosition, 'function');
  const changed = await context.api('config', { method: 'PATCH', body: {
    pluginSettings: { phigros: { chartTimelineEnabled: false } }
  } });
  assert.deepEqual(changed.pluginSettings.phigros, { fixedTotalNotes: 1000, chartTimelineEnabled: false });
  assert.equal(reader.getChartPosition, undefined);
  await context.api('start', { method: 'POST', body: { chartTimelineEnabled: true } });
  assert.equal(typeof reader.getChartPosition, 'function');
  assert.equal(context.service.reader, reader);
  assert.equal((await context.api('charts/status')).source.manifestReady, false);
  assert.equal(upstream.mock.callCount(), 0);
  await context.reopen();
  assert.deepEqual((await context.api('config')).pluginSettings, changed.pluginSettings);
});

test('M2 config: invalid fields return 400 and never partially save valid siblings', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const file = path.join(context.dataDir, 'config.json');
  const before = fs.readFileSync(file, 'utf8');
  const invalid = [
    { theme: 'neon' }, { theme: null }, { previewFps: 0 }, { previewFps: 60 }, { previewFps: '30' },
    { targetFps: 1 }, { targetFps: 61 }, { targetFps: 15.5 }, { showRoi: 'true' },
    { unknownField: true }, { obsPassword: 123 }, { obsPasswordConfigured: true },
    { obsSecretId: 'untrusted' }, { obsUrl: 'http://127.0.0.1:4455' },
    { obsUrl: 'ws://user:password@127.0.0.1:4455' },
    { pluginSettings: { phigros: { fixedTotalNotes: -1 } } },
    { pluginSettings: { phigros: {} } },
    { pluginSettings: { phigros: { chartTimelineEnabled: 1 } } },
    { pluginSettings: { phigros: { fixedTotalNotes: 100, unknown: true } } }
  ];
  for (const fields of invalid) {
    const error = await context.api('config', { method: 'PATCH', body: { theme: 'dark', ...fields }, expected: 400 });
    assert.ok(error.error);
    assert.deepEqual(await context.api('config'), defaults);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
});

test('M2 config: WGC and OBS sources normalize, persist and survive service restart', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const file = path.join(context.dataDir, 'config.json');
  const cases = [
    { input: { type: 'wgc', hwnd: 12345, title: 'M2 private WGC window', obsSourceName: 'M2 private fallback' },
      expected: { type: 'wgc', hwnd: 12345, title: 'M2 private WGC window', obsSourceName: 'M2 private fallback' } },
    { input: { type: 'obs', name: 'M2 private OBS input' }, expected: { type: 'obs', name: 'M2 private OBS input' } },
    { input: { type: 'obs', obsSourceName: 'M2 private OBS alias' }, expected: { type: 'obs', name: 'M2 private OBS alias' } }
  ];
  for (const { input, expected } of cases) {
    const updated = await context.api('config', { method: 'PATCH', body: { source: input } });
    assert.deepEqual(updated.source, expected);
    assert.deepEqual((await context.api('config')).source, expected);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).source, expected);
    await context.reopen();
    assert.deepEqual((await context.api('config')).source, expected);
  }
});

test('M2 config: clearing and rememberSource false remove saved sources from API and disk', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const file = path.join(context.dataDir, 'config.json');
  const source = { type: 'wgc', hwnd: 2468, title: 'M2 clear source', obsSourceName: 'M2 fallback' };
  const assertCleared = async () => {
    assert.equal((await context.api('config')).source, null);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).source ?? null, null);
  };
  await context.api('config', { method: 'PATCH', body: { source } });
  assert.equal((await context.api('config', { method: 'PATCH', body: { source: null } })).source, null);
  await assertCleared();
  await context.api('config', { method: 'PATCH', body: { rememberSource: true, source } });
  assert.equal((await context.api('config', { method: 'PATCH', body: { rememberSource: false } })).source, null);
  await assertCleared();
  await context.api('config', { method: 'PATCH', body: { rememberSource: true, source } });
  const disabled = await context.api('config', { method: 'PATCH', body: { rememberSource: false, source } });
  assert.equal(disabled.rememberSource, false);
  assert.equal(disabled.source, null);
  await assertCleared();
  await context.reopen();
  await assertCleared();
});

test('M2 config: invalid sources return 400 without changing existing memory or disk config', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const file = path.join(context.dataDir, 'config.json');
  const source = { type: 'wgc', hwnd: 13579, title: 'M2 preserved source', obsSourceName: 'M2 preserved fallback' };
  await context.api('config', { method: 'PATCH', body: { source } });
  const before = fs.readFileSync(file, 'utf8');
  const expected = (await context.api('config')).source;
  const invalid = [
    { type: 'wgc' }, { type: 'wgc', hwnd: 0, title: '   ' },
    { type: 'wgc', hwnd: -1, title: 'M2 title' }, { type: 'wgc', hwnd: 1.5, title: '' },
    { type: 'wgc', hwnd: 1, title: 42 }, { type: 'wgc', hwnd: 1, title: 'M2 title', obsSourceName: null },
    { type: 'obs', name: '' }, { type: 'obs', obsSourceName: '   ' },
    { type: 'other', name: 'M2 input' }, { type: 'obs', name: 'M2 input', extra: true },
    'wgc', 42, [], { type: 'wgc', hwnd: '1', title: 'M2 title' }
  ];
  for (const badSource of invalid) {
    const result = await context.api('config', { method: 'PATCH', body: { theme: 'dark', source: badSource }, expected: 400 });
    assert.ok(result.error);
    assert.deepEqual((await context.api('config')).source, expected);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.deepEqual(context.service.config.settings().source, expected);
  }
});

test('M2 config: valid changes use one atomic rename and survive reopening', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const file = path.join(context.dataDir, 'config.json');
  const previous = fs.readFileSync(file, 'utf8');
  const changes = {
    theme: 'dark', previewFps: 30, targetFps: 45, pausePreviewWhenHidden: false,
    showRoi: true, rememberSource: false, autoReconnect: false, autoFallback: false,
    minimizeToTray: false, startMinimized: true, autoStartRecognition: true,
    obsUrl: 'wss://127.0.0.1:4455', fallbackObsSource: 'M2 fallback',
    pluginSettings: { phigros: { fixedTotalNotes: 1333 } }
  };
  const rename = fs.renameSync;
  let renames = 0;
  const spy = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) {
      renames++;
      assert.equal(fs.readFileSync(file, 'utf8'), previous);
      assert.equal(path.dirname(from), context.dataDir);
      assert.notEqual(from, file);
      const staged = JSON.parse(fs.readFileSync(from, 'utf8'));
      for (const [key, value] of Object.entries(changes)) assert.deepEqual(staged[key], value);
    }
    return rename(from, to);
  });
  const updated = await context.api('config', { method: 'PATCH', body: changes });
  spy.mock.restore();
  assert.equal(renames, 1);
  assert.deepEqual(updated, { ...defaults, ...changes,
    pluginSettings: { phigros: { fixedTotalNotes: 1333, chartTimelineEnabled: true } } });
  assert.equal(fs.readdirSync(context.dataDir).some(name => name.startsWith('config.json.')), false);
  await context.reopen();
  assert.deepEqual(await context.api('config'), updated);
  assert.deepEqual(await context.api('config', { method: 'PATCH', body: { theme: 'light' } }), { ...updated, theme: 'light' });
});

test('M2 config: failed atomic replacement preserves memory and disk and cleans staging files', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const file = path.join(context.dataDir, 'config.json');
  const previous = fs.readFileSync(file, 'utf8');
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(new Error('simulated rename failure'), { code: 'EACCES' });
    return rename(from, to);
  });
  await context.api('config', { method: 'PATCH', body: { theme: 'dark', previewFps: 30 }, expected: 500 });
  spy.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  assert.deepEqual(await context.api('config'), defaults);
  assert.equal(fs.readdirSync(context.dataDir).some(name => name.startsWith('config.json.')), false);
  await context.reopen();
  assert.deepEqual(await context.api('config'), defaults);
});

test('M2 config: DPAPI password set, replace, reopen and clear expose only a boolean',
  { timeout: 60000, skip: process.platform !== 'win32' && 'Windows DPAPI requires Windows' }, async t => {
    const context = await fixture(t);
    const secrets = ['m2-fictional-password-测试-α', 'm2-replacement-password-✓'];
    let previousFile;
    for (const obsPassword of secrets) {
      const result = await context.api('config', { method: 'PATCH', body: { obsPassword }, timeout: 25000 });
      assert.deepEqual(result, { ...defaults, obsPasswordConfigured: true });
      assertPublicConfig(result, secrets);
      const file = path.join(context.dataDir, 'config.json');
      const text = fs.readFileSync(file, 'utf8');
      const saved = JSON.parse(text);
      assert.equal(Object.hasOwn(saved, 'obsPassword'), false);
      for (const secret of secrets) assert.equal(text.includes(secret), false);
      const encryptedFile = path.join(context.dataDir, 'obs-' + saved.obsSecretId + '.dpapi');
      assert.ok(fs.statSync(encryptedFile).size > 0);
      assert.equal(fs.readFileSync(encryptedFile).includes(Buffer.from(obsPassword)), false);
      if (previousFile) {
        assert.notEqual(encryptedFile, previousFile);
        assert.equal(fs.existsSync(previousFile), false);
      }
      previousFile = encryptedFile;
      await context.reopen();
      const reopened = await context.api('config');
      assert.deepEqual(reopened, result);
      assertPublicConfig(reopened, secrets);
      assert.equal((await context.service.config.obsOptions()).obsPassword, obsPassword);
    }
    assert.deepEqual(await context.api('config', { method: 'PATCH', body: { obsPassword: '' }, timeout: 25000 }), defaults);
    assert.equal(fs.existsSync(previousFile), false);
    assert.equal(fs.readdirSync(context.dataDir).some(name => name.endsWith('.dpapi')), false);
    const saved = JSON.parse(fs.readFileSync(path.join(context.dataDir, 'config.json'), 'utf8'));
    assert.equal(Object.hasOwn(saved, 'obsSecretId'), false);
    await context.reopen();
    assert.deepEqual(await context.api('config'), defaults);
    assert.equal((await context.service.config.obsOptions()).obsPassword, '');
  });

test('M2 preview: validates controls, defaults to 15 FPS and stays idle without viewers', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const { calls } = capture(context);
  await context.api('start', { method: 'POST', body: selection });
  assert.equal(calls.starts[0].previewFps, 0);
  for (const body of [{}, { enabled: 'true' }, { enabled: true, fps: 0 },
    { enabled: true, fps: 60 }, { enabled: true, fps: '30' }, { enabled: false, fps: null }]) {
    await context.api('preview', { method: 'POST', body, expected: 400 });
    assert.equal((await context.api('metrics')).previewEnabled, false);
  }
  assert.deepEqual(await context.api('preview', { method: 'POST', body: { enabled: true } }), { enabled: true, fps: 15 });
  assert.equal(calls.previewFps.at(-1), 0);
  assert.deepEqual(await context.api('preview', { method: 'POST', body: { enabled: true, fps: 30 } }), { enabled: true, fps: 30 });
  assert.equal(calls.previewFps.at(-1), 0);
  const empty = await context.request('preview/frame');
  assert.equal(empty.status, 204);
  assert.equal(await empty.text(), '');
  assert.equal((await context.api('metrics')).previewFps, 0);
  assert.deepEqual(await context.api('preview', { method: 'POST', body: { enabled: false } }), { enabled: false, fps: 30 });
});

test('M2 preview: binary JPEG, HTTP frame and live 15/30 FPS controls remain separate from state events', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const { calls, sessions } = capture(context);
  const events = await socketClient(t, context, 'events');
  assert.deepEqual(await events.event(), { type: 'snapshot', data: await context.api('state') });
  assert.equal((await context.api('metrics')).connectedClients, 1);
  const started = await context.api('start', { method: 'POST', body: selection });
  assert.deepEqual(await events.event(), { type: 'state', data: started });
  const preview = await socketClient(t, context, 'preview');
  assert.equal((await context.api('metrics')).previewClients, 1);
  assert.equal(calls.previewFps.at(-1), 0);
  await preview.barrier();
  await context.api('preview', { method: 'POST', body: { enabled: true } });
  assert.equal(calls.previewFps.at(-1), 15);
  const before = await context.api('state');
  sessions[0].callbacks.preview(jpeg);
  assert.deepEqual(await preview.next(), { op: 2, body: jpeg });
  const frame = await context.request('preview/frame');
  assert.equal(frame.status, 200);
  assert.equal(frame.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await frame.arrayBuffer()), jpeg);
  assert.deepEqual(await context.api('state'), before);
  await events.barrier();
  assert.ok((await context.api('metrics')).previewFps > 0);
  assert.equal((await context.api('metrics')).connectedClients, 1);
  await context.api('preview', { method: 'POST', body: { enabled: true, fps: 30 } });
  assert.equal(calls.previewFps.at(-1), 30);
  await context.api('config', { method: 'PATCH', body: { previewFps: 15 } });
  assert.equal(calls.previewFps.at(-1), 15);
  assert.equal(sessions[0].config.targetFps, 60);
  for (const invalid of [null, 'not a buffer', Buffer.from([0xff, 0xd8]), Buffer.from('not JPEG')]) {
    sessions[0].callbacks.preview(invalid);
  }
  await preview.barrier();
  sessions[0].callbacks.publish({ phase: 'playing', runId: 'm2-preview-run', score: 12345 });
  const update = await events.event();
  assert.equal(update.type, 'state');
  assert.equal(update.data.seq, before.seq + 1);
  assert.equal(update.data.score, 12345);
  assert.deepEqual(update.data, await context.api('state'));
  await context.api('preview', { method: 'POST', body: { enabled: false } });
  assert.equal(calls.previewFps.at(-1), 0);
  const disabled = await context.api('metrics');
  assert.equal(disabled.previewEnabled, false);
  assert.equal(disabled.previewClients, 1);
  assert.equal(disabled.connectedClients, 1);
  assert.equal(disabled.previewFps, 0);
  assert.equal((await context.request('preview/frame')).status, 204);
  sessions[0].callbacks.preview(jpeg);
  await preview.barrier();
  sessions[0].callbacks.publish({ ...update.data, score: 23456 });
  const after = await events.event();
  assert.equal(after.data.score, 23456);
  assert.equal(after.data.seq, update.data.seq + 1);
  assert.equal(after.data.runId, update.data.runId);
  assert.equal((await context.api('status')).running, true);
  assert.equal(calls.starts.length, 1);
  assert.equal(calls.stops, 0);
  await context.api('preview', { method: 'POST', body: { enabled: true } });
  assert.equal(calls.previewFps.at(-1), 15);
  assert.equal((await context.request('preview/frame')).status, 204);
  await preview.barrier();
  sessions[0].callbacks.preview(jpeg);
  assert.deepEqual(await preview.next(), { op: 2, body: jpeg });
});

test('M2 preview: only the final viewer disconnect stops capture; reconnect preserves recognition', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const { calls, sessions } = capture(context);
  await context.api('start', { method: 'POST', body: selection });
  const events = await socketClient(t, context, 'events');
  await events.event();
  await context.api('preview', { method: 'POST', body: { enabled: true, fps: 30 } });
  const first = await socketClient(t, context, 'preview');
  const second = await socketClient(t, context, 'preview');
  assert.equal((await context.api('metrics')).previewClients, 2);
  assert.equal(calls.previewFps.at(-1), 30);
  sessions[0].callbacks.preview(jpeg);
  for (const client of [first, second]) assert.deepEqual(await client.next(), { op: 2, body: jpeg });
  const commandCount = calls.previewFps.length;
  await first.close();
  assert.equal((await context.api('metrics')).previewClients, 1);
  assert.equal(calls.previewFps.length, commandCount);
  sessions[0].callbacks.preview(jpeg);
  assert.deepEqual(await second.next(), { op: 2, body: jpeg });
  second.socket.destroy();
  await eventually(async () => (await context.api('metrics')).previewClients === 0, 'last viewer must be removed');
  assert.equal(calls.previewFps.at(-1), 0);
  const metrics = await context.api('metrics');
  assert.equal(metrics.previewFps, 0);
  assert.equal(metrics.previewEnabled, true);
  assert.equal(metrics.connectedClients, 1);
  assert.equal((await context.request('preview/frame')).status, 204);
  sessions[0].callbacks.publish({ phase: 'playing', runId: 'm2-disconnect-run', score: 34567 });
  const live = await events.event();
  assert.equal(live.data.score, 34567);
  const third = await socketClient(t, context, 'preview');
  assert.equal(calls.previewFps.at(-1), 30);
  await third.barrier();
  sessions[0].callbacks.preview(jpeg);
  assert.deepEqual(await third.next(), { op: 2, body: jpeg });
  assert.deepEqual(await context.api('state'), live.data);
  assert.equal(calls.starts.length, 1);
  assert.equal(calls.stops, 0);
});

test('M2 preview: enabling before start passes active FPS into the new capture session', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const { calls, sessions } = capture(context);
  await context.api('preview', { method: 'POST', body: { enabled: true, fps: 30 } });
  const preview = await socketClient(t, context, 'preview');
  await context.api('start', { method: 'POST', body: selection });
  assert.equal(calls.starts[0].previewFps, 30);
  sessions[0].callbacks.preview(jpeg);
  assert.deepEqual(await preview.next(), { op: 2, body: jpeg });
  await context.api('stop', { method: 'POST', body: {} });
  assert.equal((await context.api('metrics')).previewFps, 0);
  assert.equal((await context.request('preview/frame')).status, 204);
  await context.api('start', { method: 'POST', body: selection });
  sessions[0].callbacks.preview(jpeg);
  await preview.barrier();
  assert.equal((await context.request('preview/frame')).status, 204);
  sessions[1].callbacks.preview(jpeg);
  assert.deepEqual(await preview.next(), { op: 2, body: jpeg });
});

const cachedSong = {
  id: 'm2-cached-song', title: 'M2 Isolated Cached Song', composer: 'Fixture composer',
  bpm: '160', durationSec: 120, notes: { IN: 1000 }, levels: { IN: 15 },
  constants: { IN: 15.5 }, aliases: ['M2 Cached Alias'],
  coverFile: 'm2-cover.jpg', coverSource: 'crop'
};
const lastSyncAt = 1700000000000;
function seedCatalog(dataDir) {
  const covers = path.join(dataDir, 'runtime', 'covers');
  fs.mkdirSync(covers, { recursive: true });
  fs.writeFileSync(path.join(covers, cachedSong.coverFile), jpeg);
  fs.writeFileSync(path.join(dataDir, 'phigros-catalog.json'), JSON.stringify({
    catalogVersion: 2, lastSyncAt, songs: [cachedSong]
  }));
}

test('M2 catalog: array entries expose coverUrl, cached JPEG works and traversal is rejected', { timeout: 10000 }, async t => {
  const context = await fixture(t, seedCatalog);
  const catalog = await context.api('catalog');
  assert.ok(Array.isArray(catalog) && catalog.length > 1);
  for (const song of catalog) {
    assert.ok(Object.hasOwn(song, 'coverUrl'));
    assert.ok(song.coverUrl === null || song.coverUrl === '/api/v1/catalog/cover/' + encodeURIComponent(song.id));
  }
  const cached = catalog.find(song => song.id === cachedSong.id);
  assert.equal(cached.coverUrl, '/api/v1/catalog/cover/' + cachedSong.id);
  const image = await httpFetch(context.base + cached.coverUrl);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg);
  fs.writeFileSync(path.join(context.dataDir, 'secret'), 'M2 traversal sentinel');
  const cover = t.mock.method(context.service.plugin, 'cover');
  for (const id of ['..%2Fsecret', '..%5Csecret', '%2e%2e%2fsecret', '%00secret', '%zz']) {
    await context.api('catalog/cover/' + id, { expected: 404 });
  }
  assert.equal(cover.mock.callCount(), 0, 'unsafe IDs must be rejected before calling the plugin');
  await context.api('catalog/cover/m2-missing-cover', { expected: 404 });
});

test('M2 catalog cover cache: summary reports stats and clear-covers deletes files and resets catalog', { timeout: 10000 }, async t => {
  const context = await fixture(t, seedCatalog);
  const before = await context.api('catalog?summary=1');
  assert.equal(before.withCovers, 1);
  assert.deepEqual(before.coverCache, { count: 1, bytes: jpeg.length });

  const cleared = await context.api('catalog/clear-covers', { method: 'POST', body: { game: 'phigros' } });
  assert.deepEqual(cleared, {
    ok: true,
    clearedCount: 1,
    freedBytes: jpeg.length,
    remainingCount: 0,
    remainingBytes: 0
  });

  const after = await context.api('catalog?summary=1');
  assert.equal(after.withCovers, 0);
  assert.deepEqual(after.coverCache, { count: 0, bytes: 0 });
  const catalog = await context.api('catalog');
  assert.equal(catalog.find(song => song.id === cachedSong.id).coverUrl, null);
  await context.api('catalog/cover/' + cachedSong.id, { expected: 404 });

  const persisted = JSON.parse(fs.readFileSync(path.join(context.dataDir, 'phigros-catalog.json'), 'utf8'));
  const savedSong = persisted.songs.find(song => song.id === cachedSong.id);
  assert.equal(savedSong.coverFile, '');
  assert.equal(savedSong.coverSource, '');

  const second = await context.api('catalog/clear-covers', { method: 'POST', body: { game: 'phigros' } });
  assert.equal(second.ok, true);
  assert.equal(second.clearedCount, 0);
  assert.equal(second.freedBytes, 0);
});

for (const mode of ['offline', 'HTTP failure', 'invalid payload']) {
  test('M2 catalog sync: ' + mode + ' returns fallback diagnostics and preserves all cached entries', { timeout: 10000 }, async t => {
    const context = await fixture(t, seedCatalog);
    const before = await context.api('catalog');
    const file = path.join(context.dataDir, 'phigros-catalog.json');
    const saved = fs.readFileSync(file);
    const upstream = t.mock.method(globalThis, 'fetch', async url => {
      assert.equal(new URL(url).protocol, 'https:');
      if (mode === 'offline') throw new Error('M2 simulated network unavailable');
      if (mode === 'HTTP failure') return new Response('unavailable', { status: 503 });
      return new Response('M2 not a catalog', { status: 200 });
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await context.api('catalog/sync', { method: 'POST', body: { game: 'phigros' } });
      assert.equal(result.ok, false);
      assert.equal(result.count, before.length);
      assert.equal(result.syncedAt, lastSyncAt);
      assert.equal(typeof result.error, 'string');
      assert.match(result.error, /网络.*重试/);
      assert.deepEqual(await context.api('catalog'), before);
      assert.deepEqual(fs.readFileSync(file), saved);
    }
    assert.ok(upstream.mock.callCount() > 0);
    await context.reopen();
    assert.deepEqual(await context.api('catalog'), before);
    const image = await context.request('catalog/cover/' + cachedSong.id);
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg);
  });
}

test('M2 metrics: diagnostics include dimensions, timestamps, errors and separate client counts', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const initial = await context.api('metrics');
  for (const [key, value] of Object.entries({
    connectedClients: 0, previewClients: 0, previewEnabled: false, previewFps: 0,
    frameWidth: 0, frameHeight: 0, lastFrameAt: null, lastError: null
  })) assert.equal(initial[key], value, key);
  const lastFrameAt = 1798000000000;
  const handle = capture(context);
  await context.api('start', { method: 'POST', body: selection });
  Object.assign(handle.reader.status, {
    width: 1920, height: 1080, lastFrameAt, lastError: 'M2 simulated capture warning'
  });
  const events = await socketClient(t, context, 'events');
  await events.event();
  await socketClient(t, context, 'preview');
  await context.api('preview', { method: 'POST', body: { enabled: true } });
  const metrics = await context.api('metrics');
  for (const [key, value] of Object.entries({
    connectedClients: 1, previewClients: 1, previewEnabled: true, previewFps: 0,
    frameWidth: 1920, frameHeight: 1080, lastFrameAt, lastError: 'M2 simulated capture warning'
  })) assert.equal(metrics[key], value, key);
  assert.deepEqual((await context.api('status')).metrics, metrics);
});

test('M2 logs: retention metadata and memory/disk diagnostics never contain credentials or source details', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const handle = capture(context);
  const secrets = ['m2-private-password', 'm2-private-window', 'm2-private-obs-source', 'm2-private-token'];
  process.env.OBS_PASSWORD = secrets[0];
  await context.api('config', { method: 'PATCH', body: {
    obsUrl: 'ws://127.0.0.1:4455/?token=' + secrets[3], fallbackObsSource: secrets[2]
  } });
  await context.api('start', { method: 'POST', body: { source: { type: 'wgc', title: secrets[1] } } });
  assert.equal(handle.calls.starts[0].obsPassword, secrets[0]);
  Object.assign(handle.reader.status, { connected: true });
  handle.reader.callbacks.connection();
  Object.assign(handle.reader.status, { connected: false, lastError: secrets.join(' ') });
  handle.reader.callbacks.connection();
  t.mock.method(globalThis, 'fetch', async () => { throw new Error(secrets.join(' ')); });
  await context.api('catalog/sync', { method: 'POST', body: {} });
  t.mock.method(context.service.plugin, 'sources', async () => { throw new Error(secrets.join(' ')); });
  await context.api('sources', { expected: 503 });
  await context.api('stop', { method: 'POST', body: {} });
  const diagnostics = await context.api('logs');
  assert.equal(diagnostics.logDir, path.join(context.dataDir, 'logs'));
  assert.equal(diagnostics.maxDays, 7);
  assert.equal(diagnostics.maxBytes, 52428800);
  assert.ok(Array.isArray(diagnostics.entries) && diagnostics.entries.length > 0);
  for (const entry of diagnostics.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['level', 'message', 'timestamp']);
    assert.ok(Number.isSafeInteger(entry.timestamp) && entry.timestamp > 0);
    assert.ok(['info', 'warn', 'error'].includes(entry.level));
    assert.ok(typeof entry.message === 'string' && entry.message.length > 0);
  }
  assert.ok(diagnostics.entries.some(entry => entry.level === 'warn'));
  assert.ok(diagnostics.entries.some(entry => entry.level === 'error'));
  const files = fs.readdirSync(diagnostics.logDir).filter(name => name.endsWith('.log'));
  assert.ok(files.length > 0);
  const disk = files.flatMap(name => fs.readFileSync(path.join(diagnostics.logDir, name), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line)));
  assert.deepEqual(disk, diagnostics.entries);
  for (const secret of secrets) {
    assert.equal(JSON.stringify(diagnostics).includes(secret), false);
    assert.equal(JSON.stringify(disk).includes(secret), false);
  }
});

test('M2 games: Phigros declares six unique normalized ROI rectangles inside the frame', { timeout: 10000 }, async t => {
  const context = await fixture(t);
  const games = await context.api('games');
  const phigros = games.find(game => game.id === 'phigros');
  assert.ok(phigros);
  assert.ok(Array.isArray(phigros.roi));
  assert.equal(phigros.roi.length, 6);
  assert.deepEqual(phigros.roi.map(roi => roi.id).sort(), ['combo', 'difficulty', 'playfield', 'progress', 'score', 'title']);
  assert.equal(new Set(phigros.roi.map(roi => roi.id)).size, 6);
  for (const roi of phigros.roi) {
    assert.ok(typeof roi.label === 'string' && roi.label.trim().length > 0);
    for (const key of ['x', 'y', 'w', 'h']) {
      assert.equal(typeof roi[key], 'number', roi.id + '.' + key);
      assert.ok(Number.isFinite(roi[key]) && roi[key] >= 0 && roi[key] <= 1, roi.id + '.' + key);
    }
    assert.ok(roi.w > 0 && roi.h > 0, roi.id);
    assert.ok(roi.x + roi.w <= 1 && roi.y + roi.h <= 1, roi.id);
  }
});
