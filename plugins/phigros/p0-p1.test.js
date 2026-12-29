'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PhigrosReader } = require('./reader');
const { BreakTracker } = require('./break-tracker');
const { TAP, HOLD } = require('./note-tracker');
const { ScoreDecoder } = require('./score-decoder');
const { createPlugin } = require('./index');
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

function readerHarness(t, reader) {
  const updates = [];
  let now = 10000, runs = 0;
  if (!reader) reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000,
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
function breakHarness() {
  const tracker = new BreakTracker();
  return { tracker,
    frame(now, noteMarks = [], { hits = 20, combo = 20, dropped = false,
      scoreIdle = false, white = false, peak = Math.max(20, combo || 0), ...extra } = {}) {
      tracker.observe({ comboInk: combo ? 200 : 0, hasProgressBar: true, fieldHeight: 400,
        noteMarks, badMarks: [], fadeMarks: [], holdMarks: [], ...extra }, now,
      { combo, streak: combo || 20, hits, peak, dropped, scoreIdle, white, scoreVisible: true });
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
