'use strict';

// PhiVisionFast supplies [kind, x, y, angle, span, strength] in 640-wide
// coordinates. The angle describes the long axis, modulo 180 degrees.
const TAP = 5, FLICK = 6, DRAG = 7, HOLD = 8;
const RAD = Math.PI / 180;
const HOLD_GAP = 360;
const HOLD_RELEASE = 400;
const HOLD_TAIL = 2200;
const HIT_WINDOW = 100;

function angleGap(a, b) {
  const gap = Math.abs(a - b);
  return Math.min(gap, 180 - gap);
}

// Weak or cropped cores can maintain identity through interference, but
// cannot independently establish that a whole note approached the line.
function fullCore(point) {
  const minimum = point.kind === DRAG ? 115 : point.kind === HOLD ? 242 : 225;
  return point.span >= 53 && point.strength >= minimum;
}

function detections(marks) {
  const points = [];
  const parts = [];
  for (const [kind, x, y, angle, span, strength] of marks) {
    const point = { kind, x, y, angle, span, strength };
    if (kind === FLICK || span < 45) {
      // A Flick has two coloured bars separated by a lightning bolt.
      // A crossing judgement line can split a Tap or Drag in the same way.
      const cos = Math.cos(angle * RAD), sin = Math.sin(angle * RAD);
      const index = parts.findIndex(p => {
        if (p.kind !== kind || angleGap(p.angle, angle) > 10) return false;
        const dx = x - p.x, dy = y - p.y;
        const offset = Math.abs(dx * cos + dy * sin);
        return Math.abs(dx * sin - dy * cos) < 5 && Math.abs(offset - (kind === FLICK ? 40 : 35)) <= 7;
      });
      if (index < 0) {
        parts.push(point);
        continue;
      }
      const [pair] = parts.splice(index, 1);
      point.x = (x + pair.x) / 2;
      point.y = (y + pair.y) / 2;
      point.span = (span + pair.span) / 2 + Math.hypot(x - pair.x, y - pair.y);
      point.strength = Math.max(strength, pair.strength);
    }
    points.push(point);
  }
  return points;
}

function matchCost(track, point, now) {
  if (track.kind !== point.kind) return Infinity;
  const dt = now - track.seen;
  const turn = angleGap(track.angle, point.angle);
  if (turn > 12 + dt * 0.28) return Infinity;
  const dx = point.x - track.x, dy = point.y - track.y;
  // Once held, the head can stop at the line while the rails shrink.
  // Extrapolating approach speed through a cover would lose its identity.
  if (track.kind === HOLD && (dt > 55 || (track.moves && Math.hypot(dx, dy) <= 6))) {
    const lane = Math.abs(dx * Math.cos(point.angle * RAD) + dy * Math.sin(point.angle * RAD));
    const distance = Math.hypot(dx, dy);
    // A new head approaching from behind in the same lane starts a new Hold.
    if (distance > 55 && dx * track.vx + dy * track.vy < -0.25 * distance) return Infinity;
    if (turn > 20 || lane > 24 || distance > 50 + dt * 1.15) return Infinity;
    return lane * 2 + turn + Math.min(distance, Math.hypot(dx - track.vx * dt, dy - track.vy * dt)) + dt * 0.12;
  }
  const ex = dx - track.vx * dt, ey = dy - track.vy * dt;
  const lateral = Math.abs(ex * Math.cos(point.angle * RAD) + ey * Math.sin(point.angle * RAD));
  const distance = Math.hypot(ex, ey);
  const initialSpeed = track.kind === HOLD ? 1.3 : 1.05;
  const tolerance = 27 + dt * (track.moves ? 0.55 : initialSpeed) + turn * 3;
  // When one side is covered the centroid can shift along the note.
  const partial = point.span < 53 || track.span < 53;
  if (distance > tolerance || lateral > (partial ? 22 : 13) + dt * 0.35 + turn * 3) return Infinity;
  return distance + lateral + turn + dt * 0.12;
}

function update(track, point, now) {
  const dt = now - track.seen;
  const dx = point.x - track.x, dy = point.y - track.y;
  if (dt > 0 && (Math.abs(dx) + Math.abs(dy) > 2)) {
    // Duplicate video frames are common. Estimate speed over the time
    // since the last movement, including those repeated frames.
    const elapsed = Math.max(12, now - track.movedAt);
    const weight = track.moves ? Math.min(0.65, elapsed / 90) : 1;
    track.vx += (dx / elapsed - track.vx) * weight;
    track.vy += (dy / elapsed - track.vy) * weight;
    track.movedAt = now;
    track.moves++;
    track.travel += Math.hypot(dx, dy);
    track.forward += Math.abs(dy * Math.cos(point.angle * RAD) - dx * Math.sin(point.angle * RAD));
  }
  if (fullCore(point)) track.full++;
  if (track.kind === HOLD && track.moves >= 4 && track.forward >= 100 && track.full >= 3) {
    track.holdState = 'holding';
    track.waitingTail = false;
  }
  track.interrupted = false;
  Object.assign(track, point, { seen: now });
}

function inField(t, height) {
  return height && t.x >= 38 && t.x <= 602 && t.y >= 30 && t.y <= height - 30;
}

function approached(t, height) {
  return inField(t, height) && t.moves >= 5 && t.full >= 4 && t.seen - t.at >= 125 &&
    t.forward >= 160 && t.forward >= 0.65 * t.travel;
}

class NoteTracker {
  constructor() {
    this.tracks = [];
    this.nextId = 1;
    this.lastFrame = -Infinity;
    this.lastHits = null;
    this.lastHitsAt = -Infinity;
    this.groups = [];
  }

  observe(marks, now) {
    if (now === this.lastFrame) return;
    if (now - this.lastFrame > 150 || now < this.lastFrame) {
      // Preserve only re-identifiable Holds across a short capture gap.
      this.tracks = this.tracks.filter(t => t.kind === HOLD && now > t.seen && now - t.seen <= HOLD_GAP);
      this.groups = [];
      if (!this.tracks.length) this.lastHits = null;
    }
    this.lastFrame = now;
    const points = detections(marks);
    const pairs = [];
    for (const track of this.tracks) {
      if (track.result || now - track.seen > (track.kind === HOLD ? HOLD_GAP : 130)) continue;
      for (const point of points) {
        const cost = matchCost(track, point, now);
        if (Number.isFinite(cost)) pairs.push({ cost, track, point });
      }
    }
    // Each observed note and each identity can be used once per frame.
    pairs.sort((a, b) => a.cost - b.cost);
    const used = new Set();
    for (const { track, point } of pairs) {
      if (track.seen === now || used.has(point)) continue;
      used.add(point);
      update(track, point, now);
    }
    for (const point of points) {
      if (used.has(point)) continue;
      const track = { ...point, id: this.nextId++, at: now, seen: now, movedAt: now,
        vx: 0, vy: 0, moves: 0, travel: 0, forward: 0, full: Number(fullCore(point)), judged: false };
      if (point.kind === HOLD) track.holdState = 'approaching';
      this.tracks.push(track);
    }
    this.tracks = this.tracks.filter(t => now - t.seen <= (t.kind === HOLD ? HOLD_TAIL + 100 : 650));
  }

  judge(track, result) {
    track.result = result;
    track.judged = true;
    if (track.kind === HOLD) track.holdState = result === 'hit' ? 'completed' : 'missed';
  }

  // After an ambiguous chord has closed, a delayed effect can identify
  // the other lane as the hit. Transfer the original credit, never mint one.
  unscoredPeer(track) {
    return track.chord && this.tracks.find(t => (!t.result || t.result === 'miss') &&
      track.chord.includes(t.id) && Math.abs(t.seen - track.seen) <= HIT_WINDOW);
  }

  swapHit(track) {
    const other = this.unscoredPeer(track);
    if (!other) return;
    track.result = other.result;
    this.judge(other, 'hit');
    other.scoredAt = track.scoredAt;
    other.chord = track.chord;
    delete track.chord;
    delete track.scoredAt;
  }

  // Associate a judgement effect with one approach. A Hold's dim body
  // lies behind its head, so compare lanes instead of centre points.
  findApproach(kind, { x, y, at, seen = at, axis }) {
    let best, previousEffect, min = Infinity, minEffect = Infinity;
    for (const t of this.tracks) {
      // A delayed combo confirmation may still identify an expired track.
      if (t.moves < 2 || t.at >= at || (kind ? kind !== t.kind : t.kind > FLICK)) continue;
      if (t.result === 'hit' && !this.unscoredPeer(t)) continue;
      const age = t.seen > at ? Math.min(0, seen - t.seen) : at - t.seen;
      const tapEffect = t.kind === TAP && t.result === 'effect';
      const late = t.result === 'miss' || t.result === 'hit' || tapEffect || t.waitingTail;
      const dx = x - t.x, dy = y - t.y;
      let distance = Math.hypot(dx, dy);
      if (kind === HOLD) {
        if ((angleGap(t.angle, 0) < 45) !== (axis === 1) || t.forward < 100 || t.moves < 4) continue;
        distance = Math.abs(axis === 1 ? dx : dy) * 2;
        // The same rail may reappear after its visual effect has expired.
        // A distinct approaching head in this lane takes precedence.
        if (t.result === 'effect' && distance < 50 && age <= HOLD_TAIL) previousEffect = t;
      }
      const maxAge = kind === HOLD ? (late ? HOLD_TAIL : HOLD_RELEASE) : (late ? 480 : 135);
      if (age < -35 || age > maxAge) continue;
      const cost = distance + Math.abs(age) * (late ? 0.035 : kind === HOLD ? 0.14 : 0.25);
      if (cost > 85) continue;
      if (tapEffect && cost < minEffect) {
        previousEffect = t;
        minEffect = cost;
      } else if (t.result !== 'effect' && cost < min) {
        best = t;
        min = cost;
      }
    }
    // Prefer a fresh approach. Among closed chord lanes use the closest match.
    if (best && (!best.result || min <= minEffect)) return best;
    return previousEffect;
  }

  allocate(now, hits, height) {
    const delta = hits != null && this.lastHits != null ? hits - this.lastHits : 0;
    if (delta > 0) {
      const window = Math.min(500, Math.max(HIT_WINDOW, now - this.lastHitsAt));
      const tracks = this.tracks.filter(t => {
        const limit = t.kind === HOLD ? (t.waitingTail ? HOLD_TAIL : HOLD_RELEASE) : window;
        return !t.result && now - t.seen <= limit && t.moves >= 2 && t.full >= 2 && inField(t, height);
      });
      if (tracks.length) this.groups.push({ at: now, tracks, hits: delta, assigned: 0 });
    }
    if (hits != null) {
      this.lastHits = hits;
      this.lastHitsAt = now;
    }
    // Reserve hits until effects and continued motion distinguish the
    // members of a chord. A live Hold never consumes a Tap's score.
    for (const group of this.groups) {
      const candidates = group.tracks.filter(t => !t.result && t.seen <= group.at + 50);
      // A key already absent in the scoring frame precedes one still
      // approaching in the same lane, even at one frame of separation.
      const cost = t => Math.abs(t.seen - group.at) + (t.seen >= group.at ? HIT_WINDOW : 0) -
        Math.min(25, t.moves + t.forward / 20);
      candidates.sort((a, b) => Number(a.kind === HOLD) - Number(b.kind === HOLD) || cost(a) - cost(b));
      for (const t of candidates) {
        if (group.assigned === group.hits) break;
        if (now - t.seen < (t.kind === HOLD ? HOLD_GAP : 130)) break;
        this.judge(t, 'hit');
        t.scoredAt = group.at;
        if (group.tracks.length > group.hits) t.chord = group.tracks.map(other => other.id);
        group.assigned++;
      }
    }
    this.groups = this.groups.filter(g => g.assigned < g.hits && now - g.at <= HOLD_GAP + 150 &&
      g.tracks.some(t => !t.result && t.seen <= g.at + 50));
  }

  finish(now, hits, idle, height, { dropped, pending, blank, protectedLine } = {}) {
    this.allocate(now, hits, height);
    this.missing = [];
    for (const t of this.tracks) {
      if (t.result) continue;
      const age = now - t.seen;
      const hold = t.kind === HOLD;
      if (dropped && age <= (hold ? HOLD_RELEASE : 160)) t.interrupted = true;
      const interrupted = t.interrupted || pending;
      // Only the head is detected. During a normal sustained Hold it can
      // disappear a second or more before the tail awards any points.
      if (hold && age > 0 && t.holdState === 'holding') {
        t.holdState = 'suspected_release';
        t.waitingTail = protectedLine || (!blank && !interrupted && !idle);
      }
      if (t.waitingTail && !interrupted && age < HOLD_TAIL) continue;
      if (age < (hold ? HOLD_RELEASE : 160)) continue;
      if (hits == null && !idle && age < 500) continue;
      if (this.groups.some(g => g.tracks.includes(t) && t.seen <= g.at + 50)) continue;
      t.result = 'expired';
      if (!approached(t, height) || (protectedLine && !interrupted)) continue;
      // A lone moving core is common artwork. During active play only a
      // Hold or an unresolved chord can add a loss beyond the reset itself.
      const chord = this.tracks.some(other => other !== t && Math.abs(other.seen - t.seen) <= HIT_WINDOW &&
        approached(other, height) && (other.result || now - other.seen >= 60));
      if (!idle && (!(hold || chord) || !(blank || interrupted))) continue;
      this.judge(t, 'miss');
      this.missing.push(t);
    }
    return this.missing.length;
  }
}

module.exports = { NoteTracker, TAP, FLICK, DRAG, HOLD };
