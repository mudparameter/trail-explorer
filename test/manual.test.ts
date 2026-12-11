import assert from 'node:assert/strict';
import test from 'node:test';
import { planManual, type ManualRequest } from '../src/core/manual.ts';
import { buildNetwork, RideIndex } from '../src/core/network.ts';
import { planManualJob } from '../src/core/planjobs.ts';
import type { OsmWay } from '../src/core/roads.ts';
import type { Shape } from '../src/core/shapes.ts';
import { M_PER_DEG } from '../src/core/track.ts';

const C: [number, number] = [-0.47, 39.7];
const K = M_PER_DEG * Math.cos((C[1] * Math.PI) / 180);
const P = (x: number, y: number): [number, number] => [C[0] + x / K, C[1] + y / M_PER_DEG];
const AREA: Shape = { kind: 'circle', center: C, radius: 3000 };

/** Trails 200 m apart, 2 km across; the middle row is a road. A hill rises to the north, 10 m per 100 m. */
function grid(n = 11, gap = 200): OsmWay[] {
  const id = (i: number, j: number) => i * 1000 + j + 1;
  const half = ((n - 1) * gap) / 2;
  const ways: OsmWay[] = [];
  for (let j = 0; j < n; j++) {
    const nodes = Array.from({ length: n }, (_, i) => id(i, j));
    ways.push({ id: 10_000 + j, tags: { highway: j === 5 ? 'residential' : 'path', name: `Row ${j}` }, nodes, coords: nodes.map((_, i) => P(i * gap - half, j * gap - half)) });
  }
  for (let i = 0; i < n; i++) {
    const nodes = Array.from({ length: n }, (_, j) => id(i, j));
    ways.push({ id: 20_000 + i, tags: { highway: 'path' }, nodes, coords: nodes.map((_, j) => P(i * gap - half, j * gap - half)) });
  }
  return ways;
}
const ele = (_lon: number, lat: number) => 100 + ((lat - C[1]) * M_PER_DEG) / 10;
// Ridden: the westernmost column, south to north.
const idx = new RideIndex([Float64Array.from([...P(-1000, -1000), ...P(-1000, 1000)])], [-1, 38, 1, 41]);
const net = buildNetwork(grid(), [AREA], idx.ridden, idx.directed);
const req = (points: [number, number][], more: Partial<ManualRequest> = {}): ManualRequest => ({ points, prefer: 'balanced', kinds: ['trail', 'track', 'cycleway', 'road'], allowRestricted: false, caution: 2, avoid: [], ...more });

test('a route through points: each leg on the paths, with its own stats adding up to the whole', () => {
  const r = planManual(net, req([P(-1000, -1000), P(-1000, 1000), P(0, 1000), P(0, 0)]), ele, 'x');
  assert.equal(r.legs.length, 3);
  assert.ok(Math.abs(r.stats.distance - 4000) < 20, `${r.stats.distance}`);
  assert.deepEqual(r.legs.map((l) => l.distance), [2000, 1000, 1000]);
  // The first leg is the ridden column, uphill; the last goes downhill.
  assert.equal(r.legs[0]!.known, 2000);
  assert.ok(r.legs[0]!.gain > 150 && r.legs[0]!.loss < 5, `${r.legs[0]!.gain}`);
  assert.ok(r.legs[2]!.loss > 80 && r.legs[2]!.gain < 5);
  assert.ok(Math.abs(r.legs[2]!.end - r.stats.distance) < 2, 'the last leg ends at the end');
  // Segments cover the whole route, in order, and know what is ridden.
  assert.equal(r.segments[0]!.from, 0);
  assert.ok(Math.abs(r.segments[r.segments.length - 1]!.to - r.stats.distance) < 2);
  assert.ok(r.segments.every((s, i) => i === 0 || s.from === r.segments[i - 1]!.to));
  assert.ok(r.segments[0]!.passes >= 1);
  assert.ok(r.segments.some((s) => s.passes === 0));
  assert.ok(r.rideability);
  assert.equal(r.snapped.length, 4);
  assert.match(r.name, /My route, 4\.0 km/);
});

test('out and back as drawn, a loop back to the start, and the routing style', () => {
  const back = planManual(net, req([P(0, 0), P(0, 800), P(0, 0)]), ele, 'x');
  assert.ok(Math.abs(back.stats.distance - 1600) < 20, 'kept as an out-and-back');
  assert.ok(back.loop, 'back where it started');
  const loop = planManual(net, req([P(0, 0), P(0, 400), P(400, 400), P(0, 0)]), ele, 'x');
  assert.ok(loop.loop);
  assert.match(loop.name, /My loop/);
  // From the middle of row 4 to the middle of row 6 across the road: "known" goes round by the ridden column.
  const short = planManual(net, req([P(-800, 600), P(-800, -600)], { prefer: 'shortest' }), ele, 'x');
  const known = planManual(net, req([P(-800, 600), P(-800, -600)], { prefer: 'known' }), ele, 'x');
  assert.ok(known.legs[0]!.known > short.legs[0]!.known, `${known.legs[0]!.known} vs ${short.legs[0]!.known}`);
});

test('points that cannot be reached are named', () => {
  // Two paths that never meet.
  const apart = buildNetwork([
    { id: 1, tags: { highway: 'path' }, nodes: [1, 2], coords: [P(0, 0), P(0, 500)] },
    { id: 2, tags: { highway: 'path' }, nodes: [3, 4], coords: [P(800, 0), P(800, 500)] },
  ], [AREA]);
  assert.throws(() => planManual(apart, req([P(0, 0), P(0, 500), P(800, 0)]), ele, 'x'), /Point 3 can't be reached from point 2/);
  assert.throws(() => planManual(net, req([P(0, 0), P(0, 50)], { kinds: ['road'] }), ele, 'x'), /same place/);
  assert.throws(() => planManualJob('k', { points: [C], prefer: 'balanced', kinds: ['trail'] }), /at least two points/);
  assert.throws(() => planManualJob('k', { points: [C, C], prefer: 'fast', kinds: ['trail'] }), /how the route goes/);
});
