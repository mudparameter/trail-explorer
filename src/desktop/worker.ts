// Runs in its own process so the window never freezes.
import { HeatmapBuilder, toGeoJson } from '../core/heatmap.ts';
import { readFile, readRide } from '../core/ride.ts';
import { readFileSync } from 'node:fs';
import { magic, manual, network, routes, setTileReader } from '../core/planjobs.ts';
import { terrainFile } from './terrain.ts';
import { unpackTrack } from '../core/track.ts';
import { clipTrack, type Zone } from '../core/zones.ts';

// Elevation tiles are files in the data folder; the job says which folder.
setTileReader((dir, x, y) => {
  try {
    return readFileSync(terrainFile(dir, x, y));
  } catch {
    return null;
  }
});

process.parentPort.on('message', async ({ data }) => {
  const { id, job, payload } = data;
  try {
    let result: unknown;
    if (job === 'read') result = await readRide(payload);
    else if (job === 'readFile') result = await readFile(payload.name, payload.data);
    else if (job === 'planNetwork') result = network(payload);
    else if (job === 'planRoutes') result = routes(payload);
    else if (job === 'planMagic') result = magic(payload);
    else if (job === 'planManual') result = manual(payload);
    else if (job === 'heatmap') {
      const { tracks, zones, options } = payload as { tracks: Float64Array[]; zones: Zone[]; options: ConstructorParameters<typeof HeatmapBuilder>[0] };
      const b = new HeatmapBuilder(options);
      for (const t of tracks) b.addRide(clipTrack(unpackTrack(t), zones));
      const h = b.finish();
      result = { json: toGeoJson(h), focus: h.focus };
    }
    process.parentPort.postMessage({ id, result });
  } catch (e) {
    process.parentPort.postMessage({ id, error: e instanceof Error ? e.message : String(e) });
  }
});
