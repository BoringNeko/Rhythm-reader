'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createServer } = require('./src/server');
const { openConfig } = require('./src/config');
const { validateSnapshot } = require('./src/snapshot');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rhythm-reader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('升级备份原配置并保留自定义字段', t => {
  const dir = temp(t);
  const file = path.join(dir, 'config.json');
  const original = JSON.stringify({ version: '0.0.1', custom: true });
  fs.writeFileSync(file, original);
  const config = openConfig(dir);
  config.save({ targetFps: 30 });
  const backup = fs.readdirSync(dir).find(name => name.endsWith('.bak'));
  assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), original);
  assert.deepEqual(openConfig(dir).value, { version: '0.1.0', custom: true, targetFps: 30 });
});

test('HTTP 并发启停、调帧、重连、局次和 WebSocket 顺序', { timeout: 8000 }, async t => {
  const app = createServer({ dataDir: temp(t) });
  const { service, server } = app;
  t.after(() => app.close());
  let starts = 0;
  const create = service.plugin.session;
  service.plugin.session = options => {
    const reader = create(options);
    reader.windowWorker = { start() { starts++; }, send() {}, stop() {} };
    return reader;
  };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/v1/';
  const api = async (action, body) => {
    const response = await fetch(url + action, body && { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const ws = new WebSocket(url.replace('http:', 'ws:') + 'events');
  const events = [];
  ws.onmessage = event => events.push(JSON.parse(event.data));
  await once(ws, 'message');
  assert.deepEqual(events[0], { type: 'snapshot', data: await api('state') });
  const input = { game: 'phigros', source: { type: 'wgc', title: 'Mirror' }, fixedTotalNotes: 1000 };
  await Promise.all([api('start', input), api('start', input)]);
  assert.equal(starts, 1);
  const reader = service.reader;
  const hud = { scoreText: '0010000', comboText: '50010', comboInk: 200, hasProgressBar: true, levelText: 'IN Lv.15' };
  reader._processAnalysis(hud, 10000);
  const live = await api('state');
  assert.ok(live.runId);
  assert.equal(live.judgements[1].value, 0);
  assert.equal(live.judgements[1].source, 'calculated');
  assert.deepEqual(live.judgements[3], { id: 'miss', value: null, source: 'unknown' });
  await api('start', { targetFps: 30 });
  await Promise.all([api('reconnect', {}), api('reconnect', {})]);
  assert.equal(starts, 2);
  assert.equal((await api('metrics')).targetFps, 30);
  assert.equal((await api('state')).runId, live.runId);
  const result = {
    resultTopText: '0957840', resultPgmText: '600 Max Combo 99.76% Accuracy\n995 Perfect 4 Good Bad Miss',
    resultColumns: [995, 4, 1, 0].map(n => ({ text: String(n), confidence: 0.9 }))
  };
  reader._processAnalysis(result, 11000);
  assert.equal(service.state.extra.settlementLocked, false);
  reader._processAnalysis(result, 11500);
  assert.ok(service.state.judgements.every(j => j.source === 'confirmed'));
  assert.equal(service.state.judgements[3].value, 0);
  reader._processAnalysis({ ...hud, scoreText: '0000000', comboText: '' }, 13000);
  assert.notEqual(service.state.runId, live.runId);
  const stopped = await api('stop', {});
  assert.equal(stopped.phase, 'stopped');
  assert.equal(stopped.score, 0);
  assert.deepEqual(await api('stop', {}), stopped);
  ws.close();
  await once(ws, 'close');
  assert.equal(events.length, stopped.seq + 1);
  for (const [i, { type, data }] of events.entries()) {
    assert.equal(type, i ? 'state' : 'snapshot');
    assert.equal(data.seq, i);
    assert.ok(validateSnapshot(data, service.plugin.manifest));
  }
});
