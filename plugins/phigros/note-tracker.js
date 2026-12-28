'use strict';

// PhiVisionFast supplies [kind, x, y, angle, span, strength] in 640-wide
// coordinates. The angle describes the long axis, modulo 180 degrees.
const TAP = 5, FLICK = 6, DRAG = 7, HOLD = 8;
const RAD = Math.PI / 180;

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
  const ex = dx - track.vx * dt, ey = dy - track.vy * dt;
  const lateral = Math.abs(ex * Math.cos(point.angle * RAD) + ey * Math.sin(point.angle * RAD));
  const distance = Math.hypot(ex, ey);
  const tolerance = 27 + dt * (track.moves ? 0.55 : 1.05) + turn * 3;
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
  Object.assign(track, point, { seen: now });
}

class NoteTracker {
  constructor() {
    this.tracks = [];
    this.nextId = 1;
    this.lastFrame = -Infinity;
    this.lastHits = null;
  }

  observe(marks, now) {
    if (now === this.lastFrame) return;
    if (now - this.lastFrame > 150 || now < this.lastFrame) {
      this.tracks = [];
      this.lastHits = null;
    }
    this.lastFrame = now;
    const points = detections(marks);
    const pairs = [];
    for (const track of this.tracks) {
      if (track.result || now - track.seen > 130) continue;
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
      this.tracks.push({ ...point, id: this.nextId++, at: now, seen: now, movedAt: now,
        vx: 0, vy: 0, moves: 0, travel: 0, forward: 0, full: Number(fullCore(point)) });
    }
    this.tracks = this.tracks.filter(t => now - t.seen <= 500);
  }

  // Associate a judgement effect with one approach. A Hold's dim body
  // lies behind its head, so compare lanes instead of centre points.
  findApproach(kind, { x, y, at, axis }) {
    let best, min = Infinity;
    for (const t of this.tracks) {
      // A delayed combo confirmation may still identify an expired track.
      if (t.result === 'effect' || t.moves < 2 || t.at >= at || (kind ? kind !== t.kind : t.kind > FLICK)) continue;
      const age = at - t.seen;
      if (age < (kind === HOLD ? 0 : -35) || age > (kind === HOLD ? 340 : 135)) continue;
      const dx = x - t.x, dy = y - t.y;
      let distance = Math.hypot(dx, dy);
      if (kind === HOLD) {
        if ((Math.abs(t.angle) < 45) !== (axis === 1) || t.forward < 100 || t.moves < 4) continue;
        distance = Math.abs(axis === 1 ? dx : dy) * 2;
      }
      const cost = distance + Math.abs(age) * (kind === HOLD ? 0.14 : 0.25);
      if (cost < min && cost <= 85) {
        best = t;
        min = cost;
      }
    }
    return best;
  }

  finish(now, hits, idle, height) {
    const scored = hits != null && this.lastHits != null && hits > this.lastHits;
    if (hits != null) this.lastHits = hits;
    let missing = 0;
    for (const t of this.tracks) {
      if (t.result) continue;
      const age = now - t.seen;
      if (scored && age <= 100) t.scoredAt = now;
      if (age < (t.kind === HOLD ? 400 : 160)) continue;
      t.result = 'expired';
      if (!idle || !height || t.scoredAt >= t.seen - 50 || t.moves < 5 || t.full < 4 || t.seen - t.at < 125) continue;
      if (t.x < 38 || t.x > 602 || t.y < 30 || t.y > height - 30) continue;
      if (t.forward < 160 || t.forward < 0.65 * t.travel) continue;
      t.result = 'miss';
      missing++;
    }
    return missing;
  }
}

module.exports = { NoteTracker, TAP, FLICK, DRAG, HOLD };
