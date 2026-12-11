import { useEffect, useState } from 'react';
import type { Bounds } from '../core/api.ts';
import type { AvoidArea, AvoidEdit } from '../core/areas.ts';
import { shapeBounds, type Shape } from '../core/shapes.ts';
import { trail } from './api.ts';
import { AVOID_COLOR } from './mapstyle.ts';
import type { Spot } from './App.tsx';
import { sizeLabel, useSpotted } from './Roads.tsx';

type Report = (r: Promise<{ ok: boolean; error?: string }>) => Promise<boolean>;
const NAMES: Record<Shape['kind'], string> = { circle: 'circle', rect: 'rectangle' };
export const avoidName = (a: AvoidArea) => a.name ?? 'Area to avoid';

/**
 * Areas the route planner keeps routes out of, such as neighbourhoods it would
 * otherwise wind through. The same list on the main map and in the planner; ticked
 * ones are used, and the tick is saved.
 */
export function AvoidList({ avoid, drawing, startDrawing, go, report, heading = true, spot = null }: {
  avoid: AvoidArea[];
  /** The kind of shape being drawn as an area to avoid, if one is. */
  drawing: Shape['kind'] | null;
  startDrawing(kind: Shape['kind']): void;
  go?(b: Bounds): void;
  report: Report;
  heading?: boolean;
  /** An area clicked on the map, to show here. */
  spot?: Spot | null;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  /** Ticks shown at once, until the saved config catches up. */
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  useEffect(() => setTicks((t) => {
    const left = Object.fromEntries(Object.entries(t).filter(([id, on]) => avoid.some((a) => a.id === id && a.on !== on)));
    return Object.keys(left).length === Object.keys(t).length ? t : left;
  }), [avoid]);
  const edit = (id: string, e: AvoidEdit) => {
    if (e.on !== undefined) setTicks((t) => ({ ...t, [id]: e.on! }));
    void report(trail.editAvoid(id, e)).then((ok) => {
      if (!ok) setTicks(({ [id]: _, ...rest }) => rest);
    });
  };
  return (
    <div className="avoid-list">
      {heading && <h2>Areas to avoid</h2>}
      <p className="small">
        The route planner keeps routes out of these, such as neighbourhoods it would otherwise loop around in. Their paths are only used when
        there is no other way, such as from a start inside one.
      </p>
      {avoid.length > 0 && (
        <ul className="layers areas">
          {avoid.map((a) => (
            <AvoidRow key={a.id} id={a.id} spot={spot}>
              <div className="row top">
                <label>
                  <input type="checkbox" checked={ticks[a.id] ?? a.on} onChange={(e) => edit(a.id, { on: e.target.checked })} />{' '}
                  <span className="swatch" style={{ background: AVOID_COLOR }} /> {avoidName(a)}
                  <span className="small"> {sizeLabel(a.shape)}</span>
                </label>
                <span className="order">
                  <button aria-label={`Details of ${avoidName(a)}`} aria-expanded={open === a.id} onClick={() => setOpen(open === a.id ? null : a.id)}>{open === a.id ? '▾' : '▸'}</button>
                  <button aria-label={`Delete ${avoidName(a)}`} title="Delete" onClick={() => setConfirm(a.id)}>×</button>
                </span>
              </div>
              {confirm === a.id && (
                <div className="row small" role="alert">
                  Delete this area to avoid?
                  <button onClick={() => { setConfirm(null); void report(trail.removeAvoid(a.id)); }}>Delete</button>
                  <button onClick={() => setConfirm(null)}>Keep</button>
                </div>
              )}
              {open === a.id && <Details area={a} edit={edit} go={go} />}
            </AvoidRow>
          ))}
        </ul>
      )}
      <div className="row">
        {(['circle', 'rect'] as const).map((k) => (
          <button key={k} disabled={drawing !== null} onClick={() => startDrawing(k)}>{drawing === k ? 'Drawing…' : `Avoid a ${NAMES[k]}`}</button>
        ))}
      </div>
    </div>
  );
}

function AvoidRow({ id, spot, children }: { id: string; spot: Spot | null; children: React.ReactNode }) {
  const spotted = useSpotted<HTMLLIElement>(id, spot);
  return <li data-avoid={id} {...spotted}>{children}</li>;
}

function Details({ area: a, edit, go }: { area: AvoidArea; edit(id: string, e: AvoidEdit): void; go?(b: Bounds): void }) {
  const [name, setName] = useState(a.name ?? '');
  useEffect(() => setName(a.name ?? ''), [a.name]);
  const save = () => {
    if (name.trim() !== (a.name ?? '')) edit(a.id, { name: name.trim() || null });
  };
  return (
    <div className="area-details">
      <label className="small">
        Name
        <input value={name} maxLength={100} placeholder="Optional" onChange={(e) => setName(e.target.value)} onBlur={save}
          onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()} />
      </label>
      {go && <div className="row small"><button className="link" onClick={() => go(shapeBounds(a.shape))}>Go to</button></div>}
    </div>
  );
}
