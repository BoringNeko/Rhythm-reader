'use strict';

// Round the cumulative numerator to its 5000-point grid before taking
// differences. This avoids accumulating rounding errors across notes.
const UNIT = 5000;
const PERFECT = 180;
const GOOD = 117;
const MAX_COMBO = 20;
const MAX_HITS = 32;
const TABLE_LIMIT = (MAX_HITS + 1) * GOOD;
const initial = { perfect: 0, good: 0, peak: 0, tail: 0, units: 0 };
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

// Rank display candidates by the recent scoring mix. Never feed this
// choice back into exact decoding, combo filtering or AP/FC detection.
function closestMix(candidates, prev) {
  const hits = prev.perfect + prev.good;
  const rate = hits ? (prev.good + 1) / (hits + 5) : 0;
  let best = null, bestError = Infinity;
  for (const candidate of candidates) {
    const p = candidate.perfect - prev.perfect;
    const g = candidate.good - prev.good;
    const growth = candidate.peak - prev.peak;
    if (p < 0 || g < 0 || growth < 0) continue;
    // Joining mid-song has no observed mix. Prefer the fewest Goods,
    // then the highest compatible peak, until real deltas are available.
    const error = hits ? Math.abs(g - rate * (p + g)) + growth * 0.25 : g;
    if (error < bestError || (!hits && error === bestError && candidate.peak > best.peak)) {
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
    this.anchors = [];
    this.display = null;
  }

  observe(score, combo, notes) {
    const prev = this.history.at(-1);
    if (!prev || prev.score !== score) this.history.push({ score, combo });
    else if (combo != null) prev.combo = combo;

    if (notes !== this.notes) {
      this.notes = notes;
      this.display = null;
      this.anchors = [{ units: 0, candidates: [{ perfect: 0, good: 0, peak: 0, tail: 0 }] }];
      // Title and difficulty are often acquired several seconds late.
      if (notes >= 50) {
        for (const sample of this.history) this.decode(sample);
      }
    } else if (notes >= 50 && (prev?.score !== score || combo != null)) {
      this.decode({ score, combo });
    }
    const last = this.anchors.at(-1);
    if (last?.score === score && last.candidates.length === 1) return last.candidates[0];
    return null;
  }

  estimate(units, combo, candidates) {
    const prev = this.display || initial;
    if (units < prev.units) return;
    const counts = candidates.length
      ? closestMix(candidates, prev) || closestMix(candidates, initial)
      : closestMix(gapCandidates(prev, units - prev.units, combo, this.notes), prev);
    if (counts) this.display = { ...counts, units };
  }

  canAdvance(score, combo, comboVisible = false) {
    if (this.notes < 50 || this.notes > 4500) return true;
    const units = scoreUnits(score, this.notes);
    if (units === null) return false;
    const last = this.anchors.at(-1);
    if (!last) return true;
    const delta = units - last.units;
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
    const last = this.anchors.at(-1);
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

  decode({ score, combo }) {
    if (!score || this.notes > 4500) return;
    const units = scoreUnits(score, this.notes);
    if (units === null) return;
    // Keep preceding anchors to recover from an isolated OCR spike.
    let candidates = [];
    for (let i = this.anchors.length - 1; i >= 0; i--) {
      const anchor = this.anchors[i];
      const repeated = anchor.units === units;
      candidates = repeated ? anchor.candidates : advance(anchor, units, this.notes, combo);
      if (!candidates.length && combo && anchor.combo) {
        candidates = advance(anchor, units, this.notes, null);
        if (candidates.length) combo = null;
      }
      if (candidates.length) {
        if (repeated && !combo) combo = anchor.combo;
        this.anchors.length = repeated ? i : i + 1;
        break;
      }
    }
    // A synchronized FC can seed a mid-song join or bridge a long gap.
    if (combo >= 3 && combo <= this.notes) {
      // Below the maximum, the visible streak must be disjoint from the
      // earlier run that set the maximum. A clipped digit is ignored if it
      // contradicts every score path.
      const compatible = candidates.filter(c => combo <= c.tail &&
        (combo === c.peak || combo + c.peak <= c.perfect + c.good));
      if (compatible.length) {
        // After a break, subsequent hits start from the visible streak.
        candidates = compatible.map(c => ({ ...c, tail: combo }));
      } else if (candidates.length) {
        combo = null;
      } else {
        const good = (combo * (PERFECT + MAX_COMBO) - units) / (PERFECT - GOOD);
        const canContinue = this.anchors.at(-1).candidates.some(c =>
          c.peak === c.perfect + c.good && c.perfect <= combo - good && c.good <= good);
        if (canContinue && Number.isInteger(good) && good >= 0 && good <= combo) {
          candidates.push({ perfect: combo - good, good, peak: combo, tail: combo });
        }
      }
    }
    if (candidates.length === 1) this.display = { ...candidates[0], units };
    else this.estimate(units, combo, candidates);
    if (!candidates.length) return;
    this.anchors.push({ score, units, candidates, combo });
    if (this.anchors.length > 4) this.anchors.shift();
  }
}

module.exports = { ScoreDecoder, scoreFor, fitComboNotes, fitScoreNotes };
