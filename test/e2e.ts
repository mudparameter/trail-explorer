// Drives the real app against a fake Garmin. Run: BBBIKE=folder SHOTS=folder node test/e2e.ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { zipSync } from 'fflate';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from 'playwright-core';
import electronPath from 'electron';
import { fakeGarmin, fit, KEY, zipOf } from './fake-garmin.ts';

const shots = process.env.SHOTS!;
const K = 111320, C = Math.cos((39.7 * Math.PI) / 180);
const P = (x: number, y: number): [number, number] => [-0.47 + x / (K * C), 39.7 + y / K];
let seed = 5;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
function path(fn: (t: number) => [number, number], n: number) {
  let ex = 0, ey = 0;
  return Array.from({ length: n }, (_, i) => {
    ex = ex * 0.95 + rnd() * 2; ey = ey * 0.95 + rnd() * 2;
    const [x, y] = fn(i / (n - 1));
    return P(x + ex, y + ey);
  });
}
const climb = (t: number): [number, number] => [t * 4000, 600 * Math.sin(t * 5)];
const end = climb(1);
const branch = (a: number) => (t: number): [number, number] => t < 0.5 ? climb(t * 2) : [end[0] + (t - 0.5) * 2 * 3000 * Math.cos(a), end[1] + (t - 0.5) * 2 * 3000 * Math.sin(a) + 200 * Math.sin(t * 20)];
const plan: [number, number][] = [[1.2, 50], [0.5, 14], [0, 6], [-0.6, 3], [-1.2, 1]];
let id = 100;
const rides = plan.flatMap(([a, n]) => Array.from({ length: n }, () => ({ id: id++, body: zipOf('a.fit', fit(path(branch(a), 1200))) })));
rides.push({ id: 9999, type: 'virtual_ride', body: zipOf('a.fit', fit(path(climb, 10))) } as any);

const f = await fakeGarmin({ rides, delay: 20 });

// A fake Overpass server: busy the first time, then answers like Overpass with the
// ways of a small world that cross the boxes asked for.
const MID = P(2000, 0);
const Q = (x: number, y: number): [number, number] => [MID[0] + x / (K * C), MID[1] + y / K];
const WORLD = [
  { id: 1, tags: { highway: 'path', name: 'Ridge trail', 'mtb:scale': '2', surface: 'dirt' }, pts: [Q(-900, 0), Q(0, 0), Q(900, 0)], nodes: [11, 12, 13] },
  { id: 2, tags: { highway: 'track', tracktype: 'grade3' }, pts: [Q(0, -900), Q(0, 0), Q(0, 900)], nodes: [21, 12, 23] },
  { id: 3, tags: { highway: 'residential', name: 'High Street' }, pts: [Q(-900, -150), Q(900, -100)], nodes: [31, 32] },
];
const overpass = { calls: 0, boxes: 0 };
const ops = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    overpass.calls++;
    if (overpass.calls === 1) {
      res.writeHead(502).end('# 502 Gateway Timeout\nThis Overpass API server is currently at capacity.');
      return;
    }
    const q = new URLSearchParams(body).get('data') ?? '';
    const boxes = [...q.matchAll(/\(([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\);/g)].map((m) => m.slice(1).map(Number));
    overpass.boxes += boxes.length;
    // Close enough for a test: a way counts when one of its points, or its middle, is in a box.
    const hit = (pts: [number, number][]) => boxes.some(([s, w, n, e]) => [...pts, pts[1]!].some(([x, y]) => x >= w! && x <= e! && y >= s! && y <= n!));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      elements: WORLD.filter((wy) => hit(wy.pts)).map((wy) => ({ type: 'way', id: wy.id, tags: wy.tags, nodes: wy.nodes, geometry: wy.pts.map(([lon, lat]) => ({ lon, lat })) })),
    }));
  });
});
await new Promise<void>((ok) => ops.listen(0, '127.0.0.1', ok));
const overpassUrl = `http://127.0.0.1:${(ops.address() as any).port}/api/interpreter`;
const data = mkdtempSync(join(tmpdir(), 'te-e2e-'));
const launch = () => _electron.launch({ executablePath: electronPath as unknown as string, args: ['.', '--use-mock-keychain'], env: { ...process.env, TRAIL_TEST_DATA: data, TRAIL_TEST_GARMIN: f.base, TRAIL_TEST_OVERPASS: overpassUrl } as any });
let app = await launch();
let w = await app.firstWindow();
const logs: string[] = [];
const watch = () => { w.on('console', (m) => { if (['error', 'warning'].includes(m.type())) logs.push(m.text()); }); w.on('pageerror', (e) => logs.push('PAGE ' + e.message)); };
watch();
const shot = (n: string) => w.screenshot({ path: join(shots, `${n}.png`) });
const waitFor = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 100; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting: ${what}`);
};
const idle = () => w.waitForFunction(() => (window as any).__map?.loaded() && (window as any).__map.areTilesLoaded(), null, { timeout: 30000 }).catch(() => console.log('map not idle'));

// A2: asks for the key
await w.getByText('needs your Garmin personal API key').waitFor();
await shot('1-welcome');
await w.getByLabel('Garmin personal API key').fill('wrong-key-123');
await w.getByRole('button', { name: 'Save key' }).click();
await w.getByText('Garmin did not accept this key').waitFor();
await w.getByLabel('Garmin personal API key').fill(KEY);
await w.getByRole('button', { name: 'Save key' }).click();
await w.getByText(/of 74 rides/).waitFor();
await shot('2-importing');
await w.getByText('74 rides on the map').waitFor({ timeout: 90000 });
await w.waitForFunction(() => !document.body.innerText.includes('Drawing the heatmap'));
await w.getByRole('button', { name: 'Go to my rides' }).click();
await w.waitForTimeout(1500); await idle();
await shot('3-heatmap');
const seen = await w.evaluate(() => [...new Set((window as any).__map.queryRenderedFeatures({ layers: ['heat'] }).map((x: any) => x.properties.n))].sort((a: any, b: any) => a - b));
console.log('counts on map', seen);
assert.ok(seen.includes(1) && seen.some((n: any) => n >= 70));

// Import an export .zip: a ride already synced is left out, a new one added, and the .zip is not kept.
const exportZip = join(mkdtempSync(join(tmpdir(), 'te-export-')), 'export.zip');
writeFileSync(exportZip, zipSync({
  'DI_CONNECT/UploadedFiles_0-_Part1.zip': zipSync({ 'me_1.fit': fit(path(climb, 300), '2025-01-01T10:00:40Z'), 'me_2.fit': fit(path(climb, 300), '2025-03-01T09:00:00Z') }),
  'photo.jpg': new Uint8Array(2000),
}));
await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as any; }, exportZip);
await w.getByRole('button', { name: 'Settings', exact: true }).click();
await w.getByRole('button', { name: 'Import rides from a .zip' }).click();
await w.getByText('1 new ride added, 1 ride already here.').waitFor();
await w.getByText('75 rides on the map').waitFor();
await shot('3b-imported');
await w.getByRole('button', { name: 'Map', exact: true }).click();
// Kinds of activity can be hidden. The imported file has no sport, so it is "Other".
const heatHide = () => JSON.parse(readFileSync(join(data, 'config', 'heatmap.json'), 'utf8')).hide;
const kinds = w.getByRole('list', { name: 'Kinds of activity' });
await kinds.getByRole('checkbox', { name: /Other/ }).uncheck();
await w.getByText('74 rides on the map').waitFor();
await w.getByText('(1 hidden)').waitFor();
await waitFor(() => JSON.stringify(heatHide()) === '["other"]', 'hidden kind saved');
await w.waitForFunction(() => !document.body.innerText.includes('Drawing the heatmap'));
await shot('3c-hidden-kind');
await kinds.getByRole('checkbox', { name: /Other/ }).check();
await w.getByText('75 rides on the map').waitFor();
await waitFor(() => JSON.stringify(heatHide()) === '[]', 'kind shown again');
assert.ok(await kinds.getByRole('checkbox', { name: /Cycling/ }).isChecked());
assert.ok(!readdirSync(join(data, 'rides')).some((x) => x.includes('export')), 'the export is not copied');

// A5: other layers
for (const n of ['World topo', 'Spain topo']) {
  await w.getByRole('checkbox', { name: n }).check();
  await w.waitForTimeout(1500); await idle();
  await shot(`4-${n.replace(' ', '-')}`);
}
// A3: custom map, by drop path (the picker is a system dialog)
if (process.env.BBBIKE) {
  const file = join(process.env.BBBIKE, 'CraterLake.osm.pmtiles-shortbread.zip');
  await app.evaluate(({ dialog }, p) => { (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); }, file);
  const t = Date.now();
  await w.getByRole('button', { name: 'Add map' }).click();
  await w.getByRole('button', { name: 'Remove' }).waitFor({ timeout: 60000 });
  console.log('custom map added in', Date.now() - t, 'ms');
  await w.waitForTimeout(1500); await idle();
  await shot('5-custom');
  await w.evaluate(() => (window as any).__map.jumpTo({ center: [-122.135, 42.91], zoom: 13.2 }));
  await w.waitForTimeout(1500); await idle();
  await shot('6-custom-close');
  await w.getByLabel('CraterLake opacity').fill('0.5');
  await w.waitForTimeout(800);
  // refused file
  await app.evaluate(({ dialog }, p) => { (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); }, join(process.cwd(), 'package.json'));
  await w.getByRole('button', { name: 'Add map' }).click();
  await w.getByText('not a map the app can read').waitFor();
  await w.getByRole('button', { name: 'Close' }).click();
}
await w.evaluate(() => (window as any).__map.jumpTo({ center: [0, 30], zoom: 1.5 }));
await w.waitForTimeout(1200); await idle();
await shot('7-world');
assert.ok(await w.evaluate(() => (window as any).__map.queryRenderedFeatures({ layers: ['heat-dots'] }).length) > 0, 'rides visible from world view');
await w.getByRole('button', { name: 'Settings', exact: true }).click(); await shot('8-settings');
await w.getByRole('button', { name: 'Help', exact: true }).click(); await shot('9-help');
await w.getByRole('button', { name: 'Map', exact: true }).click();
await w.waitForTimeout(600);

// Config folder: made on first start, and holds what was changed in the window.
const cfgDir = join(data, 'config');
const cfgFile = (f: string) => join(cfgDir, f);
for (const f of ['README.md', 'map.json', 'heatmap.json', 'layers.json', 'maps', 'zones']) assert.ok(existsSync(cfgFile(f)), `config has ${f}`);
const layerOn = (id: string) => JSON.parse(readFileSync(cfgFile('layers.json'), 'utf8')).layers.find((l: any) => l.id === id)?.on;
await waitFor(() => layerOn('ign') === true, 'Spain topo saved as on in layers.json');

// Zone: placed by clicking the map, and rides inside it leave the heatmap.
const start = P(0, 0); // every ride starts here
const near = async (m: number) => {
  const g = await w.evaluate(() => fetch('trail://heatmap/heatmap.json').then((r) => r.json()));
  const d = (c: number[]) => Math.hypot((c[0]! - start[0]) * K * C, (c[1]! - start[1]) * K);
  return g.features.filter((f: any) => f.geometry.type === 'LineString' && f.geometry.coordinates.some((c: number[]) => d(c) < m)).length;
};
assert.ok((await near(150)) > 0, 'rides start inside the zone-to-be');
const v0 = await w.evaluate(() => (window as any).__map.getStyle().sources.heatmap.data);
await w.evaluate(([x, y]) => (window as any).__map.jumpTo({ center: [x, y], zoom: 14 }), start);
await w.waitForTimeout(500);
await w.getByRole('button', { name: 'Add zone' }).click();
await w.getByText('Click the map where the zone should go').waitFor();
const pt = await w.evaluate(([x, y]) => (window as any).__map.project([x, y]), start);
const box = (await w.locator('.map').boundingBox())!;
await w.mouse.click(box.x + pt.x, box.y + pt.y);
await waitFor(() => existsSync(cfgFile('zones/zones.geojson')) && JSON.parse(readFileSync(cfgFile('zones/zones.geojson'), 'utf8')).features.length === 1, 'zone saved');
await w.waitForFunction((v) => (window as any).__map.getStyle().sources.heatmap.data !== v, v0, { timeout: 30000 });
await w.waitForFunction(() => !document.body.innerText.includes('Drawing the heatmap'));
await w.waitForTimeout(800); await idle();
await shot('11-zone');
assert.equal(await near(250), 0, 'no ride left within the 300 m zone');
assert.ok((await near(2000)) > 0, 'rides outside the zone stay');

// Hand edits show at once; mistakes are reported, not fatal.
const heat = JSON.parse(readFileSync(cfgFile('heatmap.json'), 'utf8'));
heat.bands[0].color = '#00ff00';
writeFileSync(cfgFile('heatmap.json'), JSON.stringify(heat));
await w.waitForFunction(() => getComputedStyle(document.querySelector('.legend span')!).backgroundColor === 'rgb(0, 255, 0)', null, { timeout: 5000 });
writeFileSync(cfgFile('map.json'), '{ "maxZoom": "big" }');
await w.getByText('The config folder has 1 problem').waitFor();
await w.getByRole('button', { name: 'Show' }).click();
await w.getByText('"maxZoom" should be a number from 0 to 22').waitFor();
await shot('12-customize');
for (const [n, y] of [['13-customize-colours', 800], ['14-customize-layers', 1500]] as const) {
  await w.locator('.page').evaluate((e, top) => e.scrollTo(0, top), y);
  await shot(n);
}
writeFileSync(cfgFile('map.json'), '{}');
await w.getByText('"maxZoom" should be a number').waitFor({ state: 'detached' });
// A broken zones file stops the heatmap being redrawn, so nothing it hides can show.
writeFileSync(cfgFile('zones/broken.geojson'), '{ nope');
await w.getByText('The heatmap is not redrawn').waitFor();
rmSync(cfgFile('zones/broken.geojson'));
await w.getByText('The heatmap is not redrawn').waitFor({ state: 'detached' });

// The configurer checks as you type and writes the file.
await w.getByLabel('Outline', { exact: true }).fill('#zzz');
await w.getByText('"outline" should be a colour').waitFor();
assert.ok(await w.getByRole('button', { name: 'Save' }).nth(1).isDisabled());
await w.getByLabel('Outline', { exact: true }).fill('#222222');
await w.getByRole('button', { name: 'Save' }).nth(1).click();
await waitFor(() => JSON.parse(readFileSync(cfgFile('heatmap.json'), 'utf8')).outline === '#222222', 'outline saved');
assert.equal(JSON.parse(readFileSync(cfgFile('heatmap.json'), 'utf8')).bands[0].color, '#00ff00', 'hand edit kept');
await w.getByRole('button', { name: 'Map', exact: true }).click();
await w.evaluate(() => (window as any).__map.jumpTo({ center: [0, 30], zoom: 1.5 }));
await w.waitForTimeout(600);

// Ride lines can be hidden.
await w.getByRole('checkbox', { name: 'My rides' }).uncheck();
await w.waitForFunction(() => !(window as any).__map.getLayer('heat'));
await w.getByRole('checkbox', { name: 'My rides' }).check();
await w.waitForFunction(() => !!(window as any).__map.getLayer('heat'));
// Their line width can be changed, and is saved.
const heatWidth = () => w.evaluate(() => JSON.stringify((window as any).__map.getPaintProperty('heat', 'line-width')));
const normal = await heatWidth();
await w.getByLabel('My rides line width').fill('2');
await waitFor(() => JSON.parse(readFileSync(cfgFile('layers.json'), 'utf8')).layers.find((l: any) => l.id === 'heatmap')?.width === 2, 'ride width saved');
await w.waitForFunction((n) => JSON.stringify((window as any).__map.getPaintProperty('heat', 'line-width')) !== n, normal);
await w.getByLabel('My rides line width').dblclick();
await waitFor(() => JSON.parse(readFileSync(cfgFile('layers.json'), 'utf8')).layers.find((l: any) => l.id === 'heatmap')?.width === undefined, 'ride width reset');
await w.waitForFunction((n) => JSON.stringify((window as any).__map.getPaintProperty('heat', 'line-width')) === n, normal);

// Roads and trails: circles and rectangles are saved in areas.json, their data is downloaded once
// and shared, and each can be named, hidden, filtered and deleted.
const areasFile = () => JSON.parse(readFileSync(cfgFile('areas.json'), 'utf8')).areas as any[];
const areaRow = (i: number) => w.locator('.areas > li').nth(i);
await w.evaluate(([x, y]) => (window as any).__map.jumpTo({ center: [x, y], zoom: 14 }), MID);
await w.waitForTimeout(500);
const mb = (await w.locator('.map').boundingBox())!;
const midPx = await w.evaluate(([x, y]) => (window as any).__map.project([x, y]), MID);
const cx = mb.x + midPx.x, cy = mb.y + midPx.y;
const draw = async (r: number) => {
  await w.getByRole('button', { name: 'Draw a circle' }).click();
  await w.getByText('Click the centre of the area').waitFor();
  await w.mouse.click(cx, cy);
  await w.mouse.move(cx + r / 2, cy, { steps: 3 });
  await w.mouse.move(cx + r, cy, { steps: 3 });
  await w.getByText(/\d+ m radius\. Click again/).waitFor();
  await w.mouse.click(cx + r, cy);
};
await draw(120);
await waitFor(() => existsSync(cfgFile('areas.json')) && areasFile().length === 1, 'area saved');
const first = areasFile()[0];
console.log('area 1', JSON.stringify(first));
assert.ok(first.radius > 300 && first.radius < 600 && first.on === true && /^[a-z0-9]{6}$/.test(first.id));
await w.getByRole('button', { name: /Ridge trail/ }).waitFor({ timeout: 20000 });
assert.equal(overpass.calls, 2, 'a busy server is asked again');
await w.getByText('MTB S2').waitFor();
await w.getByRole('button', { name: /High Street/ }).waitFor();
await w.locator('.roads').getByRole('button', { name: /^Unnamed/ }).waitFor();
await areaRow(0).getByText(/trails · .* tracks · .* roads/).waitFor();
await w.waitForTimeout(600); await idle();
await shot('15-roads');
// Roads are dashed and drawn under the rides, so ridden trails show in ride colours.
const order = await w.evaluate(() => (window as any).__map.getStyle().layers.map((l: any) => l.id));
assert.ok(order.indexOf('roads-line') < order.indexOf('heat-outline'), 'roads under rides');
assert.ok(await w.evaluate(() => !!(window as any).__map.getPaintProperty('roads-line', 'line-dasharray')), 'roads dashed');
// One Roads and trails layer sets opacity and width for every area, and is saved.
const roadPaint = (p: string) => w.evaluate((p) => JSON.stringify((window as any).__map.getPaintProperty('roads-line', p)), p);
const roadWidth = await roadPaint('line-width');
await w.getByLabel('Roads and trails line width').fill('2.5');
await w.getByLabel('Roads and trails opacity').fill('0.5');
const roadsLayer = () => JSON.parse(readFileSync(cfgFile('layers.json'), 'utf8')).layers.find((l: any) => l.type === 'roads');
await waitFor(() => roadsLayer()?.width === 2.5 && roadsLayer()?.opacity === 0.5, 'road width and opacity saved');
await w.waitForFunction((n) => JSON.stringify((window as any).__map.getPaintProperty('roads-line', 'line-width')) !== n, roadWidth);
assert.match(await roadPaint('line-opacity'), /0\.5/);
await w.getByLabel('Roads and trails line width').dblclick();
await w.getByLabel('Roads and trails opacity').fill('1');
await waitFor(() => roadsLayer()?.width === undefined && roadsLayer()?.opacity === 1, 'road settings reset');

// A second circle inside the first is ready at once, with nothing downloaded.
const calls = overpass.calls;
await draw(50);
await waitFor(() => areasFile().length === 2, 'second area saved');
await areaRow(1).getByText(/trails/).waitFor();
assert.equal(overpass.calls, calls, 'shared data is not downloaded again');

// Clicking inside a shape, away from roads, shows it in the list: the smaller one where they overlap.
await w.waitForTimeout(600); await idle();
await w.mouse.click(cx + 25, cy - 25);
await w.locator(`li[data-area="${areasFile()[1].id}"].spotted`).waitFor();
await w.mouse.click(cx + 85, cy - 60);
await w.locator(`li[data-area="${areasFile()[0].id}"].spotted`).waitFor();
assert.equal(await w.locator('li.spotted').count(), 1);

// Name, filter and hide.
await areaRow(0).getByRole('button', { name: /Details of/ }).click();
await areaRow(0).getByPlaceholder('Optional').fill('Ridge loop');
await areaRow(0).getByPlaceholder('Optional').press('Enter');
await waitFor(() => areasFile()[0].name === 'Ridge loop', 'name saved');
await areaRow(0).getByRole('checkbox', { name: /^Roads/ }).uncheck();
await waitFor(() => JSON.stringify(areasFile()[0].hide) === '["road"]', 'hidden kind saved');
await areaRow(0).getByRole('button', { name: 'List roads and trails' }).click();
await w.locator('.roads header').getByText('Ridge loop').waitFor();
await w.getByRole('button', { name: /High Street/ }).waitFor({ state: 'detached' });
await areaRow(1).getByRole('checkbox').first().uncheck();
await waitFor(() => areasFile()[1].on === false, 'area turned off');
await w.getByRole('button', { name: /Ridge trail/ }).click();
await w.waitForFunction(() => !!(window as any).__map.getLayer('roads-selected'));
assert.equal(await w.getByRole('button', { name: /Ridge trail/ }).getAttribute('aria-pressed'), 'true');
await w.waitForTimeout(600); await idle();
await shot('16-roads-selected');

// Deleting the first keeps the data the second uses.
await areaRow(0).getByRole('button', { name: 'Delete Ridge loop' }).click();
await w.getByRole('button', { name: 'Delete', exact: true }).click();
await waitFor(() => areasFile().length === 1, 'area deleted');
await w.locator('.areas > li').nth(1).waitFor({ state: 'detached' });
// The list is redrawn once more when the saved areas come back, and the sidebar below it moves up: let it settle before clicking.
await w.waitForTimeout(400);
await areaRow(0).getByRole('checkbox').first().check();
await areaRow(0).getByText(/trails/).waitFor();
await areaRow(0).getByRole('button', { name: /Details of/ }).click();
await areaRow(0).getByRole('button', { name: 'List roads and trails' }).click();
await w.getByRole('button', { name: /Ridge trail/ }).waitFor();
assert.equal(overpass.calls, calls);
await w.getByRole('button', { name: 'Close the list' }).click();

// Area outlines are solid black unless set otherwise.
const edgePaint = (p: string) => w.evaluate((p) => JSON.stringify((window as any).__map.getPaintProperty('roads-area-line', p) ?? null), p);
assert.equal(await edgePaint('line-color'), '"#000000"');
assert.equal(await edgePaint('line-dasharray'), 'null');

// Groups: shapes that cover one place go under one name, separate or joined into one area.
const groupsFile = () => JSON.parse(readFileSync(cfgFile('areas.json'), 'utf8')).groups as any[] | undefined;
await areaRow(0).getByLabel('Group').selectOption('+');
await w.getByLabel('New group name').fill('Ridge');
await w.getByRole('button', { name: 'Make group' }).click();
await waitFor(() => groupsFile()?.length === 1 && areasFile()[0].group === groupsFile()![0].id, 'group made');
assert.match(groupsFile()![0].id, /^g-[a-z0-9]{6}$/);
assert.equal(groupsFile()![0].joined, false);
const groupRow = w.locator('.areas > li[data-group]');
await groupRow.getByText('1 shape', { exact: true }).waitFor();
await groupRow.getByRole('button', { name: 'Details of Ridge' }).click();
// Back to where the circle was drawn: picking a road zoomed in.
await w.evaluate(([x, y]) => (window as any).__map.jumpTo({ center: [x, y], zoom: 14 }), MID);
await w.waitForTimeout(500);
await groupRow.getByRole('button', { name: 'Draw a rectangle in this group' }).click();
await w.getByText('Click one corner of the area').waitFor();
await w.getByText('It goes in Ridge.').waitFor();
// A rectangle partly over the circle, so joined they have one outline around both.
// The group's circle is the second one, 50 px across from the centre: start inside it.
await w.mouse.click(cx + 20, cy - 30);
await w.mouse.move(cx + 110, cy + 10, { steps: 3 });
await w.mouse.move(cx + 200, cy + 50, { steps: 3 });
await w.getByText(/\d+ m × \d+ m\. Click the opposite corner/).waitFor();
await w.mouse.click(cx + 200, cy + 50);
await waitFor(() => areasFile().length === 2 && areasFile()[1].group === groupsFile()![0].id, 'rectangle drawn in the group');
const rect = areasFile()[1];
console.log("rectangle", JSON.stringify(rect));
assert.ok(Array.isArray(rect.box) && rect.box.length === 4 && rect.center === undefined && rect.radius === undefined);
assert.ok(rect.box[0] < rect.box[2] && rect.box[1] < rect.box[3], 'west, south, east, north');
await groupRow.getByText('2 shapes', { exact: true }).waitFor();
await groupRow.locator('.group-areas > li').nth(1).getByText(/\d+ m × \d+ m/).waitFor();
assert.equal(await groupRow.locator('.group-areas > li').count(), 2, 'separate: both shapes listed under the group');
// Separate, each shape has its own edge.
await w.waitForFunction(() => (window as any).__map.getStyle().sources['roads-area-edge']?.data?.features?.length === 2);
await groupRow.getByLabel('Join into one area').check();
await waitFor(() => groupsFile()![0].joined === true, 'group joined');
await groupRow.locator('.group-areas').waitFor({ state: 'detached' });
await groupRow.getByText(/m trails · .* m tracks/).waitFor({ timeout: 20000 });
// Joined, it is one area with one outline, and one list.
await w.waitForFunction(() => (window as any).__map.getStyle().sources['roads-area-edge']?.data?.features?.length === 1);
await groupRow.getByRole('button', { name: 'List roads and trails' }).click();
await w.locator('.roads header').getByText('Ridge').waitFor();
await w.locator('.roads header').getByText('2 shapes, joined').waitFor();
await w.getByRole('button', { name: /Ridge trail/ }).click();
await w.waitForFunction(() => !!(window as any).__map.getLayer('roads-selected'));
await w.waitForTimeout(600); await idle();
await shot('16b-group-joined');
await w.getByRole('button', { name: 'Close the list' }).click();
await groupRow.getByLabel('Join into one area').uncheck();
await waitFor(() => groupsFile()![0].joined === false, 'group separate');
await w.waitForFunction(() => (window as any).__map.getStyle().sources['roads-area-edge']?.data?.features?.length === 2);
await w.waitForTimeout(600); await idle();
await shot('16a-group-separate');
await groupRow.getByLabel('Join into one area').check();
await waitFor(() => groupsFile()![0].joined === true, 'group joined again');
await groupRow.getByRole('button', { name: 'List roads and trails' }).click();
await w.locator('.roads header').getByText('2 shapes, joined').waitFor();
await w.getByRole('button', { name: 'Close the list' }).click();
// The group's checkbox turns all its shapes off and on.
await groupRow.getByRole('checkbox').first().uncheck();
await waitFor(() => areasFile().every((a) => a.on === false), 'group off');
await groupRow.getByRole('checkbox').first().check();
await waitFor(() => areasFile().every((a) => a.on === true), 'group on');

// The outline is set in Customize, and saved in map.json.
await w.getByRole('button', { name: 'Customize' }).click();
const outlineSection = w.locator('section', { hasText: 'Roads and trails outline' });
await outlineSection.getByLabel('Outline colour', { exact: true }).fill('#ff0000');
await outlineSection.getByLabel('Thickness (px)').fill('4');
await outlineSection.locator('select').selectOption('dotted');
await outlineSection.getByRole('button', { name: 'Save' }).click();
const mapFile = () => JSON.parse(readFileSync(cfgFile('map.json'), 'utf8'));
await waitFor(() => mapFile().outline?.style === 'dotted', 'outline saved');
assert.deepEqual(mapFile().outline, { color: '#ff0000', width: 4, style: 'dotted' });
await shot('16c-customize-outline');
await w.getByRole('button', { name: 'Map', exact: true }).click();
await w.waitForFunction(() => JSON.stringify((window as any).__map.getPaintProperty('roads-area-line', 'line-dasharray')) === '[0,2]');
assert.equal(await edgePaint('line-color'), '"#ff0000"');
await w.waitForTimeout(600); await idle();
await shot('16d-dotted-outline');

// Ungroup keeps the shapes; then the rectangle goes.
await groupRow.getByRole('button', { name: 'Ungroup' }).click();
await waitFor(() => groupsFile() === undefined && areasFile().every((a) => a.group === undefined), 'ungrouped');
await areaRow(1).getByRole('button', { name: /^Delete/ }).click();
await w.getByRole('button', { name: 'Delete', exact: true }).click();
await waitFor(() => areasFile().length === 1, 'rectangle deleted');

// Escape stops drawing, part way through too.
await w.getByRole('button', { name: 'Draw a circle' }).click();
await w.keyboard.press('Escape');
await w.getByText('Click the centre of the area').waitFor({ state: 'detached' });
await w.getByRole('button', { name: 'Draw a rectangle' }).click();
await w.mouse.click(cx - 100, cy - 100);
await w.mouse.move(cx - 50, cy - 50, { steps: 3 });
await w.getByText(/Click the opposite corner/).waitFor();
await w.keyboard.press('Escape');
await w.getByText(/Click the opposite corner/).waitFor({ state: 'detached' });
assert.equal(areasFile().length, 1, 'nothing saved');
await w.evaluate(() => (window as any).__map.jumpTo({ center: [0, 30], zoom: 1.5 }));
await w.waitForTimeout(600);

// The window has no access to Node, and the key is not in plain text on disk.
assert.equal(await w.evaluate(() => typeof (globalThis as any).require + typeof (globalThis as any).process), 'undefinedundefined');
assert.ok(!readFileSync(join(data, 'key.bin')).includes(KEY));
assert.ok(!readFileSync(join(data, 'trail-explorer.db')).includes(KEY));
for (const p of ['trail://app/%2e%2e/main/main.cjs', 'trail://maps/..%2f..%2fkey.bin/0/0/0', 'trail://styles/..%2f..%2fpackage.json']) {
  const s = await w.evaluate((u) => fetch(u).then((r) => r.status + ':' + r.headers.get('content-type'), () => 'blocked'), p);
  console.log(p, s);
  assert.ok(!s.startsWith('200'));
}

// Reopen: no key prompt, same layers and position, no repeat downloads
const n = f.downloads.length;
const callsBefore = overpass.calls;
await app.close();
const t0 = Date.now();
app = await launch(); w = await app.firstWindow(); watch();
await w.getByText('75 rides on the map').waitFor();
await w.waitForFunction(() => (window as any).__map?.getLayer('heat'));
console.log('reopened in', Date.now() - t0, 'ms');
assert.ok(Math.abs(await w.evaluate(() => (window as any).__map.getZoom()) - 1.5) < 0.01);
assert.ok(await w.getByRole('checkbox', { name: 'Spain topo' }).isChecked());
await w.waitForTimeout(1500);
assert.equal(f.downloads.length, n);
// The area and its roads are still there, without downloading again.
await areaRow(0).getByText(/trails/).waitFor();
assert.equal(overpass.calls, callsBefore);

// Key stops working: map stays
f.opts.rejectKey = true;
await w.getByRole('button', { name: 'Sync now' }).click();
await w.getByText('Enter a new key').waitFor();
await shot('10-key-problem');
f.opts.rejectKey = false;
// Delete rides
await w.getByRole('button', { name: 'Settings', exact: true }).click();
await w.getByRole('button', { name: 'Delete all rides' }).click();
await w.getByRole('button', { name: 'Delete all rides' }).click();
await w.getByText('0 rides are stored').waitFor();
await app.close();
f.close();
ops.close();
console.log('console problems:', [...new Set(logs)].slice(0, 15));
console.log('E2E passed');
