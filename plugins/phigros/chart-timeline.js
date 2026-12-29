'use strict';
const { countCompletedAt } = require('./chart-parser');

const toleranceMs = 450;
const maxGapMs = 1500;

class ChartTimelineSync {
  constructor() {
    this.resetRun();
  }

  resetRun({ preserveChart = false, runStartedAt } = {}) {
    if (!preserveChart) this.timeline = null;
    this.runStartedAt = runStartedAt;
    this.chartTimeMs = null;
    this.pausedAt = null;
    this.lastNow = null;
    this.lastHits = null;
    this.clearAlignment();
  }

  clearAlignment(offsetMs = null) {
    this.synced = false;
    this.offsetMs = offsetMs;
    this.lastEvidenceAt = null;
    this.barFrames = 0;
    this.barAdvanced = false;
    this.hitFrames = 0;
    this.lastBar = null;
    this.lastBarChange = null;
  }

  loadChart(timeline) {
    this.resetRun({ runStartedAt: timeline?.runStartedAt ?? this.runStartedAt });
    this.timeline = timeline;
  }

  onPause(now) {
    this.pausedAt ??= now;
    this.clearAlignment();
  }

  onSourceSwitch(now) {
    this.onPause(now);
  }

  onReconnect(now) {
    this.onPause(now);
  }

  // Prefer the exact P + G index. Following a break the next hit can be
  // later, so check the neighboring release times around the prediction.
  hitTime(hits, predicted, combo, losses) {
    const times = this.timeline.hitTimesMs;
    const first = times[Math.min(hits + losses, times.length) - 1];
    // A distant progress reading must not choose an unrelated hit as its own corroboration.
    if (predicted == null || combo === hits || first >= predicted - 180 || predicted - first > toleranceMs) return first;
    const next = countCompletedAt(times, predicted);
    const before = times[next - 1];
    return times[next] - predicted < predicted - before ? times[next] : before;
  }

  observe({ now, progressRatio, hasProgressBar, durationSec, hits, combo, losses = 0, scoreChanged, paused, runStartedAt }) {
    if (!this.timeline || !Number.isFinite(now)) return;
    if (paused) return this.onPause(now);
    if (runStartedAt != null) {
      this.runStartedAt ??= runStartedAt;
      if (this.runStartedAt !== runStartedAt) return this.clearAlignment();
    }
    if (this.lastNow === now) return;
    if (this.lastNow != null && (now < this.lastNow || now - this.lastNow > maxGapMs)) this.clearAlignment();
    this.pausedAt = null;
    this.lastNow = now;
    const duration = durationSec > 0 && Number.isFinite(durationSec) ? durationSec * 1000 : this.timeline.durationMs;
    const bar = hasProgressBar && Number.isFinite(progressRatio) && progressRatio >= 0 && progressRatio <= 1;
    const coarseMs = bar ? progressRatio * duration : null;
    const prediction = this.offsetMs == null ? null : now + this.offsetMs;
    const validHits = Number.isInteger(hits) && hits >= 0 && hits <= this.timeline.totalNotes;
    const advanced = validHits && hits > (this.lastHits ?? 0) && scoreChanged !== false &&
      (combo == null || combo <= hits);
    if (validHits) this.lastHits = hits;
    const hit = advanced ? this.hitTime(hits, prediction ?? coarseMs, combo, losses) : null;
    const stationary = bar && this.lastBar === progressRatio && !advanced;
    if (bar) {
      if (this.lastBar != null && progressRatio > this.lastBar) this.barAdvanced = true;
      if (!stationary) this.lastBarChange = now;
      this.lastBar = progressRatio;
      // A frozen HUD can keep returning valid, identical frames during pause.
      if (now - this.lastBarChange > toleranceMs) return this.onPause(now);
    } else {
      this.barFrames = 0;
      this.barAdvanced = false;
      this.lastBar = null;
    }
    // Keep the prior clock as a guard against a persistent HUD jump. A pause,
    // stream gap or source change explicitly discards it for a fresh alignment.
    if (hit != null && bar && Math.abs(hit - coarseMs) > toleranceMs) {
      return this.clearAlignment(this.offsetMs ?? hit - now);
    }
    const observed = hit ?? coarseMs;
    if (observed == null) {
      if (this.lastEvidenceAt == null || now - this.lastEvidenceAt > toleranceMs) return this.clearAlignment();
      this.chartTimeMs = Math.round(prediction);
      return;
    }
    if (prediction != null && Math.abs(observed - prediction) > toleranceMs) {
      // A new hit corroborated by the bar can dislodge an incorrect first frame.
      return this.clearAlignment(hit != null && bar ? hit - now : this.offsetMs);
    }
    this.lastEvidenceAt = now;
    if (bar) this.barFrames++;
    if (hit != null) this.hitFrames++;
    if (prediction == null) this.offsetMs = observed - now;
    else {
      // Weight scoring transitions above the pixel-quantized progress strip.
      const weight = hit != null ? 0.5 : this.hitFrames ? 0.02 : 0.12;
      const correction = (observed - prediction) * weight;
      this.offsetMs += this.synced ? Math.max(-20, Math.min(20, correction)) : correction;
    }
    if (!stationary) this.chartTimeMs = Math.round(now + this.offsetMs);
    // Repeated frames of a single incorrect bar position cannot establish a lock.
    if (this.hitFrames >= 2 || (this.barFrames >= 3 && this.barAdvanced)) this.synced = true;
  }

  getPosition({ song, difficulty, totalNotes, runStartedAt, now }) {
    const chart = this.timeline;
    if (!this.synced || !chart || now !== this.lastNow || !song || !difficulty || !Number.isFinite(runStartedAt) ||
        runStartedAt > now || totalNotes !== chart.totalNotes || difficulty !== chart.difficulty ||
        song !== (chart.song ?? chart.songId ?? chart.title)) return { synced: false };
    this.runStartedAt ??= runStartedAt;
    if (this.runStartedAt !== runStartedAt) return { synced: false };
    const chartTimeMs = this.chartTimeMs;
    const completedNotes = countCompletedAt(chart.closeTimesMs, chartTimeMs);
    return { song, difficulty, totalNotes, runStartedAt, now, synced: true, completedNotes, chartTimeMs };
  }
}

module.exports = { ChartTimelineSync };
