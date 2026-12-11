import { useEffect, useMemo, useRef, useState } from 'react';
import type { RouteSegment } from '../core/manual.ts';
import { KINDS } from '../core/roads.ts';
import { metres } from '../core/track.ts';

/** Chart height, strips and overview, and margins for the axis labels, in pixels. */
const CH = 190, STRIP = 7, OV = 30, L = 46, R = 50, T = 14, B = 22;
const H = CH + 2 * STRIP + 6 + OV + 6;
const fmt = (x: number, d = 0) => x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

/** Colours for grades, steepest climbs red, steepest descents dark blue. */
export const GRADES: { min: number; color: string; label: string }[] = [
  { min: 20, color: '#7f1d1d', label: '20%+' },
  { min: 15, color: '#dc2626', label: '15–20%' },
  { min: 10, color: '#f87171', label: '10–15%' },
  { min: 6, color: '#fb923c', label: '6–10%' },
  { min: 3, color: '#fcd34d', label: '3–6%' },
  { min: -3, color: '#bef264', label: 'flat' },
  { min: -8, color: '#93c5fd', label: '−3 to −8%' },
  { min: -15, color: '#3b82f6', label: '−8 to −15%' },
  { min: -Infinity, color: '#1e3a8a', label: 'steeper down' },
];
export const gradeColor = (g: number) => (Number.isFinite(g) ? GRADES.find((x) => g >= x.min)!.color : '#9ca3af');
const KIND_COLOR = Object.fromEntries(KINDS.map((k) => [k.kind, k.color]));
const KIND_LABEL = Object.fromEntries(KINDS.map((k) => [k.kind, k.label]));

/** Round steps for an axis: 1, 2 or 5 × a power of ten, about `n` of them. */
function ticks(lo: number, hi: number, n: number): number[] {
  const span = hi - lo || 1;
  const raw = span / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * p).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
}

/** Metres along a line at each point, and the grade there over 50 m. */
export function profileOf(line: [number, number, number][]) {
  const d: number[] = [0];
  for (let i = 1; i < line.length; i++) d.push(d[i - 1]! + metres(line[i - 1]![0], line[i - 1]![1], line[i]![0], line[i]![1]));
  const e = line.map((p) => p[2]);
  const g: number[] = [];
  let a = 0, b = 0;
  for (let i = 0; i < d.length; i++) {
    while (d[i]! - d[a]! > 25) a++;
    while (b < d.length - 1 && d[b + 1]! - d[i]! <= 25) b++;
    const run = d[b]! - d[a]!;
    g.push(run >= 10 ? ((e[b]! - e[a]!) / run) * 100 : NaN);
  }
  return { d, e, g };
}

interface Props {
  line: [number, number, number][];
  /** What is along the route: path kinds, ridden or new, and doubtful ways. */
  segments?: RouteSegment[];
  /** Points placed by hand: metres from the start, and a label. */
  marks?: { at: number; label: string }[];
  /** Zooms to these metres when `n` changes. */
  focus?: { from: number; to: number; n: number } | null;
  onHover?(d: number | null): void;
}

/**
 * An elevation profile for planning: coloured by grade, with what kind of path
 * and whether you have ridden it in strips below, the points along it, and
 * everything about the place under the mouse. Zoom with the wheel, the buttons or
 * a double click; drag, or the slider, to move along it. The overview below shows
 * where the view is, and a click there goes to that place.
 */
export function RichProfile({ line, segments = [], marks = [], focus = null, onHover }: Props) {
  const box = useRef<HTMLElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [W, setW] = useState(700);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([x]) => setW(Math.max(320, Math.round(x!.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const prof = useMemo(() => profileOf(line), [line]);
  const total = prof.d[prof.d.length - 1] ?? 0;
  const known = prof.e.length > 1 && prof.e.every(Number.isFinite);
  /** The part shown, in metres. */
  const [view, setView] = useState<[number, number]>([0, total]);
  // A changed route is shown whole.
  useEffect(() => setView([0, total]), [total]);
  useEffect(() => {
    if (focus) setView(clamp([focus.from - (focus.to - focus.from) * 0.05, focus.to + (focus.to - focus.from) * 0.05]));
  }, [focus?.n]);
  const [at, setAt] = useState<number | null>(null);
  const drag = useRef<{ x: number; v: [number, number]; moved: boolean } | null>(null);

  const span = Math.max(1, view[1] - view[0]);
  const pw = W - L - R;
  const x = (d: number) => L + ((d - view[0]) / span) * pw;
  const dAt = (px: number) => view[0] + ((px - L) / pw) * span;
  function clamp([a, b]: [number, number]): [number, number] {
    const s = Math.max(Math.min(100, total), Math.min(total, b - a));
    const start = Math.max(0, Math.min(total - s, a));
    return [start, start + s];
  }

  // Elevation range of what is shown, so a zoomed view uses the whole height.
  const shown = useMemo(() => {
    const { d, e } = prof;
    let i0 = 0;
    while (i0 < d.length - 1 && d[i0 + 1]! < view[0]) i0++;
    let i1 = i0;
    while (i1 < d.length - 1 && d[i1]! < view[1]) i1++;
    let lo = Infinity, hi = -Infinity;
    for (let i = i0; i <= i1; i++) {
      lo = Math.min(lo, e[i]!);
      hi = Math.max(hi, e[i]!);
    }
    const pad = Math.max(5, (hi - lo) * 0.08);
    return { i0, i1, lo: Math.floor((lo - pad) / 5) * 5, hi: Math.ceil((hi + pad) / 5) * 5 };
  }, [prof, view]);
  const y = (e: number) => T + (1 - (e - shown.lo) / (shown.hi - shown.lo || 1)) * (CH - T - B);

  // The ground, a slice per pair of points (about two per pixel at most), coloured by grade.
  const ground = useMemo(() => {
    if (!known) return { slices: [] as { d: string; c: string }[], outline: '' };
    const { d, e, g } = prof;
    const every = Math.max(1, Math.floor((shown.i1 - shown.i0) / (pw * 1.5)));
    const idx: number[] = [];
    for (let i = shown.i0; i <= shown.i1; i += every) idx.push(i);
    if (idx[idx.length - 1] !== shown.i1) idx.push(shown.i1);
    const slices: { d: string; c: string }[] = [];
    for (let k = 1; k < idx.length; k++) {
      const a = idx[k - 1]!, b = idx[k]!;
      const xa = x(d[a]!), xb = x(d[b]!);
      slices.push({ d: `M${xa.toFixed(1)},${(CH - B).toFixed(1)}L${xa.toFixed(1)},${y(e[a]!).toFixed(1)}L${xb.toFixed(1)},${y(e[b]!).toFixed(1)}L${xb.toFixed(1)},${CH - B}Z`, c: gradeColor(g[b]!) });
    }
    const outline = idx.map((i, k) => `${k ? 'L' : 'M'}${x(d[i]!).toFixed(1)},${y(e[i]!).toFixed(1)}`).join('');
    return { slices, outline };
  }, [prof, shown, W, view, known]);

  // The whole route, small, for the overview.
  const overview = useMemo(() => {
    if (!known || !total) return '';
    const { d, e } = prof;
    const lo = Math.min(...e), hi = Math.max(...e);
    const oy = (v: number) => CH + 2 * STRIP + 6 + 2 + (1 - (v - lo) / (hi - lo || 1)) * (OV - 4);
    const every = Math.max(1, Math.floor(d.length / pw));
    let s = '';
    for (let i = 0; i < d.length; i += every) s += `${s ? 'L' : 'M'}${(L + (d[i]! / total) * pw).toFixed(1)},${oy(e[i]!).toFixed(1)}`;
    return `${s}L${L + pw},${CH + 2 * STRIP + 6 + OV}L${L},${CH + 2 * STRIP + 6 + OV}Z`;
  }, [prof, W, known, total]);

  // Zoom with the wheel, around the mouse. Not passive, so the page doesn't scroll as well.
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const wheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const r = el.getBoundingClientRect();
      const px = ((ev.clientX - r.left) / (r.width || 1)) * W;
      // Sideways scrolling (or shift and the wheel) moves along; up and down zooms.
      if (Math.abs(ev.deltaX) > Math.abs(ev.deltaY) || ev.shiftKey) {
        const by = ((ev.shiftKey ? ev.deltaY : ev.deltaX) / pw) * span;
        setView((v) => clamp([v[0] + by, v[1] + by]));
        return;
      }
      const k = Math.exp(ev.deltaY * 0.0015);
      const c = view[0] + ((px - L) / pw) * span;
      setView(clamp([c - (c - view[0]) * k, c + (view[1] - c) * k]));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  });

  const pxOf = (ev: React.PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    return { px: ((ev.clientX - r.left) / (r.width || 1)) * W, py: ((ev.clientY - r.top) / (r.height || 1)) * H };
  };
  const hover = (d: number | null) => {
    setAt(d);
    onHover?.(d);
  };
  const down = (ev: React.PointerEvent<SVGSVGElement>) => {
    const { px, py } = pxOf(ev);
    // The overview: go there.
    if (py > CH + 2 * STRIP + 6) {
      const c = ((px - L) / pw) * total;
      setView(clamp([c - span / 2, c + span / 2]));
      return;
    }
    ev.currentTarget.setPointerCapture(ev.pointerId);
    drag.current = { x: px, v: view, moved: false };
    hover(Math.max(view[0], Math.min(view[1], dAt(px))));
  };
  const move = (ev: React.PointerEvent<SVGSVGElement>) => {
    const { px, py } = pxOf(ev);
    const g = drag.current;
    if (g) {
      const dx = px - g.x;
      if (Math.abs(dx) > 3) g.moved = true;
      if (g.moved) {
        const by = (-dx / pw) * (g.v[1] - g.v[0]);
        setView(clamp([g.v[0] + by, g.v[1] + by]));
        return;
      }
    }
    if (py > CH + 2 * STRIP + 6) return;
    hover(Math.max(view[0], Math.min(view[1], dAt(px))));
  };
  const up = () => {
    drag.current = null;
  };
  const zoom = (k: number) => {
    const c = at ?? (view[0] + view[1]) / 2;
    setView(clamp([c - (c - view[0]) * k, c + (view[1] - c) * k]));
  };

  // Rounded to the metre, the last point can be a little past the end.
  marks = marks.map((m) => ({ ...m, at: Math.min(m.at, total) }));
  if (!line.length || !total) return <figure className="profile rich" ref={box}><p className="small">Add points to see the profile.</p></figure>;
  const eleAt = (d: number) => {
    const { d: ds, e } = prof;
    let i = 1;
    while (i < ds.length - 1 && ds[i]! < d) i++;
    const d0 = ds[i - 1]!, d1 = ds[i]!;
    return d1 === d0 ? e[i]! : e[i - 1]! + ((e[i]! - e[i - 1]!) * (d - d0)) / (d1 - d0);
  };
  const gradeAt = (d: number) => {
    const a = Math.max(0, d - 25), b = Math.min(total, d + 25);
    return b - a >= 10 ? ((eleAt(b) - eleAt(a)) / (b - a)) * 100 : NaN;
  };
  const segAt = (d: number) => segments.find((s) => d >= s.from && d <= s.to) ?? null;
  const legAt = (d: number) => marks.findIndex((m) => m.at >= d);

  const n = Math.max(3, Math.round(pw / 100));
  const kmTicks = ticks(view[0] / 1000, view[1] / 1000, n);
  const miTicks = ticks(view[0] / 1609.344, view[1] / 1609.344, n);
  const mTicks = known ? ticks(shown.lo, shown.hi, 4) : [];
  const ftTicks = known ? ticks(shown.lo * 3.28084, shown.hi * 3.28084, 4) : [];
  const decimals = (step: number) => (step < 0.1 ? 2 : step < 1 ? 1 : 0);
  const kmStep = kmTicks.length > 1 ? kmTicks[1]! - kmTicks[0]! : 1;
  const miStep = miTicks.length > 1 ? miTicks[1]! - miTicks[0]! : 1;
  const inView = (d0: number, d1: number) => d1 >= view[0] && d0 <= view[1];
  const sx = (d: number) => Math.max(L, Math.min(L + pw, x(d)));
  const S1 = CH, S2 = CH + STRIP + 2;
  const zoomed = span < total - 1;
  const seg = at !== null ? segAt(at) : null;
  const leg = at !== null ? legAt(at) : -1;
  const g = at !== null ? gradeAt(at) : NaN;

  return (
    <figure className="profile rich" ref={box}>
      <div className="row profile-tools">
        <button type="button" aria-label="Zoom out" title="Zoom out" disabled={!zoomed} onClick={() => zoom(1.6)}>−</button>
        <button type="button" aria-label="Zoom in" title="Zoom in (or the mouse wheel)" disabled={span <= 101} onClick={() => zoom(1 / 1.6)}>+</button>
        <button type="button" disabled={!zoomed} onClick={() => setView([0, total])}>Whole route</button>
        <input type="range" aria-label="Move along the profile" min={0} max={Math.max(0, Math.round(total - span))} step={10} value={Math.round(view[0])} disabled={!zoomed}
          onChange={(ev) => { const a = Number(ev.target.value); setView(clamp([a, a + span])); }} />
        <span className="small">{fmt(view[0] / 1000, 1)}–{fmt(view[1] / 1000, 1)} km of {fmt(total / 1000, 1)}</span>
      </div>
      <svg ref={svg} width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Elevation profile"
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
        onPointerLeave={(ev) => { if (ev.pointerType === 'mouse' && !drag.current) hover(null); }}
        onDoubleClick={() => zoom(1 / 2)}>
        <defs>
          <clipPath id="profile-plot"><rect x={L} y={0} width={pw} height={H} /></clipPath>
          <pattern id="profile-new" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="4" height="4" fill="#fff7ed" /><line x1="0" y1="0" x2="0" y2="4" stroke="#f97316" strokeWidth="2" /></pattern>
        </defs>
        {mTicks.map((m) => (
          <g key={`m${m}`}>
            <line x1={L} x2={W - R} y1={y(m)} y2={y(m)} className="grid" />
            <text x={L - 4} y={y(m) + 4} textAnchor="end">{fmt(m)} m</text>
          </g>
        ))}
        {ftTicks.map((f) => (y(f / 3.28084) >= T && y(f / 3.28084) <= CH - B ? <text key={`f${f}`} x={W - R + 4} y={y(f / 3.28084) + 4}>{fmt(f)} ft</text> : null))}
        <g clipPath="url(#profile-plot)">
          {known ? ground.slices.map((s, i) => <path key={i} d={s.d} fill={s.c} stroke={s.c} strokeWidth={0.6} />) : <text x={L + pw / 2} y={CH / 2} textAnchor="middle">No elevation data here</text>}
          {known && <path d={ground.outline} className="outline" />}
          {/* Strips: the kind of path, then ridden (blue), new to you (hatched), or a doubtful way (red or amber). */}
          {segments.filter((s) => inView(s.from, s.to)).map((s, i) => (
            <g key={`s${i}`}>
              <rect x={sx(s.from)} width={Math.max(0.5, sx(s.to) - sx(s.from))} y={S1} height={STRIP} fill={KIND_COLOR[s.kind]} />
              <rect x={sx(s.from)} width={Math.max(0.5, sx(s.to) - sx(s.from))} y={S2} height={STRIP}
                fill={s.way === 'against' ? '#dc2626' : s.way === 'unproven' ? '#f59e0b' : s.passes ? '#2563eb' : 'url(#profile-new)'} />
            </g>
          ))}
        </g>
        {marks.map((m, i) => (inView(m.at, m.at) ? (
          <g key={`p${i}`} className="mark">
            <line x1={x(m.at)} x2={x(m.at)} y1={T} y2={CH - B} />
            <circle cx={x(m.at)} cy={T} r={7} />
            <text x={x(m.at)} y={T + 3.5} textAnchor="middle">{m.label}</text>
          </g>
        ) : null))}
        {kmTicks.map((k) => <text key={`k${k}`} x={x(k * 1000)} y={CH - 6} textAnchor="middle">{fmt(k, decimals(kmStep))} km</text>)}
        {miTicks.map((mi) => (x(mi * 1609.344) <= W - R && x(mi * 1609.344) >= L ? <text key={`i${mi}`} x={x(mi * 1609.344)} y={T - 4} textAnchor="middle" className="top">{fmt(mi, decimals(miStep))} mi</text> : null))}
        {segments.length > 0 && <><text x={L - 4} y={S1 + STRIP - 1} textAnchor="end" className="strip-label">path</text><text x={L - 4} y={S2 + STRIP - 1} textAnchor="end" className="strip-label">ridden</text></>}
        {/* The overview, with the part shown. */}
        <path d={overview} className="overview" />
        <rect x={L + (view[0] / total) * pw} width={Math.max(2, (span / total) * pw)} y={CH + 2 * STRIP + 6} height={OV} className="window" />
        {at !== null && known && (
          <g>
            <line x1={x(at)} x2={x(at)} y1={T} y2={S2 + STRIP} className="cursor" />
            <circle cx={x(at)} cy={y(eleAt(at))} r={3.5} className="dot" />
          </g>
        )}
      </svg>
      <figcaption className="small" aria-live="polite">
        {at === null ? (
          <>Hover or touch for details. Wheel or + and − to zoom, drag to move along it.</>
        ) : (
          <>
            <strong>{fmt(at / 1000, 2)} km</strong> ({fmt(at / 1609.344, 2)} mi)
            {known && <> · {fmt(eleAt(at))} m ({fmt(eleAt(at) * 3.28084)} ft) · <span style={{ color: gradeColor(g) === '#bef264' ? undefined : gradeColor(g) }}>{Number.isFinite(g) ? `${g >= 0 ? '+' : ''}${fmt(g, 1)}%` : '?'}</span></>}
            {leg >= 0 && <> · leg {leg + 1}, point {leg + 1} to {leg + 2}</>}
            {seg && (
              <>
                <br />
                {seg.name ?? <em>Unnamed</em>} · {KIND_LABEL[seg.kind]}
                {seg.surface && `, ${seg.surface}`}
                {seg.level !== null && `, S${seg.level} on the mtb scale`}
                {' · '}{seg.passes ? `ridden ${seg.passes} time${seg.passes === 1 ? '' : 's'}` : 'new to you'}
                {seg.way === 'against' && <span className="warn"> · against the way you usually ride it</span>}
                {seg.way === 'unproven' && <span className="warn"> · steep, rough climb you haven&apos;t ridden up</span>}
                {seg.restricted && <span className="warn"> · private or no bikes</span>}
                {seg.avoided && <span className="warn"> · in an area to avoid</span>}
              </>
            )}
          </>
        )}
      </figcaption>
      <div className="profile-legend small" aria-label="Grade colours">
        {GRADES.map((x) => <span key={x.label}><i style={{ background: x.color }} />{x.label}</span>)}
        {segments.length > 0 && <span className="sep"><i style={{ background: '#2563eb' }} />ridden<i className="hatch" />new<i style={{ background: '#dc2626' }} />against your way<i style={{ background: '#f59e0b' }} />unproven climb</span>}
      </div>
    </figure>
  );
}
