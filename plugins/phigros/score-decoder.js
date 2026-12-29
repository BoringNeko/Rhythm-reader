'use strict';

// Round the cumulative numerator to its 5000-point grid before taking
// differences. This avoids accumulating rounding errors across notes.
const UNIT = 5000;
const PERFECT = 180;
const GOOD = 117;
const MAX_COMBO = 20;
const MAX_HITS = 32;
const TABLE_LIMIT = (MAX_HITS + 1) * GOOD;
const GOOD_BURST = 6;
const WINDOW_SIZE = 6;
const steps = new Map();
for (let hits = 1; hits <= MAX_HITS; hits++) {
  for (let good = 0; good <= hits; good++) {
    const perfect = hits - good;
    for (let peak = 0; peak <= hits; peak++) {
      const weight = perfect * PERFECT + good * GOOD + peak * MAX_COMBO;
      if (!steps.has(weight)) steps.set(weight, []);
      steps.get(weight).push({ perfect, good, peak });
    }
  }
}

function scoreFor(perfect, good, peak, notes) {
  return (perfect * PERFECT + good * GOOD + peak * MAX_COMBO) * UNIT / notes;
}

// Allow half a point for display rounding plus single-precision error
// proportional to the score (at most another tenth of a point).
function scoreTolerance(score) {
  return 0.5 + score * 1e-7;
}

function scoreUnits(score, notes) {
  const units = Math.round(score * notes / UNIT);
  return Math.abs(units * UNIT - score * notes) <= notes * scoreTolerance(score) ? units : null;
}

// Under full combo each Good replaces 315000 numerator points. Accept a
// chart size only when every sample agrees on a unique integer solution.
function fitComboNotes(samples) {
  const { score, combo } = samples.at(-1);
  const min = Math.max(50, combo, Math.ceil(685000 * combo / (score + scoreTolerance(score))));
  const max = Math.min(4500, Math.floor(1000000 * combo / (score - scoreTolerance(score))));
  let match = 0;
  for (let notes = min; notes <= max; notes++) {
    let prevCombo = 0;
    let prevGood = 0;
    const fits = samples.every(sample => {
      const loss = 1000000 * sample.combo - sample.score * notes;
      const good = Math.round(loss / 315000);
      if (Math.abs(loss - 315000 * good) > notes * scoreTolerance(sample.score)) return false;
      if (good < prevGood || good - prevGood > sample.combo - prevCombo) return false;
      prevGood = good;
      prevCombo = sample.combo;
      return true;
    });
    if (!fits) continue;
    if (match) return 0;
    match = notes;
  }
  return match;
}

// Early breaks can prevent an FC-based calibration. Look for a unique
// chart size that explains a window of distinct scores, including at
// least three single notes. Allow one damaged OCR reading in the window.
function fitScoreNotes(history) {
  if (history.length < 13) return 0;
  const samples = history.slice(-13);
  let match = 0;
  for (let notes = 50; notes <= 4500; notes++) {
    let singles = 0, invalid = 0, last = null;
    for (const sample of samples) {
      const units = scoreUnits(sample.score, notes);
      if (units === null || (last !== null && !steps.has(units - last))) {
        if (++invalid > 1) break;
        continue;
      }
      if (last !== null && units - last <= PERFECT + MAX_COMBO) singles++;
      last = units;
    }
    if (invalid > 1 || singles < 3) continue;
    if (match) return 0;
    match = notes;
  }
  return match;
}

// A streak longer than the maximum possible number of hits in the gap
// must have continued from the last synchronized reading. This fixes both
// the number of hits and the peak bonus even beyond the step table.
function continueStreak(anchor, delta, notes, combo) {
  if (!anchor.combo || combo * GOOD <= delta || combo <= anchor.combo) return [];
  const added = combo - anchor.combo;
  const next = [];
  for (const prev of anchor.candidates) {
    const hits = prev.perfect + prev.good + added;
    const peak = Math.max(prev.peak, combo);
    if (hits > notes || hits > peak * (notes - hits + 1)) continue;
    const loss = added * PERFECT + (peak - prev.peak) * MAX_COMBO - delta;
    const good = loss / (PERFECT - GOOD);
    if (!Number.isInteger(good) || good < 0 || good > added) continue;
    next.push({ perfect: prev.perfect + added - good, good: prev.good + good, peak, tail: combo });
  }
  return next;
}

function advance(anchor, units, notes, combo) {
  const delta = units - anchor.units;
  // Larger jumps could contain more hits than the table covers. Never
  // mistake a truncated set of possibilities for a unique solution.
  if (delta >= TABLE_LIMIT) return continueStreak(anchor, delta, notes, combo);
  const increments = steps.get(delta);
  if (!increments) return [];
  const next = new Map();
  for (const prev of anchor.candidates) {
    for (const step of increments) {
      const perfect = prev.perfect + step.perfect;
      const good = prev.good + step.good;
      const peak = prev.peak + step.peak;
      const hits = perfect + good;
      if (!peak || hits > notes || hits > peak * (notes - hits + 1)) continue;
      // Upper bound on current combo, even when its glyph was occluded.
      const added = step.perfect + step.good;
      if (step.peak && prev.tail + added < peak) continue;
      // A visible streak longer than this whole interval must have continued
      // from the previous synchronized reading, even across a score jump.
      if (combo > added && anchor.combo && combo !== anchor.combo + added) continue;
      if (combo > added && peak !== Math.max(prev.peak, combo)) continue;
      // If the new peak was followed by a break, the final streak uses
      // hits that could not have contributed to that peak.
      if (combo && step.peak && peak > combo && prev.tail + added - combo < peak) continue;
      let tail = Math.min(peak, prev.tail + added);
      if (prev.peak === prev.perfect + prev.good && step.peak < added && added < peak) {
        tail = added - step.peak;
      }
      const key = [perfect, good, peak].join('/');
      if (!next.has(key) || next.get(key).tail < tail) next.set(key, { perfect, good, peak, tail });
      if (next.size > 128) return [];
    }
  }
  return [...next.values()];
}

// For a gap beyond the exact step table, generate only increments that
// satisfy the score equation. For fixed peak growth, 20P + 13G = rest / 9.
// The inverse of 13 mod 20 is 17, so possible G counts are 20 apart.
function* gapCandidates(prev, delta, combo, notes) {
  const remaining = notes - prev.perfect - prev.good;
  const limit = Math.min(remaining, Math.floor(delta / (GOOD + MAX_COMBO)));
  for (let growth = Math.max(0, combo - prev.peak); growth <= limit; growth++) {
    const rest = delta - growth * MAX_COMBO;
    if (rest % 9) continue;
    const peak = prev.peak + growth;
    if (!peak) continue;
    for (let g = (rest / 9 * 17) % 20; g * GOOD <= rest; g += 20) {
      const p = (rest - g * GOOD) / PERFECT;
      const added = p + g;
      if (added > remaining || prev.tail + added < Math.max(combo, growth ? peak : 0)) continue;
      if (combo > added && peak !== Math.max(prev.peak, combo)) continue;
      const hits = notes - remaining + added;
      if (hits > peak * (notes - hits + 1)) continue;
      yield { perfect: prev.perfect + p, good: prev.good + g, peak, tail: combo || Math.min(peak, prev.tail + added) };
    }
  }
}

// A combo larger than the entire interval must continue the last known
// streak. Apply this across intermediate frames without combo OCR, too.
function fitsStreak(candidate, anchor, combo) {
  if (!combo) return true;
  const hits = candidate.perfect + candidate.good;
  if (combo > candidate.tail || (combo < candidate.peak && combo + candidate.peak > hits)) return false;
  if (!anchor.combo) return true;
  return anchor.candidates.some(prev => {
    const added = hits - prev.perfect - prev.good;
    if (added < 0 || prev.perfect > candidate.perfect || prev.good > candidate.good || prev.peak > candidate.peak) return false;
    return combo <= added || (combo === anchor.combo + added && candidate.peak === Math.max(prev.peak, combo));
  });
}

// Use the same rounding grid for OCR ranking and for replaying a disputed
// step. A visible full streak can also bridge a gap beyond the step table.
function exactStep(anchor, units, notes, combo) {
  if (units == null || units < anchor.units) return [];
  const next = units === anchor.units ? anchor.candidates : advance(anchor, units, notes, combo);
  const matches = next.filter(c => fitsStreak(c, anchor, combo));
  if (matches.length || !combo || combo > notes || units - anchor.units < TABLE_LIMIT) return matches;
  const good = (combo * (PERFECT + MAX_COMBO) - units) / (PERFECT - GOOD);
  if (!Number.isInteger(good) || good < 0 || good > combo) return [];
  const fc = { perfect: combo - good, good, peak: combo, tail: combo };
  return anchor.candidates.some(c => c.peak === c.perfect + c.good && c.good <= good && c.perfect <= fc.perfect)
    ? [fc] : [];
}

function origin() {
  return { units: 0, candidates: [{ perfect: 0, good: 0, peak: 0, tail: 0 }] };
}

// Rank display candidates by the recent scoring mix. Never feed this
// choice back into exact decoding, combo filtering or AP/FC detection.
function closestMix(candidates, prev) {
  const hits = prev.perfect + prev.good;
  const rate = (prev.good + 1) / (hits + 5);
  let best = null, bestError = Infinity;
  for (const candidate of candidates) {
    const p = candidate.perfect - prev.perfect;
    const g = candidate.good - prev.good;
    const growth = candidate.peak - prev.peak;
    if (p < 0 || g < 0 || growth < 0) continue;
    const error = Math.abs(g - rate * (p + g)) + growth * 0.25;
    if (error < bestError) {
      bestError = error;
      best = candidate;
    }
  }
  return best;
}

class ScoreDecoder {
  constructor() {
    this.history = [];
    this.notes = 0;
    this.trustedAnchors = [];
    this.pending = [];
    this.synced = null;
    this.frame = 0;
    this.recovery = null;
    this.ambiguousSince = null;
    this.display = null;
  }

  get anchors() {
    return this.trustedAnchors.concat(this.pending);
  }

  observe(score, combo, notes, { lineColor, at } = {}) {
    this.frame++;
    const sample = { score, combo, lineColor, at };
    if (notes === this.notes && this.tryRecovery(sample)) {
      const last = this.trustedAnchors.at(-1);
      return last.score === score ? last.candidates[0] : null;
    }
    const prev = this.history.at(-1);
    if (!prev || prev.score !== score) this.history.push(sample);
    else if (combo != null) prev.combo = combo;

    if (notes !== this.notes) {
      this.notes = notes;
      this.display = null;
      this.trustedAnchors = [origin()];
      this.recovery = null;
      this.pending = [];
      this.synced = null;
      this.ambiguousSince = null;
      // Title and difficulty are often acquired several seconds late.
      if (notes >= 50) {
        for (const sample of this.history) this.decode(sample);
      }
    } else if (notes >= 50 && (prev?.score !== score || combo != null && combo !== this.trustedAnchors.at(-1)?.combo)) {
      this.decode(sample);
    }
    const last = this.trustedAnchors.at(-1);
    if (last?.score === score && this.ambiguousSince === null) {
      if (lineColor === 'cyan') {
        last.unverifiedGood = false;
        this.recovery = null;
      }
      return last.candidates[0];
    }
    return null;
  }

  // Inspect a score/combo pair without changing the decoder's history.
  assess(score, combo, notes, visible) {
    if (notes < 50 || notes > 4500) return null;
    const units = scoreUnits(score, notes);
    if (units == null) return { feasible: false };
    const last = this.notes === notes && this.trustedAnchors.at(-1) || origin();
    const path = exactStep(last, units, notes, combo);
    const feasible = this.notes === notes ? this.canAdvance(score, combo, visible) :
      units >= TABLE_LIMIT || path.length > 0;
    if (path.length !== 1) return { feasible };
    return { feasible, exact: true, goodGrowth: path[0].good - last.candidates[0].good, peak: path[0].peak };
  }

  // Only a second distinct step through the same older anchor may replace
  // a recent exact reading. Repeated OCR of either value proves nothing.
  tryRecovery(sample) {
    const { score, combo, at, lineColor } = sample;
    const anchors = this.trustedAnchors;
    const latest = anchors.at(-1);
    if (!score || anchors.length < 2 || this.notes > 4500 || score === latest.score) return;
    const units = scoreUnits(score, this.notes);
    if (units == null) return;
    const direct = exactStep(latest, units, this.notes, combo);
    const suspect = latest.unverifiedGood && lineColor === 'gold';
    if (direct.length && !suspect) {
      this.recovery = null;
      return;
    }
    const pending = this.recovery;
    if (pending && pending.latest === latest && (at == null || at - pending.step.at <= 2000)) {
      const { step, base } = pending;
      if (score === step.score) return 'waiting';
      const next = exactStep(step, units, this.notes, combo);
      if (units > step.units && next.length === 1 && next[0].good - step.candidates[0].good < GOOD_BURST &&
          (!direct.length || next[0].good < latest.candidates[0].good)) {
        const count = { ...next[0], tail: combo || next[0].tail };
        const entry = { ...sample, units, candidates: [count], unverifiedGood: count.good > step.candidates[0].good };
        anchors.splice(anchors.indexOf(base) + 1, Infinity, step, entry);
        if (anchors.length > WINDOW_SIZE) anchors.shift();
        this.history.length = base.score ? this.history.findLastIndex(s => s.score === base.score) + 1 : 0;
        this.history.push(pending.sample, sample);
        this.pending = [];
        this.synced = anchors.findLast(a => a.combo) ?? null;
        this.display = { ...count, units };
        this.recovery = null;
        this.ambiguousSince = null;
        return 'recovered';
      }
    }
    this.recovery = null;
    for (let i = anchors.length - 2; i >= 0; i--) {
      const base = anchors[i];
      if (units <= base.units) continue;
      const path = exactStep(base, units, this.notes, combo);
      if (path.length !== 1 || path[0].good - base.candidates[0].good >= GOOD_BURST) continue;
      if (direct.length && path[0].good >= latest.candidates[0].good) continue;
      // A confirmed Good (cyan, or a following independent score) cannot
      // be erased by a clipped combo or a pair of stale AP frames.
      const confirmedGood = latest.unverifiedGood ? anchors.at(-2).candidates[0].good : latest.candidates[0].good;
      if (path[0].good < confirmedGood) continue;
      const step = { ...sample, units, candidates: [{ ...path[0], tail: combo || path[0].tail }] };
      this.recovery = { latest, base, step, sample };
      return 'waiting';
    }
  }

  estimate(units, combo, candidates) {
    const anchor = this.trustedAnchors.at(-1);
    this.display = null;
    // A mid-song reading without a prior, or a very long gap, gives no
    // defensible scoring mix. Bound enumeration as well as extrapolation.
    const delta = units - anchor.units;
    if (!anchor.score || delta <= 0 || delta > MAX_HITS * PERFECT * 2 || candidates.length > 64) return;
    const prev = anchor.candidates[0];
    const counts = candidates.length
      ? closestMix(candidates, prev)
      : closestMix(gapCandidates(prev, delta, combo, this.notes), prev);
    if (counts && counts.good - prev.good < GOOD_BURST) this.display = { ...counts, units };
  }

  canAdvance(score, combo, comboVisible = false, strict = false) {
    if (this.notes < 50 || this.notes > 4500) return true;
    const units = scoreUnits(score, this.notes);
    if (units === null) return false;
    const trusted = this.trustedAnchors.at(-1);
    if (!trusted) return !strict;
    if (strict && !combo && units - trusted.units >= TABLE_LIMIT) return false;
    const pending = this.pending.findLast(a => a.units < units);
    return (pending && this.canStep(pending, units, combo, comboVisible)) ||
      this.canStep(trusted, units, combo, comboVisible);
  }

  canStep(last, units, combo, comboVisible) {
    const delta = units - last.units;
    if (delta === 0) return true;
    // A score on the rounding grid still needs at least one hit and
    // its first peak bonus. The zero anchor carries no combo evidence.
    if (!last.score && delta < TABLE_LIMIT) return advance(last, units, this.notes, combo).length > 0;
    if (delta >= TABLE_LIMIT) {
      if (last.combo && combo * GOOD > delta) return continueStreak(last, delta, this.notes, combo).length > 0;
      // During an unbroken run a large jump must still be consistent with
      // the visible combo. A genuine reset can be confirmed over more frames.
      if (combo && last.candidates.every(c => c.peak === c.perfect + c.good)) {
        const good = (combo * (PERFECT + MAX_COMBO) - units) / (PERFECT - GOOD);
        return Number.isInteger(good) && good >= 0 && good <= combo;
      }
      return true;
    }
    const increments = steps.get(delta);
    if (!increments) return false;
    // Even ambiguous score jumps must respect a visible record streak.
    // If every possible mix requires a break, wait for a blank or a new
    // streak. This also covers a single OCR digit imitating ten Goods.
    if (comboVisible && !combo && last.candidates.every(c => c.tail === c.peak && c.tail >= 3) &&
        increments.every(step => step.peak < step.perfect + step.good)) return false;
    if (increments.every(step => step.good >= GOOD_BURST)) {
      // A missing HUD can only produce a provisional reading. A visible
      // but inconsistent streak rules the step out before it reaches OCR history.
      if (comboVisible && !combo) return false;
      return advance(last, units, this.notes, combo).some(c => fitsStreak(c, this.synced || last, combo));
    }
    if (increments.length > 1) return advance(last, units, this.notes, combo).length > 0;

    // A damaged score can land exactly on a different valid step, e.g.
    // seven Goods and only three peak bonuses instead of eight Perfects.
    // Verify changes in Good or loss of peak bonus against the streak.
    const step = increments[0];
    const added = step.perfect + step.good;
    const candidates = advance(last, units, this.notes, null);
    // A clipped combo can be smaller than the previous record but still
    // too large to be a new streak. It cannot prove the first break.
    if (step.peak < added && combo > added &&
        last.candidates.every(c => c.peak === c.perfect + c.good)) return false;
    if ((step.good || step.peak < added) && combo > added && last.candidates.every(c => combo >= c.tail)) {
      return candidates.some(c => c.tail === combo);
    }
    return candidates.length > 0;
  }

  comboLimits(score, notes) {
    if (notes < 50) return { peak: Math.floor(score / 150) + 5, tail: Infinity };
    const units = (score + scoreTolerance(score)) * notes / UNIT;
    const limit = Math.min(notes, Math.floor(units / (GOOD + MAX_COMBO)));
    // A provisional score must not cap a later synchronization that
    // disproves it. Only an exact anchor can impose a hard combo limit.
    const last = this.trustedAnchors.at(-1);
    if (this.notes !== notes || !last?.score || units < last.units) return { peak: limit, tail: Infinity };

    // A record requires both a hit and a peak bonus. Growing a shorter
    // streak only requires a hit. Keep all feasible paths during a gap.
    const delta = units - last.units;
    // After a break the current streak cannot reuse hits from the record
    // streak. Even repeated OCR readings of 127, 129 for 27, 29 must fit.
    const peak = Math.max(...last.candidates.map(c => {
      const hits = c.perfect + c.good;
      const available = c.tail === c.peak ? c.peak : Math.min(c.peak, hits - c.peak);
      return Math.min(c.peak + Math.floor(delta / (GOOD + MAX_COMBO)), available + Math.floor(delta / GOOD));
    }));
    const tail = Math.max(...last.candidates.map(c => c.tail)) + Math.floor(delta / GOOD);
    return { peak: Math.min(peak, limit), tail };
  }

  decode({ score, combo, lineColor, at }) {
    if (!score || this.notes > 4500) return;
    const units = scoreUnits(score, this.notes);
    if (units === null) {
      this.display = null;
      this.ambiguousSince ??= this.frame;
      return;
    }
    const trusted = this.trustedAnchors.at(-1);
    const prev = trusted.candidates[0];
    const synced = this.synced?.units <= units ? this.synced : null;
    const anchors = [trusted, ...this.pending];
    let candidates = [];
    let source;
    // A noisy frame must not evict the last exact count. Prefer paths
    // through recent scores, then retry from the trusted anchor if a
    // synchronized streak rules out the intervening observations.
    for (let i = anchors.length - 1; i >= 0; i--) {
      const anchor = anchors[i];
      if (anchor.units > units) continue;
      const next = anchor.units === units ? anchor.candidates : advance(anchor, units, this.notes, combo);
      const compatible = next.filter(c => fitsStreak(c, synced || anchor, combo));
      if (compatible.length) {
        source = anchor;
        candidates = combo ? compatible.map(c => ({ ...c, tail: combo })) : compatible;
        break;
      }
    }
    // A previously synchronized streak can bridge a long gap even if
    // intermediate exact scores had no legible combo of their own.
    if (!candidates.length && synced && synced !== trusted && units - trusted.units >= TABLE_LIMIT) {
      candidates = continueStreak(synced, units - synced.units, this.notes, combo).filter(c =>
        c.perfect >= prev.perfect && c.good >= prev.good && c.peak >= prev.peak && fitsStreak(c, trusted, combo));
      source = synced;
    }
    if (!candidates.length && combo >= 3 && combo <= this.notes) {
      const good = (combo * (PERFECT + MAX_COMBO) - units) / (PERFECT - GOOD);
      if (prev.peak === prev.perfect + prev.good && Number.isInteger(good) &&
          good >= prev.good && combo - good >= prev.perfect) {
        candidates = [{ perfect: combo - good, good, peak: combo, tail: combo }];
        source = trusted;
      }
    }

    // A late, incompatible combo cannot invalidate an already decoded score.
    if (!candidates.length && trusted.score === score) return;
    const candidate = candidates[0];
    const burst = candidate && candidate.good - prev.good >= GOOD_BURST;
    // A small post-reset combo alone cannot explain a large Good jump.
    // Require a matching streak or a further independent scoring step.
    const added = candidate && candidate.perfect + candidate.good - prev.perfect - prev.good;
    const corroborated = (combo >= 3 && combo >= added) || (source && source.units > trusted.units &&
      units > source.units && source.candidates.some(c => candidate.good - c.good >= 0 &&
        candidate.good - c.good < GOOD_BURST && candidate.perfect >= c.perfect && candidate.peak >= c.peak));
    const unverifiedGood = lineColor !== 'cyan' && (trusted.units === units
      ? trusted.unverifiedGood : candidate?.good > prev.good);
    const entry = { score, units, candidates, combo, lineColor, at, unverifiedGood };
    if (candidates.length === 1 && (!burst || corroborated)) {
      this.display = { ...candidate, units };
      this.pending = [];
      this.ambiguousSince = null;
      if (combo) this.synced = entry;
      if (trusted.units === units) this.trustedAnchors.pop();
      this.recovery = null;
      this.trustedAnchors.push(entry);
      if (this.trustedAnchors.length > WINDOW_SIZE) this.trustedAnchors.shift();
      return;
    }

    this.ambiguousSince ??= this.frame;
    this.estimate(units, combo, candidates);
    if (!candidates.length) return;
    this.pending = this.pending.filter(a => a.units < units && a.units <= source.units);
    this.pending.push(entry);
    if (this.pending.length > WINDOW_SIZE) this.pending.shift();
  }
}

module.exports = { ScoreDecoder, scoreFor, fitComboNotes, fitScoreNotes };
