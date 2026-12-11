import { AttributionControl, Map as GLMap, NavigationControl, ScaleControl, type GeoJSONSource, type StyleSpecification } from 'maplibre-gl';
import { useEffect, useRef } from 'react';
import type { Bounds } from '../core/api.ts';
import { drawnShape, shapeRing, type Shape } from '../core/shapes.ts';
import { DRAW } from './mapstyle.ts';
import { HOVER } from './planstyle.ts';

interface Props {
  style: StyleSpecification;
  /** Fitted to when it changes. */
  bounds: Bounds | null;
  /** What a click on the map does, if anything. */
  clicking: 'start' | 'finish' | null;
  onClick(at: [number, number]): void;
  /** A route line was clicked. */
  onPickRoute?(id: string): void;
  /** A point to mark, such as where the mouse is on the elevation profile. */
  hover: [number, number] | null;
  /** Clicks draw an area to avoid of this kind: a circle's centre then its edge, or a rectangle's two corners. */
  drawing?: Shape['kind'] | null;
  onDrawn?(s: Shape): void;
  /** The shape so far while drawing, or null before the first click. */
  onDrawShape?(s: Shape | null): void;
}

/** The map of the route planner and of a saved route. */
export function PlanMap({ style, bounds, clicking, onClick, onPickRoute, hover, drawing = null, onDrawn, onDrawShape }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<GLMap | null>(null);
  const cb = useRef({ clicking, onClick, onPickRoute, drawing, onDrawn, onDrawShape });
  cb.current = { clicking, onClick, onPickRoute, drawing, onDrawn, onDrawShape };
  /** The first click of the shape being drawn. */
  const first0 = useRef<[number, number] | null>(null);

  useEffect(() => {
    const m = new GLMap({ container: el.current!, style, attributionControl: false, dragRotate: false, pitchWithRotate: false, center: [0, 25], zoom: 1.4 });
    m.touchZoomRotate.disableRotation();
    m.addControl(new NavigationControl({ showCompass: false }), 'top-right');
    m.addControl(new ScaleControl({ unit: 'metric' }), 'bottom-left');
    m.addControl(new ScaleControl({ unit: 'imperial' }), 'bottom-left');
    m.addControl(new AttributionControl({ compact: false, customAttribution: 'Elevation: Mapzen Terrain Tiles' }), 'bottom-right');
    const shapeTo = (at: [number, number]) => drawnShape(cb.current.drawing!, first0.current!, at);
    const sketch = (sh: Shape) => (m.getSource(DRAW) as GeoJSONSource | undefined)?.setData({
      type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [shapeRing(sh.kind === 'circle' ? { ...sh, radius: Math.max(sh.radius, 1) } : sh)] },
    });
    m.on('mousemove', (e) => {
      if (!cb.current.drawing || !first0.current) return;
      const sh = shapeTo(e.lngLat.toArray() as [number, number]);
      sketch(sh);
      cb.current.onDrawShape?.(sh);
    });
    m.on('click', (e) => {
      if (cb.current.drawing) {
        const at = e.lngLat.toArray() as [number, number];
        if (!first0.current) {
          first0.current = at;
          // About 8 pixels across, so a tap shows where it went.
          sketch({ kind: 'circle', center: at, radius: (8 * 40_075_016 * Math.cos((at[1] * Math.PI) / 180)) / (512 * 2 ** m.getZoom()) });
          cb.current.onDrawShape?.(shapeTo(at));
        } else {
          const sh = shapeTo(at);
          first0.current = null;
          cb.current.onDrawn?.(sh);
        }
        return;
      }
      if (cb.current.clicking) {
        cb.current.onClick(e.lngLat.toArray() as [number, number]);
        return;
      }
      if (!cb.current.onPickRoute || !m.getLayer('route-line')) return;
      const p = e.point;
      const hit = m.queryRenderedFeatures([[p.x - 5, p.y - 5], [p.x + 5, p.y + 5]], { layers: ['route-line'] })[0];
      if (hit) cb.current.onPickRoute(String(hit.properties.id));
    });
    m.on('mouseenter', 'route-line', () => {
      if (!cb.current.clicking && cb.current.onPickRoute) m.getCanvas().style.cursor = 'pointer';
    });
    m.on('mouseleave', 'route-line', () => {
      if (!cb.current.clicking) m.getCanvas().style.cursor = '';
    });
    m.on('error', (e) => console.error('Map error:', e.error?.message));
    map.current = m;
    (window as any).__planMap = m; // used by the automated checks
    return () => m.remove();
  }, []);

  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else map.current?.setStyle(style, { diff: true });
  }, [style]);
  useEffect(() => {
    if (bounds) map.current?.fitBounds(bounds, { padding: 40, duration: 0, maxZoom: 16 });
  }, [bounds]);
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    m.getCanvas().style.cursor = clicking || drawing ? 'crosshair' : '';
    // Two clicks to draw would otherwise zoom in.
    if (drawing) m.doubleClickZoom.disable();
    else m.doubleClickZoom.enable();
    if (!drawing) first0.current = null;
  }, [clicking, drawing]);
  useEffect(() => {
    const m = map.current;
    const set = () => (m?.getSource(HOVER) as GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection', features: hover ? [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: hover } }] : [],
    });
    if (m?.isStyleLoaded()) set();
    else m?.once('idle', set);
  }, [hover, style]);

  return <div className="map" ref={el} />;
}
