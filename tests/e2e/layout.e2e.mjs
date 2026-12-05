import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// Constants
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const EXTENSION_DIR = resolve(process.env.EXTENSION_DIR || ROOT);
const OUTPUT_DIR = join(ROOT, 'tests', 'e2e', 'output');
const VIEWPORT = { width: 1280, height: 800 };
const MEASURE_SECONDS = Number(process.env.MEASURE_SECONDS || 10);
const MEASURE_ROUNDS = Number(process.env.MEASURE_ROUNDS || 4);
// Switching sends resize events and Twitch resizes the player; that work is not the steady cost of a mode.
const MEASURE_WARMUP_MS = 3000;
const METRICS = {
  scriptMs: { name: 'ScriptDuration', scale: 1000 },
  layoutMs: { name: 'LayoutDuration', scale: 1000 },
  styleMs: { name: 'RecalcStyleDuration', scale: 1000 },
  layouts: { name: 'LayoutCount', scale: 1 },
  styleRecalcs: { name: 'RecalcStyleCount', scale: 1 },
};
const CHANNEL_CANDIDATES = 5;
const TOLERANCE = 2;

// Browser
let context;
let page;
let worker;

async function openBrowser() {
  context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'chat-below-')), {
    // Branded Chrome ignores --load-extension, and only the new headless mode of Chromium runs extensions.
    channel: 'chromium',
    headless: true,
    viewport: VIEWPORT,
    args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`],
  });
  // Twitch registers a service worker of its own, so the extension's is picked by its address.
  const isExtension = (candidate) => candidate.url().startsWith('chrome-extension://');
  worker =
    context.serviceWorkers().find(isExtension) ??
    (await context.waitForEvent('serviceworker', { predicate: isExtension }));
  page = context.pages()[0] ?? (await context.newPage());
}

function setSettings(settings) {
  return worker.evaluate((values) => chrome.storage.sync.set(values), settings);
}

function getSettings() {
  return worker.evaluate(() => chrome.storage.sync.get(null));
}

// Twitch
async function rejectCookies() {
  const reject = page.getByRole('button', { name: 'Reject', exact: true });
  try {
    await reject.click({ timeout: 10_000 });
  } catch {
    // Outside the EU Twitch shows no consent banner.
  }
}

async function liveChannels() {
  await page.goto('https://www.twitch.tv/directory/all', { waitUntil: 'domcontentloaded' });
  const links = page.locator('a[data-a-target="preview-card-image-link"]');
  await links.first().waitFor({ timeout: 30_000 });
  await rejectCookies();
  const hrefs = await links.evaluateAll((elements) => elements.map((a) => a.getAttribute('href')));
  return [...new Set(hrefs.filter((href) => /^\/[^/]+$/.test(href ?? '')))].slice(0, CHANNEL_CANDIDATES);
}

async function openStream() {
  const channels = process.env.CHANNEL ? [`/${process.env.CHANNEL}`] : await liveChannels();
  for (const channel of channels) {
    await page.goto(`https://www.twitch.tv${channel}`, { waitUntil: 'domcontentloaded' });
    try {
      await page.locator('.channel-root--watch').waitFor({ timeout: 20_000 });
      await page.locator('.persistent-player').waitFor({ timeout: 20_000 });
      await page.locator('.channel-root__right-column .stream-chat').waitFor({ timeout: 20_000 });
      await page.locator('#cbt-toggle').waitFor({ state: 'attached', timeout: 10_000 });
      return channel;
    } catch {
      // Channels with a content gate or without chat do not show the layout this test needs.
    }
  }
  throw new Error(`None of these channels shows a stream page with chat: ${channels.join(', ')}`);
}

async function rect(selector) {
  return page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
      return { top, bottom, left, right, width, height };
    });
}

function bodyHasClass(name) {
  return page.evaluate((className) => document.body.classList.contains(className), name);
}

async function waitForLayout() {
  await page.waitForTimeout(800);
}

async function screenshot(name) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  await page.screenshot({ path: join(OUTPUT_DIR, `${name}.png`) });
}

// Measurement
async function measure(chatBelow, seconds) {
  await setSettings({ chatBelow });
  await page.waitForTimeout(MEASURE_WARMUP_MS);
  const session = await context.newCDPSession(page);
  await session.send('Performance.enable');
  await session.send('Profiler.enable');
  const read = async () =>
    Object.fromEntries((await session.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
  const start = await read();
  await session.send('Profiler.start');
  await page.waitForTimeout(seconds * 1000);
  const { profile } = await session.send('Profiler.stop');
  const end = await read();
  await session.detach();
  return {
    ...Object.fromEntries(
      Object.entries(METRICS).map(([key, { name, scale }]) => [key, ((end[name] - start[name]) / seconds) * scale]),
    ),
    extensionMs: extensionTime(profile) / seconds,
  };
}

// Twitch's own script time varies with the stream, so the profiler isolates the time spent in the extension's code.
function extensionTime(profile) {
  const extensionNodes = new Set(
    profile.nodes.filter((node) => node.callFrame.url.startsWith('chrome-extension://')).map((node) => node.id),
  );
  let microseconds = 0;
  profile.samples.forEach((nodeId, index) => {
    if (extensionNodes.has(nodeId)) microseconds += profile.timeDeltas[index + 1] ?? 0;
  });
  return microseconds / 1000;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function medians(samples) {
  return Object.fromEntries(Object.keys(samples[0]).map((key) => [key, median(samples.map((sample) => sample[key]))]));
}

function formatMeasurement(label, values) {
  const numbers = Object.entries(values).map(([name, value]) => `${name} ${value.toFixed(1)}`);
  return `${label} (per second): ${numbers.join(', ')}`;
}

// Setup
before(async () => {
  await openBrowser();
  await setSettings({ chatBelow: false, headerMode: 'normal', hideSidebar: false });
  await worker.evaluate(() => chrome.storage.sync.remove('videoHeightRatio'));
  const channel = await openStream();
  console.log(`Extension: ${EXTENSION_DIR}, channel: ${channel}`);
});

after(async () => {
  await context?.close();
});

// Tests
test('shows the toggle button on the stream page', async () => {
  const placement = await page.locator('#cbt-toggle').getAttribute('class');
  assert.match(placement, /cbt-in-player|cbt-floating/);
  assert.equal(await page.locator('#cbt-toggle').evaluate((button) => button.hidden), false);
  assert.equal(await bodyHasClass('cbt-active'), false);
});

test('the button moves the chat below the video', async () => {
  await page.locator('#cbt-toggle').dispatchEvent('click');
  await waitForLayout();
  await screenshot('01-chat-below');

  assert.equal(await bodyHasClass('cbt-active'), true);
  assert.equal((await getSettings()).chatBelow, true);
  const player = await rect('.persistent-player');
  const chat = await rect('.channel-root__right-column');
  const divider = await rect('#cbt-divider');
  assert.ok(divider.top >= player.bottom - TOLERANCE, `divider ${divider.top} above player bottom ${player.bottom}`);
  assert.ok(Math.abs(chat.top - divider.bottom) <= TOLERANCE, `chat ${chat.top} not below divider ${divider.bottom}`);
  assert.ok(Math.abs(chat.bottom - VIEWPORT.height) <= TOLERANCE, `chat ends at ${chat.bottom}`);
  assert.ok(Math.abs(chat.width - VIEWPORT.width) <= TOLERANCE, `chat is ${chat.width} px wide`);
});

test('dragging the divider changes the split and double-click resets it', async () => {
  const before = await rect('#cbt-divider');
  const x = VIEWPORT.width / 2 + 100;
  const target = 300;
  await page.mouse.move(x, before.top + before.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, target, { steps: 10 });
  await page.mouse.up();
  await waitForLayout();
  await screenshot('02-divider-dragged');

  const dragged = await rect('#cbt-divider');
  assert.ok(dragged.top < before.top, `divider stayed at ${dragged.top}`);
  assert.equal(typeof (await getSettings()).videoHeightRatio, 'number');

  await page.mouse.dblclick(x, dragged.top + dragged.height / 2);
  await waitForLayout();
  assert.equal((await getSettings()).videoHeightRatio, undefined);
  const reset = await rect('#cbt-divider');
  assert.ok(Math.abs(reset.top - before.top) <= TOLERANCE, `divider at ${reset.top} instead of ${before.top}`);
});

test('the display options hide or overlay the header bar and hide the sidebar', async () => {
  await setSettings({ headerMode: 'hidden', hideSidebar: true });
  await waitForLayout();
  await screenshot('03-header-and-sidebar-hidden');
  assert.equal(
    await page
      .locator('.top-nav')
      .first()
      .evaluate((nav) => getComputedStyle(nav).display),
    'none',
  );
  const sidebar = page.locator('[data-cbt-sidebar]');
  if (await sidebar.count()) {
    assert.equal(await sidebar.first().evaluate((element) => getComputedStyle(element).display), 'none');
  }

  await setSettings({ headerMode: 'transparent', hideSidebar: false });
  await waitForLayout();
  assert.equal(
    await page
      .locator('.top-nav')
      .first()
      .evaluate((nav) => getComputedStyle(nav).position),
    'absolute',
  );

  await setSettings({ headerMode: 'normal' });
  await waitForLayout();
  assert.equal(await bodyHasClass('cbt-header-transparent'), false);
  assert.equal(await bodyHasClass('cbt-header-hidden'), false);
});

test('measures the cost of the layout with and without the chat below the video', async () => {
  const samples = { below: [], right: [] };
  for (let round = 1; round <= MEASURE_ROUNDS; round += 1) {
    // Alternating the order keeps a change in chat activity from favouring one mode.
    const order = round % 2 ? [true, false] : [false, true];
    for (const chatBelow of order) {
      const values = await measure(chatBelow, MEASURE_SECONDS);
      const mode = chatBelow ? 'below' : 'right';
      samples[mode].push(values);
      console.log(formatMeasurement(`Round ${round}, chat ${mode}`, values));
    }
  }
  console.log(formatMeasurement(`Median of ${MEASURE_ROUNDS} rounds, chat below`, medians(samples.below)));
  console.log(formatMeasurement(`Median of ${MEASURE_ROUNDS} rounds, chat right`, medians(samples.right)));
});

test('turning it off restores the chat next to the video', async () => {
  await setSettings({ chatBelow: false });
  await waitForLayout();
  await screenshot('04-chat-right');
  assert.equal(await bodyHasClass('cbt-active'), false);
  const player = await rect('.persistent-player');
  const chat = await rect('.channel-root__right-column');
  assert.ok(chat.left >= player.right - TOLERANCE, `chat starts at ${chat.left}, player ends at ${player.right}`);
});

test('the floating button does not keep the page busy on pages without a player', async () => {
  await page.goto('https://www.twitch.tv/directory/all', { waitUntil: 'domcontentloaded' });
  await page.locator('#cbt-toggle.cbt-floating').waitFor({ state: 'attached', timeout: 30_000 });
  await page.waitForTimeout(MEASURE_WARMUP_MS);
  const buttonMutations = await page.evaluate(async (milliseconds) => {
    let count = 0;
    const observer = new MutationObserver((mutations) => {
      count += mutations.length;
    });
    observer.observe(document.querySelector('#cbt-toggle'), { childList: true, subtree: true });
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
    observer.disconnect();
    return count;
  }, 2000);
  console.log(`Mutations of the floating button in 2 seconds: ${buttonMutations}`);
  assert.equal(buttonMutations, 0);
});
