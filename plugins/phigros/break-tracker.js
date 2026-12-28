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
    this.pendingBreak = null;
  }

  claim(kind, mark) {
    const approach = this.notes.findApproach(kind, mark);
    if (!approach) return false;
    // An effect can wait for combo confirmation past the inference delay.
    // Replace the previous estimate with the newly confirmed judgement.
    if (approach.result === 'miss') {
      this.inferred--;
      this.miss--;
    }
    approach.result = 'effect';
    return true;
  }

  observe(ocr, now, { combo, dropped, scoreVisible, streak, hits, scoreIdle }) {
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
    const unseenDrop = dropped && !sameLoss && now - this.lastBlank > 650;
    if (blank) this.lastBlank = now;
    const awaitingEffect = this.pendingBreak && now - this.pendingBreak.at <= 240 &&
      (this.pendingBreak.confirmed || (blank && now > this.pendingBreak.at));
    const emptyCombo = !combo && (now - this.lastBlank <= 100 || repeatedLoss);
    if (unseenDrop || emptyCombo || awaitingEffect) {
      // Red artwork during a Hold can look like a Bad bar for several
      // frames. Require an interruption of the combo for either effect.
      const reds = this.pendingRed.filter(mark => unseenDrop || now - mark.seen <= 250);
      if (reds.length) {
        for (const mark of reds) this.claim(TAP, mark);
        this.bad += reds.length;
        this.pendingRed = [];
        this.lastRed = Math.max(...reds.map(mark => mark.at));
        this.lastMark = now;
      }
      this.confirmFades(now, streak, unseenDrop, hits);
      // A release often occurs during hit effects. While scoring, require
      // a fresh interruption so artwork cannot add to a previous loss.
      const freshLoss = (awaitingEffect || unseenDrop || (blank && this.visibleCombo)) &&
        this.lastMark < (this.pendingBreak?.at ?? now) - 100;
      const parallelHold = tracking && blank && hits != null && hits === this.lastMarkHits &&
        this.holds.some(h => h.counted && now - h.at <= 400);
      const requireHead = !scoreIdle && !freshLoss;
      // Moving gold lines can fade across lanes just like missed Drags.
      // Before the first loss, require a matching note or a combo break.
      const verifyDrag = tracking && !freshLoss && !this.bad && !this.miss;
      if (!requireHead || parallelHold) {
        for (const note of [...this.holds, ...this.drags]) {
          if (!note.confirmed || note.counted || now - note.seen > 55 || now - note.at > 120) continue;
          const kind = note.position == null ? HOLD : DRAG;
          if (requireHead && kind !== HOLD) continue;
          const approach = this.claim(kind, note);
          if (requireHead && !approach) continue;
          // Consume a rejected fragment too. A real loss in another lane
          // must not make the same fragment eligible on the next frame.
          note.counted = true;
          if (kind === DRAG && verifyDrag && !approach) continue;
          // A moving judgement line can carry the same dim Hold through
          // several lanes. Separate heads still count independently.
          if (tracking && kind === HOLD && !approach && this.holds.some(other =>
            other !== note && other.counted && other.axis === note.axis &&
            note.at > other.at && note.at - other.seen < 160)) continue;
          this.miss++;
          this.lastMark = now;
        }
      }
      if (this.lastMark === now) this.lastMarkHits = hits;
    }

    if (tracking) {
      // Scrolling notes intermittently cover the blank combo area. Look
      // back across frames, but never infer during a stale capture.
      const idle = unscored && (lowHits || now - this.lastBlank <= 300);
      const missing = this.notes.finish(now, hits, idle, ocr.fieldHeight);
      if (missing) {
        this.miss += missing;
        this.inferred += missing;
        this.lastMark = now;
        this.lastMarkHits = hits;
      }
    }

    // A break with no captured effect (e.g. a released Hold) can only
    // establish one loss. Give delayed visual evidence time to arrive.
    if (this.visibleCombo && (blank || unseenDrop) && !this.pendingBreak) {
      this.pendingBreak = { at: now, before: this.visibleCombo, hits, confirmed: unseenDrop, fromDrop: unseenDrop };
    }
    if (blank) this.visibleCombo = 0;
    else if (combo >= 3) this.visibleCombo = combo;
    const pending = this.pendingBreak;
    if (!pending) return;
    // At low frame rates the empty combo area may be visible only once.
    // A much shorter streak on return also confirms the interruption.
    const elapsed = now - pending.at;
    if (elapsed > 0 && elapsed <= 650 && (blank || dropped || (combo >= 3 && combo * 2 <= pending.before))) {
      pending.confirmed = true;
    }
    // An occluded HUD can be blank for several frames. A recovered
    // streak longer than the entire gap rules out a reset in that gap.
    const continued = !pending.fromDrop && !dropped && combo >= pending.before &&
      hits != null && pending.hits != null && hits >= pending.hits && combo > hits - pending.hits;
    if (continued || this.lastMark >= pending.at - 380) this.pendingBreak = null;
    else if (pending.confirmed && elapsed >= 240) {
      this.miss++;
      this.lastMark = now;
      this.lastMarkHits = hits;
      this.pendingBreak = null;
    } else if (elapsed > 650) {
      this.pendingBreak = null;
    }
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
      this.claim(null, mark);
      this.miss++;
      this.lastMark = now;
    }
    this.pendingFades = waiting;
  }
}

module.exports = { BreakTracker };
