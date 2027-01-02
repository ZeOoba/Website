/**
 * tour-form.test.mjs — the contact form on /3d-tours/ (each tour and the all-tours page).
 *
 * The page posts the listing-inquiry form declared in available-space.html, so a field that is not declared
 * there would be dropped by Netlify without an error. script.js is not loaded on this page (consent.js says
 * why), so the lead-source fields are checked here too. No request leaves the test: posts are intercepted.
 *
 * Run: npm run test:site   (needs `npm run build` and a chromium binary)
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { chromium } from 'playwright';
import { startServer } from '../../scripts/serve-dist.mjs';

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..');
let server;
let browser;
before(async () => {
  server = await startServer({ port: 0 });
  browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
}, { timeout: 120_000 });
after(async () => {
  if (browser) await browser.close();
  if (server) await server.close();
});

async function open(hash, { status = 200, viewport = { width: 1280, height: 900 }, search = '' } = {}) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const posts = [];
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route((u) => new URL(u).pathname === '/', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts.push(new URLSearchParams(route.request().postData() || ''));
    return route.fulfill({ status, body: 'x' });
  });
  await page.goto(`${server.url || `http://127.0.0.1:${server.port}`}/3d-tours/${search}${hash}`);
  await page.waitForSelector('#contact form.lead');
  return { page, context, posts, errors };
}

function declaredFields() {
  const html = readFileSync(path.join(ROOT, 'available-space.html'), 'utf8');
  const form = /<form\b[^>]*name="listing-inquiry"[^>]*>([\s\S]*?)<\/form>/.exec(html)[1];
  return [...form.matchAll(/\bname="([^"]+)"/g)].map((m) => m[1]);
}

test('a tour posts listing-inquiry with its suite, only declared fields and the lead source, then confirms', async () => {
  const { page, context, posts, errors } = await open('#/zettler-2000', { search: '?utm_source=flyer&secret=1' });
  await page.fill('#qn', 'Pat Tenant');
  await page.fill('#qe', 'pat@example.com');
  await page.fill('#qw', 'Tuesday morning');
  await page.fill('#qm', 'Need a dock.');
  await page.click('#contact button[type=submit]');
  await page.waitForSelector('#contact .sent:not([hidden])');
  assert.equal(posts.length, 1);
  const body = posts[0];
  assert.equal(body.get('form-name'), 'listing-inquiry');
  assert.match(body.get('listing'), /2000 Zettler Road, Columbus/);
  assert.match(body.get('message'), /3D tour page[\s\S]*Tuesday morning[\s\S]*Need a dock\./);
  assert.equal(body.get('bot-field'), '');
  assert.equal(body.get('lead-landing'), '/3d-tours/?utm_source=flyer');
  assert.equal(body.get('lead-referrer'), '(none)');
  const declared = declaredFields();
  for (const key of body.keys()) assert.ok(key === 'form-name' || declared.includes(key), `"${key}" is not declared, Netlify would drop it`);
  assert.match(await page.locator('#contact .sent').innerText(), /one business day/);
  assert.deepEqual(errors, []);
  await context.close();
});

test('a missing name or a bad email is not sent and focus goes to the field', async () => {
  const { page, context, posts } = await open('#/zettler-2000');
  await page.fill('#qn', '   ');
  await page.click('#contact button[type=submit]');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'qn');
  await page.fill('#qn', 'Pat');
  await page.fill('#qe', 'not-an-email');
  await page.click('#contact button[type=submit]');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'qe');
  assert.ok(await page.locator('#contact .ferr').isVisible());
  assert.equal(posts.length, 0);
  await context.close();
});

test('a failed send keeps what was typed and gives the phone and email', async () => {
  const { page, context } = await open('#/zettler-2000', { status: 500 });
  await page.fill('#qn', 'Pat');
  await page.fill('#qe', 'pat@example.com');
  await page.click('#contact button[type=submit]');
  await page.waitForSelector('#contact .ferr:not([hidden])');
  assert.match(await page.locator('#contact .ferr').innerText(), /301-512-6125/);
  assert.equal(await page.inputValue('#qn'), 'Pat');
  assert.ok(await page.locator('#contact button[type=submit]').isEnabled());
  await context.close();
});

test('the all-tours page lets the visitor pick a space, and the form fits a phone', async () => {
  const { page, context, posts } = await open('', { viewport: { width: 390, height: 844 } });
  assert.equal(await page.locator('#qu option').count(), 13);
  await page.selectOption('#qu', 'northwood-b15');
  await page.fill('#qn', 'Pat');
  await page.fill('#qe', 'pat@example.com');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the page scrolls sideways');
  await page.click('#contact button[type=submit]');
  await page.waitForSelector('#contact .sent:not([hidden])');
  assert.match(posts[0].get('listing'), /Unit B15, Northwood Business Center/);
  await context.close();
});
