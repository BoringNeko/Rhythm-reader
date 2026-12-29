'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { parsePhigrosChart, countCompletedAt } = require('./chart-parser');
const { createChartStore } = require('./chart-store');
const { ChartTimelineSync } = require('./chart-timeline');
const { createPlugin } = require('./index');
const manifest = require('./manifest.json');

function temporaryDirectory(t) {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'rr-chart-'));
  t.after(() => dir.remove());
  return dir.path;
}

function chart(count) {
  const notesAbove = Array.from({ length: count }, (_, i) => ({ type: 1, time: (i + 1) * 10 }));
  return JSON.stringify({ formatVersion: 3, judgeLineList: [{ bpm: 187.5, notesAbove }] });
}

async function waitForTask(store) {
  const deadline = performance.now() + 5000;
  while (store.getStatus().task.state === 'running') {
    assert.ok(performance.now() < deadline, 'download timed out');
    await delay(5);
  }
  return store.getStatus().task;
}

test('P2 per-line BPM, offset, fake notes, simultaneous hits and Hold releases', () => {
  for (const formatVersion of [1, 3]) {
    const timeline = parsePhigrosChart({ formatVersion, offset: 0.1, judgeLineList: [
      { bpm: 120, notesAbove: [{ type: 3, time: 32, holdTime: 64 }, { type: 2, time: 64 }] },
      { bpm: 60, notesBelow: [{ type: 1, time: 32 }, { type: 4, time: 48, isFake: 1 }] }
    ] });
    assert.equal(timeline.totalNotes, 3);
    assert.equal(timeline.holdCount, 1);
    assert.deepEqual(timeline.startTimesMs, [1100, 1100, 600]);
    assert.deepEqual(timeline.hitTimesMs, [1100, 1100, 1600]);
    assert.deepEqual(timeline.types, [2, 1, 3]);
    assert.deepEqual([1279, 1280, 1779, 1780].map(ms => countCompletedAt(timeline.closeTimesMs, ms)), [0, 2, 2, 3]);
  }
  for (const bad of ['{', {}, { judgeLineList: [] }, { judgeLineList: [{ bpm: 0 }] }, JSON.parse(chart(0))]) {
    assert.throws(() => parsePhigrosChart(bad));
  }
});

test('P2 cancellation during manifest fetch or chart download permits immediate restart and skips saved items', async t => {
  const dataDir = temporaryDirectory(t);
  const blocked = Promise.withResolvers();
  const calls = [];
  const items = ['A/IN', 'B.1/IN', 'A/AT', 'B.0/EZ'].map(name => ({ path: name + '.json', size: 100 }));
  const store = createChartStore({ dataDir, concurrency: 1,
    manifestLoader: async () => ({ commit: 'abc', items }),
    chartFetcher: async (item, { signal }) => {
      calls.push(item.key);
      if (calls.length === 2) {
        blocked.resolve(signal);
        await delay(5000, null, { signal });
      }
      return chart(3);
    }
  });
  const input = { difficulties: ['IN'] };
  store.startDownload(input);
  assert.equal(store.cancelDownload().task.state, 'cancelled');
  store.startDownload(input);
  const signal = await blocked.promise;
  assert.equal(store.cancelDownload().task.downloaded, 1);
  assert.equal(signal.aborted, true);
  store.startDownload({ difficulties: ['AT', 'IN', 'AT'] });
  const job = await waitForTask(store);
  assert.equal(job.state, 'completed');
  assert.deepEqual(job.difficulties, ['IN', 'AT']);
  assert.deepEqual([job.total, job.completed, job.skipped, job.downloaded, job.failed], [3, 3, 1, 2, 0]);
  assert.deepEqual(calls, ['A#0#IN', 'B#1#IN', 'B#1#IN', 'A#0#AT']);
});

test('P2 failed checksum and offline requests retry individually, corrupted cached contents fall back and repair', async t => {
  const dataDir = temporaryDirectory(t);
  const calls = [];
  const items = ['A', 'B', 'C'].map(name => ({ path: name + '/IN.json', md5: hash('md5', chart(3)) }));
  let online = false;
  const store = createChartStore({ dataDir, manifestLoader: async () => ({ commit: 'abc', items, gameVersion: '4.2.0' }),
    chartFetcher: async item => {
      calls.push(item.songId);
      if (!online && item.songId === 'A') throw new Error('offline');
      if (!online && item.songId === 'B') return chart(2);
      return chart(3);
    }
  });
  const input = { difficulties: ['IN'] };
  store.startDownload(input);
  const job = await waitForTask(store);
  assert.equal(job.failed, 2);
  assert.equal(job.failedItems.length, 2);
  assert.equal(job.downloaded, 1);
  online = true;
  store.startDownload(input);
  assert.equal((await waitForTask(store)).skipped, 1);
  assert.deepEqual(calls.sort(), ['A', 'A', 'B', 'B', 'C']);
  const query = { songId: 'B', difficulty: 'IN', totalNotes: 3, gameVersion: '4.2.0' };
  assert.equal(createChartStore({ dataDir }).matchTimeline(query).totalNotes, 3);
  assert.equal(store.matchTimeline({ ...query, gameVersion: '4.1.0' }), null);
  assert.equal(store.matchTimeline({ ...query, totalNotes: 4 }), null);
  const index = JSON.parse(fs.readFileSync(path.join(dataDir, 'charts/index.json')));
  const file = path.join(dataDir, 'charts/timelines', index['B#0#IN'].file);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('[100,200,300]', '[101,200,300]'));
  assert.equal(store.matchTimeline(query), null);
  store.startDownload(input);
  assert.equal((await waitForTask(store)).downloaded, 1);
  assert.equal(calls.at(-1), 'B');
  assert.equal(store.matchTimeline(query).hitTimesMs[0], 100);
});

test('P2 recursive import only matches a unique variant, including after restart', async t => {
  const dataDir = temporaryDirectory(t);
  const files = path.join(dataDir, 'input');
  for (const [variant, count] of [732, 734].entries()) {
    const folder = path.join(files, 'group', 'Random.SobremSilentroom.' + variant);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'IN.json'), chart(count));
  }
  const store = createChartStore({ dataDir });
  assert.equal((await store.importLocal(files)).imported, 2);
  assert.equal((await store.importLocal(files)).skipped, 2);
  const catalog = { entries: [{ title: 'Random', id: 'Random.SobremSilentroom' }] };
  const { matchTimeline } = createChartStore({ dataDir, catalog });
  const find = totalNotes => matchTimeline({ title: 'Random', difficulty: 'IN', totalNotes });
  assert.equal(find(0), null);
  assert.equal(find(733), null);
  assert.equal(find(732).variant, '0');
  assert.equal(find(734).variant, '1');
});

test('P2 a directory difficulty filter cannot relabel other charts', async t => {
  const dataDir = temporaryDirectory(t);
  const folder = path.join(dataDir, 'Song.1');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'HD.json'), chart(1));
  fs.writeFileSync(path.join(folder, 'IN.json'), chart(2));
  const store = createChartStore({ dataDir });
  const result = await store.importLocal(folder, { difficulty: 'HD' });
  assert.deepEqual(result, { ok: true, imported: 1, skipped: 1, failed: 0, error: null });
  assert.equal(store.matchTimeline({ songId: 'Song', difficulty: 'HD' }).totalNotes, 1);
  assert.equal(store.matchTimeline({ songId: 'Song', difficulty: 'IN' }), null);
});

test('P2 sync verifies frame identity, freezes through pause, and reacquires after source changes', () => {
  const sync = new ChartTimelineSync();
  const timeline = parsePhigrosChart(chart(100), { songId: 'Song', difficulty: 'IN' });
  sync.loadChart(timeline);
  const frame = { song: 'Song', difficulty: 'IN', totalNotes: 100, runStartedAt: 10000 };
  const observe = (now, ms, hits) => {
    sync.observe({ now, progressRatio: ms / 10000, hasProgressBar: true, hits, runStartedAt: 10000 });
    return sync.getPosition({ ...frame, now });
  };
  assert.equal(observe(10100, 100, 1).synced, false);
  assert.equal(observe(10200, 200, 2).synced, true);
  assert.equal(observe(10380, 380, 2).completedNotes, 2);
  for (const stale of [{ song: 'Other' }, { difficulty: 'EZ' }, { totalNotes: 99 }, { runStartedAt: 1 }, { now: 10381 }]) {
    assert.deepEqual(sync.getPosition({ ...frame, now: 10380, ...stale }), { synced: false });
  }
  sync.onPause(10380);
  sync.observe({ now: 15000, paused: true });
  assert.equal(sync.chartTimeMs, 380);
  assert.equal(observe(20000, 380, 2).synced, false);
  observe(20050, 430, 2);
  assert.equal(observe(20100, 480, 2).chartTimeMs, 480);
  sync.onSourceSwitch(20100);
  assert.equal(observe(20150, 530, 2).synced, false);
  sync.onReconnect(20150);
  assert.equal(observe(20200, 580, 2).synced, false);
  observe(20250, 630, 2);
  assert.equal(observe(20300, 680, 2).synced, true);
  assert.equal(observe(20350, 8000, 2).synced, false);
  for (let now = 20400; now <= 22000; now += 100) {
    assert.equal(observe(now, 8000, 2).synced, false);
  }
  for (let now = 22100; now <= 22500; now += 100) {
    assert.equal(observe(now, 8000 + now - 22000, 2).synced, false);
  }
  observe(22600, 2980, 2);
  observe(22700, 3080, 2);
  assert.equal(observe(22800, 3180, 2).synced, true);
  sync.resetRun({ preserveChart: true });
  assert.equal(sync.timeline, timeline);
  assert.equal(sync.synced, false);
  assert.equal(sync.chartTimeMs, null);
  // Without a readable combo, a distant bar must not select a different note
  // for each scoring transition and turn the first two hits into 50+ misses.
  for (let hits = 1; hits <= 6; hits++) {
    assert.equal(observe(10000 + hits * 100, 5500 + hits * 100, hits).synced, false);
  }
  sync.resetRun({ preserveChart: true });
  observe(10100, 8000, 0);
  observe(10200, 200, 2);
  observe(10300, 300, 3);
  assert.equal(observe(10400, 400, 4).chartTimeMs, 400);
  sync.resetRun();
  assert.equal(sync.timeline, null);
});

test('P2 plugin uses the local timeline in memory, reuses it on retry and honors the switch', async t => {
  const dataDir = temporaryDirectory(t);
  const plugin = createPlugin({ dataDir, manifest });
  const updates = [];
  const reader = plugin.session({ fixedTotalNotes: 1000, publish: update => updates.push(update) });
  t.after(() => { reader.stop(); plugin.close(); });
  const file = path.join(dataDir, 'demo.json');
  fs.writeFileSync(file, chart(1000));
  await plugin.charts.importLocal(file, { songId: 'Demo', difficulty: 'IN' });
  reader.running = true;
  function send(ms, points = 20000) {
    reader._processAnalysis({ scoreText: String(points).padStart(7, '0'), comboText: points ? '50020' : '',
      comboInk: points ? 200 : 0, levelText: 'IN Lv.15', badMarks: [], hasProgressBar: true,
      progressRatio: points ? ms / 100000 : 0 }, 10000 + ms);
    return updates.at(-1);
  }
  send(2000);
  reader.lockedEntry = { id: 'Demo', title: 'Demo', durationSec: 100 };
  reader.lockedTitle = 'Demo';
  send(2100);
  const loaded = reader.chartSync.timeline;
  assert.equal(loaded.totalNotes, 1000);
  send(2200);
  assert.equal(send(2300).status, 'AP');
  const confirmed = send(2350);
  assert.equal(confirmed.status, 'PLAYING');
  assert.equal(confirmed.judgements.find(j => j.id === 'miss').value, 1);
  reader.setChartTimelineEnabled(false);
  const visual = send(2400);
  assert.equal(visual.runId, confirmed.runId);
  assert.equal(visual.status, 'AP');
  assert.equal(visual.judgements.find(j => j.id === 'miss').value, 0);
  reader.setChartTimelineEnabled(true);
  send(2450);
  const reloaded = reader.chartSync.timeline;
  assert.equal(reloaded.key, loaded.key);
  send(2500, 0);
  const retry = send(2550, 0);
  assert.notEqual(retry.runId, confirmed.runId);
  assert.equal(reader.chartSync.timeline, reloaded);
  assert.equal(reader.chartPosition, null);
  assert.equal(reader.chartSync.synced, false);
  reader.setChartTimelineEnabled(false);
  assert.equal(reader.getChartPosition, undefined);
});
