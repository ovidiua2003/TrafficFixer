/**
 * Browser flows against a running game. Map and search requests are answered
 * locally (synthetic vector tiles), so no network is needed.
 *
 *   npm run test:e2e                         starts `vite` itself on port 5199
 *   BASE_URL=http://localhost:5173 npm run test:e2e   uses a server you already run
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { after, before, test } from 'node:test';

import { chromium, type Browser, type Page } from 'playwright';

import { syntheticTownTiles } from '../helpers';

let server: ChildProcess | null = null;
let baseUrl = process.env.BASE_URL ?? '';
let browser: Browser;

async function waitForServer(url: string, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Server at ${url} did not start`);
}

before(async () => {
  if (!baseUrl) {
    baseUrl = 'http://localhost:5199';
    // Windows needs a shell to find npx; give it one command line rather than separate arguments (deprecated with a shell).
    server =
      process.platform === 'win32'
        ? spawn('npx vite --port 5199 --strictPort', { stdio: 'ignore', shell: true })
        : spawn('npx', ['vite', '--port', '5199', '--strictPort'], { stdio: 'ignore' });
  }
  await waitForServer(baseUrl, 30_000);
  browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
});

after(async () => {
  await browser?.close();
  server?.kill();
});

const cors = { 'access-control-allow-origin': '*' };
const tiles = syntheticTownTiles();

async function openGame(path = '/?debug', fresh = false, tutorial = false): Promise<{ page: Page; errors: string[] }> {
  const context = fresh ? await browser.newContext() : null;
  const page = context ? await context.newPage() : await browser.newPage({ viewport: { width: 1280, height: 800 } });
  // Most flows skip the first-game tutorial; the tutorial test runs it.
  if (!tutorial) await page.addInitScript(() => localStorage.setItem('trafficfixer.tutorialDone', '1'));
  await page.setViewportSize({ width: 1280, height: 800 });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('GL Driver') && !m.text().startsWith('Failed to load resource')) errors.push(m.text());
  });
  await page.route('https://nominatim.openstreetmap.org/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify([{ name: 'Pucioasa', display_name: 'Pucioasa, Dâmbovița, Romania', lat: '45.0750', lon: '25.4350' }]),
    }),
  );
  await page.route('https://tiles.openfreemap.org/**', (route) => {
    const url = route.request().url();
    if (url.endsWith('/planet')) {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ tiles: ['https://tiles.openfreemap.org/planet/x/{z}/{x}/{y}.pbf'] }) });
    }
    const m = url.match(/\/14\/(\d+)\/(\d+)\.pbf$/);
    const body = m ? tiles.get(`${m[1]}/${m[2]}`) : undefined;
    return route.fulfill({ status: body ? 200 : 404, headers: cors, body: body ? Buffer.from(body) : '' });
  });
  await page.goto(`${baseUrl}${path}`);
  return { page, errors };
}

const state = (page: Page) => page.evaluate(() => (window as unknown as { __trafficFixer: { state(): Record<string, number> } }).__trafficFixer.state());

test('new game, score a test run, pause, save and continue', { timeout: 120_000 }, async () => {
  const { page, errors } = await openGame();
  await page.evaluate(() => indexedDB.deleteDatabase('trafficfixer'));
  await page.reload();

  await page.click('[data-action="new"]');
  await page.fill('.place-search input', 'Pucioasa');
  await page.keyboard.press('Enter');
  await page.click('.place-result >> nth=0');
  await page.click('[data-action="start"]:not([disabled])', { timeout: 15_000 });
  await page.waitForSelector('.menu-layer', { state: 'hidden', timeout: 30_000 });

  const s1 = await state(page);
  assert.ok(s1.ways > 20, `roads loaded (${s1.ways})`);

  // Baseline finishes, then a test run against it.
  await page.click('[data-action="test"]:not([disabled])', { timeout: 60_000 });
  await page.waitForFunction(() => document.querySelector('[data-action="test"]')?.textContent?.includes('Test my changes'), null, { timeout: 60_000 });

  await page.keyboard.press('Escape');
  await page.click('[data-action="quit"]');
  await page.waitForSelector('[data-action="continue"]', { timeout: 10_000 });

  await page.reload();
  await page.click('[data-action="continue"]');
  await page.waitForSelector('.menu-layer', { state: 'hidden', timeout: 30_000 });
  const s2 = await state(page);
  assert.equal(s2.ways, s1.ways, 'saved map restored');

  assert.deepEqual(errors, []);
  await page.close();
});

type Hook = { junctions(): { id: number; x: number; z: number; control: number }[]; toScreen(x: number, z: number): { x: number; y: number }; budgetLeft(): number; state(): Record<string, number> };
const hook = <K extends keyof Hook>(page: Page, name: K, ...args: Parameters<Hook[K]>) =>
  page.evaluate(([n, a]) => ((window as unknown as { __trafficFixer: Record<string, (...x: unknown[]) => unknown> }).__trafficFixer[n as string](...(a as unknown[])) as ReturnType<Hook[K]>), [name, args] as const);

test('traffic lights cost money, and a share link rebuilds the same fix for a friend', { timeout: 120_000 }, async () => {
  const { page, errors } = await openGame();
  await page.evaluate(() => indexedDB.deleteDatabase('trafficfixer'));
  await page.reload();
  await page.click('[data-action="new"]');
  await page.fill('.place-search input', 'Pucioasa');
  await page.keyboard.press('Enter');
  await page.click('.place-result >> nth=0');
  await page.click('[data-action="start"]:not([disabled])', { timeout: 15_000 });
  await page.waitForSelector('.menu-layer', { state: 'hidden', timeout: 30_000 });
  await page.waitForFunction(() => (window as unknown as { __trafficFixer: { junctions(): unknown[] } }).__trafficFixer.junctions().length > 0);

  // Build road starts locked.
  await page.keyboard.press('3');
  assert.equal((await hook(page, 'state')).tool, 'select');

  const junction = (await hook(page, 'junctions')).filter((j) => j.control === 1).sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z))[0];
  const at = await hook(page, 'toScreen', junction.x, junction.z);
  await page.mouse.click(at.x, at.y);
  await page.click('[data-control="2"]');
  await page.waitForFunction(() => (window as unknown as { __trafficFixer: { budgetLeft(): number } }).__trafficFixer.budgetLeft() < 150_000);
  assert.equal(await hook(page, 'budgetLeft'), 130_000);
  const ways = (await hook(page, 'state')).ways;

  // Edit is the resting tool: one Escape drops the selection, the next pauses.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.click('.menu-card [data-action="share"]');
  const link = await page.inputValue('.share-link input');
  assert.match(link, /#fix=[A-Za-z0-9_-]+$/);

  const friend = await openGame(new URL(link).pathname + '?debug' + new URL(link).hash, true);
  await friend.page.waitForSelector('.menu-layer', { state: 'hidden', timeout: 30_000 });
  await friend.page.waitForFunction(() => (window as unknown as { __trafficFixer: { junctions(): unknown[] } }).__trafficFixer.junctions().length > 0);
  assert.equal((await hook(friend.page, 'state')).ways, ways);
  assert.equal(await hook(friend.page, 'budgetLeft'), 130_000);
  const same = (await hook(friend.page, 'junctions')).find((j) => Math.hypot(j.x - junction.x, j.z - junction.z) < 1);
  assert.equal(same?.control, 2);

  assert.deepEqual([...errors, ...friend.errors], []);
  await page.close();
  await friend.page.close();
});

test('the first-game tutorial walks through a fix and is remembered', { timeout: 180_000 }, async () => {
  const { page, errors } = await openGame('/?debug', true, true);
  await page.evaluate(() => {
    indexedDB.deleteDatabase('trafficfixer');
    localStorage.clear();
  });
  await page.reload();
  await page.click('[data-action="new"]');
  await page.fill('.place-search input', 'Pucioasa');
  await page.keyboard.press('Enter');
  await page.click('.place-result >> nth=0');
  await page.click('[data-action="start"]:not([disabled])', { timeout: 15_000 });
  await page.waitForSelector('.coach:not([hidden])', { timeout: 30_000 });
  const title = () => page.textContent('.coach__title');
  assert.equal(await title(), 'How well traffic flows');
  await page.click('[data-coach="next"]');
  await page.click('[data-coach="next"]');
  assert.equal(await title(), 'Click a jammed junction');
  await page.waitForFunction(() => (window as unknown as { __trafficFixer: { junctions(): unknown[] } }).__trafficFixer.junctions().length > 0);
  const junction = (await hook(page, 'junctions')).sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z))[0];
  const at = await hook(page, 'toScreen', junction.x, junction.z);
  await page.mouse.click(at.x, at.y);
  assert.equal(await title(), 'Choose who goes first');
  await page.click('[data-control="4"]');
  assert.equal(await title(), 'Test your change');
  await page.click('[data-action="test"]:not([disabled])', { timeout: 90_000 });
  await page.waitForSelector('.result-card:not([hidden])', { timeout: 120_000 });
  assert.equal(await title(), 'Earn stars');
  await page.click('[data-coach="next"]');
  assert.ok(await page.isHidden('.coach'));
  assert.equal(await page.evaluate(() => localStorage.getItem('trafficfixer.tutorialDone')), '1');
  assert.deepEqual(errors, []);
  await page.close();
});
