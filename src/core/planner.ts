// Plans routes on a Network: loops from one point, or routes between two, near a
// wished-for distance, mixing trails you have ridden with ones you haven't.
// Everything here is deterministic: the same network and request always give
// the same routes. No Electron or DOM code here.
import { CAUTION_DEFAULT, CAUTIONS, doubt, leeway, type Caution, type Doubt } from './caution.ts';
import { findDescents, type Descent, type DescentWish, type Use } from './descent.ts';
import { walk, type Edge, type Network } from './network.ts';
import type { RoadKind } from './roads.ts';
import { insideAny, shapeBounds, type Shape } from './shapes.ts';
import { metres, M_PER_DEG } from './track.ts';

export type NewTrail = 'little' | 'some' | 'lots';

export interface PlanRequest {
  start: [number, number];
  /** Null for a loop back to the start. */
  finish: [number, number] | null;
  /** Metres. */
  distance: number;
  /** Metres of climbing wished for, if any. */
  climb: number | null;
  newTrail: NewTrail;
  /** Kinds of road the route may use. */
  kinds: RoadKind[];
  /** Use trails marked private or no bikes. */
  allowRestricted: boolean;
  /** Steepest descent allowed, in %. Null for any. Climbing a path steeper than this is fine. */
  maxDown?: number | null;
  /** Steepest climb allowed, in %. Null for any. Riding down a path steeper than this is fine. */
  maxUp?: number | null;
  /** Most technical path allowed, on the 0–6 mtb:scale. Untagged paths are always allowed. Null for any. */
  maxLevel?: number | null;
  /**
   * 0 for the usual routes. Each other number turns the shapes and nudges path
   * choices a different way, for a fresh set from the same request. Still the same every time.
   */
  variant?: number;
  /** Take in your favourite trails: the ones you have ridden most in these areas. */
  favorites?: boolean;
  /**
   * Metres either side of the distance that are fine. With it, routes are planned
   * for a few distances in that range and the ones within it are kept, closest first.
   */
  tolerance?: number | null;
  /**
   * A long descent the route must include. Planning fails, saying why, when the
   * chosen areas have none that long. Needs heights on the network (addHeights).
   */
  descent?: DescentWish | null;
  /**
   * How careful to be about which way rough paths are ridden: against the way you
   * usually ride them, or up steep climbs you haven't ridden. Left out: Balanced.
   */
  caution?: Caution;
  /** Areas to keep routes out of: their paths are used only when there is no other way. */
  avoid?: Shape[];
  /**
   * In place of the usual weights: how much unridden trail costs per metre
   * compared with ridden (below 1 seeks it out), and the cost of each kind of path.
   * For routes drawn point by point.
   */
  costs?: { fresh: number; kinds?: Partial<Record<RoadKind, number>> };
}

/** Paths inside areas to avoid cost this much more, so routes use them only when there is no other way, such as from a start inside one. */
export const AVOID_COST = 25;

/** Favourite trails cost this much less per metre, so routes go out of their way for them. */
const FAVORITE_COST = 0.35;

/**
 * Your favourite trails in a network: edges ridden at least twice, and either in
 * the most-ridden fifth of what you have ridden there (by length) or ridden at
 * least half as often as your most-ridden one. Edge indexes.
 */
export function favoriteEdges(net: Network): Set<number> {
  const ridden = net.edges.map((e, i) => ({ i, n: e.ridden >= 0.5 ? (e.passes ?? 0) : 0, len: e.len })).filter((x) => x.n >= 2);
  if (!ridden.length) return new Set();
  const total = ridden.reduce((s, x) => s + x.len, 0);
  ridden.sort((a, b) => b.n - a.n || a.i - b.i);
  // The most-ridden fifth by length, and everything ridden as often as its last edge.
  let sum = 0, cut = ridden[0]!.n;
  for (const x of ridden) {
    if (sum >= total * 0.2) break;
    sum += x.len;
    cut = x.n;
  }
  const min = Math.max(2, Math.min(cut, Math.ceil(ridden[0]!.n / 2)));
  return new Set(ridden.filter((x) => x.n >= min).map((x) => x.i));
}

/** Descents found per network, by the rules that find them: planning several distances or variants finds them once. */
const DESCENT_CACHE = new WeakMap<Network, Map<string, { found: Descent[]; longest: number }>>();
const km = (m: number) => `${(m / 1000).toFixed(1)} km`;

/** A number from 0 to 1 from two integers, always the same for the same two. */
function hash01(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

export type Level = 'Easy' | 'Moderate' | 'Hard' | 'Very hard';

/** What the magic planner asks for: only a place, a distance and a difficulty. */
export interface MagicRequest {
  start: [number, number];
  finish: [number, number] | null;
  distance: number;
  /** Metres either side of the distance that are fine. */
  tolerance: number;
  difficulty: Level;
  variant?: number;
  /** Take in your favourite trails, as with planning by hand. */
  favorites?: boolean;
  /** A long descent the routes must include, as with planning by hand. */
  descent?: DescentWish | null;
  /** As with planning by hand. */
  caution?: Caution;
  avoid?: Shape[];
}

/**
 * What suits each difficulty, for the magic planner: the steepest climbs and
 * descents, the most technical paths (mtb:scale), and about how much climbing per km.
 * These match the ratings routes are given, so a route made with them rates as asked.
 */
export const MAGIC: Record<Level, { maxUp: number | null; maxDown: number | null; maxLevel: number | null; climbPerKm: number }> = {
  // Ratings count climbs from 15% and 20%, and descents from 20% and 28%: each
  // difficulty allows the steepness that earns it, and nothing steeper.
  Easy: { maxUp: 12, maxDown: 14, maxLevel: 1, climbPerKm: 12 },
  Moderate: { maxUp: 19, maxDown: 22, maxLevel: 2, climbPerKm: 24 },
  Hard: { maxUp: 27, maxDown: 32, maxLevel: 3, climbPerKm: 34 },
  'Very hard': { maxUp: null, maxDown: null, maxLevel: null, climbPerKm: 45 },
};

/** How each choice of new trail weighs unridden trail, and the share of the route it aims for. */
const NEW: Record<NewTrail, { discount: number; aim: [number, number]; target: number }> = {
  little: { discount: 1.15, aim: [0.05, 0.3], target: 0.15 },
  some: { discount: 0.9, aim: [0.25, 0.55], target: 0.4 },
  lots: { discount: 0.6, aim: [0.45, 0.85], target: 0.75 },
};
/** Roads are fine for joining trails up, but not for whole routes. */
const KIND_COST: Record<RoadKind, number> = { trail: 1, track: 1.05, cycleway: 1.15, road: 1.6 };
/** Using an edge twice in one route costs this much more, so routes don't double back. */
const REUSE = 4;

export interface Step {
  edge: number;
  /** Travelled from b to a. */
  back: boolean;
}

export interface Planned {
  /** The edges in order. */
  steps: Step[];
  /** lon, lat per point along the route. */
  line: [number, number][];
  distance: number;
  /** Metres on trail you haven't ridden. */
  fresh: number;
  /** Metres on edges used more than once. */
  repeated: number;
  kinds: Partial<Record<RoadKind, number>>;
  /** Highest mtb:scale or sac_scale on the route. */
  level: number | null;
  /** Metres on your favourite trails, counted once. */
  favorite: number;
  restricted: boolean;
  /** Compass direction of the route's middle from the start, for its name. */
  heading: string;
  /** The long descent asked for: where it is in `line` (first and last point), how long and how far down. */
  descent?: { from: number; to: number; length: number; drop: number };
  /** Metres on rough paths ridden against the way you usually ride them. */
  against: number;
  /** Metres on rough paths climbing steeper than the caution allows, that you haven't ridden up. */
  unproven: number;
  /** Metres inside areas to avoid. */
  avoided: number;
  /** Metres on rough paths (not roads, cycleways or paved), and of those, ridden before going the same way. Counted once each. */
  rough?: number;
  roughKnown?: number;
}

/** The share of each edge inside areas to avoid, worked out once per network and set of areas. */
const AVOID_CACHE = new WeakMap<Network, Map<string, Float32Array>>();
function avoidShares(net: Network, avoid: Shape[]): Float32Array {
  const key = JSON.stringify(avoid);
  let byNet = AVOID_CACHE.get(net);
  if (!byNet) AVOID_CACHE.set(net, (byNet = new Map()));
  let out = byNet.get(key);
  if (out) return out;
  out = new Float32Array(net.edges.length);
  const boxes = avoid.map(shapeBounds);
  for (const [i, e] of net.edges.entries()) {
    let w = Infinity, so = Infinity, ea = -Infinity, no = -Infinity;
    for (let k = 0; k < e.coords.length; k += 2) {
      w = Math.min(w, e.coords[k]!); ea = Math.max(ea, e.coords[k]!);
      so = Math.min(so, e.coords[k + 1]!); no = Math.max(no, e.coords[k + 1]!);
    }
    const near = avoid.filter((_, j) => boxes[j]![0] <= ea && boxes[j]![2] >= w && boxes[j]![1] <= no && boxes[j]![3] >= so);
    if (!near.length) continue;
    const pts: [number, number][] = [];
    for (let k = 0; k < e.coords.length; k += 2) pts.push([e.coords[k]!, e.coords[k + 1]!]);
    let n = 0, hit = 0;
    walk(pts, Math.max(5, e.len / 100), (lon, lat) => {
      n++;
      if (insideAny(near, lon, lat)) hit++;
    });
    out[i] = n ? hit / n : insideAny(near, pts[0]![0], pts[0]![1]) ? 1 : 0;
  }
  byNet.set(key, out);
  if (byNet.size > 10) byNet.delete(byNet.keys().next().value!);
  return out;
}

// --- graph search -------------------------------------------------------------------

class Heap {
  private k: number[] = [];
  private v: number[] = [];
  get size() {
    return this.k.length;
  }
  push(key: number, val: number) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i) {
      const p = (i - 1) >> 1;
      if (k[p]! <= key) break;
      k[i] = k[p]!;
      v[i] = v[p]!;
      i = p;
    }
    k[i] = key;
    v[i] = val;
  }
  pop(): number {
    const k = this.k, v = this.v;
    const top = v[0]!;
    const lk = k.pop()!, lv = v.pop()!;
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= k.length) break;
        if (c + 1 < k.length && k[c + 1]! < k[c]!) c++;
        if (k[c]! >= lk) break;
        k[i] = k[c]!;
        v[i] = v[c]!;
        i = c;
      }
      k[i] = lk;
      v[i] = lv;
    }
    return top;
  }
}

export class Planner {
  readonly net: Network;
  private req: PlanRequest;
  /** For node i: edge index × 2 + (1 if leaving by b). */
  private adj: number[][];
  /** Cost per edge direction: [a→b, b→a]. Infinity where not allowed. */
  private cost: Float64Array;
  /** The cheapest cost per metre, for the A* estimate. */
  private cheapest: number;
  /** Nodes reachable from the start. */
  private reach: Set<number> = new Set();
  /** Reachable nodes on a trail you haven't ridden. */
  private fresh: Set<number> = new Set();
  private startNode: number;
  /** Favourite edges, when asked for. */
  private favs: Set<number>;
  private favLength = 0;
  /** Why each edge direction is doubtful, if it is: [a→b, b→a] per edge. */
  private doubts: (Doubt | null)[];
  /** Share of each edge inside areas to avoid. */
  private avoided: Float32Array;
  /** Reachable nodes a waypoint may be at: not deep inside an area to avoid. */
  private open: Set<number> = new Set();

  constructor(net: Network, req: PlanRequest) {
    this.net = net;
    this.req = req;
    const discount = req.costs?.fresh ?? NEW[req.newTrail].discount;
    const kindCost = { ...KIND_COST, ...req.costs?.kinds };
    const caution = CAUTIONS[req.caution ?? CAUTION_DEFAULT];
    this.doubts = net.edges.flatMap((e) => [doubt(e, 0, caution), doubt(e, 1, caution)]);
    this.avoided = req.avoid?.length ? avoidShares(net, req.avoid) : new Float32Array(net.edges.length);
    this.favs = req.favorites ? favoriteEdges(net) : new Set();
    this.favLength = [...this.favs].reduce((n, i) => n + net.edges[i]!.len, 0);
    this.adj = net.nodes.map(() => []);
    this.cost = new Float64Array(net.edges.length * 2);
    let cheapest = Infinity;
    net.edges.forEach((e, i) => {
      const tooHard = req.maxLevel != null && e.level !== null && e.level > req.maxLevel;
      const ok = req.kinds.includes(e.kind) && (req.allowRestricted || !e.restricted) && !tooHard;
      // Another variant weighs each path a little differently, so the search finds other ways.
      const jitter = req.variant ? 1 + 0.6 * hash01(i, req.variant) : 1;
      const fav = this.favs.has(i) ? FAVORITE_COST : 1;
      const c = ok ? e.len * kindCost[e.kind] * (e.ridden + (1 - e.ridden) * discount) * jitter * fav : Infinity;
      // Too steep to ride down, or up, that way. Climbing one way is descending the
      // other, so the descent going back is the climb. Unknown elevation (NaN) never rules a path out.
      const maxDown = req.maxDown ?? null, maxUp = req.maxUp ?? null;
      const steep = (way: 0 | 1) => !!e.down && ((maxDown !== null && e.down[way] > maxDown) || (maxUp !== null && e.down[1 - way]! > maxUp));
      // The wrong way on a rough path, and areas to avoid, cost more. Never less, so the A* estimate still holds.
      const away = 1 + (AVOID_COST - 1) * this.avoided[i]!;
      const way = (w: 0 | 1) => c * away * (this.doubts[i * 2 + w] ? caution.cost : 1);
      this.cost[i * 2] = e.oneway === -1 || steep(0) ? Infinity : way(0);
      this.cost[i * 2 + 1] = e.oneway === 1 || steep(1) ? Infinity : way(1);
      if (ok) cheapest = Math.min(cheapest, c / e.len);
      this.adj[e.a]!.push(i * 2);
      this.adj[e.b]!.push(i * 2 + 1);
    });
    this.cheapest = Number.isFinite(cheapest) ? cheapest : 1;
    this.startNode = this.nearest(req.start, null);
    if (this.startNode < 0) throw new Error('There are no paths you can use near the start. Try another kind of path, or a point inside an area.');
    // What can be reached from the start, so waypoints are never cut off.
    const stack = [this.startNode];
    this.reach.add(this.startNode);
    while (stack.length) {
      const n = stack.pop()!;
      for (const ed of this.adj[n]!) {
        if (!Number.isFinite(this.cost[ed]!)) continue;
        const e = net.edges[ed >> 1]!;
        const to = ed & 1 ? e.a : e.b;
        if (!this.reach.has(to)) {
          this.reach.add(to);
          stack.push(to);
        }
      }
    }
    for (const n of this.reach) {
      // A waypoint inside an area to avoid would pull routes in: only where some usable path is mostly outside.
      if (!this.adj[n]!.some((ed) => Number.isFinite(this.cost[ed]!) && this.avoided[ed >> 1]! < 0.5)) continue;
      this.open.add(n);
      if (this.adj[n]!.some((ed) => Number.isFinite(this.cost[ed]!) && net.edges[ed >> 1]!.ridden < 0.5 && this.avoided[ed >> 1]! < 0.5)) this.fresh.add(n);
    }
  }

  /** The node nearest a point, among those `among` allows (any with an allowed edge, if null). */
  private nearest([lon, lat]: [number, number], among: Set<number> | null): number {
    let best = -1, bestD = Infinity;
    const k = Math.cos((lat * Math.PI) / 180);
    this.net.nodes.forEach((p, i) => {
      if (among ? !among.has(i) : !this.adj[i]!.some((ed) => Number.isFinite(this.cost[ed]!) || Number.isFinite(this.cost[ed ^ 1]!))) return;
      const d = ((p.lon - lon) * k) ** 2 + (p.lat - lat) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  /** A* from one node to another. `used` edges cost REUSE times more. */
  private path(from: number, to: number, used: Set<number>): Step[] | null {
    if (from === to) return [];
    const { nodes, edges } = this.net;
    const goal = nodes[to]!;
    const k = Math.cos((goal.lat * Math.PI) / 180);
    const h = (n: number) => Math.hypot((nodes[n]!.lon - goal.lon) * k, nodes[n]!.lat - goal.lat) * M_PER_DEG * this.cheapest;
    const g = new Map<number, number>([[from, 0]]);
    const via = new Map<number, number>();
    const done = new Set<number>();
    const heap = new Heap();
    heap.push(h(from), from);
    while (heap.size) {
      const n = heap.pop();
      if (done.has(n)) continue;
      if (n === to) break;
      done.add(n);
      const gn = g.get(n)!;
      for (const ed of this.adj[n]!) {
        let c = this.cost[ed]!;
        if (!Number.isFinite(c)) continue;
        if (used.has(ed >> 1)) c *= REUSE;
        const e = edges[ed >> 1]!;
        const m = ed & 1 ? e.a : e.b;
        const gm = gn + c;
        if (gm < (g.get(m) ?? Infinity)) {
          g.set(m, gm);
          via.set(m, ed);
          heap.push(gm + h(m), m);
        }
      }
    }
    if (!via.has(to)) return null;
    const out: Step[] = [];
    for (let n = to; n !== from; ) {
      const ed = via.get(n)!;
      const e = edges[ed >> 1]!;
      out.push({ edge: ed >> 1, back: (ed & 1) === 1 });
      n = ed & 1 ? e.b : e.a;
    }
    return out.reverse();
  }

  /** A route through points in order, or null if a leg can't be made. Edges in `used` are avoided where they can be. */
  private through(points: number[], avoid: Iterable<number> = []): Step[] | null {
    const steps: Step[] = [];
    const used = new Set<number>(avoid);
    for (let i = 1; i < points.length; i++) {
      const leg = this.path(points[i - 1]!, points[i]!, used);
      if (!leg) return null;
      for (const s of leg) {
        steps.push(s);
        used.add(s.edge);
      }
    }
    return dropSpurs(steps);
  }

  /**
   * A waypoint near a place: the nearest reachable junction, or with lots of new
   * trail wished for, the nearest one on a trail you haven't ridden, if there is one close.
   */
  private waypoint(p: [number, number], within: number): number {
    const any = this.nearest(p, this.open.size ? this.open : this.reach);
    if (this.req.newTrail !== 'lots') return any;
    const f = this.nearest(p, this.fresh);
    if (f < 0) return any;
    const a = this.net.nodes[any]!, b = this.net.nodes[f]!;
    return metres(p[0], p[1], b.lon, b.lat) - metres(p[0], p[1], a.lon, a.lat) <= within ? f : any;
  }

  private summary(steps: Step[], span?: { from: number; to: number; descent: Descent }): Planned {
    const { edges, nodes } = this.net;
    const line: [number, number][] = [];
    const at: [number, number] = [0, 0];
    const count = new Map<number, number>();
    const kinds: Partial<Record<RoadKind, number>> = {};
    let distance = 0, fresh = 0, repeated = 0, favorite = 0, level: number | null = null, restricted = false, against = 0, unproven = 0, avoided = 0, rough = 0, roughKnown = 0;
    for (const [i, { edge, back }] of steps.entries()) {
      if (span && i === span.from) at[0] = Math.max(0, line.length - 1);
      const e = edges[edge]!;
      const pts: [number, number][] = [];
      for (let k = 0; k < e.coords.length; k += 2) pts.push([e.coords[k]!, e.coords[k + 1]!]);
      if (back) pts.reverse();
      line.push(...(line.length ? pts.slice(1) : pts));
      const seen = count.get(edge) ?? 0;
      count.set(edge, seen + 1);
      distance += e.len;
      if (seen) repeated += e.len;
      else {
        fresh += e.len * (1 - e.ridden);
        if (this.favs.has(edge)) favorite += e.len;
      }
      kinds[e.kind] = (kinds[e.kind] ?? 0) + e.len;
      if (e.level !== null) level = Math.max(level ?? 0, e.level);
      if (e.restricted) restricted = true;
      const why = this.doubts[edge * 2 + (back ? 1 : 0)];
      if (why === 'against') against += e.len;
      else if (why === 'unproven') unproven += e.len;
      avoided += e.len * this.avoided[edge]!;
      if (!seen && leeway(e) !== null) {
        rough += e.len;
        // Ridden before, that way where it is known which way.
        if (e.ridden >= 0.5 && (!e.dirs || e.dirs[back ? 1 : 0] >= 1)) roughKnown += e.len;
      }
      if (span && i === span.to - 1) at[1] = line.length - 1;
    }
    const s = nodes[this.startNode]!;
    const mid = line[Math.floor(line.length / 2)] ?? [s.lon, s.lat];
    return {
      steps, line, distance, fresh, repeated, favorite, kinds, level, restricted, heading: compass(s.lon, s.lat, mid[0], mid[1]), against, unproven, avoided, rough, roughKnown,
      ...(span ? { descent: { from: at[0], to: at[1], length: span.descent.length, drop: span.descent.drop } } : {}),
    };
  }

  // --- for routes drawn point by point ---------------------------------------------------

  /** The junction nearest a point that some allowed path leaves from, and how far away it is in metres; null when there is none. */
  snap(p: [number, number]): { node: number; off: number } | null {
    const n = this.nearest(p, null);
    if (n < 0) return null;
    const q = this.net.nodes[n]!;
    return { node: n, off: metres(p[0], p[1], q.lon, q.lat) };
  }

  private legs = new Map<string, Step[] | null>();
  /** The best way from one junction to another on its own, or null when there is none. Kept, as points are added one at a time. */
  leg(from: number, to: number): Step[] | null {
    const key = `${from}>${to}`;
    if (!this.legs.has(key)) {
      this.legs.set(key, this.path(from, to, new Set()));
      if (this.legs.size > 2000) this.legs.delete(this.legs.keys().next().value!);
    }
    return this.legs.get(key)!;
  }

  /** A route's totals from its edges in order, as planned routes have them. */
  summarize(steps: Step[]): Planned {
    return this.summary(steps);
  }

  /** Why riding an edge one way is doubtful under the request's caution, or null. */
  doubtOf(edge: number, back: boolean): Doubt | null {
    return this.doubts[edge * 2 + (back ? 1 : 0)] ?? null;
  }

  /** Share of an edge inside areas to avoid. */
  avoidedShare(edge: number): number {
    return this.avoided[edge] ?? 0;
  }

  /** Up to `count` different routes for the request, best first. */
  plan(count = 5, climbOf?: (p: Planned) => number): Planned[] {
    if (this.req.descent) return this.planDescent(this.req.descent, count, climbOf);
    const { start, finish, distance } = this.req;
    const s = this.startNode;
    const f = finish ? this.nearest(finish, this.reach) : s;
    if (f < 0) throw new Error('The finish cannot be reached from the start on the paths chosen.');
    const sp = this.net.nodes[s]!;
    const fp = this.net.nodes[f]!;
    const candidates: Planned[] = [];
    const tried = new Set<string>();
    const attempt = (points: number[]) => {
      const key = points.join(',');
      if (tried.has(key)) return null;
      tried.add(key);
      const steps = this.through(points);
      return steps && steps.length ? this.summary(steps) : null;
    };

    // Shapes, each grown or shrunk a few times until it is near the distance.
    // Another variant turns them part of the way round, so they reach other places.
    const variant = this.req.variant ?? 0;
    const turn = variant ? (hash01(variant, 7) - 0.5) * (Math.PI / 4) + variant * 0.3 : 0;
    const shapes: ((scale: number) => [number, number][])[] = [];
    if (!finish) {
      for (let i = 0; i < 8; i++) {
        const b = (i * Math.PI) / 4 + turn;
        // A triangle out and back…
        shapes.push((r) => [offset(start, b - 0.6, r), offset(start, b + 0.6, r)]);
        // …and a wider, rounder loop.
        shapes.push((r) => [offset(start, b - 0.8, r * 0.8), offset(start, b, r * 1.1), offset(start, b + 0.8, r * 0.8)]);
      }
    } else {
      const direct = metres(sp.lon, sp.lat, fp.lon, fp.lat);
      const b = Math.atan2((fp.lon - sp.lon) * Math.cos((sp.lat * Math.PI) / 180), fp.lat - sp.lat) + turn / 3;
      const mid: [number, number] = [(sp.lon + fp.lon) / 2, (sp.lat + fp.lat) / 2];
      shapes.push(() => []);
      for (const side of [-1, 1]) {
        shapes.push((r) => [offset(mid, b + (side * Math.PI) / 2, r)]);
        shapes.push((r) => [offset(offset(start, b, direct / 4), b + (side * Math.PI) / 2, r), offset(offset(start, b, (direct * 3) / 4), b + (side * Math.PI) / 2, r)]);
      }
    }
    // Shapes through favourite trails, so routes reach them even when the usual shapes don't pass by.
    for (const { a, b, free } of this.favoriteRuns(distance)) {
      if (!finish) {
        // Out to the stretch, along it, and round by a third place sized to the distance.
        const far = Math.atan2((b[0] - start[0]) * Math.cos((start[1] * Math.PI) / 180), b[1] - start[1]);
        // The third place goes several ways round, so a route can take in the stretch and other ground too.
        // A stretch with a way to ride it (a downhill trail, say) is always ridden that way.
        for (const k of [0.9, 1.8, Math.PI]) {
          shapes.push((r) => [a, b, offset(start, far + k + turn, r)]);
          shapes.push((r) => (free ? [offset(start, far - k + turn, r), b, a] : [offset(start, far - k + turn, r), a, b]));
        }
        shapes.push(() => [a, b]);
      } else shapes.push(() => [a, b]);
    }
    for (const shape of shapes) {
      // First guess: paths wind, so a shape is about a third longer on the ground.
      let r = (variant ? 0.85 + 0.3 * hash01(variant, shapes.indexOf(shape)) : 1) * (finish ? Math.sqrt(Math.max(0, (distance / 1.3 / 2) ** 2 - (metres(sp.lon, sp.lat, fp.lon, fp.lat) / 2) ** 2)) : distance / 1.3 / 3.2);
      let best: Planned | null = null;
      for (let tries = 0; tries < 4; tries++) {
        const via = shape(r).map((p) => this.waypoint(p, Math.max(150, r / 8)));
        const p = attempt([s, ...via, f]);
        if (p && (!best || Math.abs(p.distance - distance) < Math.abs(best.distance - distance))) best = p;
        if (!p || Math.abs(p.distance - distance) / distance < 0.08 || !shape(1).length) break;
        r *= Math.max(0.5, Math.min(2, distance / p.distance));
      }
      if (best) candidates.push(best);
    }
    return this.pick(candidates, count, climbOf);
  }

  /** How a way along an edge can be used in a descent: the route's own rules, but roads may always join trails. */
  private descentUse(d: number): Use {
    const e = this.net.edges[d >> 1]!;
    const req = this.req;
    if ((d & 1 ? e.oneway === 1 : e.oneway === -1) || (!req.allowRestricted && e.restricted)) return 'no';
    if (req.maxLevel != null && e.level !== null && e.level > req.maxLevel) return 'no';
    const way = d & 1;
    if (e.down && ((req.maxDown != null && e.down[way]! > req.maxDown) || (req.maxUp != null && e.down[1 - way]! > req.maxUp))) return 'no';
    // Not the wrong way on a rough path, or through an area to avoid.
    if (this.doubts[d] || this.avoided[d >> 1]! >= 0.5) return 'no';
    if (req.kinds.includes(e.kind)) return 'ok';
    return e.kind === 'road' ? 'connector' : 'no';
  }

  /** Descents for this request, worked out once per network and rules. */
  private descents(wish: DescentWish): { found: Descent[]; longest: number } {
    const r = this.req;
    const key = JSON.stringify([wish, [...r.kinds].sort(), r.allowRestricted, r.maxDown ?? null, r.maxUp ?? null, r.maxLevel ?? null, r.caution ?? CAUTION_DEFAULT, r.avoid ?? []]);
    let byNet = DESCENT_CACHE.get(this.net);
    if (!byNet) DESCENT_CACHE.set(this.net, (byNet = new Map()));
    let out = byNet.get(key);
    if (!out) {
      out = findDescents(this.net, (d) => this.descentUse(d), wish);
      byNet.set(key, out);
      if (byNet.size > 20) byNet.delete(byNet.keys().next().value!);
    }
    return out;
  }

  /**
   * Routes that include a long descent: to its top, down it, and on to the
   * finish (or back to the start), with a detour before or after it to come
   * near the distance. Throws, saying why, when there is no descent that long
   * or none can be reached.
   */
  private planDescent(wish: DescentWish, count: number, climbOf?: (p: Planned) => number): Planned[] {
    const { start, finish, distance } = this.req;
    const { found, longest } = this.descents(wish);
    const rules = `at least ${wish.minGrade}% down on average, never climbing more than ${wish.maxClimb} m on the way`;
    if (!found.length) {
      throw new Error(longest
        ? `No descent here is ${km(wish.length)} long. The longest is ${km(longest)} (${rules}). Ask for a shorter descent, a lower average steepness or a bigger climb allowance, or add bigger areas.`
        : `No descent was found here (${rules}). Elevation may be missing, or the areas may be too flat or too small.`);
    }
    const s = this.startNode;
    const f = finish ? this.nearest(finish, this.reach) : s;
    if (f < 0) throw new Error('The finish cannot be reached from the start on the paths chosen.');
    const reachable = found.filter((d) => this.reach.has(d.top));
    if (!reachable.length) {
      throw new Error(`There ${found.length === 1 ? 'is a descent' : 'are descents'} of ${km(wish.length)} or more here, but none can be reached from the start on the paths chosen. Try another start, or more kinds of path.`);
    }
    // Nearest the start and finish first. Another variant starts further down the list.
    const near = (n: number, m: number) => metres(this.net.nodes[n]!.lon, this.net.nodes[n]!.lat, this.net.nodes[m]!.lon, this.net.nodes[m]!.lat);
    const ranked = [...reachable].sort((a, b) => near(s, a.top) + near(a.bottom, f) - (near(s, b.top) + near(b.bottom, f)) || a.length - b.length);
    const variant = this.req.variant ?? 0;
    const pickN = Math.min(4, ranked.length);
    const chosen = Array.from({ length: pickN }, (_, i) => ranked[(i + variant * pickN) % ranked.length]!);
    const turn = variant ? (hash01(variant, 7) - 0.5) * (Math.PI / 4) + variant * 0.3 : 0;
    const candidates: Planned[] = [];
    for (const d of chosen) {
      const edgesOf = d.steps.map((x) => x.edge);
      const make = (pre: number[], post: number[]): Planned | null => {
        const up = this.through([s, ...pre, d.top], edgesOf);
        if (!up) return null;
        const on = this.through([d.bottom, ...post, f], [...edgesOf, ...up.map((x) => x.edge)]);
        if (!on) return null;
        const steps = [...up, ...d.steps, ...on];
        return this.summary(steps, { from: up.length, to: up.length + d.steps.length, descent: d });
      };
      const base = make([], []);
      if (!base) continue;
      candidates.push(base);
      if (base.distance >= distance * 0.92) continue;
      // Too short: a detour on the way to the top, or after the bottom, sized to the distance still wanted.
      const top = this.net.nodes[d.top]!, bottom = this.net.nodes[d.bottom]!;
      for (let i = 0; i < 4; i++) {
        const b = (i * Math.PI) / 2 + turn;
        for (const before of [true, false]) {
          const from: [number, number] = before ? [(start[0] + top.lon) / 2, (start[1] + top.lat) / 2] : [(bottom.lon + (finish ?? start)[0]) / 2, (bottom.lat + (finish ?? start)[1]) / 2];
          let r = (distance - base.distance) / 2.6;
          let best: Planned | null = null;
          for (let tries = 0; tries < 4; tries++) {
            const w = this.waypoint(offset(from, b, r), Math.max(150, r / 8));
            const p = before ? make([w], []) : make([], [w]);
            if (p && (!best || Math.abs(p.distance - distance) < Math.abs(best.distance - distance))) best = p;
            if (!p || Math.abs(p.distance - distance) / distance < 0.08 || p.distance <= base.distance) break;
            r *= Math.max(0.5, Math.min(2, (distance - base.distance) / (p.distance - base.distance)));
          }
          if (best) candidates.push(best);
        }
      }
    }
    if (!candidates.length) throw new Error(`The descents of ${km(wish.length)} or more here can't be joined into a route from the start${finish ? ' to the finish' : ''} on the paths chosen. Try another start, or more kinds of path.`);
    return this.pick(candidates, count, climbOf);
  }

  /**
   * Stretches of favourite trail to ride along, as the places at each end: the
   * favourite edges joined into runs, each cut to at most a third of the
   * distance, nearest the start first. Routing through both ends rides the stretch.
   * Where one way along it is doubtful (against how you ride it, or an unproven
   * steep climb), `a` to `b` is the better way and `free` is false.
   */
  private favoriteRuns(distance: number): { a: [number, number]; b: [number, number]; free: boolean }[] {
    if (!this.favs.size) return [];
    const { edges, nodes } = this.net;
    const s = nodes[this.startNode]!;
    // Favourite edges by node, to walk along runs.
    const at = new Map<number, number[]>();
    for (const i of this.favs) {
      const e = edges[i]!;
      if (!this.reach.has(e.a)) continue;
      for (const n of [e.a, e.b]) at.set(n, [...(at.get(n) ?? []), i]);
    }
    const used = new Set<number>();
    const runs: { nodes: number[]; len: number }[] = [];
    for (const first of [...this.favs].sort((a, b) => a - b)) {
      if (used.has(first) || !at.has(edges[first]!.a)) continue;
      // Grow both ways from this edge while there is exactly one way on, so a run is one line.
      used.add(first);
      let line = [edges[first]!.a, edges[first]!.b];
      let len = edges[first]!.len;
      for (const end of [1, 0]) {
        for (;;) {
          const n = end ? line[line.length - 1]! : line[0]!;
          const next = (at.get(n) ?? []).filter((i) => !used.has(i));
          if (next.length !== 1) break;
          const e = edges[next[0]!]!;
          used.add(next[0]!);
          const other = e.a === n ? e.b : e.a;
          if (line.includes(other)) break;
          line = end ? [...line, other] : [other, ...line];
          len += e.len;
        }
      }
      runs.push({ nodes: line, len });
    }
    const near = (n: number) => metres(s.lon, s.lat, nodes[n]!.lon, nodes[n]!.lat);
    const out: { a: [number, number]; b: [number, number]; free: boolean }[] = [];
    /** Metres of doubtful riding along nodes in order. */
    const doubtful = (ns: number[]) => {
      let m = 0;
      for (let k = 1; k < ns.length; k++) {
        const i = (at.get(ns[k - 1]!) ?? []).find((x) => {
          const e = edges[x]!;
          return (e.a === ns[k - 1] && e.b === ns[k]) || (e.b === ns[k - 1] && e.a === ns[k]);
        });
        if (i === undefined) continue;
        if (this.doubts[i * 2 + (edges[i]!.a === ns[k - 1] ? 0 : 1)]) m += edges[i]!.len;
      }
      return m;
    };
    for (const r of runs.sort((a, b) => b.len - a.len)) {
      if (r.len < 100) continue;
      // Join it where it is nearest the start, ride the way with more of it, and stop at a third of the distance.
      let m = 0;
      r.nodes.forEach((n, i) => { if (near(n) < near(r.nodes[m]!)) m = i; });
      const ns = m >= (r.nodes.length - 1) / 2 ? r.nodes.slice(0, m + 1).reverse() : r.nodes.slice(m);
      if (ns.length < 2 || near(ns[0]!) > distance / 2.5) continue;
      let k = 1, done = 0;
      for (; k < ns.length - 1; k++) {
        done += metres(nodes[ns[k - 1]!]!.lon, nodes[ns[k - 1]!]!.lat, nodes[ns[k]!]!.lon, nodes[ns[k]!]!.lat);
        if (done >= distance / 3) break;
      }
      const along = ns.slice(0, k + 1);
      const fwd = doubtful(along), back = doubtful([...along].reverse());
      const [a, b] = back < fwd ? [nodes[ns[k]!]!, nodes[ns[0]!]!] : [nodes[ns[0]!]!, nodes[ns[k]!]!];
      out.push({ a: [a.lon, a.lat], b: [b.lon, b.lat], free: fwd === back });
      if (out.length >= 3) break;
    }
    return out;
  }

  /** The best routes that are not too alike. */
  private pick(all: Planned[], count: number, climbOf?: (p: Planned) => number): Planned[] {
    const { distance, climb, newTrail } = this.req;
    const { aim: [lo, hi], target } = NEW[newTrail];
    const score = (p: Planned) => {
      const share = p.fresh / p.distance;
      let s = 3 * Math.abs(p.distance - distance) / distance;
      // Some new trail each ride, not all of it: the area fills in over several.
      s += 4 * (share < lo ? lo - share : share > hi ? share - hi : 0) + 1.5 * Math.abs(share - target);
      s += 2 * (p.repeated / p.distance);
      // The wrong way on rough paths, and areas to avoid, only where nothing better can be found.
      s += 6 * ((p.against + p.unproven) / p.distance) + 6 * (p.avoided / p.distance);
      // Asked for favourites: aim for about a quarter of the route on them (or all there are).
      if (this.favs.size) {
        const want = Math.min(p.distance / 4, this.favLength);
        s += 3 * Math.max(0, 1 - p.favorite / Math.max(want, 1));
      }
      if (climb !== null && climbOf) s += Math.abs(climbOf(p) - climb) / Math.max(climb, 100);
      return s;
    };
    const ranked = all.map((p) => ({ p, s: score(p) })).sort((a, b) => a.s - b.s || a.p.distance - b.p.distance);
    const out: Planned[] = [];
    for (const limit of [0.5, 0.75, 0.9]) {
      for (const { p } of ranked) {
        if (out.length >= count) break;
        if (out.includes(p) || out.some((q) => overlap(this.net.edges, p, q) > limit)) continue;
        out.push(p);
      }
      if (out.length >= Math.min(3, ranked.length)) break;
    }
    return out;
  }
}

/** Drops out-and-back spurs: where a route goes along an edge and straight back. */
function dropSpurs(steps: Step[]): Step[] {
  const out: Step[] = [];
  for (const s of steps) {
    const last = out[out.length - 1];
    if (last && last.edge === s.edge && last.back !== s.back) out.pop();
    else out.push(s);
  }
  return out;
}

/** The share of the shorter route's length that is on edges both use. */
export function overlap(edges: Edge[], a: Planned, b: Planned): number {
  const inB = new Set(b.steps.map((s) => s.edge));
  let shared = 0;
  for (const e of new Set(a.steps.map((s) => s.edge))) if (inB.has(e)) shared += edges[e]!.len;
  return shared / Math.min(a.distance, b.distance);
}

/** A point `m` metres from `p` along bearing `b` (radians from north). */
function offset(p: [number, number], b: number, m: number): [number, number] {
  return [p[0] + (Math.sin(b) * m) / (M_PER_DEG * Math.cos((p[1] * Math.PI) / 180)), p[1] + (Math.cos(b) * m) / M_PER_DEG];
}

const POINTS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
function compass(lon0: number, lat0: number, lon1: number, lat1: number): string {
  const b = Math.atan2((lon1 - lon0) * Math.cos((lat0 * Math.PI) / 180), lat1 - lat0);
  return POINTS[(Math.round(b / (Math.PI / 4)) + 8) % 8]!;
}
