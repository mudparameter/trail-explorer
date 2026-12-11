import assert from 'node:assert/strict';
import test from 'node:test';
import { areasText, parseAreas } from '../src/core/areas.ts';
import { CAUTIONS, doubt, leeway } from '../src/core/caution.ts';
import { addAvoid, editAvoid, removeAvoid } from '../src/core/edits.ts';
import { buildNetwork, RideIndex, type Edge, type Network } from '../src/core/network.ts';
import { Planner, type PlanRequest } from '../src/core/planner.ts';
import { planRoutesJob } from '../src/core/planjobs.ts';
import type { OsmWay } from '../src/core/roads.ts';
import { rectFrom, type Shape } from '../src/core/shapes.ts';
import { M_PER_DEG } from '../src/core/track.ts';

const C: [number, number] = [-0.47, 39.7];
const K = M_PER_DEG * Math.cos((C[1] * Math.PI) / 180);
const P = (x: number, y: number): [number, number] => [C[0] + x / K, C[1] + y / M_PER_DEG];
const AREA: Shape = { kind: 'circle', center: C, radius: 5000 };
const BOUNDS: [number, number, number, number] = [-1, 38, 1, 41];

/** A ride from one point to another, `n` times. */
const rides = (from: [number, number], to: [number, number], n: number) => Array.from({ length: n }, () => Float64Array.from([...P(...from), ...P(...to)]));
const index = (lines: Float64Array[]) => {
  const idx = new RideIndex(lines, BOUNDS);
  return { ridden: idx.ridden, passes: idx.directed };
};
const edge = (more: Partial<Edge>): Edge => ({
  a: 0, b: 1, coords: [], len: 200, kind: 'trail', name: null, surface: null, level: null, restricted: false, oneway: 0, ridden: 0, ...more,
});

// --- areas.json ---------------------------------------------------------------------

test('areas to avoid are read from areas.json, written back, and checked', () => {
  const text = JSON.stringify({
    areas: [{ id: 'a1', center: [-0.47, 39.7], radius: 800 }],
    avoid: [
      { id: 'x-home', name: 'Estate', box: [-0.48, 39.69, -0.47, 39.7], on: false },
      { center: [-0.46, 39.71], radius: 300 },
      { center: [-0.46, 39.71], radius: 5 },
      { id: 'a1', center: [-0.46, 39.72], radius: 300 },
    ],
  });
  const r = parseAreas(text);
  assert.equal(r.areas.length, 1);
  assert.equal(r.avoid.length, 2);
  assert.deepEqual(r.avoid[0], { id: 'x-home', name: 'Estate', shape: { kind: 'rect', box: [-0.48, 39.69, -0.47, 39.7] }, on: false });
  assert.equal(r.avoid[1]!.on, true);
  assert.match(r.avoid[1]!.id, /^x-c/);
  assert.equal(r.problems.length, 2, r.problems.join('\n'));
  assert.match(r.problems.join(' '), /radius/);
  assert.match(r.problems.join(' '), /id "a1"/);
  // Written back and read again, the same; with none, no "avoid" at all.
  const back = parseAreas(areasText(r.areas, r.groups, text, r.avoid));
  assert.deepEqual(back.avoid, r.avoid);
  assert.deepEqual(back.problems, []);
  assert.doesNotMatch(areasText(r.areas, r.groups), /avoid"/);
  assert.match(parseAreas(JSON.stringify({ areas: [], avoid: 3 })).problems[0]!, /"avoid" should be a list/);
});

test('areas to avoid are added, changed and removed like areas', () => {
  const box = rectFrom(P(0, 0), P(400, 300));
  let all = { areas: [], groups: [], avoid: [] };
  const added = addAvoid(all, { shape: box, name: '  Estate ' });
  assert.match(added.id, /^x-/);
  assert.deepEqual(added.avoid[0], { id: added.id, name: 'Estate', shape: box, on: true });
  all = editAvoid(added, added.id, { on: false, name: '' }) as typeof all;
  assert.deepEqual(all.avoid[0], { id: added.id, name: null, shape: box, on: false });
  assert.throws(() => addAvoid(all, { shape: { kind: 'circle', center: C, radius: 10 } }), /radius/);
  assert.throws(() => editAvoid(all, 'nope', { on: true }), /no longer/);
  assert.deepEqual(removeAvoid(all, added.id).avoid, []);
});

test('a plan request checks its caution and areas to avoid', () => {
  const base = { start: C, finish: null, distance: 5000, climb: null, newTrail: 'some', kinds: ['trail'] };
  assert.equal(planRoutesJob('k', base, {}).request.caution, 2, 'Balanced when left out');
  assert.equal(planRoutesJob('k', { ...base, caution: 0 }, {}).request.caution, 0);
  assert.throws(() => planRoutesJob('k', { ...base, caution: 7 }, {}), /careful/);
  assert.deepEqual(planRoutesJob('k', { ...base, avoid: [AREA] }, {}).request.avoid, [AREA]);
  assert.throws(() => planRoutesJob('k', { ...base, avoid: [{ kind: 'circle' }] }, {}), /avoid/);
});

// --- which way rides go ----------------------------------------------------------------

test('rides are counted each way along a path, and only along it', () => {
  const lines = [...rides([0, -500], [0, 500], 3), ...rides([0, 500], [0, -500], 1), ...rides([-500, 0], [500, 0], 2)];
  const idx = new RideIndex(lines, BOUNDS);
  // Going north: 3 with it, 1 against. Rides across don't count.
  assert.deepEqual(idx.directed(...P(0, 100), 0), [4, 3, 1]);
  assert.deepEqual(idx.directed(...P(0, 100), Math.PI), [4, 1, 3]);
  const way: OsmWay = { id: 1, tags: { highway: 'path' }, nodes: [1, 2], coords: [P(0, -400), P(0, 400)] };
  const net = buildNetwork([way], [AREA], idx.ridden, idx.directed);
  assert.equal(net.edges.length, 1);
  assert.deepEqual(net.edges[0]!.dirs, [3, 1]);
  assert.equal(net.edges[0]!.passes, 4);
});

test('direction matters only on rough paths, and only with a reason', () => {
  const bal = CAUTIONS[2];
  // Roads, cycleways and paved paths: never.
  assert.equal(leeway(edge({ kind: 'road' })), null);
  assert.equal(leeway(edge({ kind: 'trail', surface: 'asphalt' })), null);
  assert.equal(leeway(edge({ kind: 'cycleway', level: 3 })), -4, 'unless tagged technical');
  assert.equal(doubt(edge({ kind: 'road', ridden: 1, dirs: [0, 10], down: [0, 30] }), 0, bal), null);
  // Ridden nine times out of ten one way: the other way is against it.
  const downhill = edge({ ridden: 1, dirs: [9, 1], down: [20, 0] });
  assert.equal(doubt(downhill, 0, bal), null);
  assert.equal(doubt(downhill, 1, bal), 'against');
  // Half and half: either way. Too few rides to tell: either way.
  assert.equal(doubt(edge({ ridden: 1, dirs: [5, 5], down: [10, 10] }), 1, bal), null);
  assert.equal(doubt(edge({ ridden: 1, dirs: [2, 0], down: [10, 10] }), 1, bal), null);
  // A gentle, rolling path: either way, whatever you usually do.
  assert.equal(doubt(edge({ ridden: 1, dirs: [9, 0], down: [3, 3] }), 1, bal), null);
  // Climbing steeply on a trail you have never ridden up: unproven. Ridden up once: fine.
  const steep = edge({ down: [0, 20] });
  assert.equal(doubt(steep, 0, bal), 'unproven', 'a→b climbs 20%');
  assert.equal(doubt(steep, 1, bal), null, 'b→a goes down');
  assert.equal(doubt(edge({ down: [0, 20], ridden: 1, dirs: [1, 1] }), 0, bal), null);
  // Tracks may climb a bit more, technical trails less; Off never minds.
  assert.equal(doubt(edge({ kind: 'track', down: [0, 18] }), 0, bal), null);
  assert.equal(doubt(edge({ level: 3, down: [0, 13] }), 0, bal), 'unproven');
  assert.equal(doubt(steep, 0, CAUTIONS[0]), null);
  // Unknown elevation never makes a climb unproven.
  assert.equal(doubt(edge({ down: [NaN, NaN] }), 0, CAUTIONS[4]), null);
});

// --- planning ----------------------------------------------------------------------------

/**
 * Two ways from (0,0) to (0,1000): a straight trail, and a road round by x = 600.
 * The trail is ridden north to south ten times.
 */
function twoWays(): Network {
  const ways: OsmWay[] = [
    { id: 1, tags: { highway: 'path' }, nodes: [1, 2, 3], coords: [P(0, 0), P(0, 500), P(0, 1000)] },
    { id: 2, tags: { highway: 'residential' }, nodes: [1, 4, 5, 3], coords: [P(0, 0), P(600, 0), P(600, 1000), P(0, 1000)] },
  ];
  const lines = [...rides([0, 1000], [0, 0], 9), ...rides([0, 0], [0, 1000], 1)];
  const { ridden, passes } = index(lines);
  return buildNetwork(ways, [AREA], ridden, passes);
}
const req = (more: Partial<PlanRequest>): PlanRequest => ({ start: P(0, 0), finish: P(0, 1000), distance: 1000, climb: null, newTrail: 'little', kinds: ['trail', 'track', 'cycleway', 'road'], allowRestricted: false, ...more });
const onTrail = (net: Network, steps: { edge: number }[]) => steps.some((s) => net.edges[s.edge]!.kind === 'trail');

test('routes ride a trail the way you usually ride it, unless direction is off', () => {
  const net = twoWays();
  // Going south, as you usually do: the trail.
  const south = new Planner(net, req({ start: P(0, 1000), finish: P(0, 0) })).plan(1)[0]!;
  assert.ok(onTrail(net, south.steps));
  assert.equal(south.against, 0);
  // Going north: round by the road from Balanced up.
  for (const caution of [2, 3, 4] as const) {
    const north = new Planner(net, req({ caution })).plan(1)[0]!;
    assert.ok(!onTrail(net, north.steps), `caution ${caution}`);
  }
  // Relaxed only steers away when the other way is not much further: here the road is more than twice as long.
  const relaxed = new Planner(net, req({ caution: 1 })).plan(1)[0]!;
  assert.ok(onTrail(net, relaxed.steps));
  assert.ok(relaxed.against > 900, 'and says so');
  const off = new Planner(net, req({ caution: 0 })).plan(1)[0]!;
  assert.ok(onTrail(net, off.steps));
  assert.equal(off.against, 0, 'with caution off, nothing is against it');
});

test('a trail ridden the wrong way is still used when there is no other way, and said so', () => {
  const ways: OsmWay[] = [{ id: 1, tags: { highway: 'path' }, nodes: [1, 2, 3], coords: [P(0, 0), P(0, 500), P(0, 1000)] }];
  const { ridden, passes } = index(rides([0, 1000], [0, 0], 9));
  const net = buildNetwork(ways, [AREA], ridden, passes);
  const p = new Planner(net, req({ caution: 2 })).plan(1)[0]!;
  assert.ok(p.against > 900, `${p.against}`);
  // Strict never does.
  assert.equal(new Planner(net, req({ caution: 4 })).plan(1).length, 0);
});

test('steep rough climbs you have not ridden up are avoided, and ridden down', () => {
  const ways: OsmWay[] = [
    { id: 1, tags: { highway: 'path' }, nodes: [1, 2, 3], coords: [P(0, 0), P(0, 500), P(0, 1000)] },
    { id: 2, tags: { highway: 'residential' }, nodes: [1, 4, 5, 3], coords: [P(0, 0), P(600, 0), P(600, 1000), P(0, 1000)] },
  ];
  const net = buildNetwork(ways, [AREA]);
  // The trail climbs 22% going north; the road is gentle.
  for (const e of net.edges) e.down = e.kind === 'trail' ? (net.nodes[e.a]!.lat < net.nodes[e.b]!.lat ? [0, 22] : [22, 0]) : [3, 3];
  const up = new Planner(net, req({})).plan(1)[0]!;
  assert.ok(!onTrail(net, up.steps), 'up: by the road');
  const down = new Planner(net, req({ start: P(0, 1000), finish: P(0, 0) })).plan(1)[0]!;
  assert.ok(onTrail(net, down.steps), 'down: the trail');
  // Relaxed allows up to 22%.
  assert.ok(onTrail(net, new Planner(net, req({ caution: 1 })).plan(1)[0]!.steps));
});

/** A grid of trails 200 m apart, 3 km across. */
function grid(n = 16, gap = 200): OsmWay[] {
  const id = (i: number, j: number) => i * 1000 + j + 1;
  const half = ((n - 1) * gap) / 2;
  const ways: OsmWay[] = [];
  for (let j = 0; j < n; j++) {
    const nodes = Array.from({ length: n }, (_, i) => id(i, j));
    ways.push({ id: 10_000 + j, tags: { highway: 'path' }, nodes, coords: nodes.map((_, i) => P(i * gap - half, j * gap - half)) });
  }
  for (let i = 0; i < n; i++) {
    const nodes = Array.from({ length: n }, (_, j) => id(i, j));
    ways.push({ id: 20_000 + i, tags: { highway: 'path' }, nodes, coords: nodes.map((_, j) => P(i * gap - half, j * gap - half)) });
  }
  return ways;
}

test('routes keep out of areas to avoid, except to leave a start inside one', () => {
  const net = buildNetwork(grid(), [AREA]);
  // The whole east half is to be avoided.
  const east = rectFrom(P(100, -2000), P(2000, 2000));
  const loop = (more: Partial<PlanRequest>) => new Planner(net, { ...req({ finish: null, distance: 6000, newTrail: 'some' }), ...more }).plan(5);
  const free = loop({});
  assert.ok(free.some((p) => p.line.some(([lon]) => lon > P(150, 0)[0])), 'without it, some loops go east');
  const kept = loop({ avoid: [east] });
  assert.ok(kept.length >= 3);
  for (const p of kept) {
    assert.ok(p.avoided < 50, `${p.avoided}`);
    assert.ok(p.line.every(([lon]) => lon < P(150, 0)[0]));
  }
  // Starting inside: out by the shortest way, and the rest outside.
  const inside = loop({ start: P(700, 0), avoid: [east] });
  assert.ok(inside.length > 0);
  for (const p of inside) assert.ok(p.avoided < 2 * 700 + 100, `${p.avoided}`);
});

test('a favourite trail ridden one way is joined so it is ridden that way', () => {
  // A column at x = -700 ridden south to north ten times, and nothing else.
  const lines = rides([-700, -1400], [-700, 1400], 10);
  const { ridden, passes } = index(lines);
  const net = buildNetwork(grid(), [AREA], ridden, passes);
  const fav = net.edges.map((e, i) => ({ e, i })).filter(({ e }) => e.ridden >= 0.5).map(({ i }) => i);
  assert.ok(fav.length > 5);
  // Starting at its north end, where it is nearest: it is still ridden north, never south.
  const plans = new Planner(net, req({ start: P(-700, 1300), finish: null, distance: 7000, favorites: true, newTrail: 'little' })).plan(5);
  assert.ok(plans.length > 0);
  const north = (p: typeof plans[0]) => p.steps.filter((s) => fav.includes(s.edge)).every((s) => {
    const e = net.edges[s.edge]!;
    const [from, to] = s.back ? [e.b, e.a] : [e.a, e.b];
    return net.nodes[to]!.lat > net.nodes[from]!.lat;
  });
  assert.ok(plans.some((p) => p.favorite > 1000), 'takes in the favourite');
  for (const p of plans) assert.ok(north(p), 'and only northwards');
});

test('rideability starts at 100 and takes off points for each reason, worst first', async () => {
  const { rideability } = await import('../src/core/route.ts');
  const flat = { distance: 5000, gain: 50, loss: 50, minEle: 0, maxEle: 10, maxUp: 6, maxDown: 6, steepUp: [], steepDown: [], profile: [] };
  const easy = rideability({ distance: 5000, level: null, restricted: false, against: 0, unproven: 0, rough: 2000, roughKnown: 2000 }, flat);
  assert.equal(easy.score, 100);
  assert.equal(easy.label, 'Very rideable');
  assert.ok(easy.reasons.every((r) => r.points === 0) && easy.reasons.length >= 2, 'says why it is good');
  const hard = rideability(
    { distance: 5000, level: 3, restricted: false, against: 400, unproven: 300, rough: 4000, roughKnown: 1000 },
    { ...flat, maxUp: 26, steepUp: [{ from: 100, to: 400, grade: 26 }] },
  );
  assert.ok(hard.score < 50, `${hard.score}`);
  assert.equal(hard.label, 'Hike-a-bike likely');
  assert.match(hard.reasons.slice(0, 2).map((r) => r.text).join(' | '), /haven't ridden up.*against|against.*haven't ridden up/);
  assert.ok(hard.reasons.every((r, i) => i === 0 || hard.reasons[i - 1]!.points >= r.points), 'worst first');
  assert.equal(hard.score, Math.max(0, 100 - hard.reasons.reduce((n, r) => n + r.points, 0)));
});
