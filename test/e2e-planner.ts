// Drives the route planner in the real app, against a fake Garmin, a fake
// Overpass with a grid of trails, and fake elevation tiles.
// Run: SHOTS=folder node test/e2e-planner.ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { _electron } from 'playwright-core';
import electronPath from 'electron';
import { fakeGarmin, fit, KEY, zipOf } from './fake-garmin.ts';

const shots = process.env.SHOTS ?? mkdtempSync(join(tmpdir(), 'te-shots-'));
const K = 111320, C = Math.cos((39.7 * Math.PI) / 180);
const MID: [number, number] = [-0.45, 39.7];
const Q = (x: number, y: number): [number, number] => [MID[0] + x / (K * C), MID[1] + y / K];

// A grid of paths 150 m apart, 3 km across, sharing nodes where they cross. The middle row is a road.
const N = 21, GAP = 150, HALF = ((N - 1) * GAP) / 2;
const nid = (i: number, j: number) => 1000 + i * 100 + j;
const WORLD = [
  ...Array.from({ length: N }, (_, j) => ({ id: 1 + j, tags: { highway: j === 10 ? 'unclassified' : 'path', name: `Row ${j}` }, nodes: Array.from({ length: N }, (_, i) => nid(i, j)), pts: Array.from({ length: N }, (_, i) => Q(i * GAP - HALF, j * GAP - HALF)) })),
  ...Array.from({ length: N }, (_, i) => ({ id: 100 + i, tags: { highway: i % 4 === 0 ? 'track' : 'path' }, nodes: Array.from({ length: N }, (_, j) => nid(i, j)), pts: Array.from({ length: N }, (_, j) => Q(i * GAP - HALF, j * GAP - HALF)) })),
];
const ops = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const q = new URLSearchParams(body).get('data') ?? '';
    const boxes = [...q.matchAll(/\(([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\);/g)].map((m) => m.slice(1).map(Number));
    const hit = (pts: [number, number][]) => boxes.some(([s, w, n, e]) => pts.some(([x, y]) => x >= w! && x <= e! && y >= s! && y <= n!));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      elements: WORLD.filter((wy) => hit(wy.pts)).map((wy) => ({ type: 'way', id: wy.id, tags: wy.tags, nodes: wy.nodes, geometry: wy.pts.map(([lon, lat]) => ({ lon, lat })) })),
    }));
  });
});
await new Promise<void>((ok) => ops.listen(0, '127.0.0.1', ok));

// Fake elevation: a hill in the middle, 120 m high, and a steep bank in the north.
const height = (lon: number, lat: number) => {
  const x = (lon - MID[0]) * K * C, y = (lat - MID[1]) * K;
  return 400 + 120 * Math.exp(-(x * x + y * y) / (2 * 700 ** 2)) + (y > 900 ? Math.min(60, (y - 900) * 0.3) : 0);
};
function png(w: number, h: number, rgb: (x: number, y: number) => [number, number, number]): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const terrain = { tiles: 0 };
const tsrv = createServer((req, res) => {
  const m = req.url!.match(/\/(\d+)\/(\d+)\/(\d+)\.png$/);
  if (!m) return res.writeHead(404).end();
  terrain.tiles++;
  const [z, tx, ty] = m.slice(1).map(Number) as [number, number, number];
  const n = 2 ** z;
  res.writeHead(200, { 'Content-Type': 'image/png' }).end(png(256, 256, (px, py) => {
    const lon = ((tx + (px + 0.5) / 256) / n) * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + (py + 0.5) / 256)) / n))) * 180) / Math.PI;
    const v = height(lon, lat) + 32768;
    return [Math.floor(v / 256), Math.floor(v) % 256, Math.floor((v % 1) * 256)];
  }));
});
await new Promise<void>((ok) => tsrv.listen(0, '127.0.0.1', ok));

// Rides along the western half of the southern rows.
const ride = (j: number) => Array.from({ length: 200 }, (_, i) => Q(-HALF + (i / 199) * HALF, j * GAP - HALF));
const f = await fakeGarmin({ rides: [2, 4, 6, 8, 4, 4, 4].map((j, i) => ({ id: 500 + i, start: `2025-0${i + 1}-01 08:00:00`, body: zipOf('a.fit', fit(ride(j), `2025-0${i + 1}-01T08:00:00Z`)) })) });

const data = mkdtempSync(join(tmpdir(), 'te-plan-'));
const app = await _electron.launch({
  executablePath: electronPath as unknown as string, args: ['.', '--use-mock-keychain'],
  env: { ...process.env, TRAIL_TEST_DATA: data, TRAIL_TEST_GARMIN: f.base, TRAIL_TEST_OVERPASS: `http://127.0.0.1:${(ops.address() as any).port}/api/interpreter`, TRAIL_TEST_TERRAIN: `http://127.0.0.1:${(tsrv.address() as any).port}` } as any,
});
const w = await app.firstWindow();
const logs: string[] = [];
w.on('console', (m) => { if (m.type() === 'error') logs.push(m.text()); });
w.on('pageerror', (e) => logs.push('PAGE ' + e.message));
const shot = (n: string) => w.screenshot({ path: join(shots, `p${n}.png`) });
const cfg = (f: string) => join(data, 'config', f);
const waitForA = async (ok: () => Promise<boolean>, what: string) => {
  for (let i = 0; i < 150; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for: ${what}`);
};
const waitFor = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 100; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting: ${what}`);
};

try {
  await w.getByLabel('Garmin personal API key').fill(KEY);
  await w.getByRole('button', { name: 'Save key' }).click();
  await w.getByText('7 rides on the map').waitFor({ timeout: 60000 });

  // Draw an area over the grid.
  await w.evaluate(([x, y]) => (window as any).__map.jumpTo({ center: [x, y], zoom: 13 }), MID);
  await w.waitForTimeout(400);
  const mb = (await w.locator('.map').boundingBox())!;
  const mid = await w.evaluate(([x, y]) => (window as any).__map.project([x, y]), MID);
  const edge = await w.evaluate(([x, y]) => (window as any).__map.project([x, y]), Q(1400, 0));
  await w.getByRole('button', { name: 'Draw a circle' }).click();
  await w.mouse.click(mb.x + mid.x, mb.y + mid.y);
  await w.mouse.move(mb.x + edge.x, mb.y + edge.y, { steps: 4 });
  await w.mouse.click(mb.x + edge.x, mb.y + edge.y);
  await w.locator('.areas > li').first().getByText(/trails/).waitFor({ timeout: 30000 });

  // 1. Areas: the planner is its own mode.
  await w.getByRole('button', { name: 'Route planner →' }).click();
  await w.locator('.mode-bar').getByText('Route planner').waitFor();
  assert.equal(await w.locator('.side nav').count(), 0, 'the main sidebar is gone');
  await shot('1-areas');
  await w.getByRole('button', { name: 'Use these areas' }).click();
  await w.getByText('Click the map to place the start.').first().waitFor({ timeout: 30000 });
  assert.ok(terrain.tiles > 0, 'elevation downloaded');
  const summary = await w.locator('.step').first().innerText();
  console.log(summary.replace(/\s+/g, ' '));
  assert.match(summary, /km of paths, \d+% ridden/);
  const ridden = Number(summary.match(/(\d+)% ridden/)![1]);
  assert.ok(ridden >= 2 && ridden < 50, 'some of it is ridden');

  // 2. Start: a click inside the area.
  await w.waitForTimeout(500);
  const pb = (await w.locator('.map').boundingBox())!;
  const at = await w.evaluate(([x, y]) => (window as any).__planMap.project([x, y]), Q(-200, -150));
  await w.mouse.click(pb.x + at.x, pb.y + at.y);

  // 3. The ride.
  await w.getByLabel('Distance', { exact: true }).fill('6');
  assert.equal(await w.getByLabel('Distance tolerance').inputValue(), '5', '± 5 km unless changed');
  await w.getByLabel('Distance tolerance').fill('1');
  await w.getByRole('button', { name: 'Plan routes' }).click();

  // 4. Routes: three to five, rated, in both units.
  await w.locator('.route-card').nth(2).waitFor({ timeout: 30000 });
  const cards = await w.locator('.route-card').count();
  const planKm = (await w.locator('.route-card').allInnerTexts()).map((t) => Number(t.match(/Distance\s*([\d.]+) km/)![1]));
  console.log('6 ± 1 km:', planKm.join(' '));
  assert.ok(planKm.every((x) => Math.abs(x - 6) <= 1.05), `all within 6 ± 1 km: ${planKm}`);
  assert.ok(cards >= 3 && cards <= 5, `${cards} routes`);
  console.log('new trail per route:', (await w.locator('.route-card').allInnerTexts()).map((t) => t.match(/New trail[^,]*, (\d+%)/)?.[1]).join(' '));
  const card = await w.locator('.route-card').first().innerText();
  console.log(card.replace(/\s+/g, ' '));
  assert.match(card, /\d+\.\d km \(\d+\.\d mi\)/);
  assert.match(card, /↑ \d+ m \([\d,]+ ft\)/);
  assert.match(card, /Easy|Moderate|Hard|Very hard/);
  assert.match(card, /New trail/);
  // Rideability: a score, with its reasons folded away until opened.
  assert.match(card, /Rideability \d+\/100 · (Very rideable|Rideable|Some walking likely|Hike-a-bike likely)/);
  const why = w.locator('.route-card').first().locator('details.rideability');
  assert.equal(await why.locator('li').first().isVisible(), false);
  await why.locator('summary').click();
  await why.locator('li').first().waitFor();
  console.log('rideability:', (await why.innerText()).replace(/\s+/g, ' '));
  await w.locator('.route-card').first().getByRole('button', { name: 'Elevation profile' }).click();
  await w.getByRole('img', { name: 'Elevation profile' }).waitFor();
  const svg = (await w.getByRole('img', { name: 'Elevation profile' }).boundingBox())!;
  await w.mouse.move(svg.x + svg.width / 2, svg.y + svg.height / 2);
  await w.locator('.profile figcaption').getByText(/km \(.* mi\) · .* m \(.* ft\)/).waitFor();
  // The profile fills its panel, and the mouse lines up with it: the ends of the line are the ends of the route.
  const panel = (await w.locator('.profile-panel').boundingBox())!;
  assert.ok(svg.width > panel.width - 40, `profile ${svg.width} px wide in a ${panel.width} px panel`);
  const routeKm = Number(card.match(/Distance\s*([\d.]+) km/)![1]);
  const kmAt = async (x: number) => {
    await w.mouse.move(x, svg.y + svg.height / 2);
    return Number((await w.locator('.profile figcaption').innerText()).match(/^([\d.]+) km/)![1]);
  };
  const atStart = await kmAt(svg.x + 46 + 1), atEnd = await kmAt(svg.x + svg.width - 50 - 1);
  const atMid = await kmAt(svg.x + 46 + (svg.width - 96) / 2);
  console.log('profile under the mouse:', atStart, atMid, atEnd, 'of', routeKm, 'km');
  assert.ok(atStart < 0.05, `left end ${atStart}`);
  assert.ok(Math.abs(atEnd - routeKm) < 0.1, `right end ${atEnd} of ${routeKm}`);
  assert.ok(Math.abs(atMid - routeKm / 2) < 0.1, `middle ${atMid} of ${routeKm}`);
  await shot('2-routes');

  // Save one.
  await w.locator('.route-card').first().getByRole('button', { name: 'Save…' }).click();
  await w.getByLabel('Route name').fill('Morning loop');
  await w.locator('.route-card').first().getByRole('button', { name: 'Save', exact: true }).click();
  await w.getByText('Saved as “Morning loop”.').waitFor();
  const saved = () => JSON.parse(readFileSync(cfg('routes.json'), 'utf8')).routes as any[];
  assert.equal(saved().length, 1);
  const id = saved()[0].id;
  // The same numbers as on the card.
  assert.ok(card.includes(`↑ ${saved()[0].gain.toLocaleString('en-US')} m`), `card and saved climbing match: ${saved()[0].gain}`);
  assert.ok(existsSync(cfg(`routes/${id}.gpx`)));
  assert.match(readFileSync(cfg(`routes/${id}.gpx`), 'utf8'), /<name>Morning loop<\/name>[\s\S]*<ele>/);
  // A second one, to sort.
  await w.locator('.route-card').nth(1).getByRole('button', { name: 'Save…' }).click();
  await w.locator('.route-card').nth(1).getByRole('button', { name: 'Save', exact: true }).click();
  await waitFor(() => saved().length === 2, 'second route saved');

  // A limit on descents: every route keeps to it, or the planner says none can.
  const steepest = async () => (await w.locator('.route-card').allInnerTexts()).map((t) => Number(t.match(/Steepest\s*↑ \d+% ↓ (\d+)%/)![1]));
  const before = await steepest();
  console.log('steepest descents, no limit:', before.join(' '));
  const limit = Math.max(2, Math.min(...before) - 1);
  await w.locator('section.step', { hasText: 'Your ride' }).getByRole('button', { name: 'Change' }).click();
  await w.getByLabel('Steepest descent').fill(String(limit));
  await w.getByRole('button', { name: 'Plan routes' }).click();
  await Promise.race([w.locator('.route-card').first().waitFor({ timeout: 30000 }), w.getByText(/No route from there keeps descents/).waitFor({ timeout: 30000 })]);
  const after = await w.locator('.route-card').count() ? await steepest() : [];
  console.log(`steepest descents, limit ${limit}%:`, after.join(' ') || 'none possible');
  assert.ok(after.every((d) => d <= limit), `all within ${limit}%: ${after}`);
  await shot('2b-descent-limit');

  // And on climbs: the same, the other way.
  const steepestUp = async () => (await w.locator('.route-card').allInnerTexts()).map((t) => Number(t.match(/Steepest\s*↑ (\d+)%/)![1]));
  await w.locator('section.step', { hasText: 'Your ride' }).getByRole('button', { name: 'Change' }).click();
  await w.getByLabel('Steepest descent').fill('');
  await w.getByLabel('Steepest climb').fill(String(limit));
  await w.getByRole('button', { name: 'Plan routes' }).click();
  await Promise.race([w.locator('.route-card').first().waitFor({ timeout: 30000 }), w.getByText(/No route from there keeps climbs/).waitFor({ timeout: 30000 })]);
  const ups = await w.locator('.route-card').count() ? await steepestUp() : [];
  console.log(`steepest climbs, limit ${limit}%:`, ups.join(' ') || 'none possible');
  assert.ok(ups.every((d) => d <= limit), `all climbs within ${limit}%: ${ups}`);
  await w.locator('section.step', { hasText: 'Your ride' }).getByRole('button', { name: 'Change' }).click();
  await w.getByLabel('Steepest climb').fill('');

  // A new set: other routes from the same request.
  const ids = () => w.locator('.route-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-route')!));
  await w.getByRole('button', { name: 'Plan routes' }).click();
  await w.locator('.route-card').first().waitFor({ timeout: 30000 });
  const first = await ids();
  await w.getByRole('button', { name: 'Generate new routes' }).click();
  await w.waitForFunction((was) => { const now = [...document.querySelectorAll('.route-card')].map((e) => e.getAttribute('data-route')); return now.length > 0 && now.every((id) => !was.includes(id!)); }, first, { timeout: 30000 });
  const second = await ids();
  console.log('new routes:', first.join(' '), '→', second.join(' '));

  // Ridden paths: highlighted, darkened or hidden on the planner's map.
  const riddenPaint = () => w.evaluate(() => { const m = (window as any).__planMap; return m.getLayer('net-ridden') ? m.getPaintProperty('net-ridden', 'line-color') : null; });
  assert.equal(await riddenPaint(), '#2563eb');
  await w.getByLabel("Paths you've ridden").selectOption('dark');
  await w.waitForFunction(() => (window as any).__planMap.getLayer('net-ridden') && (window as any).__planMap.getPaintProperty('net-ridden', 'line-color') === '#27272a');
  await w.waitForTimeout(500);
  await shot('2c-ridden-dark');
  await w.getByLabel("Paths you've ridden").selectOption('hide');
  await w.waitForFunction(() => !(window as any).__planMap.getLayer('net-ridden'));
  // Hidden as ridden, they still show as paths: the dashed lines now include them.
  const pathFilter = () => w.evaluate(() => JSON.stringify((window as any).__planMap.getFilter('net-line')));
  assert.doesNotMatch(await pathFilter(), /ridden/);
  await w.waitForTimeout(500);
  await shot('2c-ridden-hidden');
  // Heatmap: ridden paths in the heatmap's colours by times ridden, with its outline and legend.
  await w.getByLabel("Paths you've ridden").selectOption('heatmap');
  await w.waitForFunction(() => !!(window as any).__planMap.getLayer('net-ridden-outline'));
  assert.match(JSON.stringify(await w.evaluate(() => (window as any).__planMap.getPaintProperty('net-ridden', 'line-color'))), /"step",\["get","passes"\]/);
  const passes = await w.evaluate(() => (window as any).__planMap.getStyle().sources.net.data.features.map((f: any) => f.properties.passes));
  assert.ok(Math.max(...passes) >= 4, `row 4 ridden 4 times: ${Math.max(...passes)}`);
  await w.locator('.plan-key .legend').getByText('4 to 7').waitFor();
  await w.waitForTimeout(500);
  await shot('2c-ridden-heatmap');
  await w.getByLabel("Paths you've ridden").selectOption('show');
  await w.waitForFunction(() => !!(window as any).__planMap.getLayer('net-ridden'));
  assert.match(await pathFilter(), /ridden/);

  // Favourites: row 4, ridden four times, is taken in.
  await w.locator('section.step', { hasText: 'Your ride' }).getByRole('button', { name: 'Change' }).click();
  await w.getByLabel('Include my favourite trails').check();
  await w.getByRole('button', { name: 'Plan routes' }).click();
  await w.locator('.route-card').first().getByText('Favourites').waitFor({ timeout: 30000 });
  const favs = (await w.locator('.route-card').allInnerTexts()).map((t) => t.match(/Favourites\s*([\d.]+) km/)?.[1] ?? '0');
  console.log('favourites per route, km:', favs.join(' '));
  assert.ok(favs.filter((x) => Number(x) > 0).length >= 2);
  await shot('2e-favourites');

  // Magic: only distance and difficulty count. A climbing wish of 9,000 m is ignored.
  await w.locator('section.step', { hasText: 'Your ride' }).getByRole('button', { name: 'Change' }).click();
  assert.equal(await w.getByRole('button', { name: '✨ Magic routes' }).count(), 0, 'normal mode: no magic button');
  await w.getByLabel('Climbing', { exact: true }).fill('9000');
  // Magic mode shows only what magic uses.
  await w.getByLabel('✨ Magic').check();
  for (const hidden of ['Climbing', 'Steepest climb', 'Steepest descent']) assert.equal(await w.getByLabel(hidden, { exact: true }).count(), 0, `${hidden} hidden`);
  await w.getByText('Paths to use').waitFor({ state: 'detached' });
  assert.equal(await w.getByRole('button', { name: 'Plan routes' }).count(), 0);
  assert.equal(await w.getByLabel('Any', { exact: true }).count(), 0, 'magic needs a difficulty');
  assert.ok(await w.getByLabel('Moderate').isChecked(), 'Moderate unless chosen');
  await w.getByLabel('Include my favourite trails').waitFor();
  await shot('2f-magic-mode');
  await w.getByLabel('Hard', { exact: true }).check();
  await w.getByLabel('Distance tolerance').fill('2');
  await w.getByRole('button', { name: '✨ Magic routes' }).click();
  await w.locator('.route-card').first().waitFor({ timeout: 60000 });
  const magicCards = await w.locator('.route-card').allInnerTexts();
  const facts = magicCards.map((t) => `${t.match(/Distance\s*([\d.]+) km/)![1]} km ${t.match(/Easy|Moderate|Hard|Very hard/)![0]}`);
  console.log('magic, 6 ± 2 km, hard:', facts.join(' | '));
  const kmOf = (t: string) => Number(t.match(/Distance\s*([\d.]+) km/)![1]);
  const fits = magicCards.filter((t) => Math.abs(kmOf(t) - 6) <= 2.05 && /Hard/.test(t.split('\n').slice(0, 3).join(' ')));
  if (fits.length < magicCards.length) await w.getByText(/Closest that could be found/).waitFor();
  assert.ok(magicCards.every((t) => kmOf(t) < 20), 'the climbing wish was ignored');
  // Favourites are still ticked, and magic takes them in.
  const magicFavs = magicCards.map((t) => Number(t.match(/Favourites\s*([\d.]+) km/)?.[1] ?? 0));
  console.log('magic favourites per route, km:', magicFavs.join(' '));
  assert.ok(magicFavs.filter((x) => x > 0).length >= 2, 'magic routes take in favourites');
  await shot('2d-magic');
  const magicIds = await ids();
  await w.getByRole('button', { name: 'Generate new routes' }).click();
  await w.waitForFunction((was) => { const now = [...document.querySelectorAll('.route-card')].map((e) => e.getAttribute('data-route')); return now.length > 0 && now.every((id) => !was.includes(id!)); }, magicIds, { timeout: 60000 })
    .catch(async () => { await w.getByText(/No other routes from there/).waitFor({ timeout: 1000 }); console.log('magic: no other routes'); });
  console.log('magic, new set:', (await w.locator('.route-card').allInnerTexts()).map((t) => `${kmOf(t)} km`).join(' | '));
  await w.locator('section.step', { hasText: 'Your ride' }).getByRole('button', { name: 'Change' }).click();
  // Back to normal: everything is back, as it was, and the magic button goes.
  await w.getByLabel('Normal', { exact: true }).check();
  assert.equal(await w.getByLabel('Climbing', { exact: true }).inputValue(), '9000');
  assert.equal(await w.getByRole('button', { name: '✨ Magic routes' }).count(), 0);
  await w.getByRole('button', { name: 'Plan routes' }).waitFor();
  await w.getByLabel('Climbing', { exact: true }).fill('');
  await w.getByLabel('Any', { exact: true }).check();
  await w.getByLabel('Include my favourite trails').uncheck();

  // A long descent: down the hill, 1 km at least. Every route rides one; 20 km is more than the hill has, and says so.
  await w.getByLabel('Include a long descent').check();
  assert.equal(await w.getByLabel('Most climbing on the descent').inputValue(), '25');
  assert.equal(await w.getByLabel('Descent average steepness').inputValue(), '3');
  await w.getByLabel('Descent length').fill('1');
  await w.getByRole('button', { name: 'Plan routes' }).click();
  await w.locator('.route-card').first().getByText('Long descent').waitFor({ timeout: 60000 });
  const descents = (await w.locator('.route-card').allInnerTexts()).map((t) => t.match(/Long descent\s*([\d.]+) km \([\d.]+ mi\), ([\d,]+) m/));
  console.log('descents per route:', descents.map((m) => m && `${m[1]} km, ${m[2]} m down`).join(' | '));
  assert.ok(descents.every((m) => m && Number(m[1]) >= 1 && Number(m[2].replace(',', '')) >= 30), 'every route has a descent of 1 km or more, 3% at least');
  await shot('2g-long-descent');
  await w.locator('section.step', { hasText: 'Your ride' }).getByRole('button', { name: 'Change' }).click();
  await w.getByLabel('Descent length').fill('20');
  await w.getByRole('button', { name: 'Plan routes' }).click();
  await w.getByText(/No descent here is 20\.0 km long\. The longest is [\d.]+ km/).waitFor({ timeout: 60000 });
  console.log('too long:', await w.getByText(/No descent here is/).innerText());
  await w.getByLabel('Include a long descent').uncheck();

  // Care on steep and rough trails: Balanced unless changed, remembered, and shown in the summary.
  const care = w.getByLabel('Care on steep and rough trails');
  assert.equal(await care.inputValue(), '2');
  await care.fill('4');
  await w.locator('label.caution strong', { hasText: 'Strict' }).waitFor();
  assert.equal(await w.evaluate(() => localStorage.getItem('planner.caution')), '4');
  await care.fill('2');

  // An area to avoid, drawn on the planner's map: the east of the grid. Routes keep out of it.
  if (await w.getByLabel('Close the profile').count()) await w.getByLabel('Close the profile').click();
  // The map grows into the profile's place: wait for it, so points are worked out on the map as it will be.
  await w.locator('.profile-panel').waitFor({ state: 'detached' });
  await w.waitForTimeout(500);
  await w.getByRole('button', { name: 'Avoid a rectangle' }).click();
  // The notice above the map makes it shorter: zoom out so both corners are on it.
  await w.evaluate(() => { const m = (window as any).__planMap; m.setZoom(m.getZoom() - 0.5); });
  const corner = async (p: [number, number]) => {
    const xy = await w.evaluate(([x, y]) => (window as any).__planMap.project([x, y]), p);
    await w.mouse.click(pb.x + xy.x, pb.y + xy.y);
  };
  await corner(Q(300, -1400));
  await corner(Q(1400, 1400));
  await waitFor(() => (JSON.parse(readFileSync(cfg('areas.json'), 'utf8')).avoid ?? []).length === 1, 'area to avoid saved in areas.json');
  await w.waitForFunction(() => !!(window as any).__planMap.getLayer('avoid-fill'));
  await w.getByRole('button', { name: 'Plan routes' }).click();
  await w.locator('.route-card').first().waitFor({ timeout: 30000 });
  const east = await w.evaluate(() => (window as any).__planMap.getStyle().sources.routes.data.features.map((f: any) => Math.max(...f.geometry.coordinates.map((c: number[]) => c[0]))));
  console.log('easternmost point per route, m from the middle:', east.map((x: number) => Math.round((x - MID[0]) * K * C)).join(' '));
  assert.ok(east.every((x: number) => x < Q(320, 0)[0]), 'no route goes into the area to avoid');
  await shot('2h-avoid');
  // Turned off, the planner no longer uses it or shows it.
  await w.locator('.avoid-step').getByRole('checkbox').uncheck();
  await waitFor(() => JSON.parse(readFileSync(cfg('areas.json'), 'utf8')).avoid[0].on === false, 'turned off');
  await w.waitForFunction(() => !(window as any).__planMap.getLayer('avoid-fill'));

  // The saved routes table: sort, rename, view, download, delete.
  await w.getByRole('button', { name: 'Saved routes' }).click();
  await w.getByRole('heading', { name: 'Saved routes' }).waitFor();
  const names = () => w.locator('table.routes tbody td.name').allInnerTexts();
  await w.getByRole('button', { name: /^Distance/ }).click();
  const dists = async () => (await w.locator('table.routes tbody tr').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-route')))).map((rid) => saved().find((r) => r.id === rid).distance);
  const down = await dists();
  assert.ok(down[0] >= down[1], `longest first: ${down}`);
  assert.equal(await w.getByRole('columnheader', { name: /Distance/ }).getAttribute('aria-sort'), 'descending');
  await w.getByRole('button', { name: /^Distance/ }).click();
  const up = await dists();
  assert.ok(up[0] <= up[1], `then shortest first: ${up}`);
  assert.equal(await w.getByRole('columnheader', { name: /Distance/ }).getAttribute('aria-sort'), 'ascending');
  assert.equal((await names()).length, 2);
  const row = w.locator(`tr[data-route="${id}"]`);
  await row.getByRole('button', { name: 'Rename' }).click();
  await row.getByLabel('Route name').fill('Evening loop');
  await row.getByRole('button', { name: 'Save' }).click();
  await waitFor(() => saved().find((r) => r.id === id)?.name === 'Evening loop', 'renamed');
  assert.match(readFileSync(cfg(`routes/${id}.gpx`), 'utf8'), /<name>Evening loop<\/name>/);
  await row.getByRole('button', { name: 'Evening loop' }).click();
  await w.locator('.route-view').getByRole('img', { name: 'Elevation profile' }).waitFor();
  await w.waitForTimeout(800);
  await shot('3-saved');
  const out = join(mkdtempSync(join(tmpdir(), 'te-gpx-')), 'route.gpx');
  await app.evaluate(({ dialog }, p) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: p })) as any; }, out);
  await row.getByRole('button', { name: 'Download .gpx' }).click();
  await waitFor(() => existsSync(out), 'gpx downloaded');
  assert.match(readFileSync(out, 'utf8'), /<trkpt lat=/);
  await row.getByRole('button', { name: 'Delete' }).click();
  await row.getByRole('button', { name: 'Delete' }).click();
  await waitFor(() => saved().length === 1 && !existsSync(cfg(`routes/${id}.gpx`)), 'deleted');

  // Back and forth between the modes.
  await w.getByRole('button', { name: 'Plan a route' }).click();
  await w.locator('.mode-bar').waitFor();

  // A route drawn point by point: each point adds a leg with its stats, and the profile shows the route.
  await w.getByRole('radio', { name: 'Draw my own' }).click();
  if (await w.getByRole('button', { name: 'Use these areas' }).count()) await w.getByRole('button', { name: 'Use these areas' }).click();
  const dp = w.getByRole('region', { name: 'Draw your route' });
  await dp.waitFor({ timeout: 30000 });
  await w.waitForTimeout(500);
  const dmb = (await w.locator('.map').boundingBox())!;
  const dput = async (p: [number, number]) => {
    const xy = await w.evaluate(([x, y]) => (window as any).__planMap.project([x, y]), p);
    await w.mouse.click(dmb.x + xy.x, dmb.y + xy.y);
  };
  await dput(Q(-600, -600));
  await dp.locator('.manual-points li').first().waitFor();
  assert.equal(await dp.locator('.manual-totals').count(), 0, 'one point is no route yet');
  await dput(Q(-600, 600));
  await dp.locator('.manual-totals').waitFor({ timeout: 30000 });
  await dput(Q(600, 600));
  await waitForA(async () => (await dp.locator('.manual-points .leg').count()) === 2, 'two dlegs');
  const dlegs = await dp.locator('.manual-points .leg').allInnerTexts();
  console.log('dlegs:', dlegs.map((t) => t.replace(/\s+/g, ' ')).join(' | '));
  assert.ok(dlegs.every((t) => /\+1\.2 km · ↑ \d+ m ↓ \d+ m · up to \d+%, down \d+% · \d+% new/.test(t.replace(/\s+/g, ' '))), 'each leg has its stats');
  const dtotals = (await dp.locator('.manual-totals').innerText()).replace(/\s+/g, ' ');
  console.log(dtotals);
  assert.match(dtotals, /My route, 2\.4 km/);
  assert.match(dtotals, /New to you [\d.]+ km \(?[\d.]* ?m?i?\)?, \d+%/);
  assert.match(dtotals, /Rideability \d+\/100/);
  // The map: three numbered points and the route, coloured by steepness unless changed.
  assert.equal(await w.evaluate(() => (window as any).__planMap.getStyle().sources['drawn-points'].data.features.length), 3);
  await w.getByLabel('Colour the route by').selectOption('known');
  await w.waitForFunction(() => new Set((window as any).__planMap.getStyle().sources.drawn.data.features.map((f: any) => f.properties.color)).size >= 1);
  // The profile: points marked, zoom in and out, details where the mouse is.
  const dprof = w.locator('.profile.rich');
  await dprof.waitFor();
  assert.equal(await dprof.locator('.mark').count(), 2, 'points 2 and 3 on the profile');
  await dprof.getByRole('button', { name: 'Zoom in' }).click();
  assert.match(await dprof.locator('.profile-tools').innerText(), /0\.\d–1\.\d km of 2\.4/, 'zoomed in on the middle');
  await dp.getByRole('button', { name: 'Show this leg on the profile' }).nth(1).click();
  await waitForA(async () => /1\.\d–2\.4 km of 2\.4/.test(await dprof.locator('.profile-tools').innerText()), 'the second leg shown');
  const dsb = (await dprof.locator('svg').boundingBox())!;
  await w.mouse.move(dsb.x + dsb.width / 2, dsb.y + 60);
  const dcap = await dprof.locator('figcaption').innerText();
  console.log('profile:', dcap.replace(/\s+/g, ' '));
  assert.match(dcap, /km \([\d.]+ mi\) · [\d,]+ m \([\d,]+ ft\) · [+-][\d.]+% · leg 2, point 2 to 3\s+Row \d+ · Trail/);
  await dprof.getByRole('button', { name: 'Whole route' }).click();
  await shot('5-drawn');
  // Moving a point by dragging it on the map: the route changes.
  const dp3 = await w.evaluate(([x, y]) => (window as any).__planMap.project([x, y]), Q(600, 600));
  await w.mouse.move(dmb.x + dp3.x, dmb.y + dp3.y);
  await w.mouse.down();
  const dp3b = await w.evaluate(([x, y]) => (window as any).__planMap.project([x, y]), Q(600, -600));
  await w.mouse.move(dmb.x + (dp3.x + dp3b.x) / 2, dmb.y + (dp3.y + dp3b.y) / 2, { steps: 5 });
  await w.mouse.move(dmb.x + dp3b.x, dmb.y + dp3b.y, { steps: 5 });
  await w.mouse.up();
  await waitForA(async () => /My route, 3\.6 km/.test(await dp.locator('.manual-totals').innerText()), 'point 3 moved, the route goes there');
  assert.equal(await dp.locator('.manual-points li').count(), 3, 'moved, not added');
  // Undo, back to the start as a loop, remove a point.
  await dp.getByRole('button', { name: 'Undo' }).click();
  await waitForA(async () => /My route, 2\.4 km/.test(await dp.locator('.manual-totals').innerText()), 'undone');
  await dp.getByRole('button', { name: 'Back to start' }).click();
  await waitForA(async () => /My loop, 4\.8 km/.test(await dp.locator('.manual-totals').innerText()), 'a loop back to the start');
  await dp.getByRole('button', { name: 'Remove point 3' }).click();
  await waitForA(async () => (await dp.locator('.manual-points li').count()) === 3, 'point removed');
  // A point that can't be reached says so and isn't added.
  await dp.getByText('Paths to use').waitFor();
  await dp.getByRole('checkbox', { name: /Trails/ }).uncheck();
  await dp.getByRole('checkbox', { name: /Tracks/ }).uncheck();
  await dp.getByRole('checkbox', { name: /Cycleways/ }).uncheck();
  await dp.getByRole('alert').waitFor();
  console.log('only roads:', await dp.getByRole('alert').innerText());
  for (const k of [/Trails/, /Tracks/, /Cycleways/]) await dp.getByRole('checkbox', { name: k }).check();
  await waitForA(async () => (await dp.getByRole('alert').count()) === 0, 'routed again with trails');
  // Saved like a planned route.
  await dp.getByRole('button', { name: 'Save…' }).click();
  await dp.getByLabel('Route name').fill('Drawn by hand');
  await dp.getByRole('button', { name: 'Save', exact: true }).click();
  await waitFor(() => saved().some((r) => r.name === 'Drawn by hand'), 'drawn route saved');
  await w.getByRole('radio', { name: 'Suggest routes' }).click();
  await w.getByRole('button', { name: '← Back to the map' }).click();
  await w.locator('.side nav').waitFor();
  // The area to avoid is listed on the main map too, and turned back on there it is drawn.
  const item = w.locator('.side .avoid-list li').first();
  await item.waitFor();
  await item.getByRole('checkbox').check();
  await w.waitForFunction(() => !!(window as any).__map.getLayer('avoid-fill'));
  assert.deepEqual(logs.filter((l) => !/Failed to load resource|shield/.test(l)), []);
  console.log('Planner E2E passed');
} finally {
  await app.close();
  f.close();
  ops.close();
  tsrv.close();
}
