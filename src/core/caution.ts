// Which way a path can be ridden. On steep or rough trails, direction decides
// whether a route is a ride or a hike-a-bike: a trail you always ride down may be
// far too steep or broken to ride up. Roads, cycleways and paved paths can be
// ridden either way, so direction never matters there.
//
// Two things count against riding a rough path one way:
// - against: you have ridden it often enough, and nearly always the other way;
// - unproven: it climbs steeply that way and you have never ridden it that way.
// How careful to be is one setting, from Off to Strict. No Node, Electron or DOM here.
import type { Edge } from './network.ts';

/** 0 Off, 1 Relaxed, 2 Balanced, 3 Careful, 4 Strict. */
export type Caution = 0 | 1 | 2 | 3 | 4;
export const CAUTION_DEFAULT: Caution = 2;

export interface CautionRules {
  label: string;
  /** What it does, for people. */
  note: string;
  /** Rough paths climbing steeper than this (%) that you haven't ridden up count against them. Null: never. */
  climb: number | null;
  /** Going a way you have ridden this share of the time or less counts against it. */
  habit: number;
  /** …once you have ridden it at least this many times. */
  minPasses: number;
  /** How much more a path costs the planner the wrong way. Infinity: never used that way. */
  cost: number;
}

export const CAUTIONS: Record<Caution, CautionRules> = {
  0: { label: 'Off', note: 'Direction doesn’t matter. Only your steepest climb and descent limits count.', climb: null, habit: 0, minPasses: Infinity, cost: 1 },
  1: { label: 'Relaxed', note: 'Steers away from rough climbs over 22% you haven’t ridden up, and trails you ride one way nine times out of ten.', climb: 22, habit: 0.1, minPasses: 4, cost: 3 },
  2: { label: 'Balanced', note: 'Steers well away from rough climbs over 16% you haven’t ridden up, and trails you ride one way at least three times out of four.', climb: 16, habit: 0.25, minPasses: 3, cost: 8 },
  3: { label: 'Careful', note: 'Uses them only when there is no other way: rough climbs over 12% you haven’t ridden up, and trails you ride one way two times out of three.', climb: 12, habit: 0.34, minPasses: 2, cost: 25 },
  4: { label: 'Strict', note: 'Never: rough climbs over 9% you haven’t ridden up, or trails ridden mostly the other way. Routes may be fewer or fail.', climb: 9, habit: 0.4, minPasses: 2, cost: Infinity },
};

export const isCaution = (x: unknown): x is Caution => x === 0 || x === 1 || x === 2 || x === 3 || x === 4;

/** Surfaces with no loose ground: rideable either way like a road, unless tagged technical. Spaces, as edges keep them. */
const PAVED = new Set(['asphalt', 'paved', 'concrete', 'concrete:plates', 'concrete:lanes', 'paving stones', 'sett', 'chipseal', 'metal', 'wood']);
/** Surfaces that are hard to climb on. */
const LOOSE = new Set(['rock', 'rocks', 'stone', 'scree', 'pebblestone', 'sand', 'mud', 'gravel']);
/** Below this steepness (%) either way, a path is rolling: direction doesn't matter, whatever you usually do. */
const ROLLING = 6;

/**
 * How much steeper (in % points) than the caution's limit a path may climb before
 * it counts, or null where direction doesn't matter: roads, cycleways and paved
 * paths, unless tagged technical. Tracks are allowed more; technical trails (mtb
 * scale 2 and up) and loose surfaces less.
 */
export function leeway(e: Edge): number | null {
  const lv = e.level ?? 0;
  if (lv < 2 && (e.kind === 'road' || e.kind === 'cycleway' || (e.surface !== null && PAVED.has(e.surface)))) return null;
  let extra = e.kind === 'track' && lv < 2 ? 4 : 0;
  if (lv >= 2) extra -= 2 * (lv - 1);
  if (e.surface !== null && LOOSE.has(e.surface)) extra -= 2;
  return extra;
}

export type Doubt = 'against' | 'unproven';

/**
 * Why riding edge `e` one way (0: a→b, 1: b→a) is doubtful, or null when it is
 * fine. `climb` is its steepest climb that way, in %, NaN where unknown.
 */
export function doubt(e: Edge, way: 0 | 1, rules: CautionRules): Doubt | null {
  if (rules.cost <= 1) return null;
  const extra = leeway(e);
  if (extra === null) return null;
  const climb = e.down ? e.down[1 - way]! : NaN;
  const known = e.ridden >= 0.5 && e.dirs;
  const withN = known ? e.dirs![way] : 0, againstN = known ? e.dirs![1 - way]! : 0;
  // Ridden mostly the other way: a downhill-only trail, say. Not on gentle ones (rolling, either way) unless they are technical.
  const steepish = !e.down || !Number.isFinite(e.down[0]) || Math.max(e.down[0], e.down[1]) >= ROLLING || (e.level ?? 0) >= 2;
  if (steepish && withN + againstN >= rules.minPasses && withN / (withN + againstN) <= rules.habit) return 'against';
  // You have ridden it this way, so it can be done.
  if (withN >= 1) return null;
  if (rules.climb !== null && Number.isFinite(climb) && climb > Math.max(4, rules.climb + extra)) return 'unproven';
  return null;
}
