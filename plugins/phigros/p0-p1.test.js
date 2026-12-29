'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PhigrosReader, extractHudCandidates, parseHudStrip } = require('./reader');
const { BreakTracker } = require('./break-tracker');
const { TAP, HOLD } = require('./note-tracker');
const { ScoreDecoder } = require('./score-decoder');
const { createPlugin, attachChartTimeline } = require('./index');
const manifest = require('./manifest.json');

// Independent game formula: never use the decoder to generate its own truth.
function score(p, g, peak, notes = 1000) {
  return Math.round((900000 * p + 585000 * g + 100000 * peak) / notes);
}

function hud(value, combo, extra = {}) {
  return {
    scoreText: String(value).padStart(7, '0'), comboText: combo ? '500' + combo : '',
    comboInk: combo ? 200 : 0, hasProgressBar: true, progressRatio: 0.02,
    levelText: 'IN Lv.15', badMarks: [], fadeMarks: [], holdMarks: [], ...extra
  };
}

function readerHarness(t, reader, visionMode = 'auto') {
  const updates = [];
  let now = 10000, runs = 0;
  if (!reader) reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, visionMode,
    onStateUpdate: update => updates.push(update) });
  const onRun = reader.onRun;
  reader.onRun = () => { runs++; onRun?.(); };
  t.after(() => reader.stop());
  return { reader, updates, get now() { return now; }, get runs() { return runs; },
    get last() { return updates.at(-1); },
    get songs() { return updates.filter(update => update.incSong).length; },
    send(frame, delay = 1000 / 30) { reader._processAnalysis(frame, now += delay); }
  };
}

// Include the exact boundary even when it falls between sampled frames.
function sampleFor(duration, fps, callback) {
  let previous = 0;
  for (let i = 1; previous < duration; i++) {
    const at = Math.min(duration, i * 1000 / fps);
    callback(at - previous, at);
    previous = at;
  }
}

function seedLoss(h, ratio = 0.02, points = 0, combo = null) {
  const frame = hud(points, combo, { progressRatio: ratio, lineColor: 'white', whitePx: 120 });
  h.send(frame);
  h.reader.lockedTitle = 'Cthugha';
  h.send({ ...frame, comboText: '', comboInk: 0, fadeMarks: [[210, 300]] }, 3000);
  for (let i = 0; i < 4; i++) h.send({ ...frame, comboText: '', comboInk: 0 });
  assert.equal(h.reader.breakTracker.miss, 1, 'fixture must contain a real loss');
  assert.equal(h.runs, 1);
  return { ...frame, comboText: '', comboInk: 0 };
}

function pause(h, duration, fps) {
  sampleFor(duration, fps, delay => h.send({ scoreText: '', comboInk: 0, hasProgressBar: false }, delay));
}

for (const fps of [30, 60]) {
  for (const status of ['AP', 'FC']) {
    for (const duration of [180, 230, 300]) {
      test(`P0 combo cover: ${fps} FPS / ${status} / ${duration} ms preserves every frame`, t => {
        const h = readerHarness(t);
        const good = Number(status === 'FC'), perfect = 20 - good;
        const points = score(perfect, good, 20);
        assert.equal(points, good ? 19685 : 20000);
        const lineColor = good ? 'cyan' : 'gold';
        h.send(hud(points, 20, { lineColor }));
        const check = () => {
          assert.deepEqual([h.last.playStatus, h.last.bad, h.last.miss], [status, 0, 0]);
          assert.deepEqual([h.last.perfect, h.last.good], [perfect, good]);
        };
        check();
        sampleFor(duration, fps, delay => {
          h.send(hud(points, null, { lineColor }), delay);
          check();
        });
        for (let i = 0; i < 4; i++) {
          h.send(hud(points + 1000, 21, { lineColor }), 1000 / fps);
          assert.deepEqual([h.last.playStatus, h.last.miss, h.last.bad, h.last.combo,
            h.last.perfect, h.last.good], [status, 0, 0, 21, perfect + 1, good]);
        }
        assert.equal(h.reader.breakTracker.pendingBreak, null);
        assert.equal(h.runs, 1);
        assert.equal(h.songs, 1);
      });
    }
  }
}

for (const evidence of ['shorter streak', 'white line', 'score/combo contradiction']) {
  test(`P0 confirmed break: ${evidence} counts once and cannot be revoked`, t => {
    const h = readerHarness(t);
    h.send(hud(20000, 20, { lineColor: 'gold' }));
    h.send(hud(20000, null, { lineColor: evidence === 'white line' ? 'white' : 'none', whitePx: 120 }));
    if (evidence === 'white line') {
      h.send(hud(20000, null, { lineColor: 'white', whitePx: 120 }), 80);
      assert.equal(h.last.miss, 1);
    }
    for (let combo = 3; combo <= 25; combo++) {
      h.send(hud(score(20 + combo, 0, Math.max(20, combo)), combo,
        { lineColor: evidence === 'score/combo contradiction' ? 'gold' : 'white' }), 80);
      assert.deepEqual([h.last.miss, h.last.bad, h.last.playStatus], [1, 0, 'PLAYING'], `combo ${combo}`);
    }
    assert.equal(h.runs, 1);
  });
}

test('P0 late Bad replaces one confirmed Miss and repeated effects do not recount it', t => {
  const h = readerHarness(t);
  h.send(hud(20000, 20));
  h.send(hud(score(23, 0, 20), 3));
  assert.equal(h.last.miss, 1);
  for (let i = 0; i < 4; i++) {
    h.send(hud(score(23, 0, 20), 3, { badMarks: [[210 + i, 300]] }));
    assert.deepEqual([h.last.bad, h.last.miss, h.last.playStatus], [1, 0, 'PLAYING']);
  }
});

test('P0 two independent streak interruptions accumulate two losses', t => {
  const h = readerHarness(t);
  h.send(hud(20000, 20));
  for (let c = 3; c <= 10; c++) h.send(hud(score(20 + c, 0, 20), c), 100);
  assert.equal(h.last.miss, 1);
  h.send(hud(score(30, 0, 20), null), 100);
  for (let c = 3; c <= 8; c++) h.send(hud(score(30 + c, 0, 20), c), 100);
  assert.deepEqual([h.last.miss, h.last.bad, h.last.playStatus], [2, 0, 'PLAYING']);
});

for (const fps of [30, 60]) {
  for (const [ratio, duration] of [[0.02, 5100], [0.02, 3500], [0.04, 5100]]) {
    test(`P0 pause: ${fps} FPS / progress ${ratio} / ${duration} ms preserves run and Miss`, t => {
      const h = readerHarness(t), frame = seedLoss(h, ratio);
      const started = h.reader.runStartedAt, tracker = h.reader.breakTracker;
      assert.equal(h.songs, 1);
      pause(h, duration, fps);
      assert.equal(h.reader.phase, duration >= 4500 ? 'idle' : 'playing');
      for (let i = 0; i < 6; i++) {
        h.send(frame, 1000 / fps);
        assert.equal(h.reader.runStartedAt, started);
        assert.equal(h.reader.breakTracker, tracker);
        assert.deepEqual([h.last.miss, h.last.playStatus, h.runs, h.songs], [1, 'PLAYING', 1, 1]);
      }
    });
  }
  for (const opening of ['hidden bar', 'rewound bar']) {
    test(`P0 zero retry after idle: ${fps} FPS / ${opening} resets trackers and retains chart`, t => {
      const h = readerHarness(t);
      const prior = seedLoss(h);
      h.send({ ...prior, noteMarks: [[HOLD, 510, 100, 0, 64, 251]] });
      const started = h.reader.runStartedAt, tracker = h.reader.breakTracker;
      assert.equal(tracker.notes.tracks.length, 1);
      pause(h, 5100, fps);
      assert.equal(h.reader.phase, 'idle');
      const frame = hud(0, null, { lineColor: 'gold', goldPx: 120, whitePx: 0,
        hasProgressBar: opening !== 'hidden bar', progressRatio: 0.005 });
      for (let i = 0; i < 8; i++) h.send(frame, 1000 / fps);
      assert.notEqual(h.reader.runStartedAt, started);
      assert.notEqual(h.reader.breakTracker, tracker);
      assert.notEqual(h.reader.breakTracker.notes, tracker.notes);
      assert.deepEqual([h.runs, h.reader.breakTracker.miss, h.reader.breakTracker.bad,
        h.reader.breakTracker.notes.tracks.length, h.last.playStatus], [2, 0, 0, 0, 'AP']);
      assert.deepEqual([h.last.title, h.reader.lockedDiff, h.last.totalNotes], ['Cthugha', 'IN', 1000]);
      assert.deepEqual([h.last.bad, h.last.miss], [null, null], 'zero-score retry has no measured judgements yet');
      h.send(frame, 2600);
      assert.deepEqual([h.runs, h.songs], [2, 2]);
    });
  }
  for (const retry of [false, true]) {
    test(`P0 scored run after idle: ${fps} FPS / ${retry ? 'rewind and score drop' : 'same score and progress'}`, t => {
      const h = readerHarness(t), frame = seedLoss(h, 0.3, 20000, 20);
      const started = h.reader.runStartedAt;
      pause(h, 5100, fps);
      for (let i = 0; i < 5; i++) h.send(retry ? hud(5000, 5, { progressRatio: 0.01 }) : frame, 1000 / fps);
      assert.equal(h.runs, retry ? 2 : 1);
      assert.equal(h.songs, retry ? 2 : 1);
      if (retry) {
        assert.notEqual(h.reader.runStartedAt, started);
        assert.deepEqual([h.last.perfect, h.last.good, h.last.bad, h.last.miss], [5, 0, 0, 0]);
      } else {
        assert.equal(h.reader.runStartedAt, started);
        assert.deepEqual([h.last.miss, h.last.playStatus], [1, 'PLAYING']);
      }
    });
  }
}

for (const fps of [30, 60]) {
  test(`P0 real plugin session: ${fps} FPS pause preserves runId and zero retry changes it once`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-p0-session-'));
    let plugin, reader;
    t.after(() => {
      reader?.stop();
      plugin?.close();
      assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
      assert.ok(path.basename(dir).startsWith('rr-p0-session-'));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      assert.equal(fs.existsSync(dir), false);
    });
    plugin = createPlugin({ dataDir: dir, manifest });
    const snapshots = [];
    reader = plugin.session({ publish: update => snapshots.push(update), fixedTotalNotes: 1000 });
    reader.running = true; // Feed OCR only; never launch capture or connect to a live service.
    const h = readerHarness(t, reader), frame = seedLoss(h);
    const before = snapshots.at(-1).runId;
    assert.match(before, /^[0-9a-f-]{36}$/);
    pause(h, 5100, fps);
    for (let i = 0; i < 4; i++) h.send(frame, 1000 / fps);
    assert.ok(snapshots.every(update => update.runId === before));
    assert.equal(snapshots.at(-1).judgements.find(j => j.id === 'miss').value, 1);
    const boundary = snapshots.length;
    pause(h, 5100, fps);
    for (let i = 0; i < 8; i++) h.send(hud(0, null, { hasProgressBar: false,
      lineColor: 'gold', goldPx: 120, whitePx: 0 }), 1000 / fps);
    const after = snapshots.at(-1);
    assert.notEqual(after.runId, before);
    const switched = snapshots.findIndex((update, index) => index >= boundary && update.runId !== before);
    assert.ok(switched >= boundary);
    assert.ok(snapshots.slice(switched).every(update => update.runId === after.runId));
    assert.equal(new Set(snapshots.map(update => update.runId)).size, 2);
    assert.deepEqual([h.runs, after.status, after.song.title, after.song.difficulty, after.song.notes],
      [2, 'AP', 'Cthugha', 'IN', 1000]);
  });
}

// Track-level fixtures provide trusted hit counts independently of score decoding.
function breakHarness(activeNotes) {
  const tracker = new BreakTracker();
  return { tracker,
    frame(now, noteMarks = [], { hits = 20, combo = 20, dropped = false,
      scoreIdle = false, white = false, peak = Math.max(20, combo || 0), ...extra } = {}) {
      tracker.observe({ comboInk: combo ? 200 : 0, hasProgressBar: true, fieldHeight: 400,
        noteMarks, badMarks: [], fadeMarks: [], holdMarks: [], ...extra }, now,
      { combo, streak: combo || 20, hits, peak, dropped, scoreIdle, white, scoreVisible: true,
        chart: activeNotes && { chartTimeMs: now, activeNotes } });
    }
  };
}

function approach(h, kinds = [HOLD], lanes = [210]) {
  for (let i = 0; i <= 8; i++) h.frame(i * 30,
    kinds.map((kind, j) => [kind, lanes[j], 80 + i * 26, 0, 64, 251]));
  assert.equal(h.tracker.notes.tracks.length, kinds.length);
  return h.tracker.notes.tracks.slice();
}

test('P1 Hold: sustained head and delayed normal tail complete without Miss', () => {
  const h = breakHarness(), [hold] = approach(h);
  assert.equal(hold.holdState, 'holding');
  for (let time = 270; time <= 540; time += 30) {
    h.frame(time, [[HOLD, 210, 288, 0, 64, 251]]);
    assert.equal(h.tracker.miss, 0);
    assert.equal(hold.holdState, 'holding');
  }
  for (let time = 570; time <= 1470; time += 30) {
    h.frame(time);
    assert.equal(hold.waitingTail, true);
    assert.equal(h.tracker.miss, 0);
  }
  h.frame(1500, [], { hits: 21, combo: 21 });
  assert.deepEqual([hold.holdState, hold.result, h.tracker.miss], ['completed', 'hit', 0]);
});

for (const release of ['missed head', 'early release during active play']) {
  test(`P1 Hold: ${release} infers one Miss and late rails never count the tail again`, () => {
    const h = breakHarness(), [hold] = approach(h);
    if (release !== 'missed head') {
      for (const time of [270, 300, 330]) h.frame(time, [[HOLD, 210, 288, 0, 64, 251]]);
      assert.equal(hold.holdState, 'holding');
    }
    const start = release === 'missed head' ? 270 : 360;
    h.frame(start, [], { combo: null, dropped: true });
    assert.equal(h.tracker.miss, 1);
    for (let time = start + 30; time <= start + 450; time += 30) h.frame(time, [], { combo: null });
    assert.deepEqual([hold.result, hold.holdState, h.tracker.miss], ['miss', 'missed', 1]);
    for (const time of [start + 480, start + 510, start + 540]) {
      h.frame(time, [], { combo: null, holdMarks: [[211, 260, 1]] });
      assert.equal(h.tracker.miss, 1);
    }
    assert.equal(hold.result, 'effect');
    assert.equal(h.tracker.inferred, 0);
  });
}

for (const cover of [200, 250, 300]) {
  test(`P1 Hold: ${cover} ms occlusion resumes the same identity without a duplicate`, () => {
    const h = breakHarness(), [hold] = approach(h);
    for (let at = 270; at < 240 + cover; at += 30) h.frame(at);
    h.frame(240 + cover, [[HOLD, 211, 289, 0, 64, 251]]);
    assert.equal(h.tracker.notes.tracks.length, 1);
    assert.equal(h.tracker.notes.tracks[0], hold);
    assert.deepEqual([hold.result, hold.holdState, h.tracker.miss], [undefined, 'holding', 0]);
  });
}

test('P1 Hold: parallel normal completion and early release stay independent', () => {
  const h = breakHarness(), [normal, released] = approach(h, [HOLD, HOLD], [110, 530]);
  for (let time = 270; time <= 720; time += 30) {
    h.frame(time, [[HOLD, 110, 288, 0, 64, 251]], { combo: null, dropped: time === 270 });
  }
  assert.deepEqual([released.result, normal.result, h.tracker.miss], ['miss', undefined, 1]);
  for (let time = 750; time <= 1200; time += 30) h.frame(time, [], { combo: 3 });
  h.frame(1230, [], { hits: 21, combo: 4 });
  assert.deepEqual([normal.result, normal.holdState, released.result, h.tracker.miss],
    ['hit', 'completed', 'miss', 1]);
});

for (const [keys, hits] of [[2, 2], [2, 1], [2, 0], [3, 1], [3, 2]]) {
  test(`P1 chord reader integration: ${keys} keys / ${hits} hits matches score and public counts`, t => {
    const h = readerHarness(t), lanes = keys === 2 ? [140, 500] : [100, 320, 540];
    for (let i = 0; i <= 8; i++) h.send(hud(20000, 20, { fieldHeight: 400,
      noteMarks: lanes.map(x => [TAP, x, 80 + i * 26, 0, 64, 251]) }), 30);
    const fullCombo = hits === keys, peak = fullCombo ? 20 + hits : 20;
    const value = score(20 + hits, 0, peak);
    for (let i = 0; i <= 12; i++) h.send(hud(value, fullCombo ? 20 + hits : null,
      { fieldHeight: 400, noteMarks: [] }), 30);
    const tracks = h.reader.breakTracker.notes.tracks;
    assert.equal(tracks.filter(track => track.result === 'hit').length, hits);
    assert.equal(tracks.filter(track => track.result === 'miss').length, keys - hits);
    assert.deepEqual([h.last.score, h.last.perfect, h.last.good, h.last.bad, h.last.miss, h.last.playStatus],
      [value, 20 + hits, 0, 0, keys - hits, fullCombo ? 'AP' : 'PLAYING']);
    assert.equal(h.last.score - 20000, hits * (fullCombo ? 1000 : 900));
  });

  test(`P1 chord: ${keys} keys / ${hits} hits conserves credits and counts ${keys - hits} losses`, () => {
    const h = breakHarness(), lanes = keys === 2 ? [140, 500] : [100, 320, 540];
    const tracks = approach(h, Array(keys).fill(TAP), lanes);
    for (let time = 270; time <= 600; time += 30) {
      h.frame(time, [], { hits: 20 + hits, combo: hits === keys ? 20 + hits : null,
        dropped: hits !== keys && time === 270 });
    }
    assert.equal(tracks.filter(track => track.result === 'hit').length, hits);
    assert.equal(tracks.filter(track => track.result === 'miss').length, keys - hits);
    assert.equal(h.tracker.miss, keys - hits);
    assert.equal(h.tracker.bad, 0);
    assert.equal(h.tracker.pendingBreak, null);
    assert.equal(score(20 + hits, 0, 20) - score(20, 0, 20), hits * 900);
  });
}

for (const tail of ['completed', 'released']) {
  test(`P1 chord: Tap gets its only credit before overlapping Hold is ${tail}`, () => {
    const h = breakHarness(), [tap, hold] = approach(h, [TAP, HOLD], [140, 500]);
    for (let time = 270; time <= 510; time += 30) h.frame(time,
      [[HOLD, 500, 288, 0, 64, 251]], { hits: 21, combo: 21 });
    assert.deepEqual([tap.result, hold.result, h.tracker.miss], ['hit', undefined, 0]);
    for (let time = 540; time <= 960; time += 30) h.frame(time, [], { hits: 21,
      combo: tail === 'released' ? null : 21, dropped: tail === 'released' && time === 540 });
    if (tail === 'completed') h.frame(990, [], { hits: 22, combo: 22 });
    assert.deepEqual([tap.result, hold.result, h.tracker.miss],
      ['hit', tail === 'completed' ? 'hit' : 'miss', Number(tail === 'released')]);
  });
}

test('P1 rapid adjacent Taps consume separate frames of hit credit in judgement order', () => {
  const h = breakHarness();
  for (let i = 0; i <= 8; i++) h.frame(i * 30, [
    [TAP, 210, 80 + i * 26, 0, 64, 251], [TAP, 210, 28 + i * 26, 0, 64, 251]
  ]);
  const [first, second] = h.tracker.notes.tracks;
  assert.equal(h.tracker.notes.tracks.length, 2);
  h.frame(270, [[TAP, 210, 262, 0, 64, 251]], { hits: 21, combo: 21 });
  h.frame(300, [], { hits: 22, combo: 22 });
  for (let time = 330; time <= 540; time += 30) h.frame(time, [], { hits: 22, combo: 22 });
  assert.deepEqual([first.result, second.result, first.scoredAt, second.scoredAt, h.tracker.miss],
    ['hit', 'hit', 270, 300, 0]);
});

for (const effect of ['fade', 'late Bad']) {
  test(`P1 chord: repeated ${effect} replaces the existing loss without duplicate counts`, () => {
    const h = breakHarness(), tracks = approach(h, [TAP, TAP], [140, 500]);
    for (let time = 270; time <= 420; time += 30) h.frame(time, [],
      { hits: 21, combo: null, dropped: time === 270 });
    assert.equal(h.tracker.miss, 1);
    const missed = tracks.find(track => track.result === 'miss');
    assert.ok(missed);
    for (let time = 450; time <= 510; time += 30) {
      h.frame(time, [], { hits: 21, combo: null,
        [effect === 'fade' ? 'fadeMarks' : 'badMarks']: [[missed.x, missed.y]] });
      assert.deepEqual([h.tracker.bad, h.tracker.miss], effect === 'fade' ? [0, 1] : [1, 0]);
    }
    assert.equal(tracks.filter(track => track.result === 'hit').length, 1);
  });
}

for (const effectAt of [300, 450]) {
  test(`P1 chord: Bad on the initially credited lane at ${effectAt} ms transfers exactly one hit`, () => {
    const h = breakHarness(), [left, right] = approach(h, [TAP, TAP], [140, 500]);
    for (let time = 270; time < effectAt; time += 30) h.frame(time, [],
      { hits: 21, combo: null, dropped: time === 270 });
    if (effectAt === 450) assert.equal(left.result, 'hit');
    h.frame(effectAt, [], { hits: 21, combo: null, badMarks: [[left.x, left.y]] });
    for (let time = effectAt + 30; time <= 630; time += 30) h.frame(time, [], { hits: 21, combo: null });
    assert.deepEqual([left.result, right.result, h.tracker.bad, h.tracker.miss], ['effect', 'hit', 1, 0]);
    assert.equal([left, right].filter(track => track.result === 'hit').length, 1);
  });
}

// Known boundary defect: an inferred Miss becomes result='effect' after a
// repeated fade, so a later Bad cannot claim and reclassify the same lane.
// Keep the acceptance assertion strict; production fixes belong to the owner.
test('P1 regression: repeated fade followed by late Bad must reclassify one chord loss', () => {
  const h = breakHarness(), tracks = approach(h, [TAP, TAP], [140, 500]);
  for (let time = 270; time <= 420; time += 30) h.frame(time, [],
    { hits: 21, combo: null, dropped: time === 270 });
  const missed = tracks.find(track => track.result === 'miss');
  assert.ok(missed);
  assert.deepEqual([h.tracker.bad, h.tracker.miss], [0, 1]);
  for (const time of [450, 480, 510]) {
    h.frame(time, [], { hits: 21, combo: null, fadeMarks: [[missed.x, missed.y]] });
    assert.deepEqual([h.tracker.bad, h.tracker.miss], [0, 1]);
  }
  h.frame(540, [], { hits: 21, combo: null, badMarks: [[missed.x, missed.y]] });
  assert.deepEqual([h.tracker.bad, h.tracker.miss], [1, 0],
    'the late Bad describes the already counted loss, not a second judgement');
});

function syncedBrokenDecoder() {
  const decoder = new ScoreDecoder();
  decoder.observe(score(104, 0, 104), 104, 1000);
  for (let combo = 3; combo <= 30; combo++) decoder.observe(score(104 + combo, 0, 104), combo, 1000);
  return decoder;
}

for (const burst of [10, 20]) {
  for (const combo of [null, 3]) {
    test(`P1 Good spike: +${burst} grid-valid Goods / combo ${combo} never becomes trusted`, t => {
      const h = readerHarness(t);
      h.send(hud(104000, 104));
      for (let c = 3; c <= 30; c++) h.send(hud(score(104 + c, 0, 104), c));
      const trusted = structuredClone(h.reader.scoreDecoder.trustedAnchors);
      h.send(hud(score(134, burst, 104), combo));
      assert.ok(h.reader.liveJudges === null || h.reader.liveJudges.good === 0);
      assert.deepEqual(h.reader.scoreDecoder.trustedAnchors, trusted);
      const decoder = syncedBrokenDecoder();
      const exactHistory = structuredClone(decoder.trustedAnchors);
      // Exercise the decoder as well as the reader's initial score filter.
      assert.equal(decoder.observe(score(134, burst, 104), combo, 1000), null);
      assert.deepEqual(decoder.trustedAnchors, exactHistory);
      assert.deepEqual(decoder.observe(score(135, 0, 104), 31, 1000),
        { perfect: 135, good: 0, peak: 104, tail: 31 });
      const started = h.now;
      let recoveryFrames = 0;
      do {
        recoveryFrames++;
        h.send(hud(score(134 + recoveryFrames, 0, 104), 30 + recoveryFrames));
      } while (!h.reader.liveJudges && recoveryFrames < 2);
      assert.deepEqual([h.last.perfect, h.last.good], [134 + recoveryFrames, 0]);
      assert.ok(h.reader.liveJudges);
      assert.ok(recoveryFrames <= 2);
      t.diagnostic(`score-spike recovery: ${recoveryFrames} frames / ${(h.now - started).toFixed(2)} ms`);
    });
  }
}

for (const fps of [30, 60]) {
  test(`P1 Good ambiguity: ${fps} FPS holds estimates and converges on synchronized combo`, t => {
    const h = readerHarness(t);
    h.send(hud(104000, 104));
    for (let c = 3; c <= 30; c++) h.send(hud(score(104 + c, 0, 104), c), 1000 / fps);
    const trusted = structuredClone(h.reader.scoreDecoder.trustedAnchors);
    assert.equal(score(147, 0, 104), score(134, 20, 104));
    let started;
    for (const p of [147, 148]) {
      h.send(hud(score(p, 0, 104), null), p === 147 ? 900 : 1000 / fps);
      started ??= h.now;
      assert.equal(h.reader.liveJudges, null);
      assert.equal(h.last.judgesSource, 'live_estimate');
      assert.deepEqual(h.reader.scoreDecoder.trustedAnchors, trusted);
    }
    h.send(hud(score(149, 0, 104), 45), 1000 / fps);
    assert.deepEqual([h.last.perfect, h.last.good, h.last.combo], [149, 0, 45]);
    assert.ok(h.reader.liveJudges);
    assert.equal(h.last.judgesSource, 'score_delta');
    assert.equal(h.reader.scoreDecoder.pending.length, 0);
    assert.ok(Math.abs(h.now - started - 2000 / fps) < 1e-6);
    t.diagnostic(`ambiguity onset to exact recovery: 2 frame intervals / ${(h.now - started).toFixed(2)} ms; exact on first returning combo frame`);
  });
}

test('P1 unknown mix: isolated mid-song score and divergent gap expose null counts', t => {
  const decoder = new ScoreDecoder();
  assert.equal(decoder.observe(448634, null, 1142), null);
  assert.equal(decoder.display, null);
  const h = readerHarness(t);
  h.reader.fixedTotalNotes = 1142;
  h.send(hud(448634, null));
  assert.deepEqual([h.last.perfect, h.last.good], [null, null]);
  const divergent = syncedBrokenDecoder();
  const trusted = structuredClone(divergent.trustedAnchors);
  assert.equal(divergent.observe(score(734, 0, 104), null, 1000), null);
  assert.equal(divergent.display, null);
  assert.deepEqual(divergent.trustedAnchors, trusted);
});

for (const fps of [30, 60]) {
  test(`P1 Good after break and skipped frames: ${fps} FPS later combo resolves pending candidates`, t => {
    const decoder = syncedBrokenDecoder();
    const trusted = structuredClone(decoder.trustedAnchors);
    let at = 0, started;
    for (const [p, skipped] of [[147, 13], [151, 4], [154, 3]]) {
      at += skipped * 1000 / fps;
      started ??= at;
      assert.equal(decoder.observe(score(p, 0, 104), null, 1000), null);
      assert.deepEqual(decoder.trustedAnchors, trusted);
    }
    at += 2000 / fps; // One more lost frame before the next two hits.
    const recovered = decoder.observe(score(155, 1, 104), 52, 1000);
    assert.deepEqual(recovered, { perfect: 155, good: 1, peak: 104, tail: 52 });
    assert.equal(decoder.pending.length, 0);
    assert.ok(Math.abs(at - started - 9000 / fps) < 1e-6);
    t.diagnostic(`skipped-frame ambiguity recovery: 4 observations / ${(at - started).toFixed(2)} ms; exact on first synchronized combo`);
  });
}

for (const goods of [15, 30]) {
  for (const skipped of [false, true]) {
    for (const comboVisible of [false, true]) {
      test(`P1 real Good streak: ${goods} Goods / ${skipped ? 'brief skipped frames' : 'every frame'} / combo ${comboVisible ? 'visible' : 'hidden'} recovered`, () => {
        const decoder = syncedBrokenDecoder();
        let exact;
        for (let good = 1; good <= goods; good++) {
          if (skipped && good >= 5 && good <= 7) continue;
          exact = decoder.observe(score(134, good, 104), comboVisible ? 30 + good : null, 1000);
          if (exact) assert.deepEqual([exact.perfect, exact.good], [134, good]);
        }
        assert.deepEqual(exact, { perfect: 134, good: goods, peak: 104, tail: 30 + goods });
        assert.equal(decoder.pending.length, 0);
      });
    }
  }
}

test('P1 real Good burst: independent next score corroborates and restores all withheld Goods', t => {
  const decoder = syncedBrokenDecoder();
  const trusted = structuredClone(decoder.trustedAnchors);
  assert.equal(decoder.observe(score(134, 15, 104), null, 1000), null);
  assert.deepEqual(decoder.trustedAnchors, trusted);
  assert.equal(decoder.display, null);
  assert.deepEqual(decoder.observe(score(134, 16, 104), null, 1000),
    { perfect: 134, good: 16, peak: 104, tail: 46 });
  assert.equal(decoder.pending.length, 0);
  t.diagnostic('genuine Good burst recovery: 1 independent score frame after provisional burst');
});

function hydraFrame(value, combo) {
  const correct = String(value).padStart(7, '0');
  return hud(value + 5000, combo, {
    templateScoreText: correct, templateScoreGroups: 7, templateScoreConfidence: 0.721,
    opencvScoreText: correct, opencvScoreConfidence: 0.74, opencvScoreOccluded: [3],
    opencvScoreDigitConfidences: [0.9, 0.9, 0.9, 0.42, 0.9, 0.9, 0.9],
    opencvComboText: String(combo), opencvComboGroups: 3, opencvComboConfidence: 0.92,
    opencvComboDigitConfidences: [0.95, 0.9, 0.9], opencvComboOccluded: [1],
    opencvScoreAlt: [{ text: '0649871', confidence: 0.68 }]
  });
}

test('P0 Hydra: preserve primary, alternatives, digit confidence and occlusion independently', () => {
  const frame = hydraFrame(644871, 700);
  assert.deepEqual(parseHudStrip(frame), { score: 649871, combo: 700 });
  const digits = extractHudCandidates(frame);
  assert.deepEqual(digits.scoreCandidates.map(c => c.value), [649871, 644871, 644871, 649871]);
  assert.deepEqual(digits.scoreOccluded, [3]);
  assert.deepEqual(digits.comboOccluded, [1]);
  assert.equal(digits.scoreCandidates[2].digitConfidences[3], 0.42);
  assert.equal(digits.comboCandidates[1].groups, 3);
  assert.equal(digits.comboCandidates[1].digitConfidences[1], 0.9);
});

test('P0 Hydra: two covered scores remain exact with a weak template and a matching OpenCV vote', t => {
  const h = readerHarness(t);
  h.reader.fixedTotalNotes = 1085;
  for (const [value, combo] of [[644871, 700], [674364, 732]]) {
    h.send(hydraFrame(value, combo), 1200);
    assert.deepEqual([h.last.score, h.last.combo, h.last.perfect, h.last.good], [value, combo, combo - 1, 1]);
    assert.equal(h.last.judgesSource, 'score_delta');
  }
});

for (const mode of ['auto', 'legacy', 'opencv-digits', 'opencv-effects', 'opencv']) {
  test('P0 independent digit and effect selection in ' + mode, t => {
    const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1085, visionMode: mode, onStateUpdate() {} });
    t.after(() => reader.stop());
    const frame = { ...hydraFrame(644871, 700), templateScoreText: '', opencvScoreText: '0649871',
      opencvScoreAlt: [{ text: '0644871', confidence: 0.68 }] };
    const digits = ['auto', 'opencv', 'opencv-digits'].includes(mode);
    const effects = ['opencv', 'opencv-effects'].includes(mode);
    reader._processAnalysis(frame, 10000);
    assert.equal(reader.curScore, digits ? 644871 : 649871);
    reader.resetRunState();
    for (const at of [10100, 10200]) reader._processAnalysis(hud(0, null,
      { opencvLineColor: 'gold', opencvGoldPx: 120, opencvWhitePx: 0 }), at);
    assert.equal(reader.playStatus, effects ? 'AP' : 'PLAYING');
    reader._processAnalysis(hud(0, null, { opencvFadeMarks: [{ x: 210, y: 260 }],
      opencvLineColor: 'gold', opencvGoldPx: 120 }), 10233);
    assert.equal(reader.breakTracker.pendingFades.length, Number(effects));
  });
}

test('P0 OpenCV cannot turn seven letters into a retry without opening zero evidence', t => {
  const h = readerHarness(t);
  const zero = hud(0, null, { scoreText: 'OOOOOOO', opencvScoreText: '0000000', opencvScoreConfidence: 1,
    templateScoreText: '0000000', templateScoreGroups: 7, templateScoreConfidence: 0.69 });
  h.send(zero);
  assert.equal(h.runs, 0);
  h.send({ ...zero, templateScoreConfidence: 0.7 });
  assert.equal(h.runs, 1);
  h.send(hud(20000, 20), 600);
  for (let i = 0; i < 3; i++) h.send({ ...zero, templateScoreConfidence: 1, progressRatio: 0 });
  assert.equal(h.reader.curScore, 20000);
  assert.equal(h.runs, 1);
});

function qzStart(t) {
  const h = readerHarness(t);
  h.reader.fixedTotalNotes = 1259;
  for (const [value, combo] of [[22240, 28], [23328, 30], [23828, 30]]) {
    h.send(hud(value, combo, { lineColor: 'gold' }), 17);
  }
  return h;
}

test('P0 QZKago: two distinct steps undo P28/G2, repeated scores cannot vote', t => {
  const h = qzStart(t);
  for (let i = 0; i < 3; i++) h.send(hud(23828, 30, { lineColor: 'gold' }), 17);
  assert.deepEqual([h.last.perfect, h.last.good], [28, 2]);
  assert.equal(h.reader.scoreDecoder.recovery.step.score, 23828);
  h.send(hud(25417, 32, { lineColor: 'gold' }), 17);
  assert.deepEqual([h.last.score, h.last.combo, h.reader.maxCombo, h.last.perfect, h.last.good,
    h.last.playStatus, h.last.miss], [25417, 32, 32, 32, 0, 'AP', 0]);
  assert.equal(h.reader.scoreDecoder.recovery, null);
  assert.deepEqual(h.reader.scoreDecoder.history.map(s => s.score), [22240, 23828, 25417]);
  assert.equal(h.reader.scoreDecoder.ambiguousSince, null);
});

test('P0 QZKago: recover the covered digit at Combo 30 only with matching independent streaks', t => {
  const h = readerHarness(t);
  h.reader.fixedTotalNotes = 1259;
  h.send(hud(22240, 28, { lineColor: 'gold' }));
  const combo = { lineColor: 'gold', goldPx: 47, whitePx: 0, templateComboText: '30',
    templateComboGroups: 2, templateComboConfidence: 0.92 };
  h.send(hud(23328, 30, { ...combo, templateScoreText: '0023020', templateScoreGroups: 7, templateScoreConfidence: 0.65 }));
  assert.deepEqual([h.last.perfect, h.last.good], [28, 0]);
  const covered = hud(0, 30, { ...combo, scoreText: '00?3828' });
  assert.equal(h.reader._readHud({ ...covered, templateComboText: '' }, h.now, 200).score, null);
  assert.equal(h.reader._readHud({ ...covered, scoreText: '00?3829' }, h.now, 200).score, null);
  h.send(covered);
  assert.deepEqual([h.last.score, h.last.perfect, h.last.good, h.last.playStatus], [23828, 30, 0, 'AP']);
});

test('P0 QZKago: a repeated erroneous anchor between the two clean steps casts no vote', t => {
  const h = qzStart(t);
  h.send(hud(23328, 30, { lineColor: 'gold' }), 17);
  h.send(hud(25417, 32, { lineColor: 'gold' }), 17);
  assert.deepEqual([h.last.perfect, h.last.good, h.last.combo, h.last.playStatus], [32, 0, 32, 'AP']);
});

test('P0 a weak occluded Combo cannot hide a strong score while the chart size is unknown', t => {
  const h = readerHarness(t);
  h.reader.fixedTotalNotes = 0;
  h.send(hud(20000, null, { comboInk: 200, opencvComboText: '1141', opencvComboGroups: 4,
    opencvComboConfidence: 0.41, opencvComboOccluded: [1, 2] }));
  assert.deepEqual([h.last.score, h.last.combo], [20000, 0]);
});

test('P0 a corroborated Good survives two stale AP readings and a cyan Good survives replay', () => {
  for (const color of ['gold', 'cyan']) {
    const decoder = new ScoreDecoder();
    decoder.observe(20000, 20, 1000);
    decoder.observe(20685, 21, 1000, { lineColor: color });
    if (color === 'gold') decoder.observe(21685, 22, 1000, { lineColor: color });
    decoder.observe(23000, 23, 1000, { lineColor: 'gold' });
    decoder.observe(24000, 24, 1000, { lineColor: 'gold' });
    assert.equal(decoder.trustedAnchors.at(-1).candidates[0].good, 1);
    assert.equal(decoder.observe(24685, 25, 1000).good, 1);
  }
});

test('P0 history replay preserves a separately observed Bad', t => {
  const h = qzStart(t);
  h.send(hud(23828, null, { badMarks: [[230, 300]] }));
  h.send(hud(25417, 32, { lineColor: 'gold' }));
  assert.deepEqual([h.last.perfect, h.last.good, h.last.bad, h.last.playStatus], [32, 0, 1, 'PLAYING']);
});

test('P0 retry discards a disputed step, all old score anchors and effect identities', t => {
  const h = qzStart(t);
  h.reader.lockedTitle = 'QZKago';
  const prior = h.reader.breakTracker;
  for (let i = 0; i < 2; i++) h.send(hud(0, null, { progressRatio: 0 }));
  assert.equal(h.runs, 2);
  assert.equal(h.reader.lockedTitle, 'QZKago');
  assert.notEqual(h.reader.breakTracker, prior);
  assert.equal(h.reader.scoreDecoder.recovery, null);
  assert.deepEqual(h.reader.scoreDecoder.trustedAnchors.map(a => a.units), [0]);
});

test('P0 settlement locks all four counts against pending replay and late analysis', t => {
  const h = readerHarness(t);
  h.send(hud(20000, 20));
  h.send(hud(21370, 22));
  h.send(hud(22000, 22));
  assert.ok(h.reader.scoreDecoder.recovery);
  const result = { resultTopText: '0957840', resultPgmText: '600 Max Combo 99.76% Accuracy 995 Perfect 4 Good Bad Miss',
    resultColumns: [995, 4, 1, 0].map(n => ({ text: String(n), confidence: 0.9 })) };
  h.send(result);
  h.send(result);
  assert.equal(h.reader.settlementLocked, true);
  assert.equal(h.reader._filterScore(23000, h.now + 100, 23, true), false);
  h.reader._recomputeLiveJudges(23, h.now + 100);
  h.send(hud(23000, 23, { progressRatio: 0.82 }));
  assert.equal(h.runs, 1);
  assert.equal(h.reader.settlementLocked, true);
  const counts = h.reader._liveCounts();
  assert.deepEqual([counts.perfect, counts.good, counts.bad, counts.miss], [995, 4, 1, 0]);
  assert.equal(h.reader.scoreDecoder.recovery, null);
});

test('P0 Desultory Signals: a stationary score rejects high digits and a rising drift', t => {
  const h = readerHarness(t);
  h.reader.fixedTotalNotes = 2019;
  for (let i = 1; i <= 404; i++) h.send(hud(score(i, 0, Math.min(85, i), 2019), i <= 85 ? i : null));
  for (let i = 1; i <= 62; i++) h.send(hud(score(404, i, 85, 2019), null));
  assert.deepEqual([h.last.score, h.last.perfect, h.last.good], [202263, 404, 62]);
  h.send(hud(202263, null), 2100);
  const trustedAt = h.reader.lastMatchingScoreAt;
  for (const value of [202264, 242263, 262263, 402263]) {
    for (const delay of [5000, 100, 800]) {
      h.send(hud(value, null, { badMarks: [[484, 14], [190, 71], [108, 311]] }), delay);
      assert.deepEqual([h.last.score, h.last.perfect, h.last.good, h.last.bad], [202263, 404, 62, 0]);
    }
  }
  for (let i = 0; i < 20; i++) {
    h.send(hud(302263 + 500 * i, null), 100);
    assert.equal(h.last.score, 202263);
    assert.equal(h.reader.lastMatchingScoreAt, trustedAt);
  }
  assert.deepEqual([h.last.perfect, h.last.good], [404, 62]);
});

test('P0 Yukifuri: a cyan HUD rewind over a covered score needs a real transition', t => {
  const h = readerHarness(t);
  h.reader.fixedTotalNotes = 531;
  for (let i = 0; i < 4; i++) h.send(hud(745866, 397, { progressRatio: 0.7766, lineColor: 'cyan' }));
  const start = h.reader.runStartedAt;
  for (const value of [147750, 147750, 147750, 10000, 10000]) {
    h.send(hud(value, null, { progressRatio: 0.0797, lineColor: 'cyan' }));
    assert.deepEqual([h.runs, h.reader.runStartedAt, h.last.score], [1, start, 745866]);
  }
  for (let i = 0; i < 4; i++) h.send(hud(745866, 397, { progressRatio: 0.78, lineColor: 'cyan' }));
  h.send(hud(5650, 3, { progressRatio: 0.01, lineColor: 'gold' }));
  assert.equal(h.runs, 1);
  h.send(hud(7533, 4, { progressRatio: 0.011, lineColor: 'gold' }));
  assert.deepEqual([h.runs, h.last.score], [2, 7533]);
});

test('P0 Happy ending: unreadable digits with a visible strip are not a HUD transition', t => {
  const h = readerHarness(t, null, 'legacy');
  h.send(hud(850000, 850, { progressRatio: 0.76 }));
  sampleFor(550, 30, delay => h.send(hud(0, null, { scoreText: '', progressRatio: 0.76 }), delay));
  h.send(hud(51000, null, { progressRatio: 0.1266 }));
  assert.deepEqual([h.runs, h.last.score], [1, 850000]);
  h.send(hud(851000, 851, { progressRatio: 0.761 }));
  assert.deepEqual([h.last.score, h.last.combo], [851000, 851]);
  pause(h, 650, 30);
  h.send(hud(51000, 51, { progressRatio: 0.06 }));
  assert.deepEqual([h.runs, h.last.score], [2, 51000]);
});

test('P0 repeated drift on the score grid cannot become a delayed jump', t => {
  const h = readerHarness(t);
  h.send(hud(20000, 20));
  for (let i = 0; i < 30; i++) h.send(hud(121000 + i * 1000, null), 100);
  assert.deepEqual([h.last.score, h.last.perfect, h.last.good, h.last.combo], [20000, 20, 0, 20]);
});

test('P0 after a break, jointly drifting score and Combo cannot turn elapsed rejection time into hit credit', t => {
  const h = readerHarness(t);
  h.send(hud(20000, 20));
  for (let c = 3; c <= 10; c++) h.send(hud(20000 + c * 900, c), 100);
  h.send(hud(29000, 10), 2500);
  for (let i = 0; i < 38; i++) h.send(hud(129000 + i * 1000, 25 + i), 100);
  assert.deepEqual([h.last.score, h.last.perfect, h.last.combo], [29000, 30, 10]);
  h.send(hud(29900, 11));
  assert.deepEqual([h.last.score, h.last.perfect, h.last.combo], [29900, 31, 11]);
});

test('P0 ambiguous combo stays at 90, while chords, catch-up and a new streak recover', t => {
  const h = readerHarness(t);
  h.send(hud(90000, 90));
  h.send(hud(94000, 94), 17);
  assert.equal(h.last.perfect, 94);
  h.send(hud(136000, null), 2000);
  assert.equal(h.last.score, 136000);
  h.send(hud(136000, 136));
  for (const c of [3, 4, 5]) h.send(hud(score(136 + c, 0, 136), c), 80);
  assert.deepEqual([h.last.perfect, h.last.combo, h.last.miss], [141, 5, 1]);
  const reader = h.reader;
  Object.assign(reader, { curCombo: 90, lockedTotalNotes: 1259, curScore: 920000, lastComboScore: 920000 });
  reader.scoreDecoder.ambiguousSince = 1;
  for (let i = 1; i <= 4; i++) reader._filterCombo(1141, 200, true, h.now + i * 100);
  assert.equal(reader.curCombo, 90);
});

for (const lineColor of ['gold', 'cyan']) {
  test('P0 Horizon Blue: moving Drag and Hold at zero score preserve ' + lineColor, t => {
    const h = readerHarness(t);
    h.reader.fixedTotalNotes = 1084;
    const line = { lineColor, goldPx: lineColor === 'gold' ? 169 : 0, cyanPx: lineColor === 'cyan' ? 169 : 0,
      whitePx: 2, noteMarks: [], holdMarks: [[310, 250, 1]] };
    h.send(hud(0, null, { ...line, dragMarks: [[192, 323, 60, 1]] }));
    h.send(hud(0, null, { ...line, dragMarks: [[475, 302, 27, 1], [193, 335, 34, 1]] }));
    assert.deepEqual([h.reader.breakTracker.miss, h.reader.hasBrokenCombo], [0, false]);
    const good = Number(lineColor === 'cyan');
    for (const count of [2, 3, 4]) {
      h.send(hud(score(count - good, good, count, 1084), count < 3 ? null : count, { lineColor }));
      assert.deepEqual([h.last.miss, h.last.playStatus], [0, good ? 'FC' : 'AP']);
    }
  });

  test('P0 opening fade and Horizon Blue fourth hit preserve ' + lineColor, t => {
    const h = readerHarness(t);
    const first = lineColor === 'cyan' ? 1 : 0;
    for (const c of [1, 2, 3, 4]) {
      const points = score(c - first, first, c);
      const extra = { lineColor, fadeMarks: c === 2 ? [[210, 255]] : [] };
      h.send(hud(points, c < 3 ? null : c, extra));
      if (c === 2) assert.equal(h.reader.breakTracker.pendingFades.length, 1);
      if (c === 4) {
        h.send(hud(points, null, { lineColor, fadeMarks: [[430, 280]] }));
        h.send(hud(points, c, { lineColor }), 150);
      }
      assert.deepEqual([h.last.miss, h.last.playStatus, h.reader.hasBrokenCombo], [0, first ? 'FC' : 'AP', false]);
    }
    assert.equal(h.reader.breakTracker.pendingFades.length, 0);
  });
}

for (const kind of ['Drag', 'Hold']) {
  test('P0 a confirmed white line still counts a missed opening ' + kind, t => {
    const h = readerHarness(t);
    const line = { lineColor: 'white', whitePx: 120, noteMarks: [] };
    for (const y of [323, 335]) {
      const effect = kind === 'Drag' ? { dragMarks: [[192, y, y === 323 ? 60 : 34, 1]] }
        : { holdMarks: [[310, y, 1]] };
      h.send(hud(0, null, { ...line, ...effect }));
    }
    assert.deepEqual([h.last.miss, h.reader.hasBrokenCombo, h.last.playStatus], [1, true, 'PLAYING']);
  });
}

for (const evidence of ['white', 'persistent', 'paired']) {
  test('P0 real opening Miss confirmed by ' + evidence, t => {
    const h = readerHarness(t);
    const fade = [[210, 255]];
    h.send(hud(2000, null, { lineColor: 'gold', fadeMarks: fade }));
    assert.equal(h.last.miss, 0);
    for (let i = 0; i < 2; i++) {
      const white = evidence === 'white';
      h.send(hud(2000, null, { lineColor: white ? 'white' : 'gold', whitePx: white ? 110 : 0,
        fadeMarks: white ? [] : evidence === 'paired' ? [...fade, [246, 255]] : fade }), 65);
    }
    assert.deepEqual([h.last.bad, h.last.miss, h.last.playStatus], [0, 1, 'PLAYING']);
  });
}

function chartHarness(t, visionMode) {
  const h = readerHarness(t, null, visionMode);
  const frames = [];
  h.send(hud(4000, 4, { lineColor: 'gold' }));
  h.reader.lockedTitle = 'Sample';
  const position = { synced: true, boundsValid: true, chartTimeMs: 3317, completedNotes: 5,
    openedNotes: 6, activeNotes: [], marginMs: 120 };
  h.reader.getChartPosition = frame => {
    frames.push(frame);
    return { ...frame, ...position };
  };
  function send(time, hits = 4, extra = {}, delay = time - position.chartTimeMs || 17) {
    position.chartTimeMs = time;
    h.send(hud(hits * 1000, hits, { lineColor: 'gold', progressRatio: time / 100000, ...extra }), delay);
  }
  return { h, position, frames, send };
}

test('P0 Spasmodic: repeated P4 over 17 ms is one observation, P5 removes the deficit', t => {
  const { h, send } = chartHarness(t);
  send(3317);
  send(3334);
  assert.equal(h.reader.pendingChartDeficits.size, 1);
  assert.deepEqual([h.last.miss, h.last.playStatus], [0, 'AP']);
  send(3350, 5);
  assert.equal(h.reader.pendingChartDeficits.size, 0);
  assert.deepEqual([h.last.perfect, h.last.miss, h.last.playStatus], [5, 0, 'AP']);
});

test('P0 the live clock confirms a stalled score across progress pixels lasting 200 ms', t => {
  const h = readerHarness(t);
  const times = Array.from({ length: 1000 }, (_, i) => 100 * (i + 1));
  attachChartTimeline(h.reader, { matchTimeline: () => ({ difficulty: 'IN', totalNotes: 1000,
    durationMs: 100000, hitTimesMs: times, closeTimesMs: times.map(end => end + 180) }) });
  h.send(hud(4000, 4));
  h.reader.lockedTitle = 'Sample';
  for (let at = 400; at <= 1200; at += 20) {
    h.send(hud(4000, 4, { progressRatio: Math.floor(at / 200) / 500, lineColor: 'gold' }), 20);
    if (at < 1000) assert.equal(h.last.miss, 0);
  }
  assert.equal(h.reader.chartSync.synced, true);
  assert.ok(h.last.miss >= 1);
});

test('P0 a different score verifies only the persistent deficit, stalled scoring verifies each level separately', t => {
  const { h, send, position } = chartHarness(t);
  send(3317);
  position.completedNotes = 6;
  send(3350, 5);
  assert.equal(h.last.miss, 1);
  position.openedNotes = 9;
  position.completedNotes = 7;
  send(3400, 5);
  position.completedNotes = 8;
  send(3490, 5);
  assert.equal(h.last.miss, 1);
  send(3530, 5);
  assert.equal(h.last.miss, 2);
  send(3610, 5);
  assert.equal(h.last.miss, 3);
  assert.equal(h.last.playStatus, 'PLAYING');
});

test('P0 a stalled bar, frozen video, loss of sync and hidden pause cannot confirm old gaps', t => {
  const { h, send, position } = chartHarness(t);
  send(3317);
  send(3600, 4, { progressRatio: 0.03317 });
  assert.equal(h.last.miss, 0);
  position.frozen = true;
  send(3800);
  assert.equal(h.reader.pendingChartDeficits.size, 0);
  position.frozen = false;
  send(3900);
  position.synced = false;
  send(4100);
  assert.equal(h.reader.pendingChartDeficits.size, 0);
  position.synced = true;
  send(4200);
  pause(h, 5100, 30);
  assert.equal(h.reader.pendingChartDeficits.size, 0);
  send(4250);
  send(4267);
  assert.deepEqual([h.runs, h.songs, h.last.miss, h.last.playStatus], [1, 1, 0, 'AP']);
});

test('P1 unresolved and covered HUD frames still reach the chart clock with null hits', t => {
  const { h, send, frames } = chartHarness(t);
  send(3317);
  send(3380, 4, { scoreText: '' });
  send(3440, 4, { scoreText: '0504000' });
  send(3500, 5);
  assert.deepEqual(frames.map(frame => frame.hits), [4, null, null, 5]);
  assert.equal(h.last.miss, 0);
  assert.equal(h.reader.pendingChartDeficits.size, 0);
});

test('P1 Stasis: remove M16 at the physical upper bound, prefer Bad and exclude inferences from the clock', t => {
  const { h, send, position, frames } = chartHarness(t);
  const tracker = h.reader.breakTracker;
  Object.assign(tracker, { bad: 1, miss: 16, inferred: 16 });
  position.openedNotes = 12;
  send(3317);
  assert.equal(frames[0].losses, 1);
  assert.deepEqual([tracker.bad, tracker.miss, h.last.bad, h.last.miss], [1, 7, 1, 7]);
  position.openedNotes = 30;
  send(3350);
  assert.equal(h.last.miss, 7);
  position.openedNotes = 6;
  send(3400, 5);
  assert.deepEqual([tracker.bad, tracker.miss, h.last.miss], [1, 0, 0]);
  position.synced = false;
  send(3450, 5);
  assert.deepEqual([h.last.bad, h.last.miss], [1, 0]);
});

const redContour = { x: 210, y: 250, w: 52, h: 7, area: 300, aspect: 7.4, redness: 90, fillRatio: 0.82, angle: 85 };

test('P1 a chart Hold survives a long hidden head and never takes the overlapping Tap credit', () => {
  const h = breakHarness([{ id: '0:A:0', type: 1, startMs: 270, endMs: 270, positionX: -5 },
    { id: '0:A:1', type: 3, startMs: 270, endMs: 3300, positionX: 5 }]);
  const [tap, hold] = approach(h, [TAP, HOLD], [140, 500]);
  assert.deepEqual([tap.noteId, hold.noteId], ['0:A:0', '0:A:1']);
  for (let now = 270; now < 3300; now += 30) h.frame(now, [], { hits: 21, combo: 21 });
  assert.deepEqual([tap.result, hold.holdState, h.tracker.miss], ['hit', 'suspected_release', 0]);
  h.frame(3300, [], { hits: 22, combo: 22 });
  assert.equal(hold.holdState, 'completed');
  assert.deepEqual([...h.tracker.notes.results], [['0:A:0', 'hit'], ['0:A:1', 'hit']]);
});

test('P1 a late red bar transfers the only chart chord hit to its peer', () => {
  const h = breakHarness([{ id: '0:A:1', type: 1, startMs: 270, endMs: 270, positionX: -5 },
    { id: '0:B:2', type: 1, startMs: 270, endMs: 270, positionX: 5 }]);
  const [left, right] = approach(h, [TAP, TAP], [140, 500]);
  for (let now = 270; now <= 420; now += 30) h.frame(now, [], { hits: 21, combo: null, dropped: now === 270 });
  assert.deepEqual([left.result, right.result], ['hit', 'miss']);
  h.frame(450, [], { hits: 21, combo: null, badMarks: [[140, 288]] });
  h.frame(480, [], { hits: 21, combo: null, badMarks: [[140, 288]] });
  assert.deepEqual([h.tracker.bad, h.tracker.miss], [1, 0]);
  assert.deepEqual([...h.tracker.notes.results], [['0:A:1', 'bad'], ['0:B:2', 'hit']]);
});

test('P1 a late rotating Tap bar replaces a chart loss and keeps the same note ID across effects', t => {
  const { h, send, position } = chartHarness(t, 'opencv-effects');
  position.activeNotes = [{ id: '0:A:4', type: 1, positionX: -3, startMs: 3150, endMs: 3150 }];
  send(3317);
  send(3450);
  assert.deepEqual([h.last.bad, h.last.miss], [0, 1]);
  send(3470, 4, { opencvRedCandidates: [redContour] });
  send(3520, 4, { opencvRedCandidates: [{ ...redContour, angle: -86, x: 238, y: 266 }] });
  assert.equal(h.reader.breakTracker.red.length, 1);
  send(3760, 4, { comboInk: 0, badMarks: [[210, 250]], fadeMarks: [[210, 250]] });
  assert.deepEqual([h.last.bad, h.last.miss], [1, 0]);
  assert.equal(h.reader.breakTracker.notes.results.get('0:A:4'), 'bad');
});

test('P1 a Tap outside the confirmed closed prefix adds a distinct Bad, then closes only once', t => {
  const { h, send, position } = chartHarness(t, 'opencv-effects');
  position.activeNotes = [{ id: '0:A:4', index: 4, type: 2, startMs: 3000, endMs: 3000 },
    { id: '0:A:5', index: 5, type: 1, startMs: 3490, endMs: 3490 }];
  send(3317);
  send(3450);
  assert.deepEqual([h.last.bad, h.last.miss], [0, 1]);
  send(3490, 4, { opencvRedCandidates: [redContour] });
  assert.deepEqual([h.last.bad, h.last.miss], [1, 1]);
  position.completedNotes = 6;
  send(3810);
  send(3960);
  assert.deepEqual([h.last.bad, h.last.miss], [1, 1]);
});

test('P1 two separated red bars can claim two simultaneous chart slots without positionX', () => {
  const h = breakHarness(['0:A:0', '1:B:0'].map(id => ({ id, type: 1, startMs: 270, endMs: 270 })));
  for (const now of [270, 300, 550]) h.frame(now, [], { combo: null, badMarks: [[140, 280], [500, 280]] });
  assert.deepEqual([h.tracker.bad, h.tracker.miss], [2, 0]);
  assert.deepEqual([...h.tracker.notes.results.values()], ['bad', 'bad']);
});

test('P1 a chart-confirmed gap preserves the Tap classification after a temporary zero upper bound', t => {
  const { h, send, position } = chartHarness(t, 'opencv-effects');
  position.activeNotes = [{ id: '0:A:4', index: 4, type: 1, startMs: 3400, endMs: 3400 }];
  position.completedNotes = position.openedNotes = 4;
  send(3317, 4, { opencvRedCandidates: [redContour] });
  assert.deepEqual([h.reader.breakTracker.bad, h.last.bad, h.last.miss], [1, 1, 0]);
  position.openedNotes = 5;
  send(3450);
  assert.deepEqual([h.reader.breakTracker.bad, h.last.bad, h.last.miss], [1, 1, 0]);
  position.completedNotes = 5;
  send(3710);
  send(3850);
  assert.deepEqual([h.last.bad, h.last.miss], [1, 0]);
});

test('P1 the late rails of an inferred Hold confirm one miss for the whole chart ID', () => {
  const h = breakHarness([{ id: '0:A:0', type: 3, startMs: 270, endMs: 4200 }]);
  approach(h);
  for (let now = 270; now <= 750; now += 30) h.frame(now, [], { combo: null, dropped: now === 270 });
  assert.deepEqual([h.tracker.miss, h.tracker.inferred], [1, 1]);
  h.tracker.limitLosses(0);
  assert.equal(h.tracker.miss, 1, 'a real combo reset survives even before its window opens');
  for (const now of [780, 810, 3400, 3430]) h.frame(now, [], { combo: null,
    scoreIdle: true, holdMarks: [[210, 230, 1]] });
  assert.deepEqual([h.tracker.miss, h.tracker.inferred, h.tracker.confirmedLosses], [1, 0, 1]);
});

test('P1 only Tap may become Bad, reject non-Tap artwork, weak contours and idle backgrounds', t => {
  const { h, send, position } = chartHarness(t, 'opencv-effects');
  for (const type of [2, 3, 4]) {
    position.activeNotes = [{ id: '0:B:' + type, type, startMs: 3300, endMs: 3600 }];
    send(3317 + type * 40, 4, { comboInk: 0, badMarks: [[type * 80, 300]],
      opencvRedCandidates: [{ ...redContour, x: 330 + type * 50 }] });
  }
  position.activeNotes = [{ id: '0:A:4', type: 1, startMs: 3500, endMs: 3500 }];
  send(3500, 4, { comboInk: 0, opencvRedCandidates: [{ ...redContour, redness: 15 },
    { ...redContour, aspect: 2 }, { ...redContour, fillRatio: 0.2 }, { ...redContour, area: 920 },
    { ...redContour, y: 14 }], badMarks: [[484, 14]] });
  assert.equal(h.last.bad, 0);
  position.synced = false;
  send(5900, 4, { comboInk: 0, opencvRedCandidates: [redContour], badMarks: [[210, 250]] });
  assert.equal(h.last.bad, 0);
});

test('P1 all chart windows closed: confirmed losses account for every unhit note', t => {
  const { h, send, position } = chartHarness(t);
  position.openedNotes = position.completedNotes = 1000;
  send(98000);
  send(98200);
  assert.equal(h.last.bad + h.last.miss, 1000 - h.last.perfect - h.last.good);
});
