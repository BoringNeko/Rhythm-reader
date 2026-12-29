'use strict';

const { NoteTracker, TAP, DRAG, HOLD } = require('./note-tracker');

// Positions use the worker's 640-wide coordinate system. A single effect
// persists across frames, and the two halves of a Flick can appear separately.
function newMarks(tracks, points, now, fading, lifetime) {
  const active = tracks.filter(t => now - t.seen <= lifetime);
  const added = [];
  for (const [x, y] of points) {
    const match = active.find(t => {
      const dx = Math.abs(t.x - x), dy = Math.abs(t.y - y);
      if (fading) return dx < 53 && dy < 53;
      const elapsed = now - t.seen;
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
      } else if (fading && Math.abs(match.x - x) >= 25 && Math.abs(match.y - y) <= 6) {
        // Two aligned halves of a Flick are evidence even in a short flash.
        match.paired = true;
      }
    } else {
      const track = { x, y, at: now, seen: now };
      active.push(track);
      added.push(track);
    }
  }
  return { tracks: active, added };
}

function joinFragments(tracks, points, now) {
  const merged = [];
  for (const [x, y] of points) {
    const part = merged.find(([px, py]) => Math.abs(x - px) < 40 && Math.abs(y - py) < 6 &&
      tracks.some(t => now - t.seen <= 100 && Math.abs(t.x - (px + x) / 2) < 15 && Math.abs(t.y - y) < 10));
    if (part) {
      part[0] = (part[0] + x) / 2;
      part[1] = (part[1] + y) / 2;
    } else {
      merged.push([x, y]);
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
    this.red = [];
    this.fading = [];
    this.holds = [];
    this.drags = [];
    this.pendingRed = [];
    this.pendingFades = [];
    this.lastMark = -Infinity;
    this.lastMarkHits = null;
    this.lastRed = -Infinity;
    this.lastBlank = -Infinity;
    this.lastScoreSeen = -Infinity;
    this.visibleCombo = 0;
    this.visibleHits = null;
    this.pendingBreak = null;
    this.unmatchedLoss = null;
    this.brokenPeak = false;
    this.lastColoredLine = -Infinity;
  }

  claim(mark, approach, effectKind) {
    if (approach?.result === 'hit') this.notes.swapHit(approach);
    // An effect can wait for combo confirmation past the inference delay.
    // Replace the previous estimate with the newly confirmed judgement.
    if (approach?.result === 'effect') {
      // A red bar can refine a Tap fade once. The fade already claimed the loss.
      if (approach.effectKind !== 'fade' || effectKind !== 'bad') return false;
      this.miss--;
    } else if (approach?.result === 'miss') {
      this.inferred--;
      this.miss--;
    } else if (this.consumeLoss(mark.at)) {
      this.miss--;
    }
    if (approach) {
      this.notes.judge(approach, 'effect');
      if (approach.kind === TAP) approach.effectKind = effectKind;
    }
    return true;
  }

  // A reset proves at least one loss, but doesn't identify its lane or
  // classification. Only one subsequent judgement can take that slot.
  consumeLoss(at) {
    const loss = this.unmatchedLoss;
    if (!loss || at < loss.at - 380 || at > loss.confirmedAt + 650) return false;
    this.unmatchedLoss = null;
    return true;
  }

  observe(ocr, now, { combo, dropped, scoreVisible, streak, hits, peak, white, scoreIdle }) {
    if (!Array.isArray(ocr.badMarks)) return;
    this.available = true;
    const tracking = Array.isArray(ocr.noteMarks);
    if (tracking) this.notes.observe(ocr.noteMarks, now);
    if (scoreVisible) this.lastScoreSeen = now;
    const blank = ocr.comboInk < 18 && (ocr.hasProgressBar || scoreVisible);
    const freshBreak = blank && now - this.lastBlank > 100;
    // A note crossing an existing red bar can split its mask into two
    // fragments. Preserve separate hits if a new combo reset was observed.
    const split = !freshBreak && ocr.badMarks.length > 1;
    const points = split ? joinFragments(this.red, ocr.badMarks, now) : ocr.badMarks;
    // Without scoring or a combo, fast repeats in the same lane can be
    // distinct misses even when the previous effect just disappeared.
    const lowHits = hits != null && hits < 3;
    const unscored = scoreIdle && this.miss > 0 && !this.visibleCombo && !combo && now - this.lastScoreSeen <= 350;
    const repeatedLoss = unscored && (blank || lowHits);
    const bad = newMarks(this.red, points, now, false, 200);
    const fade = newMarks(this.fading, ocr.fadeMarks || [], now, true, repeatedLoss ? 60 : 125);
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
    // Red artwork can outlive the blank. After the streak returns accept
    // only a correction of an existing loss, never another interruption.
    if (interrupted || this.unmatchedLoss || (combo && this.miss)) {
      this.pendingRed = this.pendingRed.filter(mark => {
        if (!unseenDrop && now - mark.seen > 250) return false;
        const approach = this.notes.findApproach(TAP, mark);
        const correction = approach?.effectKind === 'fade' || (this.inferred &&
          (approach?.result === 'miss' || approach?.result === 'hit'));
        if (!interrupted && !this.unmatchedLoss && !correction) return true;
        if (!this.claim(mark, approach, 'bad')) return false;
        this.bad++;
        this.lastRed = Math.max(this.lastRed, mark.at);
        this.lastMark = now;
        this.lastMarkHits = hits;
        return false;
      });
    }
    if (interrupted) {
      this.confirmFades(now, streak, unseenDrop, hits);
      // A release often occurs during hit effects. While scoring, require
      // a fresh interruption so artwork cannot add to a previous loss.
      const freshLoss = this.unmatchedLoss || ((awaitingEffect || unseenDrop) && this.lastMark < (this.pendingBreak?.at ?? now) - 100);
      const requireHead = !scoreIdle && !freshLoss;
      // Moving gold lines can fade across lanes just like missed Drags.
      // Before the first loss, require a matching note or a combo break.
      const verifyDrag = tracking && !freshLoss && !this.bad && !this.miss;
      for (const note of [...this.holds, ...this.drags]) {
        if (!note.confirmed || note.counted || now - note.seen > 55 || now - note.at > 120) continue;
        const kind = note.position == null ? HOLD : DRAG;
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
        this.claim(note, approach);
        this.miss++;
        this.lastMark = now;
      }
      if (this.lastMark === now) this.lastMarkHits = hits;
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
        this.lastMarkHits = hits;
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
      this.lastMark = now;
      this.lastMarkHits = hits;
      this.unmatchedLoss = { at: pending?.at ?? now, confirmedAt: now };
    }
    if (this.lastMark === now) this.pendingBreak = null;
  }

  confirmFades(now, streak, unseenDrop, hits) {
    const waiting = [];
    const previous = this.lastMark;
    const hasTrail = this.pendingFades.some(mark => mark.paired || mark.seen > mark.at);
    for (const mark of this.pendingFades) {
      if (mark.x < 30 || mark.x > 610) continue;
      // Brief blue rims also occur on successful hits. A still-growing
      // streak rules out a stale flash outside a burst of losses.
      const weak = !mark.paired && mark.seen - mark.at < 40;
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
      if (!this.claim(mark, this.notes.findApproach(null, mark), 'fade')) continue;
      this.miss++;
      this.lastMark = now;
    }
    this.pendingFades = waiting;
  }
}

module.exports = { BreakTracker };
