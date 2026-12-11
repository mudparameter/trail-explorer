// Routes drawn point by point: you place the points, and each leg between two
// follows the paths, the best way under a routing style you choose, the caution
// on rough trails and the areas to avoid. Every leg is routed on its own, so an
// out-and-back you draw stays as drawn. Each leg and the whole route come with
// their stats, and the route with what is along it, for the elevation profile and
// the map. No Node, Electron or DOM here.
import type { Caution } from './caution.ts';
import type { Network } from './network.ts';
import { Planner, type Planned, type Step } from './planner.ts';
import type { RoadKind } from './roads.ts';
import { describe, statsOfLine, type PlannedRoute } from './route.ts';
import type { Shape } from './shapes.ts';
import { metres } from './track.ts';

/** How legs between points choose their way. */
export type Prefer = 'balanced' | 'shortest' | 'known' | 'new' | 'trails';
export const PREFER: Record<Prefer, { label: string; note: string; fresh: number; kinds?: Partial<Record<RoadKind, number>> }> = {
  balanced: { label: 'Balanced', note: 'Trails over roads, a little towards new trail.', fresh: 0.9 },
  shortest: { label: 'Shortest', note: 'The shortest way on the paths chosen.', fresh: 1, kinds: { trail: 1, track: 1, cycleway: 1, road: 1 } },
  known: { label: 'Trails I know', note: 'Paths you have ridden, even if it is further.', fresh: 1.8 },
  new: { label: 'New trail', note: 'Paths you haven’t ridden, even if it is further.', fresh: 0.55 },
  trails: { label: 'Trails over roads', note: 'Off road wherever it can, roads only to join up.', fresh: 0.9, kinds: { track: 1.05, cycleway: 1.6, road: 3 } },
};
export const isPrefer = (x: unknown): x is Prefer => typeof x === 'string' && x in PREFER;

export interface ManualRequest {
  /** The points clicked, in order. At least two. */
  points: [number, number][];
  prefer: Prefer;
  kinds: RoadKind[];
  allowRestricted: boolean;
  caution: Caution;
  avoid: Shape[];
}

/** One leg: from the point before to this one. */
export interface ManualLeg {
  /** Metres from the start where it ends. */
  end: number;
  distance: number;
  gain: number;
  loss: number;
  maxUp: number;
  maxDown: number;
  /** Metres on paths you have ridden, and on ones you haven't. */
  known: number;
  fresh: number;
  /** Metres against the way you usually ride, and steep rough climbs you haven't ridden up. */
  against: number;
  unproven: number;
  /** Metres inside areas to avoid. */
  avoided: number;
  kinds: Partial<Record<RoadKind, number>>;
  /** Highest mtb:scale on it, where tagged. */
  level: number | null;
  restricted: boolean;
}

/** A stretch of the route along one kind of path, for the profile and the map. */
export interface RouteSegment {
  /** Metres from the start. */
  from: number;
  to: number;
  kind: RoadKind;
  name: string | null;
  surface: string | null;
  level: number | null;
  /** Times you have ridden it; 0 for new to you. */
  passes: number;
  /** Fine, against the way you usually ride it, or a steep rough climb you haven't ridden up. */
  way: 'ok' | 'against' | 'unproven';
  restricted: boolean;
  /** Inside an area to avoid. */
  avoided: boolean;
}

export interface ManualRoute extends PlannedRoute {
  legs: ManualLeg[];
  segments: RouteSegment[];
  /** Where each point joined the paths, and how far from where it was clicked, in metres. */
  snapped: { at: [number, number]; off: number }[];
}

/** One Planner per network and set of choices, kept while points are added, so legs are found once. */
const PLANNERS = new WeakMap<Network, Map<string, Planner>>();
function plannerFor(net: Network, req: ManualRequest): Planner {
  const key = JSON.stringify([req.prefer, [...req.kinds].sort(), req.allowRestricted, req.caution, req.avoid]);
  let byNet = PLANNERS.get(net);
  if (!byNet) PLANNERS.set(net, (byNet = new Map()));
  let p = byNet.get(key);
  if (!p) {
    const pref = PREFER[req.prefer];
    p = new Planner(net, {
      start: req.points[0]!, finish: null, distance: 1000, climb: null, newTrail: 'some', kinds: req.kinds, allowRestricted: req.allowRestricted,
      caution: req.caution, avoid: req.avoid, costs: { fresh: pref.fresh, ...(pref.kinds ? { kinds: pref.kinds } : {}) },
    });
    byNet.set(key, p);
    if (byNet.size > 6) byNet.delete(byNet.keys().next().value!);
  }
  return p;
}

/**
 * The route through the points, with each leg's stats and what is along it.
 * Throws, saying which point, when one can't be joined to the paths or reached.
 */
export function planManual(net: Network, req: ManualRequest, ele: (lon: number, lat: number) => number, id: string): ManualRoute {
  const planner = plannerFor(net, req);
  const snaps = req.points.map((p, i) => {
    const s = planner.snap(p);
    if (!s) throw new Error(`Point ${i + 1} is not near any path you chose. Try more kinds of path.`);
    return s;
  });
  const steps: Step[] = [];
  const ends: number[] = [];
  for (let i = 1; i < snaps.length; i++) {
    const leg = planner.leg(snaps[i - 1]!.node, snaps[i]!.node);
    if (!leg) throw new Error(`Point ${i + 1} can't be reached from point ${i} on the paths chosen. Move it, or allow more kinds of path.`);
    steps.push(...leg);
    ends.push(steps.length);
  }
  if (!steps.length) throw new Error('The points all join the paths at the same place. Place them further apart, on the paths you chose.');
  const { edges, nodes } = net;
  const p: Planned = planner.summarize(steps);
  const loop = snaps.length > 2 && snaps[0]!.node === snaps[snaps.length - 1]!.node;
  const route = describe(p, ele, loop, id);
  // Metres along the route at the end of each step, from the same edge lengths the line is made of.
  const at: number[] = [];
  let m = 0;
  for (const s of steps) at.push((m += edges[s.edge]!.len));
  // The profile's line is measured point to point; scale edge metres onto it so legs line up with it.
  const lineLen = route.stats.distance || 1;
  const k = m ? lineLen / m : 1;
  const cum: number[] = [0];
  for (let i = 1; i < route.line.length; i++) cum.push(cum[i - 1]! + metres(route.line[i - 1]![0], route.line[i - 1]![1], route.line[i]![0], route.line[i]![1]));
  const slice = (from: number, to: number) => route.line.filter((_, i) => cum[i]! >= from - 0.5 && cum[i]! <= to + 0.5);

  const legs: ManualLeg[] = [];
  let first = 0;
  for (const end of ends) {
    const from = first ? at[first - 1]! * k : 0, to = end ? at[end - 1]! * k : 0;
    const leg: ManualLeg = {
      end: Math.round(to), distance: 0, gain: 0, loss: 0, maxUp: 0, maxDown: 0, known: 0, fresh: 0, against: 0, unproven: 0, avoided: 0, kinds: {}, level: null, restricted: false,
    };
    for (let i = first; i < end; i++) {
      const { edge, back } = steps[i]!;
      const e = edges[edge]!;
      leg.distance += e.len;
      if (e.ridden >= 0.5) leg.known += e.len;
      else leg.fresh += e.len;
      const why = planner.doubtOf(edge, back);
      if (why === 'against') leg.against += e.len;
      if (why === 'unproven') leg.unproven += e.len;
      leg.avoided += e.len * planner.avoidedShare(edge);
      leg.kinds[e.kind] = (leg.kinds[e.kind] ?? 0) + e.len;
      if (e.level !== null) leg.level = Math.max(leg.level ?? 0, e.level);
      if (e.restricted) leg.restricted = true;
    }
    const part = slice(from, to);
    if (part.length > 1) {
      const st = statsOfLine(part);
      Object.assign(leg, { gain: st.gain, loss: st.loss, maxUp: st.maxUp, maxDown: st.maxDown });
    }
    for (const key of ['distance', 'known', 'fresh', 'against', 'unproven', 'avoided'] as const) leg[key] = Math.round(leg[key]);
    legs.push(leg);
    first = end;
  }

  // What is along the route, joined where it stays the same.
  const segments: RouteSegment[] = [];
  steps.forEach(({ edge, back }, i) => {
    const e = edges[edge]!;
    const s: RouteSegment = {
      from: Math.round((i ? at[i - 1]! : 0) * k), to: Math.round(at[i]! * k), kind: e.kind, name: e.name, surface: e.surface, level: e.level,
      passes: e.ridden >= 0.5 ? Math.max(1, e.passes ?? 1) : 0, way: planner.doubtOf(edge, back) ?? 'ok', restricted: e.restricted, avoided: planner.avoidedShare(edge) >= 0.5,
    };
    const last = segments[segments.length - 1];
    if (last && last.kind === s.kind && last.name === s.name && last.surface === s.surface && last.level === s.level && last.passes === s.passes && last.way === s.way && last.restricted === s.restricted && last.avoided === s.avoided) last.to = s.to;
    else segments.push(s);
  });

  const km = (route.stats.distance / 1000).toFixed(1);
  return {
    ...route,
    name: `${loop ? 'My loop' : 'My route'}, ${km} km`,
    legs, segments,
    snapped: snaps.map((s) => ({ at: [nodes[s.node]!.lon, nodes[s.node]!.lat] as [number, number], off: Math.round(s.off) })),
  };
}
