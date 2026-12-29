'use strict';

const { NoteTracker, TAP, DRAG, HOLD } = require('./note-tracker');

// Positions use the worker's 640-wide coordinate system. A single effect
// persists across frames, and the two halves of a Flick can appear separately.
function newMarks(tracks, points, now, fading, lifetime) {
  const active = tracks.filter(t => now - t.seen <= lifetime);
  const added = [];
  for (const [x, y, contour] of points) {
    const match = active.find(t => {
      const dx = Math.abs(t.x - x), dy = Math.abs(t.y - y);
      if (fading) return dx < 53 && dy < 53;
      const elapsed = now - t.seen;
      if (contour && t.contour && elapsed > 0 && elapsed <= 120) {
        const turn = Math.abs(contour.angle - t.contour.angle) % 180;
        if (Math.min(turn, 180 - turn) <= 12 + elapsed * 0.35 &&
            Math.hypot(dx, dy) <= 16 + elapsed * 0.7) return true;
      }
      // A moving judgement line can carry one Bad bar several dozen
      // pixels between captures. Never merge two rows in the same frame.
      // Allow a little lateral motion on an established, rotating bar.
      const drift = t.seen > t.at && elapsed <= 55 ? 10 : 5;
      if (points.length === 1 && dx <= drift && elapsed <= 100 && dy <= elapsed * 0.75) return true;
      return dx < 32 && dy < 12 && (elapsed < 160 || dy < 8);
    });
    if (match) {
      if (match.seen !== now) {
        Object.assign(match, { x, y, seen: now });
        if (contour) match.contour = contour;
      } else if (fading && Math.abs(match.x - x) >= 25 && Math.abs(match.y - y) <= 6) {
        // Two aligned halves of a Flick are evidence even in a short flash.
        match.paired = true;
      }
    } else {
      const track = { x, y, at: now, seen: now, contour };
      active.push(track);
      added.push(track);
    }
  }
  return { tracks: active, added };
}

function mergeContours(points, contours, red) {
  if (red) points = points.filter(([, y]) => y >= 40);
  if (!Array.isArray(contours) || !contours.length) return points;
  const merged = points.slice();
  for (const c of contours) {
    if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y) || c.y < 40) continue;
    if (red && !(c.w >= 32 && c.w <= 100 && c.h >= 3 && c.h <= 16 && c.area >= 100 && c.area <= 750 &&
        c.aspect >= 4 && c.fillRatio >= 0.58 && c.redness >= 35)) continue;
    if (merged.some(([x, y]) => Math.abs(x - c.x) < 20 && Math.abs(y - c.y) < 12)) continue;
    merged.push([c.x, c.y, c]);
  }
  return merged;
}

function joinFragments(tracks, points, now) {
  const merged = [];
  for (const [x, y, contour] of points) {
    const part = merged.find(([px, py]) => Math.abs(x - px) < 40 && Math.abs(y - py) < 6 &&
      tracks.some(t => now - t.seen <= 100 && Math.abs(t.x - (px + x) / 2) < 15 && Math.abs(t.y - y) < 10));
    if (part) {
      part[0] = (part[0] + x) / 2;
      part[1] = (part[1] + y) / 2;
    } else {
      merged.push([x, y, contour]);
    }
  }
  return merged;
}

// A Hold shrinks along its rails and can be split by crossing notes. Only
// compare the coordinate across the rails, even for a sideways Hold.
function followHolds(tracks, points, now) {
  // Keep a confirmed rail through occlusion. Isolated fragments still
  // need two closely spaced observations to establish a new Hold.
  const active = tracks.filter(t => {
    const age = now - t.seen;
    if (age <= (t.confirmed ? 500 : 100)) return true;
    // One of a pair of long rails can be behind a lane of other notes.
    return t.counted && age <= 1700 && tracks.some(other => other !== t && other.counted &&
      other.axis === t.axis && Math.abs(other.at - t.at) <= 400 && now - other.seen <= 500);
  });
  for (const [x, y, axis] of points || []) {
    const lane = axis === 2 ? y : x;
    const match = active.find(t => t.axis === axis && Math.abs(t.lane - lane) < 25);
    if (!match) active.push({ x, y, axis, lane, at: now, seen: now });
    else if (match.seen !== now) Object.assign(match, { lane, seen: now, confirmed: true });
  }
  return active;
}

function followDrags(tracks, points, now, minYellow) {
  const active = tracks.filter(t => now - t.seen <= 55);
  for (const [x, y, yellow, axis] of points || []) {
    const lane = axis === 2 ? y : x;
    const position = axis === 2 ? x : y;
    const match = active.find(t => t.axis === axis && Math.abs(t.lane - lane) < 14 &&
      Math.abs(t.position - position) < 35);
    if (!match) {
      active.push({ x, y, axis, lane, position, yellow, at: now, seen: now });
    } else if (match.seen !== now) {
      // A real trail fades while moving perpendicular to the note.
      const motion = Math.abs(match.position - position);
      if (motion >= 4 && motion > Math.abs(match.lane - lane) && match.yellow >= minYellow && match.yellow - yellow >= 6) {
        match.confirmed = true;
      }
      Object.assign(match, { lane, position, seen: now, yellow });
    }
  }
  return active;
}

class BreakTracker {
  constructor() {
    this.available = false;
    this.bad = 0;
    this.miss = 0;
    this.notes = new NoteTracker();
    this.inferred = 0;
    this.confirmedDrops = 0;
    this.red = [];
    this.fading = [];
    this.holds = [];
    this.drags = [];
    this.pendingRed = [];
    this.pendingFades = [];
    this.lastMark = -Infinity;
    this.lastMarkHits = null;
    this.lastRed = -Infinity;
    this.lastRedMark = null;
    this.lastBlank = -Infinity;
    this.lastScoreSeen = -Infinity;
    this.visibleCombo = 0;
    this.visibleHits = null;
    this.pendingBreak = null;
    this.unmatchedLoss = null;
    this.brokenPeak = false;
    this.lastColoredLine = -Infinity;
    this.scoreOnlyLoss = false;
  }

  get confirmedLosses() {
    return this.bad + Math.max(0, this.miss - this.inferred - Number(this.scoreOnlyLoss));
  }

  mergedLosses(position, visual = this.bad + this.miss) {
    if (!position) return visual;
    // A deficit observed at C belongs to the first C releases. Effects on
    // later IDs are disjoint, even if those notes have since closed too.
    let outside = 0;
    for (const effect of this.notes.effects.values()) {
      if (effect.index >= position.completed) outside++;
    }
    return Math.max(visual, position.losses + Math.min(visual, outside));
  }

  rollbackScore() {
    if (this.scoreOnlyLoss) {
      this.miss = Math.max(0, this.miss - 1);
      this.unmatchedLoss = null;
      this.brokenPeak = false;
      this.scoreOnlyLoss = false;
    }
    this.pendingBreak = null;
    this.pendingFades = [];
    this.notes.groups = [];
    this.notes.lastHits = null;
  }

  limitLosses(upper) {
    // Only unconfirmed trajectories can be revoked. A red bar or a real
    // combo reset can precede its chart window by several frames.
    const excess = Math.min(this.inferred, this.bad + this.miss - Math.max(upper, this.confirmedDrops));
    if (excess <= 0) return;
    this.inferred -= excess;
    this.miss -= excess;
    // A removed inference must not be debited again by a late effect.
    let removed = excess;
    for (const t of this.notes.tracks) {
      if (!removed || t.result !== 'miss') continue;
      t.result = 'expired';
      if (t.noteId) this.notes.results.set(t.noteId, 'expired');
      removed--;
    }
  }

  claim(mark, approach, effectKind) {
    const note = approach?.note ?? mark.note;
    const id = note?.id;
    const result = this.notes.results.get(id);
    if (result === 'bad' || result === 'hit' && !this.notes.unscoredPeer(approach) ||
        (result === 'fade' || this.notes.effects.has(id)) && effectKind !== 'bad') return false;
    if (approach?.result === 'hit') this.notes.swapHit(approach);
    // An effect can wait for combo confirmation past the inference delay.
    // Replace the previous estimate with the newly confirmed judgement.
    if (approach?.result === 'effect') {
      // A red bar can refine a Tap fade once. The fade already claimed the loss.
      if (approach.effectKind !== 'fade' || effectKind !== 'bad') return false;
      this.miss = Math.max(0, this.miss - 1);
    } else if (approach?.result === 'miss' || result === 'miss' || result === 'fade') {
      if (result !== 'fade') this.inferred = Math.max(0, this.inferred - 1);
      this.miss = Math.max(0, this.miss - 1);
    } else if (this.consumeLoss(mark.at)) {
      this.miss--;
    }
    if (approach) {
      this.notes.judge(approach, 'effect');
      if (approach.kind === TAP) approach.effectKind = effectKind;
    }
    if (id) {
      this.notes.results.set(id, effectKind ?? 'miss');
      this.notes.effects.set(id, { index: note.index, at: mark.at, x: mark.x, y: mark.y });
    }
    return true;
  }

  // A reset proves at least one loss, but doesn't identify its lane or
  // classification. Only one subsequent judgement can take that slot.
  consumeLoss(at) {
    const loss = this.unmatchedLoss;
    if (!loss || at < loss.at - 380 || at > loss.confirmedAt + 650) return false;
    this.unmatchedLoss = null;
    this.scoreOnlyLoss = false;
    return true;
  }

  observe(ocr, now, { combo, dropped, scoreVisible, streak, hits, peak, white, scoreIdle,
    stalled = scoreIdle && hits !== 0, useCvEffects = true, chart, chartLosses = 0 }) {
    const cv = useCvEffects && (Array.isArray(ocr.opencvRedCandidates) || Array.isArray(ocr.opencvFadeMarks));
    if (!Array.isArray(ocr.badMarks) && !cv) return;
    this.available = true;
    // A verified reset proves one loss. A late effect may change its
    // classification, so this is a floor on B + M, never an extra Miss.
    if (dropped) this.confirmedDrops++;
    this.notes.setChart(chart);
    const tracking = Array.isArray(ocr.noteMarks);
    if (tracking) this.notes.observe(ocr.noteMarks, now);
    if (scoreVisible) this.lastScoreSeen = now;
    const blank = ocr.comboInk < 18 && (ocr.hasProgressBar || scoreVisible);
    const freshBreak = blank && now - this.lastBlank > 100;
    // A note crossing an existing red bar can split its mask into two
    // fragments. Preserve separate hits if a new combo reset was observed.
    const reds = mergeContours(ocr.badMarks || [], cv && ocr.opencvRedCandidates, true);
    const fades = mergeContours(ocr.fadeMarks || [], cv && ocr.opencvFadeMarks, false);
    const split = !freshBreak && reds.length > 1;
    const points = split ? joinFragments(this.red, reds, now) : reds;
    // Without scoring or a combo, fast repeats in the same lane can be
    // distinct misses even when the previous effect just disappeared.
    const lowHits = hits != null && hits < 3;
    const unscored = scoreIdle && this.miss > 0 && !this.visibleCombo && !combo && now - this.lastScoreSeen <= 350;
    const repeatedLoss = unscored && (blank || lowHits);
    const bad = newMarks(this.red, points, now, false, 200);
    const fade = newMarks(this.fading, fades, now, true, repeatedLoss ? 60 : 125);
    this.red = bad.tracks;
    this.fading = fade.tracks;
    this.holds = followHolds(this.holds, ocr.holdMarks, now);
    this.drags = followDrags(this.drags, ocr.dragMarks, now, repeatedLoss ? 50 : 60);
    this.pendingRed.push(...bad.added);
    this.pendingRed = this.pendingRed.filter(mark => now - mark.seen <= 650);
    for (const mark of fade.added) {
      mark.streak = streak;
      mark.hits = hits;
      mark.duringBreak = now - this.lastBlank <= 650;
      mark.afterRestart = this.visibleCombo >= 3 && this.visibleCombo * 2 <= streak;
      this.pendingFades.push(mark);
    }
    this.pendingFades = this.pendingFades.filter(mark => now - mark.at <= 460);

    // If the new streak includes every hit since the last effect, the
    // confirmation belongs to that loss even after a long OCR gap.
    // A Bad may appear one hit before the HUD updates the old streak.
    const redOverlap = this.lastRed >= this.lastMark - 100 && this.bad > 0;
    const sameLoss = this.lastMarkHits != null && hits != null && hits >= this.lastMarkHits &&
      hits - this.lastMarkHits <= streak + Number(redOverlap);
    const firstBrokenPeak = hits != null && peak != null && peak < hits && !this.brokenPeak;
    if (firstBrokenPeak) this.brokenPeak = true;
    if (ocr.lineColor === 'gold' || ocr.lineColor === 'cyan') this.lastColoredLine = now;
    const protectedLine = !white && !this.miss && !this.bad && now - this.lastColoredLine <= 250;
    if (combo >= 3 && combo === hits && !white && !dropped && !this.bad) {
      this.pendingFades = this.pendingFades.filter(mark => !mark.protected && !protectedLine);
    }
    if (this.visibleCombo && blank && !this.pendingBreak) {
      this.pendingBreak = { at: now, before: this.visibleCombo, hits: this.visibleHits };
    }
    // The score may already have advanced in the first obscured frame.
    // Only compare against the hit count paired with the last visible HUD.
    const pending = this.pendingBreak;
    const added = hits != null && pending?.hits != null ? hits - pending.hits : null;
    const resumed = pending && combo >= pending.before && (added == null || combo - pending.before === added);
    const shorter = pending && combo >= 3 && (combo * 2 <= pending.before ||
      (added != null && combo <= added && combo !== pending.before + added));
    // Once a new streak has grown, its own interruption is independent
    // even if an earlier reset is still waiting for a delayed effect.
    const newStreak = pending && pending.hits != null && this.lastMarkHits != null && pending.hits > this.lastMarkHits;
    const unseenDrop = (dropped && (!sameLoss || newStreak)) || (firstBrokenPeak && !this.bad && !this.miss) ||
      shorter || (pending && white && !resumed && !this.bad && !this.miss);
    if (resumed && !unseenDrop) this.pendingBreak = null;
    if (blank) this.lastBlank = now;
    const awaitingEffect = this.pendingBreak && blank;
    if (this.unmatchedLoss && (newStreak || now - this.unmatchedLoss.confirmedAt > 650)) this.unmatchedLoss = null;
    const emptyCombo = !combo && (now - this.lastBlank <= 100 || repeatedLoss);
    const interrupted = unseenDrop || emptyCombo || awaitingEffect;
    if (this.scoreOnlyLoss && (white || shorter || dropped)) this.scoreOnlyLoss = false;
    // Red artwork can outlive the blank. After the streak returns accept
    // only a correction of an existing loss, never another interruption.
    if (interrupted || this.unmatchedLoss || (combo && this.miss) || chartLosses || this.notes.chart || cv && tracking) {
      this.pendingRed = this.pendingRed.filter(mark => {
        if (!unseenDrop && now - mark.seen > 250) return false;
        const approach = this.notes.findApproach(TAP, mark);
        if (stalled && !combo && (hits !== 0 || tracking || mark.contour)) {
          if (!approach || approach.moves < 4 || approach.full < 3 || approach.forward < 100) return false;
          if (mark.seen === mark.at && approach.result !== 'miss') return now - mark.at < 100;
        }
        mark.note ??= this.notes.effectNote(TAP, mark, now, approach);
        if (this.notes.chart && !mark.note) return false;
        if (mark.contour && !unseenDrop && !this.unmatchedLoss) {
          const strongTap = approach && approach.moves >= 4 && approach.forward >= 90;
          if (!strongTap && !(mark.contour.redness >= 60 && (approach || mark.note?.id))) return now - mark.at < 160;
        }
        const correction = approach?.effectKind === 'fade' || (this.inferred &&
          (approach?.result === 'miss' || approach?.result === 'hit'));
        if (!interrupted && !this.unmatchedLoss && !correction && !mark.note?.id &&
            (!approach || protectedLine || !this.miss && !chartLosses)) return true;
        // A rotating line carries a single red bar through several lanes.
        // A distinct Tap, a simultaneous bar or a new reset keeps its slot.
        const prior = this.lastRedMark;
        if (prior && !unseenDrop && !approach && mark.at > prior.seen && mark.at - prior.at <= 240 &&
            Math.hypot(mark.x - prior.x, mark.y - prior.y) <= 15 + (mark.at - prior.seen) * 0.5) {
          this.lastRedMark = mark;
          return false;
        }
        if (!this.claim(mark, approach, 'bad')) return false;
        this.bad++;
        this.lastRedMark = mark;
        this.lastRed = Math.max(this.lastRed, mark.at);
        this.lastMark = now;
        return false;
      });
    }
    if (interrupted) {
      this.confirmFades(now, streak, unseenDrop, hits, protectedLine, white, scoreIdle);
      // A release often occurs during hit effects. While scoring, require
      // a fresh interruption so artwork cannot add to a previous loss.
      const freshLoss = this.unmatchedLoss || ((awaitingEffect || unseenDrop) && this.lastMark < (this.pendingBreak?.at ?? now) - 100);
      const requireHead = !scoreIdle && !freshLoss;
      // Moving gold lines can fade across lanes just like missed Drags.
      // Before the first loss, require a matching note or a combo break.
      const verifyDrag = tracking && !white && !freshLoss && !this.bad && !this.miss;
      for (const note of [...this.holds, ...this.drags]) {
        if (!note.confirmed || note.counted || now - note.seen > 55 || now - note.at > 120) continue;
        const kind = note.position == null ? HOLD : DRAG;
        if (protectedLine && !unseenDrop && !chartLosses && (kind === DRAG || tracking || ocr.goldPx || ocr.cyanPx)) continue;
        const approach = this.notes.findApproach(kind, note);
        if (requireHead && !approach) continue;
        // Reject fragments before claiming a provisional loss. A moving
        // judgement line can carry one dim rail through several lanes.
        note.counted = true;
        if (approach?.result === 'effect') continue;
        if (kind === DRAG && verifyDrag && !approach) continue;
        if (tracking && kind === HOLD && !approach && this.holds.some(other =>
          other !== note && other.counted && other.axis === note.axis &&
          note.at > other.at && note.at - other.seen < 160)) continue;
        note.note = this.notes.effectNote(kind, note, now, approach);
        if (this.notes.chart && !note.note || !this.claim(note, approach)) continue;
        this.miss++;
        this.lastMark = now;
      }
    }

    if (tracking) {
      // Scrolling notes intermittently cover the blank combo area. Look
      // back across frames, but never infer during a stale capture.
      const idle = unscored && (lowHits || now - this.lastBlank <= 300);
      const missing = this.notes.finish(now, hits, idle, ocr.fieldHeight, {
        dropped: unseenDrop, pending: this.pendingBreak && !protectedLine,
        blank, protectedLine
      });
      if (missing) {
        for (const track of this.notes.missing) {
          if (!this.consumeLoss(track.seen)) this.miss++;
        }
        this.inferred += missing;
        this.lastMark = now;
      }
    }

    if (blank || unseenDrop) this.visibleCombo = 0;
    if (!blank && combo >= 3) {
      this.visibleCombo = combo;
      this.visibleHits = hits;
    }
    // No timeout alone turns a hidden combo into a Miss. Strong evidence
    // is irreversible, even when the next streak catches up with the old.
    if (unseenDrop && this.lastMark !== now) {
      this.miss++;
      this.scoreOnlyLoss = Boolean(firstBrokenPeak && !shorter && !dropped && !white);
      this.lastMark = now;
      this.unmatchedLoss = { at: pending?.at ?? now, confirmedAt: now };
    }
    if (this.lastMark === now) {
      // An effect can cover the score. Keep the hit count just before the
      // blank so the next legible streak can corroborate the same break.
      this.lastMarkHits = hits ?? pending?.hits ?? this.notes.lastHits ?? this.visibleHits;
      this.pendingBreak = null;
    }
  }

  confirmFades(now, streak, unseenDrop, hits, protectedLine, white, scoreIdle) {
    const waiting = [];
    const previous = this.lastMark;
    const hasTrail = this.pendingFades.some(mark => mark.paired || mark.seen > mark.at);
    for (const mark of this.pendingFades) {
      if (mark.x < 30 || mark.x > 610) continue;
      // Brief blue rims also occur on successful hits. A still-growing
      // streak rules out a stale flash outside a burst of losses.
      const weak = !mark.paired && mark.seen - mark.at < 40;
      if (mark.contour && weak) {
        waiting.push(mark);
        continue;
      }
      mark.protected ||= protectedLine;
      if (mark.protected && !white && !unseenDrop) {
        if (hits != null && mark.hits != null && hits > mark.hits) continue;
        const persistent = mark.paired || mark.seen - mark.at >= 80;
        const stalled = hits === mark.hits && (scoreIdle || now - mark.at >= 120);
        if (!persistent || !stalled) {
          waiting.push(mark);
          continue;
        }
      }
      // An earlier flash can be a late successful hit. A synchronized
      // advancing streak across it rules out an additional interruption.
      if (!mark.paired && this.visibleCombo >= 8 && this.visibleCombo === streak &&
          mark.hits != null && hits - mark.hits >= 2 && hits - mark.hits === streak - mark.streak &&
          now - mark.at >= 125) continue;
      if (!mark.paired && mark.seen === mark.at && !unseenDrop && !mark.duringBreak &&
          this.visibleCombo >= 3 && mark.hits != null && hits - mark.hits >= 3) continue;
      // A lone flash outside the break can coincide with a real trail
      // while the combo is still advancing or has already restarted.
      if (hasTrail && !mark.paired && mark.seen === mark.at) {
        if (this.visibleCombo > mark.streak && streak > mark.streak && now - mark.at > 200) continue;
        if (unseenDrop && this.visibleCombo >= 3 && this.visibleCombo < streak) continue;
      }
      // The lower combo may already be visible while the reader verifies
      // the reset. A single flash in that new streak is too late for it.
      if (weak && unseenDrop && mark.afterRestart && mark.seen === mark.at) continue;
      if (weak && !unseenDrop && !mark.duringBreak && streak > mark.streak && now - mark.at > 200) continue;
      if (weak && Math.abs(mark.at - this.lastRed) <= 100) continue;
      // Require another observation for a flash just after a loss. Take
      // simultaneous separate notes together, before updating lastMark.
      if (mark.at >= previous && mark.at - previous <= 100 && mark.seen === mark.at) {
        if (now - mark.at <= 100) waiting.push(mark);
        continue;
      }
      const approach = this.notes.findApproach(null, mark);
      mark.note = this.notes.effectNote(null, mark, now, approach);
      if (this.notes.chart && !mark.note) continue;
      if (mark.contour && !approach && !unseenDrop && !mark.note?.id) continue;
      if (!this.claim(mark, approach, 'fade')) continue;
      this.miss++;
      this.lastMark = now;
    }
    this.pendingFades = waiting;
  }
}

module.exports = { BreakTracker };
