'use strict';
const sources = new Set(['direct', 'estimated', 'calculated', 'confirmed', 'unknown']);
const count = n => Number.isSafeInteger(n) && n >= 0;
const range = (n, max) => n === null || (Number.isFinite(n) && n >= 0 && n <= max);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateSnapshot(s, manifest) {
  return object(s) && s.version === 1 && s.game === manifest.id && manifest.modes.includes(s.mode) &&
    count(s.seq) && count(s.timestamp) && (s.elapsedMs === null || count(s.elapsedMs)) &&
    (s.runId === null || (typeof s.runId === 'string' && s.runId.length > 0)) &&
    ['idle', 'waiting', 'playing', 'paused', 'result', 'stopped'].includes(s.phase) &&
    (s.status === null || manifest.statuses.includes(s.status)) && object(s.extra) &&
    object(s.song) && [s.song.title, s.song.difficulty].every(v => v === null || typeof v === 'string') &&
    range(s.song.level, Infinity) && [s.song.notes, s.score, s.combo, s.maxCombo].every(v => v === null || count(v)) &&
    range(s.progress, 1) && range(s.accuracy, 100) && Array.isArray(s.judgements) &&
    s.judgements.length === manifest.judgements.length && s.judgements.every((j, i) =>
      j?.id === manifest.judgements[i].id && sources.has(j.source) &&
      (j.source === 'unknown' ? j.value === null : count(j.value)));
}

function snapshot(manifest, seq, fields = {}) {
  const result = {
    version: 1, game: manifest.id, mode: manifest.modes[0], runId: null, elapsedMs: null,
    phase: 'stopped', status: null, song: { title: null, difficulty: null, level: null, notes: null },
    score: null, combo: null, maxCombo: null, accuracy: null, progress: null, extra: {},
    judgements: manifest.judgements.map(({ id }) => ({ id, value: null, source: 'unknown' })),
    ...fields, seq, timestamp: Date.now()
  };
  if (!validateSnapshot(result, manifest)) throw new Error('无效的 v1 快照');
  result.song = { bpm: null, durationSec: null, coverUrl: null, ...result.song };
  result.extra = { fallback: false, windowError: null, lastError: null, duplicateWindows: null, ...result.extra };
  return result;
}
module.exports = { snapshot, validateSnapshot };
