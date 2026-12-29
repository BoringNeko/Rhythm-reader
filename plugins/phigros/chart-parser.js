'use strict';

function parsePhigrosChart(rawJson, meta = {}) {
  let chart = rawJson;
  if (typeof chart === 'string' || Buffer.isBuffer(chart)) {
    try { chart = JSON.parse(chart.toString().replace(/^\uFEFF/, '')); }
    catch { throw new Error('谱面 JSON 损坏'); }
  }
  if (!Array.isArray(chart?.judgeLineList)) throw new Error('谱面缺少 judgeLineList');
  const offsetSec = Number(chart.offset ?? 0);
  if (!Number.isFinite(offsetSec)) throw new Error('谱面 offset 无效');
  const notes = [];
  let holdCount = 0;
  for (const line of chart.judgeLineList) {
    const bpm = Number(line?.bpm);
    if (!Number.isFinite(bpm) || bpm <= 0) throw new Error('判定线 bpm 必须大于 0');
    for (const side of [line.notesAbove, line.notesBelow]) {
      if (side == null) continue;
      if (!Array.isArray(side)) throw new Error('判定线音符列表无效');
      for (const note of side) {
        if (note?.isFake) continue;
        if (!Number.isFinite(note?.time) || !Number.isInteger(note.type)) throw new Error('音符时间或类型无效');
        const startMs = Math.round((offsetSec + note.time * 1.875 / bpm) * 1000);
        let endMs = startMs;
        if (note.type === 3) {
          const holdMs = Math.max(0, Number(note.holdTime) || 0) * 1.875 / bpm * 1000;
          endMs = Math.round(startMs + holdMs);
          holdCount++;
        }
        if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs + 180)) throw new Error('音符时间超出范围');
        notes.push({ startMs, endMs, type: note.type });
      }
    }
  }
  if (!notes.length) throw new Error('谱面没有有效判定线或音符');
  notes.sort((a, b) => a.endMs - b.endMs);
  return {
    ...meta, schemaVersion: 1, formatVersion: chart.formatVersion ?? null, offsetSec,
    totalNotes: notes.length, holdCount, durationMs: notes.at(-1).endMs,
    hitTimesMs: notes.map(n => n.endMs), closeTimesMs: notes.map(n => n.endMs + 180),
    startTimesMs: notes.map(n => n.startMs), types: notes.map(n => n.type)
  };
}

function countCompletedAt(closeTimesMs, chartTimeMs) {
  let low = 0, high = closeTimesMs.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (closeTimesMs[mid] <= chartTimeMs) low = mid + 1;
    else high = mid;
  }
  return low;
}

module.exports = { parsePhigrosChart, countCompletedAt };
