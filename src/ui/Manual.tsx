import { useEffect, useRef, useState } from 'react';
import { CAUTIONS, isCaution, type Caution } from '../core/caution.ts';
import { PREFER, type ManualLeg, type ManualRoute, type Prefer } from '../core/manual.ts';
import { distance, KINDS, type RoadKind } from '../core/roads.ts';
import { height, km } from '../core/route.ts';
import type { Shape } from '../core/shapes.ts';
import { trail } from './api.ts';
import { COLOR_BY, NEW_COLOR, RIDDEN_COLOR, WAY_COLORS, type ColorBy } from './planstyle.ts';
import { GRADES } from './RichProfile.tsx';

const pct = (x: number, of: number) => `${Math.round((x / (of || 1)) * 100)}%`;
/** Remembered on this computer, like the caution. */
const PREFER_KEY = 'planner.prefer';
const COLOR_KEY = 'planner.colorBy';
const saved = <T extends string>(key: string, ok: (x: string) => boolean, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v !== null && ok(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
};
const remember = (key: string, v: string) => {
  try {
    localStorage.setItem(key, v);
  } catch {}
};

/** The slider for care on steep and rough trails, shared by both ways of planning. */
export function CautionControl({ caution, setCaution, rides }: { caution: Caution; setCaution(c: Caution): void; rides: boolean }) {
  return (
    <label className="caution">
      Care on steep and rough trails: <strong>{CAUTIONS[caution].label}</strong>
      <input type="range" min={0} max={4} step={1} value={caution} aria-label="Care on steep and rough trails"
        aria-valuetext={CAUTIONS[caution].label} list="caution-steps"
        onChange={(e) => {
          const v = Number(e.target.value);
          if (isCaution(v)) setCaution(v);
        }} />
      <datalist id="caution-steps">{([0, 1, 2, 3, 4] as const).map((c) => <option key={c} value={c} label={CAUTIONS[c].label} />)}</datalist>
      <span className="row small caution-ends"><span>Off</span><span>Strict</span></span>
      <span className="small">
        {CAUTIONS[caution].note}
        {caution > 0 && ` Roads, cycleways and paved paths can always be ridden either way.${rides ? ' Only bike rides count as having ridden a trail one way.' : ''}`}
      </span>
    </label>
  );
}

/**
 * A route drawn point by point: the points, the route through them as the app
 * works it out, and the ways to change them. Each change asks for the whole route
 * again (legs already found are kept by the planner, so it is quick). A point that
 * can't be reached isn't added, and the reason is shown.
 */
export function useManual({ netKey, kinds, allowRestricted, caution, avoid }: { netKey: string | null; kinds: RoadKind[]; allowRestricted: boolean; caution: Caution; avoid: Shape[] }) {
  const [points, setPoints] = useState<[number, number][]>([]);
  const [route, setRoute] = useState<ManualRoute | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState<number | null>(null);
  const [prefer, setPreferState] = useState<Prefer>(() => saved(PREFER_KEY, (x) => x in PREFER, 'balanced'));
  const [colorBy, setColorByState] = useState<ColorBy>(() => saved(COLOR_KEY, (x) => x in COLOR_BY, 'grade'));
  const history = useRef<[number, number][][]>([]);
  const asked = useRef(0);
  const current = useRef(points);
  current.current = points;

  /** Tries the points; on success they become the route, else the old ones stay and the reason shows. */
  const apply = async (next: [number, number][], remember = true) => {
    const n = ++asked.current;
    setError(null);
    if (next.length < 2 || !netKey) {
      if (remember && next !== current.current) history.current.push(current.current);
      setPoints(next);
      setRoute(null);
      return true;
    }
    if (!kinds.length) {
      setError('Choose at least one kind of path.');
      return false;
    }
    setBusy(true);
    const r = await trail.planManual(netKey, { points: next, prefer, kinds, allowRestricted, caution, avoid });
    if (n !== asked.current) return false;
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return false;
    }
    if (remember && next !== current.current) history.current.push(current.current);
    setPoints(next);
    setRoute(r.value);
    return true;
  };
  // New choices: the same points, routed again.
  useEffect(() => {
    if (current.current.length >= 2) void apply(current.current, false);
  }, [netKey, prefer, kinds.join(','), allowRestricted, caution, JSON.stringify(avoid)]);

  return {
    points, route, error, busy, moving, prefer, colorBy,
    setPrefer: (p: Prefer) => { setPreferState(p); remember(PREFER_KEY, p); },
    setColorBy: (c: ColorBy) => { setColorByState(c); remember(COLOR_KEY, c); },
    setMoving,
    setError,
    /** A click on the map: adds a point at the end, or moves the one being moved. */
    click: async (at: [number, number]) => {
      if (moving !== null) {
        const next = points.map((p, i) => (i === moving ? at : p));
        if (await apply(next)) setMoving(null);
      } else await apply([...points, at]);
    },
    /** A point dragged on the map. */
    move: async (i: number, at: [number, number]) => {
      if (await apply(points.map((p, k) => (k === i ? at : p)))) setMoving(null);
    },
    remove: (i: number) => void apply(points.filter((_, k) => k !== i)),
    backToStart: () => points.length > 1 && void apply([...points, points[0]!]),
    reverse: () => void apply([...points].reverse()),
    clear: () => {
      setMoving(null);
      void apply([]);
    },
    undo: () => {
      const prev = history.current.pop();
      if (prev) void apply(prev, false);
    },
    canUndo: history.current.length > 0,
  };
}
export type Manual = ReturnType<typeof useManual>;

/** The side panel for drawing a route: how legs go, the totals, each point and leg, and saving. */
export function ManualPanel({ m, kinds, setKinds, allowRestricted, setAllowRestricted, caution, setCaution, rides, tap, focusLeg, profileOpen, showProfile }: {
  m: Manual;
  kinds: RoadKind[];
  setKinds(k: RoadKind[]): void;
  allowRestricted: boolean;
  setAllowRestricted(on: boolean): void;
  caution: Caution;
  setCaution(c: Caution): void;
  rides: boolean;
  tap: string;
  /** Shows a stretch of the route on the elevation profile. */
  focusLeg(from: number, to: number): void;
  profileOpen: boolean;
  showProfile(): void;
}) {
  const r = m.route;
  const [name, setName] = useState<string | null>(null);
  const [savedAs, setSavedAs] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => setSavedAs(null), [r?.id]);
  const [settings, setSettings] = useState(true);
  const save = async () => {
    if (!r) return;
    const res = await trail.saveRoute(r.id, name ?? r.name);
    if (!res.ok) return setSaveError(res.error);
    setSaveError(null);
    setSavedAs(res.value.name);
    setName(null);
  };
  const legStart = (i: number) => (i <= 1 ? 0 : r?.legs[i - 2]?.end ?? 0);
  const total = r?.stats.distance ?? 0;
  const known = r ? r.legs.reduce((n, l) => n + l.known, 0) : 0;
  const fresh = r ? r.legs.reduce((n, l) => n + l.fresh, 0) : 0;
  // Off-road paths you haven't ridden: the part of the route you know least about.
  const offRoad = r ? r.segments.filter((s) => s.kind === 'trail' || s.kind === 'track') : [];
  const offRoadLen = offRoad.reduce((n, s) => n + s.to - s.from, 0);
  const unknownTrail = offRoad.filter((s) => !s.passes).reduce((n, s) => n + s.to - s.from, 0);
  return (
    <section className="step manual" aria-label="Draw your route">
      <div className="step-head current"><span className="num">✎</span><strong>Draw your route</strong>{m.busy && <span className="small summary">Routing…</span>}</div>
      <p className="small">
        {tap} the map to add points. Each leg follows the paths between two points, the best way for the choices below{rides ? ', and what you have ridden' : ''}.
        {' '}{m.moving !== null ? <strong>{tap} the map where point {m.moving + 1} should go.</strong> : null}
      </p>
      <details className="manual-settings" open={settings} onToggle={(e) => setSettings((e.target as HTMLDetailsElement).open)}>
        <summary>How legs go: <strong>{PREFER[m.prefer].label}</strong>, {CAUTIONS[caution].label.toLowerCase()} on rough trails</summary>
        <fieldset>
          <legend>Between points, prefer</legend>
          {(Object.keys(PREFER) as Prefer[]).filter((p) => rides || (p !== 'known' && p !== 'new')).map((p) => (
            <label key={p} className="inline"><input type="radio" name="prefer" checked={m.prefer === p} onChange={() => m.setPrefer(p)} /> {PREFER[p].label} <span className="small">{PREFER[p].note}</span></label>
          ))}
        </fieldset>
        <fieldset>
          <legend>Paths to use</legend>
          {KINDS.map((k) => (
            <label key={k.kind} className="inline">
              <input type="checkbox" checked={kinds.includes(k.kind)} onChange={(e) => setKinds(e.target.checked ? [...kinds, k.kind] : kinds.filter((x) => x !== k.kind))} />
              <span className="swatch" style={{ background: k.color }} /> {k.label}
            </label>
          ))}
          <label className="inline"><input type="checkbox" checked={allowRestricted} onChange={(e) => setAllowRestricted(e.target.checked)} /> Allow paths marked private or no bikes</label>
        </fieldset>
        <CautionControl caution={caution} setCaution={setCaution} rides={rides} />
      </details>

      <div className="row manual-tools">
        <button disabled={!m.canUndo || m.busy} onClick={m.undo}>Undo</button>
        <button disabled={m.points.length < 2 || m.busy} onClick={m.backToStart}>Back to start</button>
        <button disabled={m.points.length < 2 || m.busy} onClick={m.reverse}>Reverse</button>
        <button disabled={!m.points.length || m.busy} onClick={m.clear}>Clear</button>
      </div>
      {m.error && <p className="error" role="alert">{m.error}</p>}

      {r && (
        <div className="manual-totals">
          <h3>{r.name} <span className={`badge level-${r.rating.level}`}>{r.rating.difficulty}</span></h3>
          <dl className="stats">
            <dt>Distance</dt><dd>{km(total)}</dd>
            <dt>Climbing</dt><dd>↑ {height(r.stats.gain)}</dd>
            <dt>Descent</dt><dd>↓ {height(r.stats.loss)}</dd>
            <dt>Steepest</dt><dd>↑ {Math.round(r.stats.maxUp)}% ↓ {Math.round(r.stats.maxDown)}%</dd>
            <dt>Highest</dt><dd>{r.stats.maxEle !== null ? `${height(r.stats.maxEle)}, lowest ${height(r.stats.minEle!)}` : 'unknown'}</dd>
            {rides && <><dt>Ridden before</dt><dd>{km(known)}, {pct(known, known + fresh)}</dd></>}
            {rides && <><dt>New to you</dt><dd>{km(fresh)}, {pct(fresh, known + fresh)}</dd></>}
            {rides && offRoadLen > 0 && <><dt>Unknown trail</dt><dd>{km(unknownTrail)}, {pct(unknownTrail, offRoadLen)} of the trails and tracks</dd></>}
          </dl>
          <MixBar kinds={r.kinds} total={total} />
          <p className="small">Why {r.rating.difficulty.toLowerCase()}: {r.rating.reasons.join(', ')}.</p>
          {r.rideability && <Rideability r={r.rideability} />}
          {r.against !== undefined && <p className="small warn">Rides {km(r.against)} of rough trail against the way you usually ride it.</p>}
          {r.unproven !== undefined && <p className="small warn">Climbs {km(r.unproven)} of steep, rough trail you haven&apos;t ridden up.</p>}
          {r.avoided !== undefined && <p className="small warn">Goes {km(r.avoided)} through areas to avoid.</p>}
          {r.restricted && <p className="small warn">Uses paths marked private or no bikes.</p>}
          <div className="row">
            {!profileOpen && <button className="link" onClick={showProfile}>Elevation profile</button>}
            {savedAs ? <span className="small">Saved as “{savedAs}”. It is under Saved routes.</span>
              : name === null ? <button className="link" onClick={() => setName(r.name)}>Save…</button> : null}
          </div>
          {name !== null && !savedAs && (
            <form className="row" onSubmit={(e) => { e.preventDefault(); void save(); }}>
              <input value={name} maxLength={100} autoFocus aria-label="Route name" onChange={(e) => setName(e.target.value)} />
              <button>Save</button>
              <button type="button" onClick={() => setName(null)}>Cancel</button>
            </form>
          )}
          {saveError && <p className="small error">{saveError}</p>}
        </div>
      )}

      {m.points.length > 0 && (
        <ol className="manual-points">
          {m.points.map((_, i) => {
            const leg = i > 0 ? r?.legs[i - 1] : undefined;
            const snap = r?.snapped[i];
            return (
              <li key={i} className={m.moving === i ? 'moving' : undefined} data-point={i + 1}>
                <div className="row top">
                  <strong><span className="dot" style={{ background: i === 0 ? '#16a34a' : i === m.points.length - 1 ? '#dc2626' : '#1e3a8a' }}>{i + 1}</span> {i === 0 ? 'Start' : `Point ${i + 1}`}</strong>
                  <span className="order">
                    <button aria-label={`Move point ${i + 1}`} title="Move" aria-pressed={m.moving === i} onClick={() => m.setMoving(m.moving === i ? null : i)}>↔</button>
                    <button aria-label={`Remove point ${i + 1}`} title="Remove" disabled={m.busy} onClick={() => m.remove(i)}>×</button>
                  </span>
                </div>
                {snap && snap.off > 60 && <p className="small warn">Joins the paths {distance(snap.off)} from where you clicked.</p>}
                {leg && <LegStats leg={leg} rides={rides} zoom={() => focusLeg(legStart(i), leg.end)} />}
              </li>
            );
          })}
        </ol>
      )}
      <MapColors m={m} rides={rides} />
    </section>
  );
}

/** One leg's stats: how far, up and down, how steep, how much is new, what kind of path, and anything to watch. */
function LegStats({ leg: l, rides, zoom }: { leg: ManualLeg; rides: boolean; zoom(): void }) {
  const warn = [
    l.unproven > 0 && `${distance(l.unproven)} steep rough climb you haven't ridden up`,
    l.against > 0 && `${distance(l.against)} against your usual way`,
    l.avoided > 0 && `${distance(l.avoided)} in areas to avoid`,
    l.level !== null && l.level >= 3 && `technical, S${l.level}`,
    l.restricted && 'private or no bikes',
  ].filter(Boolean);
  return (
    <div className="leg">
      <p className="small">
        <strong>+{distance(l.distance)}</strong> · ↑ {Math.round(l.gain)} m ↓ {Math.round(l.loss)} m · up to {Math.round(l.maxUp)}%, down {Math.round(l.maxDown)}%
        {rides && <> · {pct(l.fresh, l.distance)} new</>}
      </p>
      <MixBar kinds={l.kinds} total={l.distance} />
      {warn.length > 0 && <p className="small warn">{warn.join(' · ')}</p>}
      <button className="link small" onClick={zoom}>Show this leg on the profile</button>
    </div>
  );
}

/** Shares of each kind of path, as a bar and in words. */
function MixBar({ kinds, total }: { kinds: Partial<Record<RoadKind, number>>; total: number }) {
  const ks = KINDS.filter((k) => kinds[k.kind]);
  return (
    <div className="mix">
      <div className="mix-bar">{ks.map((k) => <span key={k.kind} style={{ background: k.color, width: pct(kinds[k.kind]!, total) }} />)}</div>
      <span className="small">{ks.map((k) => `${k.label.split(' ')[0]} ${pct(kinds[k.kind]!, total)}`).join(' · ')}</span>
    </div>
  );
}

/** How the route is coloured on the map, and what the colours mean. */
function MapColors({ m, rides }: { m: Manual; rides: boolean }) {
  const legend: [string, string][] = m.colorBy === 'grade' ? GRADES.map((g) => [g.color, g.label])
    : m.colorBy === 'known' ? [[RIDDEN_COLOR, 'ridden before'], [NEW_COLOR, 'new to you']]
    : m.colorBy === 'kind' ? KINDS.map((k) => [k.color, k.label])
    : [[WAY_COLORS.ok, 'fine'], [WAY_COLORS.against, 'against your usual way'], [WAY_COLORS.unproven, 'steep rough climb, not ridden up'], [WAY_COLORS.avoided, 'area to avoid']];
  return (
    <div className="map-colors small">
      <label>
        Colour the route by{' '}
        <select value={m.colorBy} aria-label="Colour the route by" onChange={(e) => m.setColorBy(e.target.value as ColorBy)}>
          {(Object.keys(COLOR_BY) as ColorBy[]).filter((c) => rides || c !== 'known').map((c) => <option key={c} value={c}>{COLOR_BY[c]}</option>)}
        </select>
      </label>
      <ul className="legend-inline">{legend.map(([c, l]) => <li key={l}><i style={{ background: c }} />{l}</li>)}</ul>
    </div>
  );
}

/** A route's rideability score, with its reasons folded away until asked for. */
export function Rideability({ r }: { r: NonNullable<ManualRoute['rideability']> }) {
  const tone = r.score >= 85 ? 'good' : r.score >= 70 ? 'ok' : r.score >= 50 ? 'fair' : 'poor';
  return (
    <details className={`rideability ${tone}`}>
      <summary>
        Rideability <strong>{r.score}/100</strong> · {r.label}
      </summary>
      <ul>
        {r.reasons.map((x) => (
          <li key={x.text} className={x.points ? 'minus' : 'plus'}>
            <span className="pts">{x.points ? `−${x.points}` : '✓'}</span> {x.text}
          </li>
        ))}
      </ul>
      <p className="small">An estimate from 100 down, from which way you have ridden each trail, steepness (elevation is only good to 10–30 m) and OpenStreetMap&apos;s tags.</p>
    </details>
  );
}
