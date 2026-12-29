'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mapperFile = 'D:/Work/live/rhythm-reader/mapper.js';
const engineFile = 'D:/Work/live/public/shared/m3-engine.js';
const available = [mapperFile, engineFile].every(file => fs.existsSync(file));
const { ReaderMapper, initialRhythm } = available ? require(mapperFile) : {};
const { computeRhythmStats } = available ? require(engineFile) : {};
const ids = ['perfect', 'good', 'bad', 'miss'];
const check = (name, fn) => test('P2 直播准确率：' + name, { skip: available ? false : '本机直播伴侣目录不可用：' + path.dirname(mapperFile) }, fn);

function fixture() {
  const mapper = new ReaderMapper();
  const state = { rhythm: initialRhythm(), track: {} };
  let seq = 0;
  return { state, apply(values = [90, 5, 2, 3], sources = ['calculated', 'calculated', 'estimated', 'estimated'], extra = {}) {
    const snapshot = { game: 'phigros', runId: 'run-1', seq: ++seq, timestamp: 1800000000000 + seq * 1000,
      phase: 'playing', score: 900000, combo: 90, status: 'PLAYING', song: { notes: 100 },
      judgements: ids.map((id, i) => ({ id, value: values[i], source: sources[i] })),
      extra: { settlementLocked: false }, ...extra };
    mapper.apply(state, snapshot, { isReplay: false, pid: 1 });
    return computeRhythmStats(state.rhythm);
  } };
}

check('四项独立来源保留，P/G calculated 不掩盖 B/M estimated', () => {
  const f = fixture(), result = f.apply();
  const sources = { perfect: 'calculated', good: 'calculated', bad: 'estimated', miss: 'estimated' };
  assert.deepEqual(f.state.rhythm.judgeSources, sources);
  assert.deepEqual(result.judgeSources, sources);
  assert.deepEqual(result.judges, ['90', '5', '≈2', '≈3']);
  assert.equal(result.accText, '≈93.25%');
  assert.equal(result.accEstimated, true);
  assert.equal(result.accStale, false);
});

for (const index of [0, 1, 2, 3]) check(ids[index] + ' 单独估算时准确率带 ≈', () => {
  const sources = ids.map(() => 'direct');
  sources[index] = 'estimated';
  const result = fixture().apply([80, 10, 4, 6], sources);
  assert.equal(result.accText, '≈86.50%');
  assert.equal(result.accEstimated, true);
});

check('全部非估算时使用同帧四项公式且不带 ≈', () => {
  const result = fixture().apply([80, 10, 4, 6], ['calculated', 'calculated', 'direct', 'confirmed']);
  assert.equal(result.accText, '86.50%');
  assert.equal(result.accEstimated, false);
  assert.deepEqual(result.judges, ['80', '10', '4', '6']);
});

check('每一项缺失时保留同局准确率、估算标识和原更新时间', () => {
  for (let i = 0; i < 4; i++) {
    const f = fixture(), first = f.apply();
    const values = [90, 5, 2, 3]; values[i] = null;
    const stale = f.apply(values);
    assert.equal(stale.accStale, true);
    assert.equal(stale.accUpdatedAt, first.accUpdatedAt);
    assert.match(stale.accText, /^≈93.25% (.+)$/);
    assert.equal(stale.judges[i], '—');
    assert.equal(stale.judgeSources[ids[i]], 'unknown');
  }
});

check('无历史的缺项和全零分母均显示 —', () => {
  for (const values of [[null, null, null, null], [90, 5, null, 0], [0, 0, 0, 0]]) {
    const result = fixture().apply(values);
    assert.equal(result.accText, '—');
    assert.equal(result.accStale, false);
    assert.equal(result.accUpdatedAt, null);
  }
});

check('runId 变化清空上一局准确率暂存', () => {
  const f = fixture(); f.apply();
  const result = f.apply([null, null, null, null], undefined, { runId: 'run-2' });
  assert.equal(result.accText, '—');
  assert.equal(result.accStale, false);
  assert.equal(f.state.rhythm.accCache, null);
});

check('waiting 且无局次时清空准确率暂存，下一局缺项不继承', () => {
  const f = fixture(); f.apply();
  assert.equal(f.apply([null, null, null, null], undefined, { phase: 'waiting', runId: null }).accText, '—');
  assert.equal(f.state.rhythm.accCache, null);
  assert.equal(f.apply([null, null, null, null], undefined, { runId: 'run-2' }).accText, '—');
});

check('waiting 即使仍带原 runId 也清空重开暂存', () => {
  const f = fixture(); f.apply();
  const waiting = f.apply([null, null, null, null], undefined, { phase: 'waiting' });
  assert.equal(f.state.rhythm.accCache, null, 'waiting 不得沿用上一轮准确率');
  assert.equal(waiting.accText, '—');
  assert.equal(waiting.accStale, false);
});

check('已有准确率后出现全零分母显示 —，不显示旧准确率', () => {
  const f = fixture(); f.apply();
  const zero = f.apply([0, 0, 0, 0]);
  assert.equal(zero.accText, '—');
  assert.equal(zero.accStale, false);
});

check('结算未锁定保留实时估算，锁定后四项和准确率同步确认', () => {
  const f = fixture(); f.apply();
  const pending = f.apply([90, 5, 2, 3], undefined, { phase: 'result', accuracy: 99.99 });
  assert.equal(pending.accText, '≈93.25%');
  assert.deepEqual(pending.judges, ['90', '5', '≈2', '≈3']);
  const locked = f.apply([91, 5, 1, 3], ids.map(() => 'confirmed'), { phase: 'result', accuracy: 94.25,
    extra: { settlementLocked: true } });
  assert.deepEqual(locked.judges, ['91', '5', '1', '3']);
  assert.equal(locked.accText, '94.25%');
  assert.equal(locked.accEstimated, false);
  assert.equal(locked.accStale, false);
  assert.equal(f.state.rhythm.settlementLocked, true);
});

check('缺项暂存恢复后移除时间后缀，重复快照不改变最后更新时间', () => {
  const f = fixture(), first = f.apply();
  f.apply([null, 5, 2, 3]);
  const restored = f.apply();
  assert.equal(restored.accText, '≈93.25%');
  assert.equal(restored.accStale, false);
  assert.equal(restored.accUpdatedAt, first.accUpdatedAt);
  const changed = f.apply([91, 5, 2, 3]);
  assert.ok(changed.accUpdatedAt > first.accUpdatedAt);
});
