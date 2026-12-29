'use strict';
const { countCompletedAt, countOpenedAt } = require('./chart-parser');

const toleranceMs = 450;
const maxGapMs = 1500;
const pauseMs = 1000;
const outroMs = 2500;

class ChartTimelineSync {
  constructor() {
    this.resetRun();
  }

  resetRun({ preserveChart = false, runStartedAt } = {}) {
    if (!preserveChart) {
      this.timeline = null;
      this.notes = [];
      this.holds = [];
    }
    this.runStartedAt = runStartedAt;
    this.chartTimeMs = null;
    this.pausedAt = null;
    this.lastNow = null;
    this.lastTrustedHits = null;
    this.unresolvedSince = null;
    this.frameIntervalMs = 0;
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
    this.displaced = null;
    this.tail = false;
    this.residualMs = 0;
    this.frameHits = null;
    this.barMoving = false;
    this.stationary = false;
  }

  loadChart(timeline) {
    this.resetRun({ runStartedAt: timeline?.runStartedAt ?? this.runStartedAt });
    this.timeline = timeline;
    if (!timeline) return;
    this.notes = timeline.hitTimesMs.map((endMs, index) => {
      const startMs = timeline.startTimesMs?.[index] ?? endMs;
      return { index, id: timeline.noteIds?.[index] ?? null, startMs, endMs,
        openMs: startMs - 180, closeMs: timeline.closeTimesMs[index],
        type: timeline.types?.[index], positionX: timeline.positionXs?.[index] ?? null };
    });
    this.holds = this.notes.filter(n => n.type === 3);
    this.openTimesMs = timeline.openTimesMs ?? this.notes.map(n => n.openMs).sort((a, b) => a - b);
  }

  onPause(now) {
    this.pausedAt ??= now;
    this.unresolvedSince = null;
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

  // A new position needs a moving strip with a consistent clock offset.
  // An occluding note often produces the very same spurious pixel for a while.
  displacedBar(now, coarseMs) {
    const offset = coarseMs - now;
    const prior = this.displaced;
    if (!prior || Math.abs(prior.offset - offset) > toleranceMs || now - prior.last > 250 || coarseMs < prior.lastMs) {
      this.displaced = { offset, start: now, last: now, ms: coarseMs, lastMs: coarseMs, frames: 1 };
      return false;
    }
    prior.last = now;
    prior.lastMs = coarseMs;
    prior.frames++;
    const elapsed = now - prior.start;
    return prior.frames >= 4 && elapsed >= 300 && coarseMs - prior.ms >= elapsed / 2;
  }

  observe({ now, progressRatio, hasProgressBar, durationSec, hits, combo, losses = 0, scoreChanged, paused, runStartedAt }) {
    if (!this.timeline || !Number.isFinite(now)) return;
    if (paused) return this.onPause(now);
    if (runStartedAt != null) {
      this.runStartedAt ??= runStartedAt;
      if (this.runStartedAt !== runStartedAt) return this.clearAlignment();
    }
    if (this.lastNow === now) return;
    const dt = now - this.lastNow;
    if (this.lastNow != null && (dt < 0 || dt > maxGapMs)) this.clearAlignment();
    else if (this.lastNow != null && this.pausedAt == null) {
      this.frameIntervalMs = this.frameIntervalMs ? this.frameIntervalMs * 0.8 + dt * 0.2 : dt;
    }
    this.pausedAt = null;
    this.lastNow = now;
    const duration = durationSec > 0 && Number.isFinite(durationSec) ? durationSec * 1000 : this.timeline.durationMs;
    let bar = hasProgressBar && Number.isFinite(progressRatio) && progressRatio >= 0 && progressRatio <= 1;
    const coarseMs = bar ? progressRatio * duration : null;
    const prediction = this.offsetMs == null ? null : now + this.offsetMs;
    const validHits = Number.isInteger(hits) && hits >= 0 && hits <= this.timeline.totalNotes;
    const advanced = validHits && hits > (this.lastTrustedHits ?? 0) && (scoreChanged !== false || this.unresolvedSince != null) &&
      (combo == null || combo <= hits);
    this.frameHits = validHits ? hits : null;
    if (!validHits) this.unresolvedSince ??= now;
    const locked = this.synced && prediction != null;
    // Near the last releases a covered strip can outlast the scoring HUD.
    // Reacquire from successive hits if the strip predates trusted notes.
    const outroStart = this.timeline.durationMs - outroMs;
    if (!locked && advanced && bar && this.timeline.hitTimesMs[hits - 1] >= outroStart &&
        this.lastTrustedHits > countOpenedAt(this.openTimesMs, coarseMs + toleranceMs)) {
      bar = false;
    }
    let hit = advanced ? this.hitTime(hits, prediction ?? (bar ? coarseMs : null), combo, losses) : null;
    if (!locked && hit != null && bar && Math.abs(hit - coarseMs) > toleranceMs) {
      return this.clearAlignment(hit - now);
    }
    if (locked) {
      // An uncertain number of losses can put the hit index several notes
      // behind the clock. A covered strip must not displace a good hit.
      if (hit != null && Math.abs(hit - prediction) > toleranceMs) hit = null;
      this.tail ||= this.chartTimeMs >= outroStart ||
        (bar && progressRatio >= 0.95 && Math.abs(coarseMs - prediction) <= toleranceMs);
      const repeated = bar && this.lastBar === progressRatio;
      if (bar && Math.abs(coarseMs - prediction) > toleranceMs && !repeated) {
        bar = false;
        const possible = (this.frameHits ?? this.lastTrustedHits) <= countOpenedAt(this.openTimesMs, coarseMs + toleranceMs);
        if (hit == null && !this.tail && possible && this.displacedBar(now, coarseMs)) {
          return this.clearAlignment(coarseMs - now);
        }
        if (!possible) this.displaced = null;
      }
      if (hit != null || bar || coarseMs == null) this.displaced = null;
      if (advanced) this.lastEvidenceAt = now;
    }
    this.stationary = bar && this.lastBar === progressRatio && !advanced && !this.tail;
    this.barMoving = bar && this.lastBar != null && progressRatio > this.lastBar;
    if (bar) {
      if (this.barMoving) this.barAdvanced = true;
      if (!this.stationary) this.lastBarChange = now;
      this.lastBar = progressRatio;
      if (now - this.lastBarChange >= pauseMs) return this.onPause(now);
    } else if (!locked) {
      this.barFrames = 0;
      this.barAdvanced = false;
      this.lastBar = null;
    }
    // Repeated pixels do not constitute new clock measurements. During
    // the outro the strip normally stops short of the last release.
    const observed = hit ?? (bar && (!locked || this.barMoving) ? coarseMs : null);
    if (observed == null) {
      if (!this.tail && (this.lastEvidenceAt == null || now - this.lastEvidenceAt > pauseMs)) return this.onPause(now);
      if (!this.stationary) this.chartTimeMs = Math.round(prediction);
      this.checkHits();
      return;
    }
    if (!locked && prediction != null && Math.abs(observed - prediction) > toleranceMs) {
      return this.clearAlignment(observed - now);
    }
    this.lastEvidenceAt = now;
    if (bar) this.barFrames++;
    if (hit != null) this.hitFrames++;
    if (prediction == null) this.offsetMs = observed - now;
    else {
      this.residualMs = this.residualMs * 0.8 + Math.abs(observed - prediction) * 0.2;
      // Weight scoring transitions above the pixel-quantized progress strip.
      const weight = hit != null ? 0.5 : this.hitFrames ? 0.02 : 0.12;
      const correction = (observed - prediction) * weight;
      this.offsetMs += this.synced ? Math.max(-20, Math.min(20, correction)) : correction;
    }
    if (!this.stationary) this.chartTimeMs = Math.round(now + this.offsetMs);
    // Repeated frames of a single incorrect bar position cannot establish a lock.
    if (this.hitFrames >= 2 || (this.barFrames >= 3 && this.barAdvanced)) this.synced = true;
    this.checkHits();
  }

  checkHits() {
    this.marginMs = Math.ceil(Math.max(120, this.residualMs + Math.min(80, 2 * this.frameIntervalMs)));
    const openMarginMs = Math.max(450, this.residualMs + 250);
    this.openedNotes = countOpenedAt(this.openTimesMs, this.chartTimeMs + openMarginMs);
    if (this.frameHits > this.openedNotes || this.residualMs > toleranceMs * 0.75) {
      this.unresolvedSince ??= this.lastNow;
      this.clearAlignment();
      return;
    }
    if (this.frameHits != null) {
      this.lastTrustedHits = this.frameHits;
      this.unresolvedSince = null;
    }
  }

  activeNotes(chartTimeMs) {
    // Tail order allows a small slice, plus Holds that opened much earlier.
    const times = this.timeline.hitTimesMs;
    const end = countCompletedAt(times, chartTimeMs + 450);
    const active = this.notes.slice(countCompletedAt(times, chartTimeMs - 800), end);
    for (const hold of this.holds) {
      if (hold.index >= end && hold.startMs <= chartTimeMs + 450) active.push(hold);
    }
    return active;
  }

  getPosition({ song, difficulty, totalNotes, runStartedAt, now }) {
    const chart = this.timeline;
    if (!this.synced && this.unresolvedSince != null) return { synced: false, boundsValid: false };
    if (!this.synced || !chart || now !== this.lastNow || !song || !difficulty || !Number.isFinite(runStartedAt) ||
        runStartedAt > now || totalNotes !== chart.totalNotes || difficulty !== chart.difficulty ||
        song !== (chart.song ?? chart.songId ?? chart.title)) return { synced: false };
    this.runStartedAt ??= runStartedAt;
    if (this.runStartedAt !== runStartedAt) return { synced: false };
    const { chartTimeMs, marginMs, openedNotes, frameHits: hits } = this;
    const completedNotes = countCompletedAt(chart.closeTimesMs, chartTimeMs - marginMs);
    const rawCompletedNotes = countCompletedAt(chart.closeTimesMs, chartTimeMs);
    const boundsValid = hits != null && hits <= openedNotes;
    return { song, difficulty, totalNotes, runStartedAt, now, synced: true, chartTimeMs,
      residualMs: this.residualMs, frameIntervalMs: this.frameIntervalMs, marginMs,
      rawCompletedNotes, completedNotes, openedNotes, boundsValid,
      lowerBound: boundsValid ? Math.max(0, completedNotes - hits) : null,
      upperBound: boundsValid ? openedNotes - hits : null,
      activeNotes: this.activeNotes(chartTimeMs), tail: this.tail, stationary: this.stationary, barMoving: this.barMoving };
  }
}

module.exports = { ChartTimelineSync };
