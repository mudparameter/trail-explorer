import { Fragment, useEffect, useState } from 'react';
import type { AreaView, Bounds, ConfigState, GroupView, LayerState, Status, View } from '../core/api.ts';
import { ACTIVITIES, type Activity } from '../core/activities.ts';
import { APP_ZONES, bandLabels, layerState, MAX_WIDTH, MIN_WIDTH, type Config } from '../core/config.ts';
import type { Shape } from '../core/shapes.ts';
import { MAX_RADIUS, MIN_RADIUS, type Zone } from '../core/zones.ts';
import type { Placing, Screen, Spot } from './App.tsx';
import { trail } from './api.ts';
import { AreaList, type EditArea, type EditGroup, type EditMembers } from './Roads.tsx';
import { AvoidList } from './Avoid.tsx';

export interface Props {
  status: Status;
  cfg: ConfigState;
  /** The config as shown, with layer changes that may not be saved yet. */
  config: Config;
  adding: boolean;
  screen: Screen;
  setScreen(s: Screen): void;
  change(l: LayerState[]): void;
  go(b: Bounds | View): void;
  goToRides(): void;
  addMap(): void;
  notice(message: string | null): void;
  showZones: boolean;
  setShowZones(on: boolean): void;
  placing: Placing;
  setPlacing(p: Placing): void;
  drawing: boolean;
  drawShape: Shape['kind'];
  /** The group a shape being drawn goes in. */
  drawGroup: string | null;
  startDrawing(shape: Shape['kind'], group?: string | null): void;
  /** The kind of shape being drawn as an area to avoid, if one is. */
  drawingAvoid: Shape['kind'] | null;
  startAvoid(shape: Shape['kind']): void;
  /** An area clicked on the map, to show in the list. */
  spot: Spot | null;
  /** Opens the route planner. */
  openPlanner(): void;
  areas: AreaView[];
  groups: GroupView[];
  listArea(id: string): void;
  editArea: EditArea;
  editGroup: EditGroup;
  editMembers: EditMembers;
}

function ago(iso: string | null): string {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return `${Math.round(h / 24)} days ago`;
}

const SCREENS: [Screen, string][] = [['map', 'Map'], ['routes', 'Routes'], ['customize', 'Customize'], ['settings', 'Settings'], ['help', 'Help']];

/** Where a zone is, for "Go to". */
function zoneBounds(z: Zone): Bounds {
  if (z.kind === 'circle') {
    const d = z.radius / 111_320;
    const k = d / Math.max(Math.cos((z.center[1] * Math.PI) / 180), 0.01);
    return [z.center[0] - k * 1.5, z.center[1] - d * 1.5, z.center[0] + k * 1.5, z.center[1] + d * 1.5];
  }
  const ps = z.polygons.flatMap((p) => p[0]!);
  return [Math.min(...ps.map((p) => p[0])), Math.min(...ps.map((p) => p[1])), Math.max(...ps.map((p) => p[0])), Math.max(...ps.map((p) => p[1]))];
}

/** The parts of the sidebar. On a phone they are shown a few at a time, each in its own sheet. */
export type Part = 'rides' | 'layers' | 'zones' | 'areas' | 'legend';
const ALL: Part[] = ['rides', 'layers', 'zones', 'areas', 'legend'];

export function Sidebar(p: Props) {
  return (
    <aside className="side">
      <h1>Trail Explorer</h1>
      <nav>
        {SCREENS.map(([x, label]) => (
          <button key={x} className="link" aria-current={p.screen === x ? 'page' : undefined} onClick={() => p.setScreen(x)}>{label}</button>
        ))}
      </nav>
      <Parts p={p} show={ALL} />
    </aside>
  );
}

type Report = (r: Promise<{ ok: boolean; error?: string }>) => Promise<boolean>;

/** The chosen parts of the sidebar, in the order given. */
export function Parts({ p, show }: { p: Props; show: Part[] }) {
  const report: Report = async (r) => {
    const x = await r;
    if (!x.ok) p.notice(x.error ?? 'Something went wrong.');
    return x.ok;
  };
  const { rides } = p.status.features;
  const ready = p.areas.some((a) => a.state === 'ready');
  return (
    <>
      {show.map((part) => {
        if (part === 'rides') return rides && <Rides key={part} p={p} report={report} />;
        if (part === 'layers') return <Layers key={part} p={p} report={report} />;
        if (part === 'zones') return rides && <Zones key={part} {...p} report={report} />;
        if (part === 'legend') return rides && <Legend key={part} config={p.config} />;
        return (
          <Fragment key={part}>
            <AreaList
              areas={p.areas} groups={p.groups} edit={p.editArea} editGroup={p.editGroup} editMembers={p.editMembers}
              drawing={p.drawing} drawShape={p.drawShape} drawGroup={p.drawGroup} startDrawing={p.startDrawing} report={report} list={p.listArea} spot={p.spot}
              go={(b) => { p.setScreen('map'); p.go(b); }}
            />
            <AvoidList spot={p.spot} avoid={p.config.avoid} drawing={p.drawingAvoid} startDrawing={p.startAvoid} report={report} go={(b) => { p.setScreen('map'); p.go(b); }} />
            <div className="planner-cta">
              <button className="primary" disabled={!ready} onClick={p.openPlanner}>Route planner →</button>
              <p className="small">{ready ? 'Plan routes in these areas that take in trails you haven\'t ridden.' : 'Draw an area first, then plan routes in it.'}</p>
            </div>
          </Fragment>
        );
      })}
    </>
  );
}

function Rides({ p, report }: { p: Props; report: Report }) {
  const { status, config } = p;
  const s = status.sync;
  const busy = s.state !== 'idle' && s.state !== 'error' && s.state !== 'key-rejected';
  return (
    <>
      <h2>Rides</h2>
      {s.state === 'downloading' ? (
        <>
          <p>{s.done} of {s.total} rides</p>
          <progress value={s.done} max={s.total || 1} aria-label="Rides downloaded" />
        </>
      ) : (
        <ActivityFilter status={status} config={config} report={report} />
      )}
      {s.message && <p className="small">{s.message}</p>}
      {s.buildingHeatmap && <p className="small">Drawing the heatmap…</p>}
      {s.noGps > 0 && <p className="small">{s.noGps} without GPS skipped</p>}
      {s.failed > 0 && <p className="small">{s.failed} could not be read</p>}
      {status.features.garmin && <p className="small">Last sync: {ago(s.lastSync)}</p>}
      {status.import?.state === 'reading' && <p className="small" role="status">Reading {status.import.file}: {status.import.added} new so far…</p>}
      {!status.features.garmin && status.import && status.import.state !== 'reading' && <p className={`small${status.import.state === 'error' ? ' error' : ''}`} role="status">{status.import.message}</p>}
      <div className="row">
        {status.features.garmin
          ? <button disabled={busy || !status.hasKey} onClick={() => void trail.syncNow()}>Sync now</button>
          : <button disabled={status.import?.state === 'reading'} onClick={() => void report(trail.importRides())}>Import rides…</button>}
        <button onClick={p.goToRides}>Go to my rides</button>
      </div>
    </>
  );
}

function Layers({ p, report }: { p: Props; report: Report }) {
  const { status, cfg, config } = p;
  const [edit, setEdit] = useState<{ id: string; name: string } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const states: LayerState[] = config.layers.map(layerState);
  const set = (id: string, v: Partial<LayerState>) => p.change(states.map((l) => (l.id === id ? { ...l, ...v } : l)));
  const { rides, mapFiles } = status.features;
  /** Swaps a layer with the next one shown above or below it. Hidden layers keep their place. */
  const move = (id: string, d: number) => {
    const shown = states.filter((l) => rides || config.layers.find((x) => x.id === l.id)?.type !== 'heatmap');
    const other = shown[shown.findIndex((l) => l.id === id) + d];
    if (!other) return;
    const a = states.findIndex((l) => l.id === id), b = states.findIndex((l) => l.id === other.id);
    const ls = [...states];
    [ls[a], ls[b]] = [ls[b]!, ls[a]!];
    p.change(ls);
  };
  return (
    <>
      <h2>Layers</h2>
      <p className="small">The top of the list is drawn on top.</p>
      <ul className="layers">
        {config.layers.filter((l) => rides || l.type !== 'heatmap').map((l, i, shownLayers) => {
          const info = l.type === 'file' ? cfg.maps[l.id] : undefined;
          const missing = l.type === 'file' && !info;
          return (
            <li key={l.id}>
              <div className="row top">
                <label>
                  <input type="checkbox" checked={l.on} onChange={(e) => set(l.id, { on: e.target.checked })} /> {l.name}
                  {l.note && <span className="small"> {l.note}</span>}
                  {missing && <span className="small error"> (file not found)</span>}
                </label>
                <span className="order">
                  <button aria-label={`Move ${l.name} up`} disabled={i === 0} onClick={() => move(l.id, -1)}>↑</button>
                  <button aria-label={`Move ${l.name} down`} disabled={i === shownLayers.length - 1} onClick={() => move(l.id, 1)}>↓</button>
                </span>
              </div>
              {l.on && (
                <input type="range" min={0.1} max={1} step={0.05} value={l.opacity} aria-label={`${l.name} opacity`} title="Opacity"
                  onChange={(e) => set(l.id, { opacity: Number(e.target.value) })} />
              )}
              {l.on && (l.type === 'heatmap' || l.type === 'roads') && (
                <label className="small slider">
                  Line width
                  <input type="range" min={MIN_WIDTH} max={MAX_WIDTH} step={0.05} value={l.width ?? 1} aria-label={`${l.name} line width`} title="Line width"
                    onChange={(e) => set(l.id, { width: Number(e.target.value) })} onDoubleClick={() => set(l.id, { width: 1 })} />
                </label>
              )}
              {l.type === 'file' && edit?.id === l.id && (
                <form className="row" onSubmit={async (e) => {
                  e.preventDefault();
                  if (await report(trail.renameMap(l.id, edit.name))) setEdit(null);
                }}>
                  <input value={edit.name} maxLength={100} autoFocus aria-label="Map name" onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
                  <button>Save</button>
                </form>
              )}
              {l.type === 'file' && confirm === l.id ? (
                <div className="row small">
                  Remove this map and delete its file?
                  <button onClick={() => {
                    setConfirm(null);
                    void report(trail.removeMap(l.id));
                  }}>Remove</button>
                  <button onClick={() => setConfirm(null)}>Keep</button>
                </div>
              ) : l.type === 'file' && (
                <div className="row small">
                  {info && <button className="link" onClick={() => { p.setScreen('map'); p.go(info.bounds); }}>Go to</button>}
                  <button className="link" onClick={() => setEdit(edit ? null : { id: l.id, name: l.name })}>Rename</button>
                  <button className="link" onClick={() => setConfirm(l.id)}>Remove</button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {mapFiles && <>
        <button disabled={p.adding} onClick={p.addMap}>{p.adding ? 'Adding map…' : 'Add map'}</button>
        <p className="small">Or drop a map file on the window.</p>
      </>}
    </>
  );
}

function Legend({ config }: { config: Config }) {
  const labels = bandLabels(config.heatmap.bands);
  return (
    <>
      <h2>Times ridden</h2>
      <ul className="legend">
        {config.heatmap.bands.map((b, i) => (
          <li key={b.from}><span style={{ background: b.color, borderColor: config.heatmap.outline }} />{labels[i]}</li>
        ))}
      </ul>
    </>
  );
}

function Zones(p: Props & { report: Report }) {
  const zones = p.config.zones;
  const [edit, setEdit] = useState<{ id: string; name: string; radius: string } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <>
      <h2>Excluded zones</h2>
      <p className="small">Rides are left out inside these areas, such as around home.</p>
      <label className="small"><input type="checkbox" checked={p.showZones} onChange={(e) => p.setShowZones(e.target.checked)} /> Show zones on the map</label>
      <ul className="layers">
        {zones.map((z) => (
          <li key={z.id}>
            <div>
              {z.name}
              <span className="small"> {z.kind === 'circle' ? `${z.radius} m` : 'drawn area'}{z.file !== APP_ZONES && `, ${z.file.replace('zones/', '')}`}</span>
            </div>
            {edit?.id === z.id ? (
              <form className="zone-edit" onSubmit={async (e) => {
                e.preventDefault();
                if (await p.report(trail.editZone(z.id, { name: edit.name, radius: Number(edit.radius) }))) setEdit(null);
              }}>
                <label>Name <input value={edit.name} maxLength={100} autoFocus onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
                <label>Radius (m) <input type="number" min={MIN_RADIUS} max={MAX_RADIUS} step={10} value={edit.radius} onChange={(e) => setEdit({ ...edit, radius: e.target.value })} /></label>
                <div className="row"><button>Save</button><button type="button" onClick={() => setEdit(null)}>Cancel</button></div>
              </form>
            ) : confirm === z.id ? (
              <div className="row small">
                Remove this zone?
                <button onClick={() => { setConfirm(null); void p.report(trail.removeZone(z.id)); }}>Remove</button>
                <button onClick={() => setConfirm(null)}>Keep</button>
              </div>
            ) : (
              <div className="row small">
                <button className="link" onClick={() => { p.setScreen('map'); p.go(zoneBounds(z)); }}>Go to</button>
                {z.editable && z.kind === 'circle' && (
                  <>
                    <button className="link" onClick={() => setEdit({ id: z.id, name: z.name, radius: String(z.radius) })}>Edit</button>
                    <button className="link" onClick={() => p.setPlacing({ kind: 'move', id: z.id })}>Move</button>
                  </>
                )}
                {z.file === APP_ZONES && <button className="link" onClick={() => setConfirm(z.id)}>Remove</button>}
              </div>
            )}
          </li>
        ))}
      </ul>
      <button disabled={p.placing !== null} onClick={() => p.setPlacing({ kind: 'new' })}>Add zone</button>
      {zones.some((z) => z.file !== APP_ZONES) && <p className="small">Zones from other files are changed by editing those files.</p>}
    </>
  );
}


/** How many rides are on the map, and a checkbox for each kind of activity there is. */
function ActivityFilter({ status, config, report }: { status: Status; config: Config; report: Report }) {
  // Shown at once, before the file is saved and read back.
  const [pending, setPending] = useState<Activity[] | null>(null);
  const saved = config.heatmap.hide;
  useEffect(() => setPending(null), [saved]);
  const hide = pending ?? saved;
  const counts = status.activities;
  const kinds = ACTIVITIES.filter((a) => counts[a.id] || hide.includes(a.id));
  const shown = kinds.reduce((n, a) => n + (hide.includes(a.id) ? 0 : counts[a.id] ?? 0), 0);
  const hidden = status.sync.onMap - shown;
  const toggle = (a: Activity) => {
    const next = hide.includes(a) ? hide.filter((x) => x !== a) : [...hide, a];
    setPending(next);
    void report(trail.saveConfig('heatmap.json', { ...config.heatmap, hide: next })).then((ok) => ok || setPending(null));
  };
  return (
    <>
      <p>
        {shown} ride{shown === 1 ? '' : 's'} on the map
        {hidden > 0 && <span className="small"> ({hidden} hidden)</span>}
      </p>
      {kinds.length > 1 && (
        <ul className="activities" aria-label="Kinds of activity">
          {kinds.map((a) => (
            <li key={a.id}>
              <label>
                <input type="checkbox" checked={!hide.includes(a.id)} onChange={() => toggle(a.id)} /> {a.label}
                <span className="small"> {counts[a.id] ?? 0}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
