'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PhigrosReader, parseSettlementSplit, normalizeCaptureConfig } = require('./reader');
const { ScoreDecoder } = require('./score-decoder');
const { BreakTracker } = require('./break-tracker');
const { NoteTracker, TAP, FLICK, DRAG, HOLD } = require('./note-tracker');
const { computeRhythmStats } = require('./legacy-stats.fixture');

function score(p, g, peak, notes) {
  return Math.round((900000 * p + 585000 * g + 100000 * peak) / notes);
}

function hud(value, combo) {
  return {
    scoreText: String(value).padStart(7, '0'), comboText: combo ? '500' + combo : '',
    comboInk: 200, hasProgressBar: true, levelText: 'IN Lv.1S'
  };
}

function columns(...values) {
  return values.map(n => n == null ? { text: '', confidence: 0 } : { text: String(n), confidence: 0.9 });
}

const header = '600 Max Combo 99.76% Accuracy\n';
const resultFrame = {
  resultTopText: '0957840', resultPgmText: header + '995 Perfect 4 Good Bad Miss',
  resultColumns: columns(995, 4, 1, 0)
};

test('recover P/G from rounded scores, including breaks, without combo OCR', () => {
  for (const notes of [50, 1000, 1142, 4000]) {
    const decoder = new ScoreDecoder();
    let p = 0, g = 0, peak = 0, combo = 0;
    for (let i = 1; i <= notes; i++) {
      if (i % 71 === 0) {
        combo = 0;
      } else {
        if (i % 17 === 0) g++;
        else p++;
        peak = Math.max(peak, ++combo);
      }
      if (i % 3 && i !== notes) continue;
      const decoded = decoder.observe(score(p, g, peak, notes), null, notes);
      assert.deepEqual([decoded.perfect, decoded.good, decoded.peak], [p, g, peak]);
    }
  }
});

test('late chart identification replays observations and skips an isolated OCR error', () => {
  const decoder = new ScoreDecoder();
  for (let c = 3; c < 50; c++) decoder.observe(score(c - 1, 1, c, 1142), null, 0);
  assert.equal(decoder.observe(43941, null, 1142), null);
  const decoded = decoder.observe(score(50, 1, 51, 1142), null, 1142);
  assert.equal(decoded.perfect, 50);
  assert.equal(decoded.good, 1);
});

test('a lone mid-song score or an ambiguous gap cannot determine P/G', () => {
  const decoder = new ScoreDecoder();
  assert.equal(decoder.observe(448634, 54, 1142), null);
  decoder.observe(score(461, 4, 465, 1142), 465, 1142);
  assert.equal(decoder.observe(score(471, 4, 465, 1142), null, 1142), null);
  assert.equal(decoder.observe(score(471, 4, 465, 1142), 10, 1142).perfect, 471);
  assert.equal(decoder.observe(score(520, 4, 465, 1142), 59, 1142), null);
});

test('ambiguous and long gaps keep P/G moving without committing to an exact path', () => {
  let last, now = 10000;
  const notes = 1186;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: notes, onStateUpdate: u => { last = u; } });
  const send = (p, combo, delay = 100) => {
    reader._processAnalysis(hud(score(p, 0, 104, notes), combo), now += delay);
  };
  send(104, 104);
  send(107, 3);
  assert.equal(last.judgesSource, 'score_delta');
  // The same increase can come from 13 Perfect or 20 Good.
  assert.equal(score(120, 0, 104, notes), score(107, 20, 104, notes));
  for (const [p, delay] of [[120, 1000], [121, 100], [163, 2000], [164, 100]]) {
    send(p, null, delay);
    assert.equal(reader.liveJudges, null);
    assert.equal(last.judgesSource, 'live_estimate');
    assert.deepEqual([last.perfect, last.good, last.playStatus], [p, 0, 'PLAYING']);
    const stats = computeRhythmStats({ ...last, liveMode: 'phigros' });
    assert.deepEqual(stats.judges, ['≈' + p, '≈0', '—', '—']);
  }
});

test('a short streak after a break cannot set a new peak across ten unseen hits', () => {
  const decoder = new ScoreDecoder();
  const notes = 1186;
  decoder.observe(score(104, 0, 104, notes), 104, notes);
  for (let p = 105; p <= 214; p++) decoder.observe(score(p, 0, 104, notes), null, notes);
  for (let c = 3; c <= 21; c++) decoder.observe(score(214 + c, 0, 104, notes), c, notes);
  const decoded = decoder.observe(score(245, 0, 104, notes), null, notes);
  assert.deepEqual([decoded.perfect, decoded.good, decoded.peak], [245, 0, 104]);
});

test('judgement lines cannot turn a broken streak into a record combo', () => {
  let last, now = 10000;
  const notes = 1186;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: notes, onStateUpdate: u => { last = u; } });
  const send = (p, combo) => reader._processAnalysis(hud(score(p, 0, 107, notes), combo), now += 100);
  send(107, 107);
  for (let p = 108; p <= 982; p++) send(p, null);
  for (let c = 3; c <= 40; c++) {
    const observed = { 22: 212, 23: 213, 32: 1321, 33: 1331 }[c] ?? c;
    send(982 + c, observed);
    assert.ok(last.combo <= 107);
  }
  assert.deepEqual([last.perfect, last.good, last.combo, reader.maxCombo], [1022, 0, 40, 107]);
});

test('consecutive corrupted score digits cannot advance P/G or contaminate the next combo', () => {
  let last, now = 10000;
  const notes = 1186;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: notes, onStateUpdate: u => { last = u; } });
  const send = (value, combo) => reader._processAnalysis(hud(value, combo), now += 100);
  for (let c = 3; c <= 19; c++) send(score(c - 1, 1, c, notes), c);
  for (let c = 1; c <= 25; c++) send(score(18 + c, 1, Math.max(19, c), notes), c);
  send(420308, 26);
  send(420308, 26);
  send(45232, 25);
  send(46075, 26);
  assert.deepEqual([last.score, last.combo, last.perfect, last.good], [35232, 25, 43, 1]);
  send(37761, 28);
  assert.deepEqual([last.score, last.combo, last.perfect, last.good], [37761, 28, 46, 1]);
});

test('the displayed score can round up slightly early at high scores', () => {
  const decoder = new ScoreDecoder();
  const notes = 1186;
  decoder.observe(score(107, 0, 107, notes), 107, notes);
  for (let p = 108; p <= 892; p++) decoder.observe(score(p, 0, 107, notes), null, notes);
  for (let g = 1; g <= 171; g++) decoder.observe(score(892, g, 107, notes), null, notes);
  const decoded = decoder.observe(771025, 18, notes);
  assert.deepEqual([decoded.perfect, decoded.good, decoded.peak], [893, 171, 107]);
});

test('a stale combo digit on a new score does not cap the next valid streak', () => {
  let last, now = 10000;
  const notes = 1186;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: notes, onStateUpdate: u => { last = u; } });
  const send = (p, c) => reader._processAnalysis(hud(score(p, 0, 104, notes), c), now += 100);
  send(104, 104);
  for (let c = 3; c <= 13; c++) send(104 + c, c);
  send(119, 13);
  send(119, 13);
  send(121, 17);
  assert.deepEqual([last.combo, last.perfect, last.good], [17, 121, 0]);
});

test('a clipped forward combo cannot turn later peak bonuses into Good', () => {
  let last, now = 10000;
  const notes = 1186;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: notes, onStateUpdate: u => { last = u; } });
  const send = (hits, combo) => reader._processAnalysis(hud(score(hits, 0, Math.max(104, hits - 104), notes), combo), now += 100);
  send(104, 104);
  for (let c = 3; c <= 19; c++) send(104 + c, c);
  send(131, 22); // Eight Perfects since combo 19, but the last digit of 27 is damaged.
  assert.equal(last.combo, 19);
  for (let c = 27; c <= 115; c++) {
    send(104 + c, c);
    assert.deepEqual([last.combo, last.perfect, last.good], [c, 104 + c, 0]);
  }
});

test('a valid score step inconsistent with the synchronized combo is rejected', () => {
  const decoder = new ScoreDecoder();
  const notes = 1358;
  decoder.observe(score(369, 0, 369, notes), 369, notes);
  for (let c = 1; c <= 652; c++) {
    const g = Math.min(c, 12);
    decoder.observe(score(369 + c - g, g, Math.max(369, c), notes), c, notes);
  }
  // One corrupted digit can also fit seven new Goods and a shorter streak.
  assert.equal(decoder.canAdvance(727773, 660), false);
  assert.equal(decoder.canAdvance(727776, 660), true);
  assert.equal(decoder.observe(727776, 660, notes).good, 12);
});

test('an obscured score digit cannot turn a visible record combo into ten Goods', () => {
  let last;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1530, onStateUpdate: u => { last = u; } });
  reader._processAnalysis(hud(754490, 1155), 10000);
  reader._processAnalysis(hud(759490, null), 10083);
  assert.deepEqual([last.score, last.good, last.combo], [754490, 2, 1155]);
  reader._processAnalysis(hud(755797, 1157), 10150);
  assert.deepEqual([last.perfect, last.good], [1155, 2]);
});

test('cropped and extra leading digits cannot reset or inflate a post-break combo', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1500, onStateUpdate: u => { last = u; } });
  const send = (p, combo) => reader._processAnalysis(hud(score(p, 0, 400, 1500), combo), now += 70);
  send(400, 400);
  for (let c = 3; c <= 26; c++) send(400 + c, c);
  for (let c = 27; c <= 29; c++) send(400 + c, c + 100);
  assert.equal(last.combo, 26);
  for (let c = 30; c <= 190; c++) send(400 + c, c);
  for (let c = 191; c < 220; c++) send(400 + c, null);
  for (let c = 220; c <= 225; c++) send(400 + c, c - 200);
  assert.equal(last.combo, 190);
  send(626, 226);
  assert.deepEqual([last.combo, last.perfect, last.good], [226, 626, 0]);
});

test('long gaps with a provably continuing combo recover exact counts after a break', () => {
  const decoder = new ScoreDecoder();
  decoder.observe(104000, 104, 1000);
  for (let c = 1; c <= 40; c++) decoder.observe(score(104 + c, 0, 104, 1000), c, 1000);
  const resumed = decoder.observe(score(169, 1, 104, 1000), 66, 1000);
  assert.deepEqual(resumed, { perfect: 169, good: 1, peak: 104, tail: 66 });
});

test('AP and FC survive repeated score spikes, ambiguous gaps and a pending result', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1454, onStateUpdate: u => { last = u; } });
  const send = (value, combo, delay = 33) => reader._processAnalysis(hud(value, combo), now += delay);
  send(0, null);
  send(40688, null);
  send(40688, null);
  assert.equal(last.score, 0);
  send(1376, null);
  send(123109, 179, 10000);
  send(129109, 179);
  send(129109, 179);
  assert.deepEqual([last.score, last.good, last.playStatus], [123109, 0, 'AP']);
  send(score(180, 1, 181, 1454), 181);
  assert.equal(last.playStatus, 'FC');
  send(score(181, 1, 181, 1454), 182); // A missing peak bonus contradicts the visible streak.
  assert.equal(last.playStatus, 'FC');
  send(score(207, 1, 208, 1454), null, 950);
  assert.deepEqual([last.judgesSource, last.playStatus], ['live_estimate', 'FC']);
  send(score(209, 1, 210, 1454), 210);
  assert.deepEqual([last.perfect, last.good, last.playStatus], [209, 1, 'FC']);
  reader._processAnalysis({ resultTopText: '1000000', resultPgmText: '100.00% Accuracy' }, now += 500);
  assert.deepEqual([last.phase, last.playStatus], ['result', 'FC']);
});

test('an obscured record is recoverable only when the last hit must have set it', () => {
  const notes = 1186;
  for (const extraHits of [0, 1]) {
    let last, now = 10000;
    const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: notes, onStateUpdate: u => { last = u; } });
    const send = (value, combo) => reader._processAnalysis(hud(value, combo), now += 100);
    send(score(104, 0, 104, notes), 104);
    for (let c = 3; c <= 101; c++) send(score(104 + c, 0, 104, notes), c);
    send(score(211 + extraHits, 0, 107, notes), null);
    assert.equal(reader.maxCombo, 107);
    assert.equal(last.combo, extraHits ? 101 : 107);
  }
});

test('a Good before identifying the song still permits unique note calibration', () => {
  for (const notes of [1000, 1142, 4000]) {
    let last;
    const reader = new PhigrosReader({ runtimeDir: '.', onStateUpdate: update => { last = update; } });
    for (let c = 3; c <= 32; c++) reader._processAnalysis(hud(score(c - 1, 1, c, notes), c), 10000 + c * 80);
    assert.deepEqual([last.totalNotes, last.perfect, last.good], [notes, 31, 1]);
  }
});

test('early breaks without a readable streak still allow score-based note calibration', () => {
  let last;
  const reader = new PhigrosReader({ runtimeDir: '.', onStateUpdate: u => { last = u; } });
  for (let hits = 1; hits <= 38; hits++) {
    const g = Math.floor(hits / 6);
    const value = score(hits - g, g, Math.min(hits, 2), 1186);
    reader._processAnalysis(hud(value, null), 10000 + hits * 100);
  }
  assert.deepEqual([last.totalNotes, last.perfect, last.good, last.playStatus], [1186, 32, 6, 'PLAYING']);
});

test('live effects count simultaneous losses once, survive missing scores and yield to settlement', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = extra => reader._processAnalysis({ ...hud(20000, null), comboInk: 0, badMarks: [], fadeMarks: [], ...extra }, now += 100);
  const stats = () => computeRhythmStats({ ...last, liveMode: 'phigros' });
  send(hud(20000, 20));
  assert.deepEqual(stats().judges, ['20', '0', '≈0', '≈0']);
  assert.equal(stats().accText, '100.00%');
  send({ badMarks: [[120, 260], [440, 260]] });
  send({ badMarks: [[121, 261], [443, 259]] });
  send({});
  send({});
  assert.deepEqual([last.bad, last.miss, last.playStatus], [2, 0, 'PLAYING']);
  assert.equal(stats().accText, '90.91%');
  send({ scoreText: '', fadeMarks: [[210, 320], [360, 320]] });
  send({ scoreText: '', fadeMarks: [[210, 343], [360, 343]] });
  assert.deepEqual(stats().judges, ['20', '0', '≈2', '≈2']);
  assert.equal(stats().accText, '83.33%');
  assert.equal(reader.getStatus().lastRaw.judges, '20/0/≈2/≈2');
  reader._processAnalysis(resultFrame, now += 400);
  assert.deepEqual(stats().judges, ['20', '0', '≈2', '≈2']);
  reader._processAnalysis(resultFrame, now += 400);
  assert.deepEqual(stats().judges, ['995', '4', '1', '0']);
  assert.equal(stats().accText, '99.76%');
});

test('a stable starting line shows AP before the first Hold scores, then decoded Good takes priority', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1084, onStateUpdate: u => { last = u; } });
  const send = (value, lineColor, delay) => reader._processAnalysis({
    ...hud(value, null), comboInk: 0, badMarks: [], lineColor
  }, now += delay);
  send(0, 'gold', 17);
  send(0, 'none', 33);
  assert.equal(last.playStatus, 'PLAYING');
  send(0, 'gold', 50);
  assert.deepEqual([last.playStatus, last.hasJudges], ['AP', false]);
  send(score(1, 0, 1, 1084), 'none', 1000);
  assert.deepEqual([last.playStatus, last.perfect, last.good], ['AP', 1, 0]);
  send(score(1, 1, 2, 1084), 'gold', 80);
  assert.equal(last.playStatus, 'FC');
  send(score(1, 1, 2, 1084), 'gold', 80);
  assert.deepEqual([last.playStatus, last.perfect, last.good], ['FC', 1, 1]);
});

test('two strong line observations establish AP with an obscured opening HUD', () => {
  let last;
  const reader = new PhigrosReader({ runtimeDir: '.', onStateUpdate: u => { last = u; } });
  const gold = { lineColor: 'gold', goldPx: 132, whitePx: 10 };
  reader._processAnalysis({ ...hud(0, null), ...gold }, 10000);
  reader._processAnalysis({ ...gold }, 10016);
  assert.equal(last.playStatus, 'PLAYING');
  reader._processAnalysis({ ...gold }, 10033);
  assert.equal(last.playStatus, 'AP');
  reader._processAnalysis({ lineColor: 'cyan', cyanPx: 120, whitePx: 5 }, 10070);
  assert.equal(last.playStatus, 'AP');
});

test('an early retry survives two zero frames followed by the first score', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = points => reader._processAnalysis({ ...hud(points, null), comboInk: 0, badMarks: [] }, now += 50);
  send(15000);
  const first = reader.runStartedAt;
  send(0);
  send(0);
  assert.equal(reader.runStartedAt, first);
  send(1000);
  send(2000);
  send(3000);
  assert.notEqual(reader.runStartedAt, first);
  assert.deepEqual([last.score, last.perfect, last.good], [3000, 3, 0]);
});

test('an opening score read as seven letters needs matching zero glyphs', () => {
  let last;
  const reader = new PhigrosReader({ runtimeDir: '.', onStateUpdate: u => { last = u; } });
  const frame = {
    scoreText: 'ooooooo', templateScoreGroups: 7, templateScoreText: '0000000',
    templateScoreConfidence: 0.79, lineColor: 'gold', comboInk: 0
  };
  for (const time of [10000, 10050]) {
    reader._processAnalysis({ ...frame, templateScoreText: '6666666' }, time);
  }
  assert.equal(reader.phase, 'idle');
  for (const time of [10100, 10150, 10250]) reader._processAnalysis(frame, time);
  assert.deepEqual([last.score, last.playStatus], [0, 'AP']);
});

test('restarting at zero clears previous losses and restores AP on the opening line', () => {
  let last, now = 10000, songs = 0;
  const reader = new PhigrosReader({ runtimeDir: '.', onStateUpdate: u => {
    last = u;
    if (u.incSong) songs++;
  } });
  const send = (frame, delay = 34) => reader._processAnalysis(frame, now += delay);
  const zero = { ...hud(0, null), comboInk: 0, badMarks: [], progressRatio: 0.044 };
  const opening = { ...zero, hasProgressBar: false, progressRatio: -1, lineColor: 'gold', goldPx: 40, whitePx: 0 };
  send(zero);
  reader.lockedTitle = 'Cthugha';
  reader.lockedTotalNotes = 1333;
  for (const loss of [{ fadeMarks: [[120, 240]] }, { badMarks: [[210, 310]] }]) {
    send({ ...zero, ...loss }, 3000);
    assert.equal(last.playStatus, 'PLAYING');
    assert.equal(last.bad + last.miss, 1);
    const first = reader.runStartedAt;
    for (let i = 0; i < 12; i++) send({ scoreText: '', templateScoreGroups: 1, comboInk: 0 });
    send({ scoreText: 'UUUUUUU', templateScoreGroups: 7 });
    send(opening);
    send({ ...opening, lineColor: 'none', scoreText: 'ooooooo', templateScoreGroups: 7 });
    assert.equal(reader.runStartedAt, first);
    send(opening);
    assert.notEqual(reader.runStartedAt, first);
    assert.deepEqual([last.playStatus, last.hasJudges, last.bad, last.miss], ['AP', false, null, null]);
    assert.deepEqual([last.title, last.totalNotes, last.progressRatio], ['Cthugha', 1333, 0.01]);
    send(opening);
  }
  send(opening, 3000);
  assert.equal(songs, 3);
});

test('zero-score pauses, unreadable digits and brief gold flashes preserve a real Miss', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', onStateUpdate: u => { last = u; } });
  const send = (frame, delay = 50) => reader._processAnalysis(frame, now += delay);
  const zero = { ...hud(0, null), comboInk: 0, badMarks: [], progressRatio: 0.05 };
  const gold = { ...zero, hasProgressBar: false, lineColor: 'gold', goldPx: 60, whitePx: 0 };
  const pause = () => {
    for (let i = 0; i < 10; i++) send({ scoreText: '', comboInk: 0 });
  };
  send(zero);
  send({ ...zero, fadeMarks: [[125, 238]] });
  const first = reader.runStartedAt;
  for (let i = 0; i < 20; i++) send({ scoreText: 'ooooooo', templateScoreGroups: 7 });
  send(gold);
  send(gold, 100);
  send({ scoreText: '' }, 900);
  send(gold, 500);
  send(gold, 100);
  pause();
  send({ ...gold, hasProgressBar: true });
  send(gold);
  send(gold, 100);
  pause();
  send(gold);
  send({ ...zero, hasProgressBar: false, lineColor: 'white' });
  send(gold);
  send(gold, 100);
  pause();
  send(gold);
  send(gold, 1200);
  send(gold, 100);
  assert.deepEqual([reader.runStartedAt, last.miss, last.playStatus], [first, 1, 'PLAYING']);
});

test('a capture gap before progress stabilizes resumes the same score but clears a new run', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = (points, combo, ratio, extra) => reader._processAnalysis({
    ...hud(points, combo), comboInk: combo ? 200 : 0, progressRatio: ratio, badMarks: [], ...extra
  }, now += 50);
  send(20000, 20, 0.30);
  send(20000, null, 0.30, { badMarks: [[220, 315]] });
  const first = reader.runStartedAt;
  reader._processAnalysis({}, now += 5100);
  send(20000, null, 0.34);
  assert.deepEqual([reader.runStartedAt, last.bad], [first, 1]);
  reader._processAnalysis({}, now += 5100);
  send(5000, 5, 0.05);
  assert.notEqual(reader.runStartedAt, first);
  assert.deepEqual([last.score, last.bad, last.miss], [5000, 0, 0]);
});

test('idle scores, obscured digits and capture gaps preserve a run until an actual restart', () => {
  let last, now = 10000, songs = 0;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1084, onStateUpdate: u => {
    last = u;
    if (u.incSong) songs++;
  } });
  const send = (value, delay = 33, extra = {}) => reader._processAnalysis({
    ...hud(value, null), badMarks: [], comboInk: 0, progressRatio: 0.4, ...extra
  }, now += delay);
  send(0);
  const started = reader.runStartedAt;
  send(0, 3000, { fadeMarks: [[125, 238]] });
  for (const value of [9, 300, 3030, 30000, 30000]) send(value, 483);
  assert.deepEqual([last.score, last.miss], [0, 1]);
  send(0);
  send(632);
  send(632, 3000);
  send(10632, 84);
  send(632);
  for (let i = 0; i < 5; i++) send(0);
  send(0, 5000, { scoreText: '' });
  assert.equal(reader.phase, 'playing');
  send(0, 100, { scoreText: '', hasProgressBar: false });
  assert.equal(reader.phase, 'idle');
  send(632, 46000);
  assert.deepEqual([reader.runStartedAt, songs, last.score, last.good, last.miss], [started, 1, 632, 1, 1]);
  for (let i = 0; i < 3; i++) send(0, 33, { hasProgressBar: false });
  assert.notEqual(reader.runStartedAt, started);
  assert.deepEqual([last.score, last.hasJudges], [0, false]);
  send(632);
  assert.equal(songs, 2);
});

test('rotated notes retain separate identities across a crossing and a hidden frame', () => {
  const notes = new NoteTracker();
  for (let i = 0; i <= 6; i++) {
    const marks = [
      [FLICK, 280 + 15 * i, 180, 90, 22, 245], [FLICK, 280 + 15 * i, 220, 90, 22, 245],
      [DRAG, 460 - 10 * i, 60 + 10 * i, 45, 64, 130],
      [HOLD, 580, 60 + 15 * i, 0, 65, 253]
    ];
    if (i !== 3) marks.push([TAP, 110, 80 + 20 * i, 0, 64, 243], [TAP, 110, 200 - 20 * i, 0, 64, 243]);
    notes.observe(marks, i * 25);
  }
  assert.equal(notes.tracks.length, 5);
  assert.deepEqual(notes.tracks.filter(t => t.kind === TAP).map(t => [t.id, t.y]), [[4, 200], [5, 80]]);
  assert.deepEqual(notes.tracks.map(t => t.kind), [FLICK, DRAG, HOLD, TAP, TAP]);
  assert.ok(notes.tracks.every(t => t.moves >= 5));
  notes.observe([], 1000);
  assert.equal(notes.tracks.length, 0);
});

test('an unscored approach counts once, while hits, weak cores and a lost capture do not infer Miss', () => {
  for (const mode of ['idle', 'hit', 'weak', 'gap', 'effect', 'active']) {
    const tracker = new BreakTracker();
    const frame = (time, marks, extra) => tracker.observe({
      comboInk: 0, hasProgressBar: true, fieldHeight: 400, noteMarks: marks, badMarks: [], ...extra
    }, time, { combo: null, streak: 0, scoreVisible: true, hits: Number(mode === 'hit' && time >= 300), scoreIdle: mode !== 'active' });
    frame(0, [], { fadeMarks: [[450, 300]] });
    for (let i = 0; i < 9; i++) {
      frame(50 + i * 30, [[TAP, 200, 80 + 27 * i, 0, 62, mode === 'weak' ? 220 : 249]]);
    }
    if (mode !== 'gap') frame(320, [], mode === 'effect' ? { fadeMarks: [[201, 323]] } : {});
    for (let time = 410; time <= 810; time += 100) frame(mode === 'gap' ? time + 200 : time, []);
    assert.equal(tracker.miss, mode === 'idle' || mode === 'effect' ? 2 : 1, mode);
    assert.equal(tracker.inferred, Number(mode === 'idle'), mode);
  }
});

test('a late Bad confirmation replaces the same inferred loss', () => {
  const tracker = new BreakTracker();
  const frame = (time, marks, comboInk, badMarks = []) => tracker.observe({
    comboInk, fieldHeight: 400, noteMarks: marks, badMarks, fadeMarks: time === 0 ? [[450, 280]] : []
  }, time, { combo: null, streak: 0, scoreVisible: true, hits: 3, scoreIdle: true });
  frame(0, [], 0);
  for (let i = 0; i <= 8; i++) frame(30 + i * 30, [[TAP, 210, 90 + 26 * i, 0, 65, 247]], 0);
  frame(360, [], 200);
  frame(390, [], 200, [[211, 318]]);
  frame(440, [], 200);
  assert.deepEqual([tracker.bad, tracker.miss, tracker.inferred], [0, 2, 1]);
  frame(470, [], 0);
  assert.deepEqual([tracker.bad, tracker.miss, tracker.inferred], [1, 1, 0]);
});

test('two different Hold heads may lose their rails at different times in one break', () => {
  const tracker = new BreakTracker();
  const frame = (time, combo, noteMarks, holdMarks) => tracker.observe({
    comboInk: combo ? 150 : 0, fieldHeight: 400, noteMarks, holdMarks, badMarks: []
  }, time, { combo, streak: 20, scoreVisible: true, hits: 20, scoreIdle: time >= 2000 });
  for (let i = 0; i <= 8; i++) {
    frame(30 * i, 20, [110, 530].map(x => [HOLD, x, 80 + i * 26, 0, 64, 251]), []);
  }
  for (const time of [270, 300]) frame(time, null, [], [[111, 199, 1]]);
  assert.equal(tracker.miss, 1);
  for (const time of [450, 480]) frame(time, null, [], [[528, 140, 1]]);
  assert.equal(tracker.miss, 2);
  for (let time = 510; time < 1810; time += 100) frame(time, null, [], [[530, 210, 1]]);
  for (const time of [1810, 1840, 2010, 2040]) frame(time, null, [], [[110, 252, 1], [529, 245, 1]]);
  assert.equal(tracker.miss, 2);
});

test('missed Holds follow their rails through occlusion and count simultaneous lanes separately', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1084, onStateUpdate: u => { last = u; } });
  const send = (holdMarks, delay = 33, extra = {}) => reader._processAnalysis({
    ...hud(0, null), comboInk: 0, badMarks: [], lineColor: 'gold', holdMarks, ...extra
  }, now += delay);
  send([]);
  send([[110, 80, 2], [380, 80, 2]], 83);
  assert.deepEqual([last.playStatus, last.miss], ['AP', null]);
  send([[290, 82, 2]]);
  assert.deepEqual([last.perfect, last.good, last.bad, last.miss, last.playStatus], [0, 0, 0, 1, 'PLAYING']);
  send([], 300);
  send([[450, 82, 2]]);
  send([[490, 83, 2]]);
  assert.equal(last.miss, 1);
  send([[120, 208, 1], [495, 298, 1]], 33, { scoreText: '' });
  send([[118, 248, 1], [497, 330, 1]], 33, { scoreText: '' });
  send([], 33, { scoreText: '' });
  assert.deepEqual([last.miss, reader.getStatus().lastRaw.playStatus], [3, 'PLAYING']);
});

test('a missed Hold consumes the combo break once while dim fragments during a streak are ignored', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = (combo, holdMarks, delay = 33) => reader._processAnalysis({
    ...hud(20000, combo), comboInk: combo ? 200 : 0, badMarks: [], holdMarks
  }, now += delay);
  send(20, [[345, 120, 1]]);
  send(20, [[342, 160, 1]]);
  assert.deepEqual([last.playStatus, last.miss], ['AP', 0]);
  send(null, [[220, 190, 1]], 200);
  send(null, [[218, 170, 1]]);
  send(null, [[219, 160, 1]]);
  assert.deepEqual([last.playStatus, last.miss], ['PLAYING', 1]);
  send(null, [], 300);
  assert.equal(last.miss, 1);
});

test('a fading Drag moves across its short axis, unlike fragments moving along a gold line', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1084, onStateUpdate: u => { last = u; } });
  const send = dragMarks => reader._processAnalysis({
    ...hud(0, null), comboInk: 0, badMarks: [], dragMarks
  }, now += 33);
  send([[210, 331, 68, 1]]);
  send([[220, 335, 52, 1]]);
  assert.equal(last.miss, null);
  send([]);
  send([[210, 331, 68, 1], [180, 125, 71, 2]]);
  send([[210, 338, 52, 1], [170, 125, 59, 2]]);
  send([[210, 345, 43, 1], [160, 125, 50, 2]]);
  assert.equal(last.miss, 2);
});

test('moving gold lines cannot break AP before a corresponding Drag approaches', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1333, onStateUpdate: u => { last = u; } });
  const send = (dragMarks, noteMarks = [], lineColor = 'none') => reader._processAnalysis({
    ...hud(0, null), comboInk: 0, badMarks: [], fieldHeight: 400, dragMarks, noteMarks, lineColor
  }, now += 33);
  send([], [], 'gold');
  send([], [], 'gold');
  send([[258, 353, 67, 2]], [], 'gold');
  assert.equal(last.playStatus, 'AP');
  send([[264, 357, 60, 2]]);
  assert.deepEqual([last.playStatus, last.miss], ['AP', null]);

  // A real sideways Drag in another lane must still register the first loss.
  for (const x of [475, 455, 435, 415, 395]) send([], [[DRAG, x, 125, 90, 62, 130]]);
  send([[375, 125, 71, 2], [585, 198, 65, 2]]);
  send([[360, 125, 52, 2], [614, 196, 44, 2]]);
  send([]);
  assert.deepEqual([last.playStatus, last.miss], ['PLAYING', 1]);
});

test('a brief split in one fading red bar counts once while separate red bars still count', () => {
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate() {} });
  const send = (time, badMarks) => reader._processAnalysis({ ...hud(20000, null), comboInk: 0, badMarks }, time);
  send(10000, [[220, 212]]);
  send(10017, [[202, 212], [237, 212]]);
  send(10033, [[221, 212], [400, 212]]);
  assert.equal(reader.breakTracker.bad, 2);
});

test('a moving Bad bar stays one track when sampled on alternating frames', () => {
  const tracker = new BreakTracker();
  const bars = [[205, 205], [190, 211], [211, 217], null, [190, 214], [197, 217], [205, 201], [202, 197]];
  for (const [i, mark] of bars.entries()) {
    tracker.observe({ comboInk: 200, badMarks: mark ? [mark] : [] }, i * 33,
      { combo: null, dropped: i === bars.length - 1, scoreVisible: true, streak: 3, hits: 24 });
  }
  assert.equal(tracker.bad, 1);
});

test('impossible early digits and red Hold artwork do not end AP', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = (value, combo, marks = []) => reader._processAnalysis({
    ...hud(value, combo), comboInk: combo ? 200 : 0, badMarks: marks
  }, now += 50);
  send(0, null);
  send(2000, 7);
  for (let i = 0; i < 8; i++) send(2000, null);
  send(3000, 3);
  for (let i = 0; i < 20; i++) send(3000, 3, [[120, 250]]);
  for (let i = 0; i < 15; i++) send(4000, 4);
  send(4000, null);
  send(4000, null);
  send(5000, 5);
  for (let i = 0; i < 5; i++) send(5000, 5);
  assert.deepEqual([last.bad, last.miss, last.playStatus], [0, 0, 'AP']);
  send(5000, null, [[315, 205]]);
  send(5000, null, [[316, 225]]);
  assert.deepEqual([last.bad, last.miss, last.playStatus], [1, 0, 'PLAYING']);
});

test('a flash during combo reset confirmation does not count as a second Miss', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = (points, combo, delay, fadeMarks = []) => reader._processAnalysis({
    ...hud(points, combo), badMarks: [], fadeMarks
  }, now += delay);
  send(20000, 20, 100);
  send(20000, 20, 100, [[145, 345]]);
  // The empty combo frame was lost. A successful hit flashes after play resumes.
  send(22700, 3, 100);
  send(22700, 3, 50);
  send(22700, 3, 100, [[472, 335]]);
  send(25400, 6, 50);
  assert.deepEqual([last.combo, last.bad, last.miss], [6, 0, 1]);
});

test('a short streak catching up during an obscured break confirms the missed note', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = (p, combo, delay, extra = {}) => reader._processAnalysis({
    ...hud(score(p, 0, 20, 1000), combo), badMarks: [], ...extra
  }, now += delay);
  send(20, 20, 100);
  send(20, null, 50, { comboInk: 0, badMarks: [[200, 205]] });
  for (let c = 3; c <= 5; c++) send(20 + c, c, 80);
  send(31, null, 1000, { fadeMarks: [[170, 360]] });
  send(33, 3, 100);
  send(35, 5, 100);
  send(36, 6, 100);
  assert.deepEqual([last.combo, last.perfect, last.good, last.bad, last.miss], [6, 36, 0, 1, 1]);
});

test('stale flashes and a late combo reset cannot count the same Bad as another Miss', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = (value, combo, delay, extra = {}) => reader._processAnalysis({
    ...hud(value, combo), badMarks: [], ...extra
  }, now += delay);
  send(45000, 45, 50, { fadeMarks: [[437, 341]] });
  send(46000, 46, 90, { fadeMarks: [[216, 338]] });
  send(48000, 48, 120);
  send(48000, null, 100, { comboInk: 0, badMarks: [[107, 196]] });
  send(50700, 3, 120);
  send(52500, 5, 250, { fadeMarks: [[441, 325]] });
  send(56100, 9, 400);
  send(57000, 10, 300);
  assert.deepEqual([last.combo, reader.breakTracker.bad, reader.breakTracker.miss], [10, 1, 0]);
});

test('a single blank followed by a confirmed reset counts once and retry clears all effects', () => {
  let last, now = 10000;
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; } });
  const send = (points, combo, extra = {}) => reader._processAnalysis({
    ...hud(points, combo), badMarks: [], fadeMarks: [], ...extra
  }, now += 100);
  send(20000, 20);
  send(20000, null, { comboInk: 0 });
  for (let c = 3; c <= 9; c++) send(score(20 + c, 0, 20, 1000), c);
  assert.deepEqual([last.perfect, last.bad, last.miss], [29, 0, 1]);
  send(0, null);
  send(0, null, { badMarks: [[120, 260]] });
  assert.equal(last.hasJudges, false);
  send(3000, 3);
  assert.deepEqual([last.perfect, last.good, last.bad, last.miss], [3, 0, 0, 0]);
});

test('missed combo reset frames keep B/M unknown, retry clears the previous run', () => {
  for (const firstCombo of [3, 4, 5, 6, 12]) {
    let last, now = 10000;
    const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1142, onStateUpdate: u => { last = u; } });
    const send = (s, c) => {
      for (let i = 0; i < 3; i++) reader._processAnalysis(hud(s, c), now += 50);
    };
    for (let c = 3; c <= 465; c++) {
      const g = Math.floor(c / 100);
      send(score(c - g, g, c, 1142), c);
    }
    for (let c = firstCombo; c <= 54; c++) send(score(461 + c, 4, 465, 1142), c);
    assert.deepEqual([last.score, last.combo, last.perfect, last.good, last.bad, last.miss],
      [448634, 54, 515, 4, null, null]);
    assert.equal(last.playStatus, 'PLAYING');
    send(0, null);
    assert.equal(last.hasJudges, false);
    send(score(3, 0, 3, 1142), 3);
    assert.deepEqual([last.perfect, last.good, last.bad, last.miss], [3, 0, null, null]);
  }
});

test('only a synchronized chart for this run can supplement visual losses', () => {
  let last, now = 10000, supply = () => null;
  const reader = new PhigrosReader({
    runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => { last = u; },
    getChartPosition: frame => supply(frame)
  });
  const send = (points = 20000, extra) => reader._processAnalysis({
    ...hud(points, points ? 20 : null), comboInk: points ? 200 : 0, badMarks: [], ...extra
  }, now += 100);
  send();
  reader.lockedTitle = 'Sample';
  for (const invalid of [{ synced: false }, { song: 'Other' }, { runStartedAt: 1 }, { now: 1 },
    { difficulty: 'EZ' }, { totalNotes: 999 }, { completedNotes: 1001 }, { completedNotes: 22.5 }]) {
    supply = frame => ({ ...frame, synced: true, completedNotes: 22, ...invalid });
    send();
    assert.equal(last.miss, 0);
  }
  supply = frame => ({ ...frame, synced: true, completedNotes: 22 });
  send();
  assert.deepEqual([last.perfect, last.bad, last.miss, last.playStatus], [20, 0, 0, 'AP']);
  assert.equal(reader.chartPosition, null);
  send();
  assert.deepEqual([last.perfect, last.bad, last.miss, last.playStatus], [20, 0, 2, 'PLAYING']);
  supply = () => { throw new Error('timeline unavailable'); };
  send(20000, { comboInk: 0, badMarks: [[110, 300]], fadeMarks: [[510, 260], [545, 260]] });
  assert.deepEqual([last.bad, last.miss], [1, 1]);
  send(0);
  send(0);
  assert.equal(last.hasJudges, false);
  assert.equal(reader.chartPosition, null);
});

test('column positions and labels distinguish Bad from Miss at the same score and ACC', () => {
  for (const [b, m] of [[1, 0], [0, 1]]) {
    const slots = columns(995, 4, b, m);
    const result = parseSettlementSplit('0 957 840', header, 0, '', 0, slots);
    assert.deepEqual([result.perfect, result.good, result.bad, result.miss], [995, 4, b, m]);
    const row = b ? '995 Perfect 4 Good 1 Bad Miss' : '995 Perfect 4 Good Bad 1 Miss';
    const labelled = parseSettlementSplit('0957840', header + row, 1000);
    assert.deepEqual([labelled.bad, labelled.miss], [b, m]);
    const reordered = parseSettlementSplit('0957840', header + '995 Perfect 4 Good ' + m + ' Miss ' + b + ' Bad', 1000);
    assert.deepEqual([reordered.bad, reordered.miss], [b, m]);
  }
});

test('missing columns, conflicting OCR and checksum failures stay pending', () => {
  const parse = (row, slots, packed = '', notes = 1000) =>
    parseSettlementSplit('0957840', header + row, notes, packed, 4, slots);
  assert.equal(parse('995 4 1').hasJudges, false);
  assert.equal(parse('', columns(995, 4, null, null)).hasJudges, false);
  assert.equal(parse('', columns(995, 4, 1, 0), '500995 5004 5000 5001').hasJudges, false);
  assert.equal(parse('', columns(995, 4, 1, 0), '', 1001).hasJudges, false);
  assert.equal(parse('994 5 1 0').hasJudges, false);
  assert.equal(parse('', columns(995, 4, null, 0)).bad, 1);
  assert.equal(parse('', [], '500995 5004 5001 5000').miss, 0);
});

test('a result needs two matching observations, locks once, and counts one song', () => {
  const updates = [];
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate: u => updates.push(u) });
  reader._processAnalysis(hud(10000, 10), 10000);
  const other = { ...resultFrame, resultColumns: columns(995, 4, 0, 1) };
  reader._processAnalysis(other, 11000);
  reader._processAnalysis(resultFrame, 11400);
  assert.equal(updates.at(-1).bad, null);
  reader._processAnalysis({}, 11500);
  reader._processAnalysis(resultFrame, 11800);
  reader._processAnalysis(other, 12200);
  reader._processAnalysis({}, 12300);
  reader._processAnalysis({ scoreText: '0000000' }, 12400);
  const last = updates.at(-1);
  assert.deepEqual([last.perfect, last.good, last.bad, last.miss], [995, 4, 1, 0]);
  assert.equal(reader.getStatus().lastRaw.judges, '995/4/1/0');
  assert.equal(updates.filter(u => u.incSong).length, 1);
  reader._processAnalysis(hud(0, null), 12500);
  assert.equal(reader.getStatus().settlementLocked, false);
  assert.equal(updates.at(-1).phase, 'playing');
  assert.equal(updates.at(-1).hasJudges, false);
  assert.equal(computeRhythmStats({ ...updates.at(-1), liveMode: 'phigros' }).accText, '—');
});

test('live accuracy uses only judged notes and yields to the result accuracy', () => {
  const live = { liveMode: 'phigros', phase: 'playing', hasJudges: true, judgesSource: 'score_delta',
    perfect: 3, good: 1, bad: 0, miss: 0, totalNotes: 1000, combo: 4 };
  const accuracy = overrides => computeRhythmStats({ ...live, ...overrides }).accText;
  assert.equal(accuracy({}), '91.25%');
  assert.equal(accuracy({ judgesSource: 'live_estimate' }), '≈91.25%');
  assert.equal(accuracy({ perfect: 0, good: 0 }), '—');
  assert.equal(accuracy({ perfect: 0, good: 0, miss: 1 }), '0.00%');
  assert.equal(accuracy({ perfect: null, good: null, miss: 1 }), '—');
  assert.equal(accuracy({ hasJudges: false }), '—');
  assert.equal(accuracy({ phase: 'result' }), '待确认');
  assert.equal(accuracy({ phase: 'result', liveAcc: 98.7 }), '98.70%');
  assert.equal(accuracy({ phase: 'result', liveAcc: 0 }), '0.00%');
});

test('display distinguishes unknown counts from confirmed zero and manual values', () => {
  const live = { liveMode: 'phigros', phase: 'playing', hasJudges: true, judgesSource: 'score_delta',
    perfect: 995, good: 4, bad: null, miss: null };
  assert.deepEqual(computeRhythmStats(live).judges, ['995', '4', '—', '—']);
  assert.equal(computeRhythmStats(live).accText, '≈99.86%');
  const result = { ...live, phase: 'result', judgesSource: 'settlement_columns', bad: 1, miss: 0 };
  assert.deepEqual(computeRhythmStats(result).judges, ['995', '4', '1', '0']);
  assert.equal(computeRhythmStats(result).accText, '99.76%');
  assert.deepEqual(computeRhythmStats({ liveMode: 'manual', perfect: 20 }).judges, ['20', '0', '0', '0']);
});

test('legacy window selection is independent of resolution and OBS keeps its own frame limit', () => {
  const cfg = normalizeCaptureConfig({ captureType: 'window', windowTitle: 'Mirror (1280×800)', targetFps: 30 });
  assert.deepEqual(cfg, { captureType: 'wgc', windowTitle: 'Mirror', targetFps: 60 });
  assert.equal(normalizeCaptureConfig({ ...cfg, targetFps: 30 }).targetFps, 30);
  assert.equal(normalizeCaptureConfig({ ...cfg, captureType: 'obs' }).targetFps, 30);
  assert.equal(parseSettlementSplit('1000000', '100.00%'), null);
});

function fakeWindow(reader) {
  const sent = [];
  reader.windowWorker = {
    start(settings, receive, fail) {
      Object.assign(this, { settings, receive, fail });
    },
    send(settings) { sent.push(settings); },
    stop() {},
    sent,
    frame(sequence, ocr = {}, dropped = 0) {
      this.receive({ sequence, ocr, dropped, ticks: sequence * 166667, ms: 8, capMs: 3, width: 1920, height: 1200 });
    }
  };
  return reader.windowWorker;
}

test('WGC merges a background result only once and waits for a second independent observation', async t => {
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate() {} });
  const worker = fakeWindow(reader);
  t.after(() => reader.stop());
  await reader.start({ windowTitle: 'Mirror', obsPassword: 'test' });
  assert.equal(worker.settings.targetFps, 60);
  assert.ok(!('obsPassword' in worker.settings));
  worker.receive({ ready: true, hwnd: 333, languages: ['en-US'] });
  worker.frame(1);
  worker.receive({ id: worker.sent.at(-1).id, details: resultFrame });
  worker.frame(2);
  worker.frame(3);
  assert.equal(reader.phase, 'result');
  assert.equal(reader.settlementLocked, false);
  worker.frame(26);
  worker.receive({ id: worker.sent.at(-1).id, details: resultFrame });
  worker.frame(27, {}, 2);
  assert.equal(reader.settlementLocked, true);
  assert.equal(reader.getStatus().config.windowHwnd, 333);
  assert.equal(reader.getStatus().droppedFrames, 2);
  reader.setTargetFps(10);
  assert.equal(worker.sent.at(-1).targetFps, 10);
});

test('WGC reconnect preserves the run and ignores a delayed OBS frame after switching back', async t => {
  const reader = new PhigrosReader({ runtimeDir: '.', fixedTotalNotes: 1000, onStateUpdate() {} });
  const worker = fakeWindow(reader);
  t.after(() => reader.stop());
  let finishOcr;
  reader.obs.connect = async () => {};
  reader.obs.getSourceScreenshot = async () => 'obs';
  reader.worker.call = () => new Promise(resolve => { finishOcr = resolve; });
  await reader.start({ windowTitle: 'Mirror', obsSourceName: 'Mirror source' });
  worker.frame(1, hud(10000, 10));
  const run = reader.runStartedAt;
  worker.fail(new Error('窗口关闭'));
  assert.equal(reader.getStatus().fallback, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(reader.retryTimer);
  clearTimeout(reader.retryTimer);
  reader._connectWindow();
  worker.frame(1, hud(11000, 11));
  finishOcr({ ok: true, ...resultFrame });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reader.phase, 'playing');
  assert.equal(reader.runStartedAt, run);
  assert.equal(reader.getStatus().capMethod, 'wgc');
  assert.equal(reader.getStatus().fallback, false);
  assert.equal(reader.getStatus().windowError, '');
  reader.stop();
  worker.frame(2, resultFrame);
  assert.equal(reader.getStatus().connected, false);
  assert.equal(reader.getStatus().actualFps, 0);
});
