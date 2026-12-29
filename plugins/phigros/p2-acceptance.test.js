'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hash } = require('node:crypto');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createChartStore } = require('./chart-store');
const { parsePhigrosChart, countCompletedAt } = require('./chart-parser');
const { ChartTimelineSync } = require('./chart-timeline');
const { PhigrosReader } = require('./reader');
const { createServer } = require('../../service/src/server');
const { replaySample, runRegression, compareReports, summarizeFrames, sampleTrace, videoFrames, loadSamples, modes,
  projectOcrByVision, reportKey, visionModes } = require('./replay-regression');
const localFetch = globalThis.fetch;
const cliFile = path.join(__dirname, 'replay-regression.js');

function directory(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'rr-p2-'));
  t.after(() => temp.remove());
  return temp.path;
}
function chart(total = 100, holds = 0, formatVersion = 3) {
  return JSON.stringify({ formatVersion, judgeLineList: [{ bpm: 187.5,
    notesAbove: Array.from({ length: total }, (_, i) => ({ type: i < holds ? 3 : 1, time: (i + 1) * 10, holdTime: i < holds ? 20 : 0 })) }] });
}
function save(dir, name, value) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}
function trace(dir, frames, name = 'input.jsonl') {
  return save(dir, name, frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
}
async function finish(store) {
  const deadline = performance.now() + 15000;
  while (store.getStatus().task.state === 'running') {
    assert.ok(performance.now() < deadline, '谱面下载任务未结束');
    await delay(5);
  }
  return store.getStatus().task;
}
function hud(points = 20000, combo = 20, extra = {}) {
  return { scoreText: String(points).padStart(7, '0'), comboText: combo ? '500' + combo : '',
    comboInk: combo ? 200 : 0, hasProgressBar: true, levelText: 'IN Lv.15', badMarks: [], fadeMarks: [], ...extra };
}
function snapshotTree(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => {
    const file = path.join(e.parentPath, e.name);
    const stat = fs.statSync(file);
    return [path.relative(root, file), hash('sha256', fs.readFileSync(file)), stat.mtimeMs];
  }).sort((a, b) => a[0].localeCompare(b[0]));
}

test('P2 验收：精确 4.2.0 清单 1075 项，仅 IN 338；再选 IN+AT 只补 59', { timeout: 30000 }, async t => {
  const dataDir = directory(t), payload = chart(3), calls = [];
  const totals = { EZ: 339, HD: 338, IN: 338, AT: 59, SP: 1 };
  const items = Object.entries(totals).flatMap(([difficulty, count]) => Array.from({ length: count }, (_, i) => ({
    path: `Song${i}.0/${difficulty}.json`, size: Buffer.byteLength(payload),
    md5: hash('md5', payload), sha256: hash('sha256', payload)
  })));
  assert.equal(items.length, 1075);
  const store = createChartStore({ dataDir, manifestLoader: async () => ({ commit: 'snapshot-420', gameVersion: '4.2.0', items }),
    chartFetcher: async item => { calls.push(item.difficulty); return payload; } });
  t.after(() => store.close());
  await store.refreshManifest();
  assert.deepEqual(Object.fromEntries(store.getStatus().difficulties.map(d => [d.difficulty, d.total])), totals);
  store.startDownload({ difficulties: ['IN'] });
  let job = await finish(store);
  assert.deepEqual([job.total, job.downloaded, job.skipped, job.failed], [338, 338, 0, 0]);
  assert.deepEqual(Object.fromEntries(Object.keys(totals).map(d => [d, calls.filter(c => c === d).length])),
    { EZ: 0, HD: 0, IN: 338, AT: 0, SP: 0 });
  store.startDownload({ difficulties: ['IN', 'AT'] });
  job = await finish(store);
  assert.deepEqual([job.total, job.downloaded, job.skipped, job.failed], [397, 59, 338, 0]);
  assert.equal(store.getStatus().cache.count, 397);
  assert.deepEqual(Object.fromEntries(Object.keys(totals).map(d => [d, calls.filter(c => c === d).length])),
    { EZ: 0, HD: 0, IN: 338, AT: 59, SP: 0 });
});

test('P2 验收：断网、单份 MD5/SHA256 失败只重试未完成项，离线缓存可用', async t => {
  const dataDir = directory(t), payload = chart(3), calls = [];
  let healthy = false;
  const items = ['Saved', 'Offline', 'BadMD5', 'BadSHA256'].map(songId => ({ songId, difficulty: 'IN',
    ...(songId === 'BadSHA256' ? { sha256: hash('sha256', payload) } : { md5: hash('md5', payload) }) }));
  const store = createChartStore({ dataDir, concurrency: 1,
    manifestLoader: async () => ({ commit: 'resume', items }), chartFetcher: async item => {
      calls.push(item.songId);
      if (!healthy && item.songId === 'Offline') throw new Error('simulated offline');
      return healthy || item.songId === 'Saved' ? payload : chart(4);
    } });
  t.after(() => store.close());
  store.startDownload({ difficulties: ['IN'] });
  const failed = await finish(store);
  assert.deepEqual([failed.downloaded, failed.failed], [1, 3]);
  assert.match(failed.failedItems.find(i => i.key.startsWith('BadMD5')).error, /MD5/);
  assert.match(failed.failedItems.find(i => i.key.startsWith('BadSHA256')).error, /SHA256/);
  healthy = true;
  store.startDownload({ difficulties: ['IN'] });
  const resumed = await finish(store);
  assert.deepEqual([resumed.downloaded, resumed.skipped], [3, 1]);
  assert.deepEqual(calls, ['Saved', 'Offline', 'BadMD5', 'BadSHA256', 'Offline', 'BadMD5', 'BadSHA256']);
  // Reload from disk, not merely the first store's in-memory verification.
  const reloaded = createChartStore({ dataDir, manifestLoader: async () => { throw new Error('offline'); } });
  assert.equal(reloaded.matchTimeline({ songId: 'Saved', difficulty: 'IN', totalNotes: 3 }).totalNotes, 3);
  await reloaded.getStatus({ refresh: true });
  assert.match(reloaded.getStatus().source.manifestError, /offline/);
  assert.equal(reloaded.matchTimeline({ songId: 'Saved', difficulty: 'IN', totalNotes: 3 }).totalNotes, 3);
});

for (const [title, difficulty, total, holds] of [
  ['Igallta', 'IN', 1018, 27], ['Distorted Fate', 'AT', 1283, 212], ['PRAGMATISM -RESURRECTION-', 'IN', 999, 150]
]) {
  test(`P2 验收：模拟 ${title} ${difficulty} 精确物量 ${total} / Hold ${holds}，v1 与 v3`, async t => {
    const dataDir = directory(t);
    for (const version of [1, 3]) {
      const payload = chart(total, holds, version);
      const parsed = parsePhigrosChart(payload);
      assert.equal(parsed.totalNotes, total);
      assert.equal(parsed.holdCount, holds);
      assert.equal(parsed.formatVersion, version);
      const file = save(dataDir, 'sample.json', payload);
      const store = createChartStore({ dataDir: path.join(dataDir, 'v' + version) });
      assert.equal((await store.importLocal(file, { songId: title, difficulty, gameVersion: '4.2.0' })).imported, 1);
      assert.equal(store.matchTimeline({ songId: title, difficulty, totalNotes: total, gameVersion: '4.2.0' }).holdCount, holds);
      assert.equal(store.matchTimeline({ songId: title, difficulty, totalNotes: total, gameVersion: '4.1.0' }), null);
    }
  });
}

test('P2 验收：Random .0/.1 物量唯一匹配，未知及相同物量变体回退；损坏缓存回退', async t => {
  const dataDir = directory(t), store = createChartStore({ dataDir });
  for (const [variant, total] of [[0, 732], [1, 734]]) {
    const file = save(dataDir, `Random.${variant}/IN.json`, chart(total));
    assert.equal((await store.importLocal(file)).imported, 1);
  }
  const lookup = totalNotes => createChartStore({ dataDir }).matchTimeline({ songId: 'Random', difficulty: 'IN', totalNotes });
  assert.equal(lookup(732).variant, '0');
  assert.equal(lookup(734).variant, '1');
  assert.equal(lookup(0), null);
  assert.equal(lookup(733), null);
  await store.importLocal(save(dataDir, 'Random.2/IN.json', chart(732)));
  assert.equal(lookup(732), null);
  const index = JSON.parse(fs.readFileSync(path.join(dataDir, 'charts/index.json')));
  fs.writeFileSync(path.join(dataDir, 'charts/timelines', index['Random#1#IN'].file), '{broken');
  assert.equal(lookup(734), null);
});

test('P2 验收：同押逐音符计数，Hold 仅在尾部窗口关闭一次', () => {
  for (const formatVersion of [1, 3]) {
    const parsed = parsePhigrosChart({ formatVersion, offset: 0.1, judgeLineList: [
      { bpm: 120, notesAbove: [{ type: 1, time: 32 }, { type: 3, time: 32, holdTime: 64 }] },
      { bpm: 60, notesBelow: [{ type: 2, time: 16 }, { type: 4, time: 16 }] }
    ] });
    assert.equal(parsed.totalNotes, 4);
    assert.deepEqual([779, 780, 1779, 1780, 1781].map(ms => countCompletedAt(parsed.closeTimesMs, ms)), [0, 3, 3, 4, 4]);
  }
});

test('P2 验收：暂停冻结，WGC↔OBS 切源和重连均重新对齐；重开复用谱面', () => {
  const sync = new ChartTimelineSync();
  const timeline = parsePhigrosChart(chart(100), { songId: 'Song', difficulty: 'IN' });
  sync.loadChart(timeline);
  let runStartedAt = 10000;
  const observe = (now, chartMs, hits) => {
    const frame = { song: 'Song', difficulty: 'IN', totalNotes: 100, runStartedAt, now };
    sync.observe({ ...frame, hasProgressBar: true, progressRatio: chartMs / 10000, hits });
    return sync.getPosition(frame);
  };
  observe(10100, 100, 1);
  assert.equal(observe(10200, 200, 2).synced, true);
  sync.onPause(10200);
  sync.observe({ now: 15000, paused: true });
  assert.equal(sync.chartTimeMs, 200);
  let now = 20000, chartMs = 200;
  for (const transition of ['onSourceSwitch', 'onSourceSwitch', 'onReconnect']) {
    sync[transition](now);
    assert.equal(observe(now += 50, chartMs += 50, 2).synced, false);
    observe(now += 50, chartMs += 50, 2);
    assert.equal(observe(now += 50, chartMs += 50, 2).synced, true);
  }
  sync.resetRun({ preserveChart: true, runStartedAt: runStartedAt = now + 100 });
  assert.equal(sync.timeline, timeline);
  assert.equal(sync.synced, false);
  assert.equal(sync.chartTimeMs, null);
  assert.equal(observe(runStartedAt, 100, 1).synced, false);
  assert.equal(observe(runStartedAt + 100, 200, 2).synced, true);
});

test('P2 验收：单帧差额不降 AP/FC；连续证据标为估算，迟到特效去重，结算锁定', t => {
  for (const withGood of [false, true]) {
    let last, supply = () => null, now = 10000;
    const reader = new PhigrosReader({ runtimeDir: directory(t), fixedTotalNotes: 1000,
      getChartPosition: frame => supply(frame), onStateUpdate: update => { last = update; } });
    t.after(() => reader.stop());
    const points = withGood ? 19685 : 20000;
    const send = extra => reader._processAnalysis(hud(points, 20, extra), now += 100);
    send(); reader.lockedTitle = 'Sample';
    supply = frame => ({ ...frame, synced: true, completedNotes: 22 });
    send();
    assert.equal(last.playStatus, withGood ? 'FC' : 'AP');
    assert.equal(last.miss, 0);
    send();
    assert.deepEqual([last.bad, last.miss, last.playStatus], [0, 2, 'PLAYING']);
    assert.equal(reader.settlementLocked, false);
    assert.match(reader.status.lastRaw.judges, /≈2/);
    supply = () => ({ synced: false });
    send({ comboInk: 0, badMarks: [[110, 300]], fadeMarks: [[510, 260], [545, 260]] });
    assert.deepEqual([last.bad, last.miss], [1, 1]);
    send({ comboInk: 0, badMarks: [[110, 300]], fadeMarks: [[510, 260], [545, 260]] });
    assert.equal(last.bad + last.miss, 2);
    const result = { resultTopText: '0957840', resultPgmText: '600 Max Combo 99.76% Accuracy\n995 Perfect 4 Good Bad Miss',
      resultColumns: [995, 4, 1, 0].map(n => ({ text: String(n), confidence: 0.9 })) };
    reader._processAnalysis(result, now += 400);
    assert.equal(reader.settlementLocked, false);
    reader._processAnalysis(result, now += 400);
    assert.equal(reader.settlementLocked, true);
    assert.deepEqual([last.perfect, last.good, last.bad, last.miss], [995, 4, 1, 0]);
    const final = [last.perfect, last.good, last.bad, last.miss];
    supply = frame => ({ ...frame, synced: true, completedNotes: 1000 });
    reader._observeChart(now + 20, 1, 20);
    reader._processAnalysis({ ...result, resultColumns: [994, 4, 1, 1].map(n => ({ text: String(n), confidence: 0.9 })) }, now += 400);
    assert.deepEqual([last.perfect, last.good, last.bad, last.miss], final);
  }
});

test('P2 验收：失同步保留已确认判定，跨局清空推断；无效身份不增加判定', t => {
  let last, now = 10000, invalid = {};
  const reader = new PhigrosReader({ runtimeDir: directory(t), fixedTotalNotes: 1000,
    getChartPosition: frame => ({ ...frame, synced: true, completedNotes: 22, ...invalid }),
    onStateUpdate: update => { last = update; } });
  t.after(() => reader.stop());
  const send = (points = 20000) => reader._processAnalysis(hud(points, points ? 20 : null), now += 100);
  send(); reader.lockedTitle = 'Sample';
  for (const mismatch of [{ synced: false }, { song: 'Other' }, { runStartedAt: 1 }, { difficulty: 'AT' }, { totalNotes: 999 }]) {
    invalid = mismatch; send(); send();
    assert.equal(last.miss, 0);
  }
  invalid = {}; send(); send();
  assert.equal(last.miss, 2);
  invalid = { synced: false, completedNotes: 999 }; send(); send();
  assert.equal(last.miss, 2);
  send(0); send(0);
  assert.equal(reader.chartPosition, null);
  assert.equal(last.miss, null);
  assert.equal(reader.pendingChartLoss, null);
});

async function apiFixture(t) {
  const dataDir = directory(t);
  const app = createServer({ dataDir });
  t.after(() => app.close());
  app.server.listen({ port: 0, host: '127.0.0.1' });
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/v1/';
  return { ...app, dataDir, async api(route, body, expected = 200) {
    const response = await localFetch(base + route, { method: body == null ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, expected, route);
    return response.json();
  } };
}

test('P2 HTTP v1 验收：status/download/cancel/import 走真实存储，取消后只补缺项', async t => {
  const context = await apiFixture(t);
  const blocked = Promise.withResolvers(), calls = [];
  let hold = true;
  const store = createChartStore({ dataDir: context.dataDir, concurrency: 1,
    manifestLoader: async () => ({ commit: 'api', items: ['A', 'B'].map(songId => ({ songId, difficulty: 'IN' })) }),
    chartFetcher: async (item, { signal }) => {
      calls.push(item.songId);
      if (hold && item.songId === 'B') { blocked.resolve(); await delay(10000, null, { signal }); }
      return chart(100);
    } });
  const plugin = context.service.plugin;
  Object.assign(plugin.charts, store);
  t.after(() => store.close());
  assert.equal((await context.api('charts/status')).task.state, 'idle');
  await context.api('charts/download', { difficulties: ['IN'] });
  await blocked.promise;
  const cancelled = await context.api('charts/cancel', {});
  assert.deepEqual([cancelled.task.state, cancelled.task.downloaded], ['cancelled', 1]);
  hold = false;
  await context.api('charts/download', { difficulties: ['IN'] });
  await finish(store);
  assert.deepEqual(calls, ['A', 'B', 'B']);
  assert.equal((await context.api('charts/status')).cache.count, 2);
  const sourcePath = save(context.dataDir, 'Imported/AT.json', chart(50));
  assert.equal((await context.api('charts/import', { sourcePath })).imported, 1);
  assert.equal((await context.api('charts/import', { sourcePath })).skipped, 1);
  assert.equal((await context.api('charts/status')).cache.count, 3);
  await context.api('charts/download', { difficulties: [] }, 400);
});

test('P2 HTTP v1 验收：曲库同步和 start 不请求任何谱面清单或谱面文件', async t => {
  const context = await apiFixture(t), urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(String(url));
    return new Response(String(url).endsWith('/info.tsv') ? 'test-song\tP2 simulated song\tNobody' : 'not a catalog', { status: 200 });
  });
  const download = t.mock.method(context.service.plugin.charts, 'startDownload');
  assert.equal((await context.api('catalog/sync', { game: 'phigros' })).ok, true);
  assert.ok(urls.length > 0, '确实调用了在线曲库路径');
  const session = context.service.plugin.session;
  context.service.plugin.session = callbacks => {
    const reader = session(callbacks);
    // Keep actual plugin setup, chart lookup and recognition; replace capture only.
    reader.start = async config => {
      reader.config = { ...reader.config, ...config };
      reader.running = true;
      reader._processAnalysis(hud(20000, 20, { titleText: 'Cthugha', titleCandidates: ['Cthugha'] }), 10000);
      reader.lockedTitle = 'Cthugha';
      for (let i = 1; i <= 5; i++) reader._processAnalysis(hud(20000, 20), 10000 + i * 100);
    };
    return reader;
  };
  await context.api('start', { game: 'phigros', fixedTotalNotes: 1000, source: { type: 'wgc', title: 'P2 test source' } });
  await context.api('stop', {});
  assert.equal(download.mock.callCount(), 0);
  assert.equal(urls.filter(url => /\/commits\/chart|\/git\/trees\/|\/Chart_info\.json|\/(?:EZ|HD|IN|AT|SP)\.json(?:$|\?)/i.test(url)).length, 0);
  assert.equal((await context.api('charts/status')).source.manifestReady, false);
  assert.equal(fs.existsSync(path.join(context.dataDir, 'charts')), false);
});

test('P2 回归引擎：四档精确抽帧、起止边界、非法输入与稀疏时间戳', async t => {
  const dir = directory(t);
  const file = trace(dir, Array.from({ length: 60 }, (_, i) => ({ timeMs: i * 1000 / 60, ocr: hud() })));
  for (const [mode, count] of [['60', 60], ['30-even', 30], ['30-odd', 30], ['10', 10]]) {
    const frames = await Array.fromAsync(sampleTrace(file, {}, mode));
    assert.equal(frames.length, count);
    if (mode === '30-even') assert.ok(frames.every(f => f.index % 2 === 0));
    if (mode === '30-odd') assert.ok(frames.every(f => f.index % 2 === 1));
    const report = await replaySample({ id: 'sample', file, notes: 1000 }, { dataDir: path.join(dir, 'absent'), mode });
    assert.equal(report.frames.length, count);
    assert.equal(fs.existsSync(path.join(dir, 'absent')), false);
  }
  const bounded = await Array.fromAsync(sampleTrace(file, { startMs: 100, endMs: 200 }, '30-odd'));
  assert.deepEqual(bounded.map(f => f.index), [7, 9, 11]);
  const sparse = trace(dir, [0, 100, 500, 4000].map(timeMs => ({ timeMs, ocr: hud() })), 'sparse.jsonl');
  assert.equal((await Array.fromAsync(sampleTrace(sparse, {}, '60'))).length, 4);
  for (const frames of [[{ timeMs: -1, ocr: {} }], [{ timeMs: 0, ocr: {} }, { timeMs: 0, ocr: {} }], [{ timeMs: 0, ocr: [] }]]) {
    const invalid = trace(dir, frames, 'bad.jsonl');
    await assert.rejects(Array.fromAsync(sampleTrace(invalid, {}, '60')), /timeMs/);
  }
  await assert.rejects(replaySample({ file, crop: { x: 1 } }, { dataDir: dir }), /裁剪/);
});

function restartTrace() {
  const result = [];
  const zero = hud(0, null, { progressRatio: 0.044, titleText: 'Cthugha', titleCandidates: ['Cthugha'] });
  const opening = { ...zero, hasProgressBar: false, progressRatio: -1, lineColor: 'gold', goldPx: 40, whitePx: 0 };
  const times = [4600, 13800, 24700, 38200];
  let restart = 0;
  for (let i = 0; i < 40 * 60; i++) {
    const timeMs = Math.round(i * 1000 / 60);
    while (restart < times.length && timeMs >= times[restart] + 500) restart++;
    const target = times[restart];
    const runStart = restart ? times[restart - 1] + 500 : 0;
    let ocr = { ...zero };
    if (target != null && timeMs >= target - 700 && timeMs < target - 100) {
      ocr = { scoreText: '', templateScoreGroups: 1, comboInk: 0 };
    } else if (target != null && timeMs >= target - 100 && timeMs < target + 500) {
      ocr = { ...opening };
    } else if (timeMs - runStart >= 1000 && timeMs - runStart < 1100) {
      ocr = { ...zero, fadeMarks: [[120, 240]] };
    }
    result.push({ timeMs, ocr });
  }
  return result;
}

test('P2 回归引擎：Cthugha 四次零分重开保留全部五局与 Miss 清除/AP/谱面', async t => {
  const dir = directory(t), file = trace(dir, restartTrace());
  for (const mode of modes) {
    const report = await replaySample({ id: 'cthugha', file, notes: 1333, expectedRestartsMs: [4600, 13800, 24700, 38200] },
      { dataDir: path.join(dir, 'readonly'), mode });
    assert.equal(report.runs.length, 5, mode);
    assert.equal(report.restarts.length, 4, mode);
    for (const event of report.restarts) {
      assert.equal(event.oldMiss, 1, JSON.stringify({ mode, event }));
      assert.equal(event.oldJudgementsCleared, true);
      assert.equal(event.apRestored, true);
      assert.equal(event.chartPreserved, true);
    }
    assert.equal(report.anomalies.runCountIssues.length, 0, JSON.stringify(report.anomalies.runCountIssues));
  }
});

function frame(timeMs, extra = {}) {
  return { timeMs, runIndex: 1, runStartedAt: 10000, phase: 'playing', playStatus: 'AP',
    score: 20000, combo: 20, pgbm: [20, 0, 0, 0], judgesSource: 'score_delta',
    chartSynced: false, chartLosses: 0, settlementLocked: false,
    song: { title: 'Sample', difficulty: 'IN', notes: 1000 }, ...extra };
}
test('P2 回归报告：结算前最后有效值、四项偏差、未知值及待核对', async t => {
  const dir = directory(t);
  const result = { resultTopText: '0957840', resultPgmText: '600 Max Combo 99.76% Accuracy\n995 Perfect 4 Good Bad Miss',
    resultColumns: [995, 4, 1, 0].map(n => ({ text: String(n), confidence: 0.9 })) };
  const file = trace(dir, [{ timeMs: 0, ocr: hud() }, { timeMs: 100, ocr: hud() },
    { timeMs: 500, ocr: result }, { timeMs: 900, ocr: result }]);
  const report = await replaySample({ id: 'settled', file, notes: 1000, expected: [995, 4, 1, 0] }, { dataDir: dir });
  const run = report.runs[0];
  assert.equal(run.lastLive.timeMs, 100);
  assert.deepEqual(run.lastLive.pgbm, [20, 0, 0, 0]);
  assert.deepEqual(run.settlement.pgbm, [995, 4, 1, 0]);
  assert.deepEqual(run.liveVsTruthDelta, { pgbm: [-975, -4, -1, 0], unknownFields: [] });
  assert.equal(run.truthStatus, '已核对');
  const unknown = summarizeFrames([frame(0, { pgbm: [20, 0, null, null] })]).runs[0];
  assert.equal(unknown.expected, null);
  assert.equal(unknown.truthStatus, '待核对');
  assert.deepEqual(unknown.liveVsTruthDelta.unknownFields, ['perfect', 'good', 'bad', 'miss']);
  const partiallyKnown = summarizeFrames([frame(0, { pgbm: [20, 0, null, null] })], { expected: [21, 0, 0, 1] }).runs[0];
  assert.deepEqual(partiallyKnown.liveVsTruthDelta, { pgbm: [-1, 0, null, null], unknownFields: ['bad', 'miss'] });
  const fromSettlement = await replaySample({ id: 'no-truth', file, notes: 1000 }, { dataDir: dir });
  assert.equal(fromSettlement.runs[0].truthStatus, '待核对');
  assert.equal(fromSettlement.runs[0].truthSource, 'settlement');
  const settlementOnly = trace(dir, [{ timeMs: 0, ocr: result }, { timeMs: 400, ocr: result }], 'settlement-only.jsonl');
  const only = await replaySample({ id: 'result-only', file: settlementOnly, notes: 1000 }, { dataDir: dir });
  assert.equal(only.runs.length, 1);
  assert.deepEqual(only.runs[0].settlement.pgbm, [995, 4, 1, 0]);
  assert.equal(only.runs[0].lastLive, null);
  const repeatedCount = summarizeFrames([frame(0, { incSong: true }), frame(100, { incSong: true })]);
  assert.equal(repeatedCount.anomalies.runCountIssues[0].type, 'duplicate-run-count');
  const stale = summarizeFrames([frame(0), frame(100, { liveValid: false })]);
  assert.equal(stale.runs[0].lastLive.timeMs, 0);
});

test('P2 回归报告：Good 突增/回撤、AP 与 FC 误降恢复、重复判定及重开漏计定位', () => {
  const frames = [frame(0), frame(100, { pgbm: [20, 8, 0, 0], playStatus: 'PLAYING' }),
    frame(200), frame(300, { playStatus: 'FC', pgbm: [20, 1, 0, 0] }),
    frame(400, { playStatus: 'PLAYING', pgbm: [20, 1, 0, 0] }),
    frame(600, { playStatus: 'FC', pgbm: [20, 1, 0, 0] }),
    frame(700, { pgbm: [1000, 1, 0, 0] })];
  const report = summarizeFrames(frames, { expectedRestartsMs: [500] });
  assert.equal(report.anomalies.goodSpikes.length, 1);
  assert.deepEqual(report.anomalies.goodSpikes[0].minimalReproWindow, [0, 200]);
  assert.equal(report.anomalies.statusDrops.length, 2);
  assert.deepEqual(report.anomalies.statusDrops.map(e => [e.timeMs, e.recoveryMs]), [[100, 100], [400, 200]]);
  assert.deepEqual(report.anomalies.statusDrops[1].minimalReproWindow, [300, 600]);
  assert.equal(report.anomalies.duplicateJudgements.length, 1);
  assert.equal(report.anomalies.runCountIssues[0].type, 'missing-restart');
  assert.equal(report.minimalReproWindow.length, 5);
  const legitimate = summarizeFrames([frame(0), frame(100, { combo: 28, pgbm: [20, 8, 0, 0] })]);
  assert.equal(legitimate.anomalies.goodSpikes.length, 0);
  const matchedRollback = summarizeFrames([frame(0), frame(100, { combo: 28, pgbm: [20, 8, 0, 0] }), frame(200)]);
  assert.equal(matchedRollback.anomalies.goodSpikes.length, 1);
  const estimated = summarizeFrames([frame(0), frame(100, { judgesSource: 'live_estimate', pgbm: [20, 80, 0, 0] })]);
  assert.equal(estimated.anomalies.goodSpikes.length, 0);
  const noBreak = summarizeFrames([frame(0), frame(100, { playStatus: 'PLAYING' })], { expected: [1000, 0, 0, 0] });
  assert.equal(noBreak.anomalies.statusDrops[0].recoveryMs, null);
  const evidence = { badMarks: [], fadeMarks: [[20, 30]] };
  const duplicate = summarizeFrames([frame(0, { pgbm: [20, 0, 0, 1], judgementEvidence: evidence }),
    frame(100, { pgbm: [20, 0, 0, 2], judgementEvidence: evidence })]);
  assert.equal(duplicate.anomalies.duplicateJudgements[0].type, 'repeated-effect-counted-again');
  const newSong = summarizeFrames([frame(0), frame(100, { runIndex: 2, runStartedAt: 10100,
    song: { title: 'Other', difficulty: 'IN', notes: 1000 } })]);
  assert.equal(newSong.runs.length, 2);
  assert.equal(newSong.restarts.length, 0);
});

test('P2 JSONL 异常通路：受控输出注入报告层，Good 跳变与误降定位且必定释放 reader', async t => {
  const dir = directory(t);
  // This substitute isolates the report from the decoder that rejects bad OCR.
  // Other tests exercise the actual reader on JSONL and settlement observations.
  const file = trace(dir, [frame(0), frame(100, { pgbm: [20, 8, 0, 0], playStatus: 'PLAYING' }), frame(300)]
    .map(value => ({ timeMs: value.timeMs, ocr: value })));
  let stops = 0;
  const readerFactory = options => ({ phase: 'playing', runStartedAt: 10000, lockedTitle: 'Sample',
    lockedDiff: 'IN', lockedTotalNotes: 1000, _processAnalysis(ocr) {
      options.onStateUpdate({ ...ocr, perfect: ocr.pgbm[0], good: ocr.pgbm[1], bad: ocr.pgbm[2], miss: ocr.pgbm[3] });
    }, stop() { stops++; } });
  const report = await replaySample({ id: 'fault-injection', file, notes: 1000 }, { dataDir: dir, readerFactory });
  assert.equal(stops, 1);
  assert.equal(report.anomalies.goodSpikes.length, 1);
  assert.deepEqual(report.anomalies.statusDrops[0].minimalReproWindow, [0, 300]);
  assert.equal(report.anomalies.statusDrops[0].recoveryMs, 200);
  const broken = trace(dir, [{ timeMs: 0, ocr: {} }, { timeMs: -1, ocr: {} }], 'invalid-after-start.jsonl');
  await assert.rejects(replaySample({ id: 'invalid', file: broken }, { dataDir: dir,
    readerFactory: () => ({ _processAnalysis() {}, stop() { stops++; } }) }), /timeMs/);
  assert.equal(stops, 2);
});

test('P2 回归比较：同计数新位置也识别，标注必须修复，偏差和恢复恶化均失败', () => {
  const wrap = (frames, sample = {}) => ({ results: [{ sampleId: 'sample', mode: '60', chartTimeline: false,
    annotations: sample.annotations ?? [], ...summarizeFrames(frames, sample) }] });
  const clean = wrap([frame(0), frame(100), frame(200)]);
  const broken = wrap([frame(0), frame(100, { playStatus: 'PLAYING' }), frame(200)], {
    annotations: [{ kind: 'statusDrops', window: [0, 200] }] });
  assert.equal(compareReports(broken, clean).passed, true);
  assert.equal(compareReports(broken, broken).passed, false);
  assert.equal(compareReports(clean, broken).regressions[0].type, 'new-statusDrops');
  const moved = wrap([frame(0), frame(50, { playStatus: 'PLAYING' }), frame(200)]);
  assert.equal(compareReports(broken, moved).regressions.length, 1);
  const slower = wrap([frame(0), frame(100, { playStatus: 'PLAYING' }), frame(400)]);
  assert.equal(compareReports(broken, slower).regressions[0].type, 'worse-statusDrops');
  const baseDelta = wrap([frame(0)], { expected: [21, 0, 0, 0] });
  const worseDelta = wrap([frame(0, { pgbm: [18, 0, 0, 0] })], { expected: [21, 0, 0, 0] });
  assert.equal(compareReports(baseDelta, worseDelta).passed, false);
  assert.equal(compareReports(clean, { results: [] }).regressions[0].type, 'missing-sample');
  assert.equal(compareReports(clean, clean).passed, true);
});

test('P2 视频传输：复用 open_video/analyze_video，原始 60 FPS 奇偶相位与时间段', async () => {
  const calls = [];
  const reader = { worker: { async call(request) { calls.push(request); return request.cmd === 'open_video'
    ? { ok: true, durationMs: 1000 } : { ok: true, ...hud() }; } }, analysisOptions: now => ({ now }) };
  const frames = await Array.fromAsync(videoFrames(reader, { file: 'read-only.mp4', startMs: 100, endMs: 200 }, '30-odd'));
  assert.equal(calls[0].cmd, 'open_video');
  assert.deepEqual(frames.map(f => f.index), [7, 9, 11]);
  assert.deepEqual(calls.slice(1).map(c => c.timeMs), [116, 150, 183]);
  reader.worker.call = async () => ({ ok: false, error: 'unreadable' });
  await assert.rejects(Array.fromAsync(videoFrames(reader, { file: 'x.mp4' }, '60')), /unreadable/);
});

test('P2 CLI：帮助/清单过滤/四档/时间轴实际差异/基线/重复一致性/只读保护与原 replay 兼容', async t => {
  const dir = directory(t), dataDir = path.join(dir, 'data');
  const payload = save(dir, 'Demo/IN.json', chart(1000));
  await createChartStore({ dataDir }).importLocal(payload);
  // The trace votes the real seed catalog's Cthugha, with a test-local cache.
  await createChartStore({ dataDir }).importLocal(payload, { songId: 'Cthugha', difficulty: 'IN' });
  const frames = Array.from({ length: 180 }, (_, i) => ({ timeMs: 2000 + i * 1000 / 60,
    ocr: hud(20000, 20, { titleText: 'Cthugha', titleCandidates: ['Cthugha'], progressRatio: (2000 + i * 1000 / 60) / 100000 }) }));
  const file = trace(dir, frames);
  const manifestFile = save(dir, 'manifest.json', { samples: [
    { id: 'one', file: path.basename(file), notes: 1000, samplingRates: ['60'] },
    { id: 'unselected', file: 'missing.jsonl' }
  ] });
  const before = snapshotTree(dataDir);
  const cli = (...args) => spawnSync(process.execPath, [cliFile, ...args], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.match(cli('--help').stdout, /用法[\s\S]*30-even[\s\S]*只读/);
  const out = path.join(dir, 'report.json');
  const args = ['--manifest', manifestFile, '--sample', 'one', '--fps', modes.join(','), '--compare-timeline', '--data-dir', dataDir, '--out', out];
  const first = cli(...args);
  assert.ok([0, 1].includes(first.status), first.stderr);
  const report = JSON.parse(fs.readFileSync(out));
  assert.equal(report.results.length, 8);
  assert.ok(report.results.every(r => r.sampleId === 'one'));
  assert.ok(report.results.some(r => r.chartTimeline && r.frames.some(f => f.chartSynced)));
  assert.ok(report.results.some(r => r.chartTimeline && r.frames.some(f => f.chartLosses > 0)));
  assert.ok(report.results.some(r => r.chartTimeline && r.frames.some(f =>
    f.chartSynced && Number.isFinite(f.chartLowerBound) && Number.isFinite(f.chartUpperBound))), '报告记录实际谱面上下界');
  assert.ok(report.results.filter(r => !r.chartTimeline).every(r => r.frames.every(f => !f.chartSynced)));
  assert.equal(report.timelineComparison.comparisons.length, 4);
  assert.ok(report.timelineComparison.comparisons.some(item => item.runChanges.some(change =>
    JSON.stringify(change.before) !== JSON.stringify(change.after))) ||
    report.results.filter(r => r.chartTimeline).some(r => r.runs.some(run => run.lastLive.pgbm[3] > 0)));
  const bytes = fs.readFileSync(out, 'utf8');
  assert.equal(cli(...args).status, first.status);
  assert.equal(fs.readFileSync(out, 'utf8'), bytes);
  const baseline = save(dir, 'baseline.json', report);
  assert.equal(cli('--input', file, '--fps', '60', '--data-dir', dataDir, '--out', path.join(dataDir, 'forbidden.json')).status, 2);
  assert.equal(cli('--input', file, '--data-dir', dataDir, '--out', file).status, 2);
  assert.equal(cli('--manifest', manifestFile, '--sample', 'unknown').status, 2);
  assert.equal(cli('--input', file, '--fps', '30').status, 2);
  const withBaseline = cli(...args, '--baseline', baseline);
  assert.ok([0, 1].includes(withBaseline.status), withBaseline.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out)).baselineComparison.passed, true);
  const singleOut = path.join(dir, 'single.json');
  const singleArgs = ['--input', file, '--fps', '60', '--data-dir', dataDir, '--out', singleOut, '--no-chart-timeline'];
  assert.equal(cli(...singleArgs).status, 0);
  const singleBaseline = save(dir, 'single-baseline.json', JSON.parse(fs.readFileSync(singleOut)));
  assert.equal(cli(...singleArgs, '--baseline', singleBaseline).status, 0);
  const wrongInput = JSON.parse(fs.readFileSync(singleBaseline));
  wrongInput.results[0].input.sha256 = 'different-content';
  const wrongBaseline = save(dir, 'wrong-baseline.json', wrongInput);
  assert.equal(cli(...singleArgs, '--baseline', wrongBaseline).status, 1);
  assert.equal(JSON.parse(fs.readFileSync(singleOut)).baselineComparison.regressions[0].type, 'input-changed');
  assert.deepEqual(snapshotTree(dataDir), before);
  const old = spawnSync(process.execPath, [path.join(__dirname, 'replay.js'), '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(old.status, 0);
  assert.match(old.stdout, /--notes/);
  const sampleFile = path.join(__dirname, 'regression-samples.json');
  const ids = loadSamples(sampleFile).map(sample => sample.id);
  assert.deepEqual(ids, JSON.parse(fs.readFileSync(sampleFile, 'utf8')).samples.map(sample => sample.id));
  assert.equal(new Set(ids).size, ids.length, '回放样本 ID 必须唯一');
  for (const id of ['cthugha-restarts', 'hold-idle', 'ap-motion-1', 'ap-motion-2', 'ap-motion-3', 'good-and-breaks']) {
    assert.ok(ids.includes(id), '缺少原始回放样本 ' + id);
  }
});

test('P2 细化统计：空白段裁至结算，B/M 峰值与实时终值独立于结算', () => {
  const report = summarizeFrames([
    frame(0, { score: 0, pgbm: [null, null, null, null] }),
    frame(100, { pgbm: [10, 0, 1, 2] }),
    frame(200, { pgbm: [null, 0, 4, 16] }),
    frame(400, { pgbm: [null, null, 4, 14] }),
    frame(500, { pgbm: [20, 0, 2, 7], chartSynced: true, chartLosses: 9, chartLowerBound: 8, chartUpperBound: 11 }),
    frame(600, { phase: 'result', settlementLocked: true, pgbm: [990, 0, 3, 7] })
  ]);
  const run = report.runs[0];
  assert.equal(run.pgBlankMs, 300);
  assert.deepEqual(run.pgBlankSegments, [[200, 500, 300]]);
  assert.deepEqual(run.bmStats, { badPeak: 4, badFinal: 2, badRollback: 2, badPeakAtMs: 200,
    missPeak: 16, missFinal: 7, missRollback: 9, missPeakAtMs: 200 });
  assert.deepEqual(run.judgementSources, { perfect: 'calculated', good: 'calculated', bad: 'estimated', miss: 'estimated',
    chartSynced: true, chartLosses: 9, chartLowerBound: 8, chartUpperBound: 11 });
  assert.equal(report.summary.pgBlankMs, 300);
  assert.equal(report.summary.bmStats[0].missRollback, 9);
});

test('P2 细化统计：末帧空白覆盖样本边界，重开不跨局，未知终值不回填', () => {
  const report = summarizeFrames([frame(0), frame(100, { pgbm: [null, null, 0, 3] }),
    frame(200, { runIndex: 2, runStartedAt: 10200, score: 0, pgbm: [null, null, null, null] }),
    frame(300, { runIndex: 2, runStartedAt: 10200, pgbm: [20, 0, null, null] }),
    frame(400, { runIndex: 2, runStartedAt: 10200, pgbm: [null, 0, null, null] })], { endMs: 500 });
  assert.deepEqual(report.runs.map(r => r.pgBlankSegments), [[[100, 200, 100]], [[400, 500, 100]]]);
  assert.equal(report.runs[1].bmStats.badFinal, null);
  assert.equal(report.runs[1].bmStats.missRollback, null);
  assert.equal(report.summary.pgBlankMs, 200);
});

test('P2 细化统计：AP/FC 恢复、未恢复断连和正常 Good 分开记录', () => {
  const report = summarizeFrames([frame(0), frame(100, { playStatus: 'PLAYING' }), frame(300),
    frame(400, { playStatus: 'FC', pgbm: [20, 1, 0, 0] }),
    frame(500, { playStatus: 'PLAYING', pgbm: [20, 1, 0, 1] }),
    frame(800, { phase: 'result', playStatus: 'PLAYING', settlementLocked: true, pgbm: [995, 1, 0, 4] }),
    frame(1200, { phase: 'result', settlementLocked: true })]);
  const run = report.runs[0];
  assert.deepEqual(run.statusDrops.map(d => [d.fromStatus, d.recoveredStatus, d.durationMs, d.recoveryMs]),
    [['AP', 'AP', 200, 200], ['FC', null, 300, null]]);
  assert.equal(run.statusDropCount, 2);
  assert.equal(run.statusDropTotalMs, 500);
  assert.equal(report.summary.statusDropTotalMs, 500);
  const colorDrop = summarizeFrames([frame(0), frame(50, { playStatus: 'FC' }), frame(150)]).runs[0];
  assert.equal(colorDrop.statusDrops[0].durationMs, 100);
});

test('P2 检查点：半开窗口、实测值、空白交集、缺帧与中途真值待核对', () => {
  const run = summarizeFrames([frame(0), frame(100, { pgbm: [null, 0, 1, 16] }),
    frame(200, { pgbm: [30, 0, 0, 7], score: 30000, combo: 30 }), frame(300)], {
    checkpoints: [{ id: 'window', startMs: 50, endMs: 250, observed: '原录屏现象', expectation: '恢复' },
      { id: 'empty', startMs: 301, endMs: 400 }, { id: 'point', timeMs: 200 }] }).runs[0];
  const [window, empty, point] = run.checkpointEvaluations;
  assert.equal(window.observed, true);
  assert.equal(window.observedDescription, '原录屏现象');
  assert.equal(window.timeMs, 200);
  assert.equal(window.actualScore, 30000);
  assert.equal(window.actualCombo, 30);
  assert.deepEqual(window.actualPgbm, [30, 0, 0, 7]);
  assert.equal(window.actualStatus, 'AP');
  assert.equal(window.pgBlankInWindowMs, 100);
  assert.equal(window.missPeak, 16);
  assert.equal(window.truthStatus, '待核对');
  assert.equal(empty.observed, false);
  assert.equal(empty.actualPgbm, null);
  assert.equal(point.actualTimeMs, 200);
});

test('P2 识别器投影：纯函数保留旧字段，逐模块屏蔽且不污染原候选', () => {
  const ocr = Object.freeze({ scoreText: '0010000', badMarks: [[1, 2]], templateScoreText: '0010000',
    opencvAvailable: true, opencvScoreText: '0010001', opencvComboConfidence: 0.9,
    opencvRedCandidates: [], opencvBadMarks: [], opencvFadeMarks: [], opencvLineColor: 'gold',
    opencvGoldPx: 10, opencvCyanPx: 0, opencvWhitePx: 0 });
  assert.deepEqual(projectOcrByVision(ocr, 'legacy'), { scoreText: '0010000', badMarks: [[1, 2]], templateScoreText: '0010000' });
  for (const mode of ['auto', 'opencv']) assert.deepEqual(projectOcrByVision(ocr, mode), ocr);
  const digits = projectOcrByVision(ocr, 'opencv-digits');
  assert.equal(digits.opencvScoreText, '0010001');
  assert.equal(digits.opencvAvailable, true);
  assert.equal(digits.opencvLineColor, undefined);
  const effects = projectOcrByVision(ocr, 'opencv-effects');
  assert.equal(effects.opencvScoreText, undefined);
  assert.equal(effects.opencvLineColor, 'gold');
  assert.equal(ocr.opencvScoreText, '0010001');
  assert.throws(() => projectOcrByVision(ocr, 'invalid'), /识别器/);
  const old = { sampleId: 's', mode: '60', chartTimeline: false };
  assert.equal(reportKey(old), 's|60|false');
  assert.equal(reportKey({ ...old, visionMode: 'auto' }), reportKey(old));
  assert.equal(reportKey({ ...old, visionMode: 'legacy' }), 's|60|false|legacy');
});

test('P2 同帧矩阵：透传 visionMode，CLI 2×2、指定多模式、默认基线键兼容', async t => {
  const dir = directory(t);
  const file = trace(dir, [0, 100].map(timeMs => ({ timeMs, ocr: { ...hud(), opencvScoreText: '0020001', opencvBadMarks: [] } })));
  const seen = [];
  const readerFactory = options => ({ phase: 'playing', runStartedAt: 10000, _processAnalysis(ocr) {
    seen.push([options.visionMode, ocr.opencvScoreText]);
    options.onStateUpdate({ phase: 'playing', perfect: 20, good: 0, bad: 0, miss: 0, score: 20000 });
  }, stop() {} });
  await replaySample({ id: 's', file }, { dataDir: dir, visionMode: 'legacy', readerFactory });
  await replaySample({ id: 's', file }, { dataDir: dir, visionMode: 'opencv', readerFactory });
  assert.deepEqual(seen, [['legacy', undefined], ['legacy', undefined], ['opencv', '0020001'], ['opencv', '0020001']]);
  const matrix = await runRegression([{ id: 's', file }], { dataDir: dir, fps: ['60'], compareTimeline: true, compareVision: true });
  assert.equal(matrix.results.length, 4);
  assert.equal(matrix.timelineComparison.comparisons.length, 2);
  assert.equal(matrix.visionComparison.comparisons.length, 2);
  assert.equal(new Set(matrix.results.map(reportKey)).size, 4);
  assert.ok(matrix.results.every(r => r.input.sha256 === matrix.results[0].input.sha256));
  const custom = await runRegression([{ id: 's', file }], { dataDir: dir, fps: ['60'], compareVision: true, visionModes: visionModes.slice(1) });
  assert.equal(custom.visionComparisons.length, 3);
  const out = path.join(dir, 'matrix.json');
  const cli = (...extra) => spawnSync(process.execPath, [cliFile, '--input', file, '--fps', '60', '--data-dir', dir, ...extra],
    { encoding: 'utf8', windowsHide: true });
  // Reports must be outside the read-only data directory.
  const dataDir = path.join(dir, 'absent-data');
  const command = spawnSync(process.execPath, [cliFile, '--input', file, '--fps', '60', '--data-dir', dataDir,
    '--compare-vision', '--compare-timeline', '--out', out], { encoding: 'utf8', windowsHide: true });
  assert.ok([0, 1].includes(command.status), command.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out)).results.length, 4);
  assert.equal(cli('--vision', 'invalid').status, 2);
  assert.equal(cli('--compare-vision', '--vision-modes', 'legacy').status, 2);
});

test('P2 内存裁剪：默认拒绝、MP4 显式透传，JSONL 不接受未裁剪标记', async t => {
  const dir = directory(t), calls = [], crop = { x: 28, y: 28, w: 1336, h: 832 };
  const file = save(dir, 'stub.mp4', 'test video transport');
  const readerFactory = options => ({ phase: 'playing', runStartedAt: 10000, worker: { async call(request) {
    calls.push(request); return request.cmd === 'open_video' ? { ok: true, durationMs: 100 } : { ok: true };
  } }, analysisOptions: () => ({}), _processAnalysis() { options.onStateUpdate({ phase: 'playing', perfect: 1 }); }, stop() {} });
  await assert.rejects(replaySample({ file, crop }, { dataDir: dir, readerFactory }), /裁剪/);
  await replaySample({ file, crop }, { dataDir: dir, readerFactory, allowInlineCrop: true });
  assert.ok(calls.filter(c => c.cmd === 'analyze_video').every(c => c.crop === crop));
  const jsonl = trace(dir, [{ timeMs: 0, ocr: hud() }]);
  await assert.rejects(replaySample({ file: jsonl, crop }, { dataDir: dir, allowInlineCrop: true }), /裁剪/);
});

test('P2 已抽取帧相位：30 FPS JSONL 保留原 60 FPS 序号，不再错误减半', async t => {
  const dir = directory(t);
  const file = trace(dir, Array.from({ length: 30 }, (_, i) => ({ timeMs: i * 1000 / 30, sourceFrameIndex: i * 2, sampleFps: 30, ocr: hud() })));
  assert.equal((await Array.fromAsync(sampleTrace(file, {}, '30-even'))).length, 30);
  assert.equal((await Array.fromAsync(sampleTrace(file, {}, '30-odd'))).length, 0);
  assert.equal((await Array.fromAsync(sampleTrace(file, {}, '10'))).length, 10);
  for (const indices of [[-1], [0.5], [2, 2], [2, 0]]) {
    const invalid = trace(dir, indices.map((sourceFrameIndex, i) => ({ timeMs: i * 100, sourceFrameIndex, ocr: hud() })), 'invalid-index.jsonl');
    await assert.rejects(Array.fromAsync(sampleTrace(invalid, {}, '60')), /sourceFrameIndex/);
  }
});

test('P2 新增指标对比：P/G 空白和曲中 B/M 高估回撤恶化判为回归', () => {
  const wrap = frames => ({ results: [{ sampleId: 'metrics', mode: '60', chartTimeline: false,
    ...summarizeFrames(frames) }] });
  const base = wrap([frame(0), frame(100, { pgbm: [21, 0, 0, 0] }), frame(200)]);
  const after = wrap([frame(0), frame(100, { pgbm: [null, null, 4, 16] }), frame(200)]);
  const comparison = compareReports(base, after);
  assert.equal(comparison.passed, false);
  for (const metric of ['pgBlankMs', 'badRollback', 'missRollback']) {
    assert.ok(comparison.regressions.some(item => item.type === 'worse-' + metric), metric);
  }
});
