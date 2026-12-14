# Tiny Putt Daily

A calm daily mini-golf game. Every day the whole world gets the same one
hole: a ball, a cup, and a few walls on a small green. Drag back and
release to putt. Sink it in as few shots as you can. No timer, no lives,
no opponent. One hole a day, then it ends.

Required lines (word for word from the plan):

Hook (3 seconds): One mini-golf hole a day — drag, putt, sink it in 3 shots or less.
Share text: I sank today's hole in 2 shots in Tiny Putt Daily. Can you do it in 1?
The Itch: boredom at the moment you are waiting in line and want a win that takes under a minute.
Core action: putt the ball by drag-and-release in 1 tap.
Next step: the big button is Share today's score card.

(The share text above is the plan's sample with 2 shots; in the game the
real shot count is filled in, e.g. "I sank today's hole in 3 shots in
Tiny Putt Daily. Can you do it in 1?")

## How to play

- Open `index.html`. Tap **Play today's hole**.
- Drag back from the ball to set aim and power — the dashed aim line and
  the red power bar show your plan — then let go to putt.
- Help text, word for word: "Drag back, aim, let go. Slower putts drop.
  Fast putts lip out."
- The ball rolls, slows with friction, and bounces off walls at the
  mirrored angle. It drops only if its centre reaches the cup at or
  below the cup speed limit written in the code.
- **Hint** (2 free per hole, never sold): shows a yellow line with the
  aim direction and power of the next putt from the stored solution. If
  your ball is off the solution path it says so in plain words and
  spends nothing.
- **Restart hole** is free and unlimited: ball back at the start spot,
  shot count for this try cleared. It never changes your saved best
  unless you sink the hole in fewer shots.
- Sink the daily hole and the day is marked on the month chart on the
  home screen with your best shot count. Missing a day loses nothing.
- After a sink, the big button is **Share today's score card** — a
  picture card with the finished green, your shot count, and the share
  text. It is only offered after a sink, so it cannot spoil today's
  hole for a friend who has not played yet.
- **Practice**: Open green, Walled green, and Tight green holes, made
  on the device, playable with the network off.

## How the holes are proven

Every hole is built in code: a solution path from ball to cup is placed
first (1 to 3 putts, each 1 to 3 straight legs, some legs bouncing off
the green edge or a wall), walls are placed so they never block a
solution leg, and then the stored putts are replayed in the game's own
physics simulation. A hole is only used if the replay sinks the ball.
The stored solution is what powers the hints.

## Exact roll maths (no hidden rules)

- The ball has a position, a direction, and a speed, stepped in code.
- Friction lowers the speed by a fixed 0.08 per step.
- A wall or green-edge bounce mirrors the direction.
- A cup catch needs the ball centre inside the cup radius (14 units)
  and speed at or below 3.4 units per step. Faster putts lip out.
- The daily hole is seeded by the Coordinated Universal Time (UTC)
  calendar date, so every player worldwide gets the same hole.

## Files

- `index.html` — the whole game on one page. Works fully offline by
  opening the file; no installs, no external requests.
- `game.js` — all game logic plus the page code. The pure logic (roll
  maths, hole builder, daily picker, sessions, hints, storage, share
  card data) is separate from the page code and is exported for Node
  (Node.js — the JavaScript runtime the tests run on) testing.
- `tests/run-tests.mjs` — automated tests.

## Run the tests

```
node tests/run-tests.mjs
```

Current result: 30 passed, 0 failed. The tests cover: the daily picker
returning exactly 1 deterministic hole for each of 365 consecutive UTC
dates; replaying the stored solution sinking the ball on 500 generated
holes; the friction distance matching a hand-summed series; a wall
bounce mirroring the angle; a putt at or below the cup speed limit
dropping and a faster one not dropping; scoring through the session
interface (application programming interface — the functions the page
calls); the day-end lock (putts refused after a sink until restart);
restart exactness; a hint matching the stored solution putt with the
spent count never going below 0 or above 2; the month chart surviving
a save/load round trip with a worse later sink not raising the saved
count; and the share card existing only after a sink, carrying the
shot count and the share text.

## Money placeholders (version 1 only)

- A labelled banner placeholder on the home screen only: "Ad
  placeholder — Google AdMob at store stage" (Google AdMob is Google's
  advertising system for phone apps). Never on the green.
- A "Remove ads — $4.99, coming later" placeholder button. In this test
  build it only toggles the placeholder box on this device.
- No real ads, no real payments, nobody is charged anything.

## Framework swap note

The plan names Phaser (a free JavaScript framework for two-dimensional
games) for the web version, wrapped later with Capacitor (a free tool
that wraps a web app as a phone app). This version 0 test build is
instead a single-page vanilla JavaScript build — plain canvas and page
elements, no framework, no downloads — so it runs offline by opening
the file. The game rules, numbers, and texts are the plan's. A Phaser
rewrite is a store-stage step, not a rule change.

## Known limits

- No browser click-through test was possible in the sandbox — the
  first real phone test is yours. The automated tests cover the logic,
  not the feel of the drag.
- Practice holes are numbered per session (hole 1, 2, 3…) and restart
  from 1 when the page reloads; only daily results are saved.
- The share card uses the system share sheet when the browser offers
  one, and otherwise copies the share text.
- Sound: none, by design (the plan says no sound by default).
- Store steps (Capacitor wrap, Google Play closed test with 12 testers
  for 14 days for new personal accounts, Apple review) are not part of
  this build.
