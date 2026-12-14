'use strict';
/*
 * Tiny Putt Daily — game logic + page UI.
 * Pure logic (physics, hole generation, scoring, storage) is separable:
 * in Node it is exported via module.exports; in the browser it also
 * drives the canvas UI at the bottom of this file.
 *
 * Plan rules implemented exactly:
 * - One daily hole per UTC calendar day, same worldwide (seeded by date).
 * - Drag back and release to putt in 1 tap; aim line + power bar.
 * - Ball rolls with fixed friction per step, bounces mirrored off walls,
 *   drops only if its centre is inside the cup radius at or below the
 *   cup speed limit. Fast putts lip out.
 * - Every hole is built from a stored solution (1-3 putts, 1-3 straight
 *   legs with wall bounces); replaying the stored solution always sinks.
 * - 2 free hints per hole, never sold. A hint shows the aim direction and
 *   power of the next solution putt, or says to play your own line.
 * - Restart is free and unlimited; a sink in fewer shots updates the
 *   saved best for the day, a worse sink does not.
 * - Share card only after a sink.
 */

// ---------------------------------------------------------------- constants
const FIELD_W = 400;
const FIELD_H = 560;
const BALL_R = 11;
const CUP_R = 14;
const CUP_SPEED_LIMIT = 3.4;   // at or below this speed a centred ball drops
const FRICTION = 0.08;         // speed lost per step
const MAX_SPEED = 20;          // strongest possible putt (speed units/step)
const MAX_STEPS = 8000;        // safety cap for one putt simulation
const HINTS_PER_HOLE = 2;
const HINT_ON_PATH_TOLERANCE = 10; // ball within this of a solution start = on path

const HELP_TEXT = 'Drag back, aim, let go. Slower putts drop. Fast putts lip out.';
const OFF_PATH_HINT_TEXT = 'You are off the solution path — play your own line.';
const SHARE_CHALLENGE = 'Can you do it in 1?';

// ---------------------------------------------------------------- rng / hash
function hashString(str) {
  // FNV-1a 32-bit
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- geometry
function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

function pointToRectDist(p, r) {
  const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.w));
  const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.h));
  return Math.hypot(dx, dy);
}

function pointToSegmentDist(p, a, b) {
  const vx = b.x - a.x, vy = b.y - a.y;
  const wx = p.x - a.x, wy = p.y - a.y;
  const len2 = vx * vx + vy * vy;
  let t = len2 === 0 ? 0 : (wx * vx + wy * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * vx), p.y - (a.y + t * vy));
}

function segmentToRectDist(a, b, r) {
  // 0 if the segment touches/crosses the rect, else the closest distance.
  const corners = [
    { x: r.x, y: r.y }, { x: r.x + r.w, y: r.y },
    { x: r.x, y: r.y + r.h }, { x: r.x + r.w, y: r.y + r.h },
  ];
  const inside = (p) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
  if (inside(a) || inside(b)) return 0;
  // segment vs each rect edge
  const edges = [[corners[0], corners[1]], [corners[1], corners[3]], [corners[3], corners[2]], [corners[2], corners[0]]];
  const segInt = (p1, p2, p3, p4) => {
    const d1 = (p2.x - p1.x) * (p3.y - p1.y) - (p2.y - p1.y) * (p3.x - p1.x);
    const d2 = (p2.x - p1.x) * (p4.y - p1.y) - (p2.y - p1.y) * (p4.x - p1.x);
    const d3 = (p4.x - p3.x) * (p1.y - p3.y) - (p4.y - p3.y) * (p1.x - p3.x);
    const d4 = (p4.x - p3.x) * (p2.y - p3.y) - (p4.y - p3.y) * (p2.x - p3.x);
    return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
  };
  for (const [c1, c2] of edges) if (segInt(a, b, c1, c2)) return 0;
  let m = Math.min(pointToRectDist(a, r), pointToRectDist(b, r));
  for (const c of corners) m = Math.min(m, pointToSegmentDist(c, a, b));
  return m;
}

// ---------------------------------------------------------------- physics
// One step: move, bounce (bounds + walls, mirrored), cup check, friction.
// Mutates and returns the ball {x, y, vx, vy, speed, sunk}.
function stepBall(hole, ball) {
  if (ball.speed <= 0 || ball.sunk) return ball;
  ball.x += ball.vx;
  ball.y += ball.vy;

  // green bounds — mirror the direction
  if (ball.x < BALL_R) { ball.x = BALL_R; ball.vx = Math.abs(ball.vx); }
  else if (ball.x > FIELD_W - BALL_R) { ball.x = FIELD_W - BALL_R; ball.vx = -Math.abs(ball.vx); }
  if (ball.y < BALL_R) { ball.y = BALL_R; ball.vy = Math.abs(ball.vy); }
  else if (ball.y > FIELD_H - BALL_R) { ball.y = FIELD_H - BALL_R; ball.vy = -Math.abs(ball.vy); }

  // internal walls — axis-aligned rectangles; push out on the smallest
  // penetration axis of the expanded box and mirror that velocity part.
  for (const w of hole.walls) {
    const ex = w.x - BALL_R, ey = w.y - BALL_R;
    const ew = w.w + 2 * BALL_R, eh = w.h + 2 * BALL_R;
    if (ball.x > ex && ball.x < ex + ew && ball.y > ey && ball.y < ey + eh) {
      const left = ball.x - ex, right = ex + ew - ball.x;
      const top = ball.y - ey, bottom = ey + eh - ball.y;
      const m = Math.min(left, right, top, bottom);
      if (m === left) { ball.x = ex; ball.vx = -Math.abs(ball.vx); }
      else if (m === right) { ball.x = ex + ew; ball.vx = Math.abs(ball.vx); }
      else if (m === top) { ball.y = ey; ball.vy = -Math.abs(ball.vy); }
      else { ball.y = ey + eh; ball.vy = Math.abs(ball.vy); }
    }
  }

  // cup catch: centre inside the cup radius and slow enough
  if (Math.hypot(ball.x - hole.cup.x, ball.y - hole.cup.y) <= CUP_R && ball.speed <= CUP_SPEED_LIMIT) {
    ball.sunk = true;
    ball.speed = 0; ball.vx = 0; ball.vy = 0;
    ball.x = hole.cup.x; ball.y = hole.cup.y;
    return ball;
  }

  // friction: a fixed amount of speed lost per step
  const ns = ball.speed - FRICTION;
  if (ns <= 0) { ball.speed = 0; ball.vx = 0; ball.vy = 0; }
  else {
    const k = ns / ball.speed;
    ball.vx *= k; ball.vy *= k; ball.speed = ns;
  }
  return ball;
}

// Simulate one putt from a start position. Returns {sunk, end, points}.
function simulateShot(hole, from, angle, power) {
  const ball = {
    x: from.x, y: from.y,
    vx: Math.cos(angle) * power, vy: Math.sin(angle) * power,
    speed: power, sunk: false,
  };
  const points = [{ x: ball.x, y: ball.y }];
  let steps = 0;
  while (ball.speed > 0 && !ball.sunk && steps < MAX_STEPS) {
    stepBall(hole, ball);
    points.push({ x: ball.x, y: ball.y });
    steps++;
  }
  return { sunk: ball.sunk, end: { x: ball.x, y: ball.y }, points, steps };
}

// Distance a putt of initial speed v0 rolls on open green (no walls/cup).
function travelDistance(v0) {
  let s = v0, d = 0;
  while (s > 0) { d += s; s -= FRICTION; }
  return d;
}

// Speed of the ball at the moment it has travelled distance L (0 if it
// would already have stopped).
function speedAtDistance(v0, L) {
  let s = v0, d = 0;
  while (s > 0) {
    if (d + s >= L) return s;
    d += s; s -= FRICTION;
  }
  return 0;
}

function solvePowerForStop(L) {
  // initial speed whose total roll distance is (almost) exactly L
  let lo = 0, hi = MAX_SPEED;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (travelDistance(mid) < L) lo = mid; else hi = mid;
  }
  return lo;
}

function solvePowerForArrival(L, arrivalSpeed) {
  // initial speed so the ball is moving at arrivalSpeed when it reaches L
  let lo = 0, hi = MAX_SPEED;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (speedAtDistance(mid, L) < arrivalSpeed) lo = mid; else hi = mid;
  }
  return lo;
}

// Replay a hole's stored solution from its start. Returns {sunk, shots, end}.
function simulateSolution(hole) {
  let pos = { x: hole.start.x, y: hole.start.y };
  for (let i = 0; i < hole.solution.length; i++) {
    const p = hole.solution[i];
    const r = simulateShot(hole, pos, p.angle, p.power);
    pos = r.end;
    if (r.sunk) return { sunk: true, shots: i + 1, end: pos };
    if (i < hole.solution.length - 1) {
      // an intermediate solution putt must stop near its planned waypoint
      if (dist(pos, p.to) > HINT_ON_PATH_TOLERANCE) return { sunk: false, shots: i + 1, end: pos };
    }
  }
  return { sunk: false, shots: hole.solution.length, end: pos };
}

// ---------------------------------------------------------------- hole building
// Candidate paths for one putt from P to T. Each: {points:[P,...T], wall|null}
function puttPathOptions(P, T, rng, allowInternalWall) {
  const opts = [{ points: [P, T], wall: null, bounce: null }];
  const planes = [
    { axis: 'x', c: BALL_R }, { axis: 'x', c: FIELD_W - BALL_R },
    { axis: 'y', c: BALL_R }, { axis: 'y', c: FIELD_H - BALL_R },
  ];
  for (const pl of planes) {
    const R = pl.axis === 'x' ? { x: 2 * pl.c - T.x, y: T.y } : { x: T.x, y: 2 * pl.c - T.y };
    const denom = pl.axis === 'x' ? R.x - P.x : R.y - P.y;
    if (Math.abs(denom) < 1e-9) continue;
    const t = ((pl.axis === 'x' ? pl.c - P.x : pl.c - P.y)) / denom;
    if (t <= 0.05 || t >= 0.95) continue;
    const B = { x: P.x + t * (R.x - P.x), y: P.y + t * (R.y - P.y) };
    if (B.x < BALL_R - 0.01 || B.x > FIELD_W - BALL_R + 0.01 || B.y < BALL_R - 0.01 || B.y > FIELD_H - BALL_R + 0.01) continue;
    if (dist(P, B) < 40 || dist(B, T) < 40) continue;
    opts.push({ points: [P, B, T], wall: null, bounce: B });
  }
  if (allowInternalWall) {
    for (const f of [0.35, 0.5, 0.65]) {
      // vertical wall
      {
        const cx = P.x + (T.x - P.x) * f;
        if (Math.abs(cx - P.x) > 50 && Math.abs(cx - T.x) > 50) {
          const Rx = 2 * cx - T.x;
          const denom = Rx - P.x;
          if (Math.abs(denom) > 1e-9) {
            const t = (cx - P.x) / denom;
            if (t > 0.05 && t < 0.95) {
              const B = { x: cx, y: P.y + t * (T.y - P.y) };
              if (B.y >= 70 && B.y <= FIELD_H - 70 && dist(P, B) >= 40 && dist(B, T) >= 40) {
                const wall = P.x < cx
                  ? { x: cx + BALL_R, y: B.y - 50, w: 8, h: 100 }
                  : { x: cx - BALL_R - 8, y: B.y - 50, w: 8, h: 100 };
                opts.push({ points: [P, B, T], wall, bounce: B });
              }
            }
          }
        }
      }
      // horizontal wall
      {
        const cy = P.y + (T.y - P.y) * f;
        if (Math.abs(cy - P.y) > 50 && Math.abs(cy - T.y) > 50) {
          const Ry = 2 * cy - T.y;
          const denom = Ry - P.y;
          if (Math.abs(denom) > 1e-9) {
            const t = (cy - P.y) / denom;
            if (t > 0.05 && t < 0.95) {
              const B = { x: P.x + t * (T.x - P.x), y: cy };
              if (B.x >= 70 && B.x <= FIELD_W - 70 && dist(P, B) >= 40 && dist(B, T) >= 40) {
                const wall = P.y < cy
                  ? { x: B.x - 50, y: cy + BALL_R, w: 100, h: 8 }
                  : { x: B.x - 50, y: cy - BALL_R - 8, w: 100, h: 8 };
                opts.push({ points: [P, B, T], wall, bounce: B });
              }
            }
          }
        }
      }
    }
  }
  return opts;
}

function pickPath(P, T, rng, allowInternalWall) {
  const opts = puttPathOptions(P, T, rng, allowInternalWall);
  const bounces = opts.filter((o) => o.bounce);
  if (bounces.length && rng() < 0.55) return bounces[Math.floor(rng() * bounces.length)];
  return opts[0]; // the straight line is always an option
}

function generateHole(seed, cfg) {
  const rng = mulberry32(seed);
  const putts = cfg.putts;
  const targetWalls = cfg.targetWalls;
  const maxInternal = cfg.maxInternalBounces;

  for (let attempt = 0; attempt < 300; attempt++) {
    const cup = { x: 60 + rng() * (FIELD_W - 120), y: 50 + rng() * 140 };
    const start = { x: 60 + rng() * (FIELD_W - 120), y: FIELD_H - 170 + rng() * 100 };
    if (dist(start, cup) < 200) continue;

    const waypoints = [start];
    let ok = true;
    for (let i = 0; i < putts - 1; i++) {
      const wp = {
        x: 50 + rng() * (FIELD_W - 100),
        y: cup.y + 90 + rng() * Math.max(10, start.y - cup.y - 180),
      };
      if (dist(wp, waypoints[waypoints.length - 1]) < 90 || dist(wp, cup) < 90) { ok = false; break; }
      waypoints.push(wp);
    }
    if (!ok) continue;
    waypoints.push(cup);

    // build solution putts
    const solution = [];
    const walls = [];
    let internalUsed = 0;
    for (let i = 0; i < putts; i++) {
      const P = waypoints[i], T = waypoints[i + 1];
      const isFinal = i === putts - 1;
      const path = pickPath(P, T, rng, internalUsed < maxInternal);
      if (path.wall) { walls.push(path.wall); internalUsed++; }
      let L = 0;
      for (let j = 0; j + 1 < path.points.length; j++) L += dist(path.points[j], path.points[j + 1]);
      const power = isFinal
        ? solvePowerForArrival(L, CUP_SPEED_LIMIT * 0.55)
        : solvePowerForStop(L);
      const d0 = path.points[1] || T;
      solution.push({
        from: { x: P.x, y: P.y }, to: { x: T.x, y: T.y },
        angle: Math.atan2(d0.y - P.y, d0.x - P.x),
        power, path: path.points.map((p) => ({ x: p.x, y: p.y })),
        bounceWall: path.wall,
      });
    }

    // filler walls: on the green but never blocking a solution leg
    const legs = [];
    for (const s of solution) for (let j = 0; j + 1 < s.path.length; j++) legs.push([s.path[j], s.path[j + 1]]);
    let fillerTries = 0;
    while (walls.length < targetWalls && fillerTries < 80) {
      fillerTries++;
      const horiz = rng() < 0.5;
      const len = 70 + rng() * 60;
      const w = horiz ? { x: 10 + rng() * (FIELD_W - len - 20), y: 10 + rng() * (FIELD_H - 30), w: len, h: 10 }
                      : { x: 10 + rng() * (FIELD_W - 30), y: 10 + rng() * (FIELD_H - len - 20), w: 10, h: len };
      if (pointToRectDist(start, w) < 34 || pointToRectDist(cup, w) < 34) continue;
      if (waypoints.some((p) => pointToRectDist(p, w) < BALL_R + 8)) continue;
      if (walls.some((o) => segmentToRectDist({ x: o.x, y: o.y }, { x: o.x + o.w, y: o.y + o.h }, { x: w.x - 4, y: w.y - 4, w: w.w + 8, h: w.h + 8 }) === 0)) continue;
      if (legs.some(([a, b]) => segmentToRectDist(a, b, w) < BALL_R + 1)) continue;
      walls.push(w);
    }
    if (walls.length < 2 || walls.length > 5) continue;

    // every wall must clear every solution leg (except its own bounce leg)
    let clear = true;
    for (const s of solution) {
      for (let j = 0; j + 1 < s.path.length; j++) {
        for (const w of walls) {
          if (s.bounceWall && w === s.bounceWall) continue;
          if (segmentToRectDist(s.path[j], s.path[j + 1], w) < BALL_R + 1) { clear = false; break; }
        }
        if (!clear) break;
      }
      if (!clear) break;
    }
    if (!clear) continue;

    // non-final legs must not pass over the cup
    for (let i = 0; i + 1 < solution.length; i++) {
      const s = solution[i];
      for (let j = 0; j + 1 < s.path.length; j++) {
        if (pointToSegmentDist(cup, s.path[j], s.path[j + 1]) < CUP_R + 10) { clear = false; break; }
      }
      if (!clear) break;
    }
    if (!clear) continue;

    const hole = {
      start, cup, walls,
      solution: solution.map((s) => ({ from: s.from, to: s.to, angle: s.angle, power: s.power, path: s.path })),
    };
    if (simulateSolution(hole).sunk) return hole;
  }

  // Deterministic fallback: one straight putt, two side walls off the line.
  const hole = {
    start: { x: 200, y: 470 }, cup: { x: 200, y: 90 },
    walls: [
      { x: 40, y: 240, w: 90, h: 10 },
      { x: 270, y: 320, w: 90, h: 10 },
    ],
    solution: [],
  };
  const L = dist(hole.start, hole.cup);
  hole.solution = [{
    from: { ...hole.start }, to: { ...hole.cup },
    angle: Math.atan2(hole.cup.y - hole.start.y, hole.cup.x - hole.start.x),
    power: solvePowerForArrival(L, CUP_SPEED_LIMIT * 0.55),
    path: [{ ...hole.start }, { ...hole.cup }],
  }];
  if (!simulateSolution(hole).sunk) throw new Error('Tiny Putt: fallback hole failed verification');
  return hole;
}

// ---------------------------------------------------------------- daily + practice
function utcDateString(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function dailyHoleForDate(dateStr) {
  const seed = hashString('tiny-putt-daily:' + dateStr);
  const rng = mulberry32(seed ^ 0x9e3779b9);
  const putts = 1 + Math.floor(rng() * 3);            // 1..3
  const targetWalls = 3 + Math.floor(rng() * 2);      // 3..4 (within 2..5)
  const hole = generateHole(seed, { putts, targetWalls, maxInternalBounces: 1 });
  hole.date = dateStr;
  hole.mode = 'daily';
  return hole;
}

const PRACTICE_SIZES = {
  open:   { label: 'Open green',   putts: [1, 2], targetWalls: [2, 3], maxInternalBounces: 0 },
  walled: { label: 'Walled green', putts: [2, 2], targetWalls: [3, 4], maxInternalBounces: 1 },
  tight:  { label: 'Tight green',  putts: [2, 3], targetWalls: [5, 5], maxInternalBounces: 2 },
};

function practiceHole(size, n) {
  const cfg = PRACTICE_SIZES[size];
  if (!cfg) throw new Error('Unknown practice size: ' + size);
  const seed = hashString(`tiny-putt-practice:${size}:${n}`);
  const rng = mulberry32(seed ^ 0x85ebca6b);
  const putts = cfg.putts[0] + Math.floor(rng() * (cfg.putts[1] - cfg.putts[0] + 1));
  const targetWalls = cfg.targetWalls[0] + Math.floor(rng() * (cfg.targetWalls[1] - cfg.targetWalls[0] + 1));
  const hole = generateHole(seed, { putts, targetWalls, maxInternalBounces: cfg.maxInternalBounces });
  hole.mode = 'practice';
  hole.size = size;
  return hole;
}

// ---------------------------------------------------------------- session
function createSession(hole, mode, dateStr) {
  return {
    hole, mode, dateStr: dateStr || null,
    ball: { x: hole.start.x, y: hole.start.y },
    shots: 0,
    hintsLeft: HINTS_PER_HOLE,
    finished: false, // day/run ends the moment the ball drops
    sunk: false,
  };
}

// Apply one putt instantly (the UI animates the same trajectory first).
// A finished run refuses putts until restart — the day-end lock.
function applyPutt(session, angle, power) {
  if (session.finished) return { ok: false, reason: 'day-finished' };
  if (!(power > 0)) return { ok: false, reason: 'no-power' };
  const r = simulateShot(session.hole, session.ball, angle, power);
  session.ball = r.end;
  session.shots += 1;
  if (r.sunk) { session.sunk = true; session.finished = true; }
  return { ok: true, sunk: r.sunk, trajectory: r.points, end: r.end };
}

function restartSession(session) {
  session.ball = { x: session.hole.start.x, y: session.hole.start.y };
  session.shots = 0;
  session.hintsLeft = HINTS_PER_HOLE;
  session.finished = false;
  session.sunk = false;
  return session;
}

// The next solution putt for the ball's current spot, or null if the ball
// is off the solution path (or all solution putts are used).
function hintFor(session) {
  const idx = session.shots;
  if (idx >= session.hole.solution.length) return null;
  const putt = session.hole.solution[idx];
  if (dist(session.ball, putt.from) > HINT_ON_PATH_TOLERANCE) return null;
  return putt;
}

// Spend one hint. Never goes below 0 or above the per-hole count.
function useHint(session) {
  if (session.hintsLeft <= 0) return { ok: false, reason: 'no-hints', text: 'No hints left on this hole.' };
  const putt = hintFor(session);
  if (!putt) return { ok: false, reason: 'off-path', text: OFF_PATH_HINT_TEXT };
  session.hintsLeft -= 1;
  return { ok: true, angle: putt.angle, power: putt.power, puttIndex: session.shots };
}

// ---------------------------------------------------------------- share card
function shareTextFor(shots) {
  return `I sank today's hole in ${shots} shot${shots === 1 ? '' : 's'} in Tiny Putt Daily. ${SHARE_CHALLENGE}`;
}

// Card data exists only after a sink — never offered before, so it cannot
// spoil today's hole for a friend who has not played yet.
function buildShareCard(session) {
  if (!session.sunk) return null;
  return {
    shots: session.shots,
    dateStr: session.dateStr,
    text: shareTextFor(session.shots),
    hole: session.hole,
  };
}

// ---------------------------------------------------------------- storage
// Save shape: { days: { 'YYYY-MM-DD': bestShots } } — device only.
function emptySave() { return { days: {} }; }

function recordSink(save, dateStr, shots) {
  if (!save.days) save.days = {};
  const prev = save.days[dateStr];
  if (prev === undefined || shots < prev) save.days[dateStr] = shots;
  return save;
}

function serializeSave(save) { return JSON.stringify({ days: save.days || {} }); }

function parseSave(str) {
  try {
    const obj = JSON.parse(str);
    if (!obj || typeof obj !== 'object' || typeof obj.days !== 'object' || obj.days === null) return emptySave();
    const days = {};
    for (const k of Object.keys(obj.days)) {
      const v = obj.days[k];
      if (typeof v === 'number' && v > 0) days[k] = v;
    }
    return { days };
  } catch (e) {
    return emptySave();
  }
}

function monthChart(save, year, month1to12) {
  const daysInMonth = new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
  const out = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${year}-${String(month1to12).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    out.push({ day: d, dateStr: key, shots: save.days[key] !== undefined ? save.days[key] : null });
  }
  return out;
}

// ---------------------------------------------------------------- exports
const api = {
  FIELD_W, FIELD_H, BALL_R, CUP_R, CUP_SPEED_LIMIT, FRICTION, MAX_SPEED,
  HINTS_PER_HOLE, HELP_TEXT, OFF_PATH_HINT_TEXT,
  hashString, mulberry32, dist,
  stepBall, simulateShot, travelDistance, speedAtDistance,
  solvePowerForStop, solvePowerForArrival, simulateSolution,
  generateHole, utcDateString, dailyHoleForDate, practiceHole, PRACTICE_SIZES,
  createSession, applyPutt, restartSession, hintFor, useHint,
  shareTextFor, buildShareCard,
  emptySave, recordSink, serializeSave, parseSave, monthChart,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.TinyPutt = api;

// ---------------------------------------------------------------- UI (browser only)
if (typeof document !== 'undefined') {
  const $ = (id) => document.getElementById(id);
  const SAVE_KEY = 'tinyPuttDaily.save.v1';
  const ADS_KEY = 'tinyPuttDaily.adsRemovedTest';

  let save = emptySave();
  try { save = parseSave(localStorage.getItem(SAVE_KEY) || ''); } catch (e) { /* storage may be unavailable */ }
  let adsRemoved = false;
  try { adsRemoved = localStorage.getItem(ADS_KEY) === '1'; } catch (e) { /* ignore */ }

  let session = null;
  let practiceCounts = { open: 0, walled: 0, tight: 0 };
  let animating = false;
  let aim = null;        // {angle, power} while dragging
  let hintArrow = null;  // {angle, power} after a hint

  function persist() {
    try { localStorage.setItem(SAVE_KEY, serializeSave(save)); } catch (e) { /* ignore */ }
  }

  function todayStr() { return utcDateString(new Date()); }

  function showScreen(name) {
    $('screen-home').style.display = name === 'home' ? 'block' : 'none';
    $('screen-game').style.display = name === 'game' ? 'block' : 'none';
  }

  function renderHome() {
    const t = todayStr();
    $('today-label').textContent = `Today's hole — ${t}`;
    const best = save.days[t];
    $('play-daily-btn').textContent = best !== undefined
      ? `Play today's hole again (best: ${best} shot${best === 1 ? '' : 's'})`
      : `Play today's hole`;
    // month chart
    const now = new Date();
    const chart = monthChart(save, now.getUTCFullYear(), now.getUTCMonth() + 1);
    const grid = $('month-chart');
    grid.innerHTML = '';
    for (const cell of chart) {
      const div = document.createElement('div');
      div.className = 'cell' + (cell.shots !== null ? ' done' : '') + (cell.dateStr === t ? ' today' : '');
      div.textContent = cell.shots !== null ? `${cell.day} · ${cell.shots}` : `${cell.day}`;
      grid.appendChild(div);
    }
    $('ad-box').style.display = adsRemoved ? 'none' : 'block';
    $('remove-ads-btn').textContent = adsRemoved ? 'Ads removed (test) — tap to undo' : 'Remove ads — $4.99, coming later';
  }

  function startDaily() {
    const t = todayStr();
    session = createSession(dailyHoleForDate(t), 'daily', t);
    hintArrow = null; aim = null;
    showScreen('game');
    renderGame('One hole today. Drag back from the ball, aim, let go.');
  }

  function startPractice(size) {
    practiceCounts[size] += 1;
    session = createSession(practiceHole(size, practiceCounts[size]), 'practice', null);
    hintArrow = null; aim = null;
    showScreen('game');
    renderGame(`${PRACTICE_SIZES[size].label} — practice hole ${practiceCounts[size]}.`);
  }

  function renderGame(msg) {
    if (!session) return;
    $('game-title').textContent = session.mode === 'daily'
      ? `Today's hole — ${session.dateStr}`
      : 'Practice hole';
    $('shots-label').textContent = `Shots: ${session.shots}`;
    $('hints-label').textContent = `Hints left: ${session.hintsLeft}`;
    if (msg) $('game-msg').textContent = msg;
    $('end-panel').style.display = session.sunk ? 'block' : 'none';
    if (session.sunk) renderShareCard();
    draw();
  }

  function draw() {
    const cv = $('cv');
    const ctx = cv.getContext('2d');
    const hole = session.hole;
    ctx.clearRect(0, 0, FIELD_W, FIELD_H);
    // green
    ctx.fillStyle = '#3e9e4f';
    ctx.fillRect(0, 0, FIELD_W, FIELD_H);
    ctx.strokeStyle = '#2c7a3a';
    ctx.lineWidth = 10;
    ctx.strokeRect(0, 0, FIELD_W, FIELD_H);
    // walls
    ctx.fillStyle = '#8a5a2b';
    for (const w of hole.walls) ctx.fillRect(w.x, w.y, w.w, w.h);
    // cup + flag
    ctx.fillStyle = '#12330f';
    ctx.beginPath(); ctx.arc(hole.cup.x, hole.cup.y, CUP_R, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(hole.cup.x, hole.cup.y); ctx.lineTo(hole.cup.x, hole.cup.y - 34); ctx.stroke();
    ctx.fillStyle = '#d23b2e';
    ctx.beginPath();
    ctx.moveTo(hole.cup.x, hole.cup.y - 34); ctx.lineTo(hole.cup.x + 18, hole.cup.y - 27); ctx.lineTo(hole.cup.x, hole.cup.y - 20);
    ctx.closePath(); ctx.fill();
    // hint arrow
    if (hintArrow) {
      const len = hintArrow.power * 9;
      ctx.strokeStyle = '#ffd83d'; ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(session.ball.x, session.ball.y);
      ctx.lineTo(session.ball.x + Math.cos(hintArrow.angle) * len, session.ball.y + Math.sin(hintArrow.angle) * len);
      ctx.stroke();
    }
    // aim line
    if (aim && !session.finished) {
      const len = aim.power * 9;
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 4;
      ctx.setLineDash([10, 8]);
      ctx.beginPath();
      ctx.moveTo(session.ball.x, session.ball.y);
      ctx.lineTo(session.ball.x + Math.cos(aim.angle) * len, session.ball.y + Math.sin(aim.angle) * len);
      ctx.stroke();
      ctx.setLineDash([]);
      $('power-fill').style.width = `${Math.round((aim.power / MAX_SPEED) * 100)}%`;
    } else {
      $('power-fill').style.width = '0%';
    }
    // ball
    if (!session.sunk) {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath(); ctx.arc(session.ball.x, session.ball.y, BALL_R, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#333333'; ctx.lineWidth = 2; ctx.stroke();
    }
  }

  function renderShareCard() {
    const card = buildShareCard(session);
    if (!card) return;
    $('share-text').textContent = card.text;
    const cv = $('share-cv');
    const ctx = cv.getContext('2d');
    const hole = card.hole;
    const sx = cv.width / FIELD_W, sy = cv.height / FIELD_H;
    ctx.fillStyle = '#3e9e4f'; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = '#8a5a2b';
    for (const w of hole.walls) ctx.fillRect(w.x * sx, w.y * sy, w.w * sx, w.h * sy);
    ctx.fillStyle = '#12330f';
    ctx.beginPath(); ctx.arc(hole.cup.x * sx, hole.cup.y * sy, CUP_R * sx, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText(`Tiny Putt Daily — ${card.shots} shot${card.shots === 1 ? '' : 's'}`, 14, 30);
    ctx.font = '16px sans-serif';
    ctx.fillText(card.dateStr || 'Practice', 14, cv.height - 16);
  }

  function animatePutt(angle, power, done) {
    const r = simulateShot(session.hole, session.ball, angle, power);
    animating = true;
    let i = 0;
    const pts = r.points;
    const savedBall = session.ball;
    function frame() {
      for (let k = 0; k < 2 && i < pts.length; k++, i++) {
        session.ball = pts[i];
      }
      draw();
      if (i < pts.length) requestAnimationFrame(frame);
      else {
        session.ball = savedBall; // applyPutt sets the real end position
        animating = false;
        done(r);
      }
    }
    requestAnimationFrame(frame);
  }

  function doPutt(angle, power) {
    if (!session || animating || session.finished) return;
    hintArrow = null;
    animatePutt(angle, power, () => {
      const res = applyPutt(session, angle, power);
      if (res.ok && res.sunk) {
        if (session.mode === 'daily') { recordSink(save, session.dateStr, session.shots); persist(); }
        renderGame(`Sunk in ${session.shots} shot${session.shots === 1 ? '' : 's'}!`);
      } else {
        renderGame(res.ok ? 'Your putt.' : 'Keep going.');
      }
    });
  }

  // pointer input: drag back from the ball, release to putt
  function canvasPos(ev) {
    const rect = $('cv').getBoundingClientRect();
    return {
      x: (ev.clientX - rect.left) * (FIELD_W / rect.width),
      y: (ev.clientY - rect.top) * (FIELD_H / rect.height),
    };
  }
  let dragging = false;
  function onDown(ev) {
    if (!session || animating || session.finished) return;
    dragging = true;
    onMove(ev);
    ev.preventDefault();
  }
  function onMove(ev) {
    if (!dragging || !session) return;
    const p = canvasPos(ev);
    const dx = session.ball.x - p.x, dy = session.ball.y - p.y;
    const len = Math.hypot(dx, dy);
    if (len < 4) { aim = null; draw(); return; }
    aim = { angle: Math.atan2(dy, dx), power: Math.min(MAX_SPEED, len / 14) };
    draw();
  }
  function onUp() {
    if (!dragging) return;
    dragging = false;
    if (aim && aim.power > 0.8) doPutt(aim.angle, aim.power);
    aim = null;
    draw();
  }

  function init() {
    $('play-daily-btn').addEventListener('click', startDaily);
    $('practice-open-btn').addEventListener('click', () => startPractice('open'));
    $('practice-walled-btn').addEventListener('click', () => startPractice('walled'));
    $('practice-tight-btn').addEventListener('click', () => startPractice('tight'));
    $('remove-ads-btn').addEventListener('click', () => {
      adsRemoved = !adsRemoved;
      try { localStorage.setItem(ADS_KEY, adsRemoved ? '1' : '0'); } catch (e) { /* ignore */ }
      renderHome();
    });
    $('back-btn').addEventListener('click', () => { showScreen('home'); renderHome(); });
    $('restart-btn').addEventListener('click', () => {
      if (!session || animating) return;
      restartSession(session);
      hintArrow = null;
      renderGame('Back at the start spot. Shot count cleared for this try.');
    });
    $('hint-btn').addEventListener('click', () => {
      if (!session || animating || session.finished) return;
      const h = useHint(session);
      if (h.ok) {
        hintArrow = { angle: h.angle, power: h.power };
        renderGame('Hint: follow the yellow line — its length is the power.');
      } else {
        renderGame(h.text);
      }
    });
    $('share-btn').addEventListener('click', async () => {
      const card = buildShareCard(session);
      if (!card) return;
      if (navigator.share) {
        try { await navigator.share({ text: card.text }); } catch (e) { /* user cancelled */ }
      } else if (navigator.clipboard) {
        try { await navigator.clipboard.writeText(card.text); $('game-msg').textContent = 'Share text copied.'; } catch (e) { /* ignore */ }
      }
    });
    $('home-btn').addEventListener('click', () => { showScreen('home'); renderHome(); });
    const cv = $('cv');
    cv.addEventListener('pointerdown', onDown);
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerup', onUp);
    cv.addEventListener('pointercancel', onUp);
    renderHome();
    showScreen('home');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
