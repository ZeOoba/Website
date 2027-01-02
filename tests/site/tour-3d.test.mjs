/**
 * tour-3d.test.mjs — every suite on /3d-tours/ opens in 3D, and its Outside view draws the building.
 *
 * The page catches a failed 3D start and shows a message instead, so a missing drawing file raises no page
 * error. This test opens each suite in a real browser and reads the console and the view itself.
 *
 * Run: npm run test:site   (needs `npm run build` and a chromium binary)
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { startServer } from '../../scripts/serve-dist.mjs';

let server;
let browser;
before(async () => {
  server = await startServer({ port: 0 });
  // Windows can draw 3D with the graphics card here, which halves the time. Elsewhere it is drawn in software.
  const args = process.platform === 'win32' ? ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist'] : [];
  browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL, args } : { args });
}, { timeout: 120_000 });
after(async () => {
  if (browser) await browser.close();
  if (server) await server.close();
});

const base = () => `${server.url || `http://127.0.0.1:${server.port}`}/3d-tours/`;

async function check(slug) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 0.35 });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(String(e)));
  page.on('console', (m) => {
    if (/(Reference|Type|Syntax|Range)Error/.test(m.text())) problems.push(m.text());
  });
  try {
    await page.goto(`${base()}#/${slug}`);
    await page.locator('.poster').getByRole('button', { name: 'Walk it yourself' }).click();
    const outside = page.locator('.stage').getByRole('button', { name: 'Outside', exact: true });
    await outside.waitFor({ state: 'visible', timeout: 60_000 }).catch(() => problems.push('the 3D view did not open'));
    if (!problems.length) {
      await outside.click();
      await page.locator('.stage').getByRole('button', { name: 'From above', exact: true }).waitFor({ state: 'visible', timeout: 20_000 });
      assert.equal(await outside.getAttribute('aria-pressed'), 'true', `${slug}: Outside is not the view shown`);
    }
    assert.deepEqual(problems, [], slug);
  } finally {
    await context.close();
  }
}

test('every suite opens in 3D and shows its building from outside', { timeout: 300_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(base());
  const slugs = await page.evaluate('UNITS.map((u) => u.slug)');
  await page.close();
  assert.ok(slugs.length >= 1);
  for (let i = 0; i < slugs.length; i += 2) await Promise.all(slugs.slice(i, i + 2).map(check));
});

// A suite with an outside broker names that broker. The credit has to be on the suite's
// tour page, its Available Space card, and nowhere else, and the form must say who sees the request.
test('a suite with a listing broker names the agent on its tour, its card and its form', { timeout: 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  try {
    await page.goto(base());
    const units = await page.evaluate('UNITS.map((u) => ({ slug: u.slug, agent: u.agent }))');
    assert.deepEqual(units.filter((u) => u.agent).map((u) => u.slug), ['zettler-2000', 'rarig-g-h', 'rarig-f-i-j', 'rarig-f-i', 'rarig-j', 'banwick-2808', 'banwick-2800', 'northwood-b15', 'northwood-c14-c15', 'information-lane-202']);
    const { firm, name, tel, mail } = units.find((u) => u.agent).agent;
    assert.equal(await page.getByText(`Exclusive agent: ${firm}`).count(), 1, 'tour list card');
    await page.locator('#contact select').selectOption('zettler-2000');
    assert.match(await page.locator('#contact form').innerText(), new RegExp(`share it with ${firm}`));
    // Oxford takes the Suite 105 requests itself and may refer them, so the form cannot promise they go no further.
    await page.locator('#contact select').selectOption('route-350-105');
    const form105 = await page.locator('#contact form').innerText();
    assert.match(form105, /may share it with a leasing agent for this building/);
    assert.doesNotMatch(form105, /only to reply/);
    await page.goto(`${base()}#/route-350-105`);
    await page.locator('#contact').getByText('may share it with a leasing agent').waitFor();
    const text105 = await page.locator('main').evaluate((m) => m.textContent);
    assert.doesNotMatch(text105, /lease directly from us|named on the tour page/);

    await page.goto(`${base()}#/zettler-2000`);
    const contact = page.locator('#contact');
    await contact.getByText(`${firm} is the exclusive agent for this building`).waitFor();
    assert.ok((await contact.innerText()).includes(name));
    assert.equal(await contact.locator(`a[href="tel:+1${tel.replace(/-/g, '')}"]`).count(), 1);
    assert.equal(await contact.locator(`a[href^="mailto:${mail}"]`).count(), 1);
    assert.match(await contact.locator('form').innerText(), new RegExp(`share it with ${firm}`));

    await page.goto(`${base()}#/rarig-g-h`);
    await page.getByRole('heading', { level: 1, name: 'Units G and H' }).waitFor();
    assert.doesNotMatch(await page.locator('main').innerText(), new RegExp(firm));

    await page.goto(base().replace('3d-tours/', 'available-space'));
    const cards = page.locator('.as-card', { hasText: `Exclusive agent: ${firm}` });
    assert.equal(await cards.count(), 1);
    assert.match(await cards.innerText(), /2000-2002 Zettler Rd/);

    // The Maryland broker is a leasing agent, not an exclusive one, and is on those three suites only.
    const svn = units.find((u) => u.slug === 'northwood-b15').agent;
    assert.equal(await page.getByText(`Leasing agent: ${svn.firm}`).count(), 3);
    assert.equal(await page.locator('.as-card', { hasText: `Leasing agent: ${svn.firm}` }).count(), 2);
    for (const slug of ['northwood-b15', 'northwood-c14-c15', 'information-lane-202']) {
      await page.goto(`${base()}#/${slug}`);
      await page.locator('#contact').getByText(`${svn.firm} is the leasing agent for this building`).waitFor();
      assert.equal(await page.locator(`#contact a[href^="mailto:${svn.mail}"]`).count(), 1);
      assert.match(await page.locator('#contact form').innerText(), new RegExp(`share it with ${svn.firm}, the leasing agent`));
      assert.doesNotMatch(await page.locator('main').innerText(), /exclusive agent|Cushman/i);
    }
    // Rarig and Banwick: the agent is the only contact, so no call, text or email link there may go to Oxford first.
    for (const slug of ['rarig-g-h', 'rarig-f-i-j', 'rarig-f-i', 'rarig-j', 'banwick-2800', 'banwick-2808']) {
      const { agent } = units.find((u) => u.slug === slug);
      await page.goto(`${base()}#/${slug}`);
      const c = page.locator('#contact');
      await c.getByText(`${agent.firm} is the leasing agent for this building`).waitFor();
      const hrefs = await c.locator('a:not([hidden])').evaluateAll((as) => as.map((x) => x.getAttribute('href')).filter((h) => /^(tel|sms|mailto):/.test(h)));
      const own = `tel:+1${agent.tel.replace(/-/g, '')}`;
      assert.ok(hrefs.length >= 3);
      for (const h of hrefs) assert.ok(h === own || h.startsWith(`mailto:${agent.mail}?cc=`), `${slug}: ${h}`);
      for (const h of await page.locator('.top a[href^="tel:"], .dock a[href^="tel:"]').evaluateAll((as) => as.map((x) => x.getAttribute('href')))) assert.equal(h, own);
      assert.match(await c.locator('form').innerText(), new RegExp(`share it with ${agent.firm}, the leasing agent`));
    }
    // Leaving for a suite without a sole contact puts Oxford's number back.
    await page.goto(`${base()}#/red-branch-h`);
    await page.getByRole('heading', { level: 1, name: 'Suite H' }).waitFor();
    assert.equal(await page.locator('.dock a[href^="tel:"]').getAttribute('href'), 'tel:+13015126125');
  } finally {
    await context.close();
  }
});

test('the 3D tours and the listings page offer the same suites', () => {
  // A leased suite has to leave both. Its old links then open the "has been leased" message, not a dead page.
  const root = new URL('../../', import.meta.url);
  const js = readFileSync(new URL('3d-tours/tour.js', root), 'utf8');
  const units = [...js.slice(0, js.indexOf(',LEASED=')).matchAll(/"slug": "([a-z0-9-]+)"/g)].map((m) => m[1]).sort();
  const listed = JSON.parse(readFileSync(new URL('data/listings.json', root), 'utf8'))
    .flatMap((p) => p.units.map((u) => u.tour)).filter(Boolean).sort();
  assert.ok(units.length > 0);
  assert.deepEqual(units, listed);
});

test('the 3D tours and the listings page give the same size, rent, rent type and availability', () => {
  // `part` in the tour must match `partOf` in the listing, or one page would count the space twice.
  // The tours page holds its own copy of these. A change to data/listings.json has to be made here too.
  const root = new URL('../../', import.meta.url);
  const js = readFileSync(new URL('3d-tours/tour.js', root), 'utf8');
  const html = readFileSync(new URL('3d-tours/index.html', root), 'utf8');
  const units = new Map(js.slice(0, js.indexOf(',LEASED=')).split(/(?="slug": ")/).slice(1)
    .map((part) => [/^"slug": "([^"]+)"/.exec(part)[1], part]));
  const listed = JSON.parse(readFileSync(new URL('data/listings.json', root), 'utf8')).flatMap((p) => p.units).filter((u) => u.tour);
  assert.ok(listed.length > 0);
  const money = (n) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  for (const u of listed) {
    const field = (k) => JSON.parse((new RegExp(`"${k}": ("(?:[^"\\\\]|\\\\.)*"|[\\d.]+)`).exec(units.get(u.tour)) || [])[1] ?? 'null');
    const text = (new RegExp(`<a href="#/${u.tour}">[^<]*</a>([^<]*)`).exec(html) || [])[1] || '';
    const monthly = money((u.sf * Number(u.rate.slice(1))) / 12);
    const rents = [`${u.rate}/SF per year, ${u.rateType}`, `${monthly} a month`];
    const whole = u.partOf ? listed.find((x) => x.suite === u.partOf && x.agent === u.agent).tour : null;
    assert.equal(field('part'), whole, `${u.tour}: the larger space it belongs to in tour.js`);
    assert.equal(field('sf'), u.sf, `${u.tour}: size in tour.js`);
    assert.equal(field('avail'), u.avail, `${u.tour}: availability in tour.js`);
    // "ak" colors the badge and drives the "available now" filter.
    const key = u.avail === 'Available now' ? 'now' : /^Available /.test(u.avail) ? 'soon' : 'tbd';
    assert.equal(field('ak'), key, `${u.tour}: availability key in tour.js`);
    assert.ok(rents.includes(field('price')), `${u.tour}: rent in tour.js is "${field('price')}", listings.json gives ${rents.join(' or ')}`);
    // A monthly rent states its type beside it. Two suites leave that blank; none may contradict the listing.
    const type = { MG: 'Modified gross', '+UTIL': 'Plus utilities. No triple-net fees' }[u.rateType];
    if (field('price') === rents[1]) assert.ok(['', type].includes(field('priceSub')), `${u.tour}: tour.js says "${field('priceSub')}", listings.json says ${u.rateType}`);
    const sub = /^About (\$[\d,]+) a month/.exec(field('priceSub') || '');
    if (sub) assert.equal(sub[1], monthly, `${u.tour}: monthly rent in tour.js`);
    const total = /With NNN estimated at \$([\d.]+)\/SF, about (\$[\d,]+) a month in total/.exec(field('priceSub') || '');
    if (total) assert.equal(total[2], money((u.sf * (Number(u.rate.slice(1)) + Number(total[1]))) / 12), `${u.tour}: monthly total in tour.js`);
    const size = (n) => n.toLocaleString('en-US');
    assert.equal(u.sfLabel, `${size(u.sf)}${u.sfMax ? `\u2013${size(u.sfMax)}` : ''} SF`, `${u.tour}: size label in listings.json`);
    assert.ok(text.replace(/ Part of [^.]+\./, '').startsWith(`: ${u.sfLabel}, ${field('price')}. ${u.avail}.`), `${u.tour}: index.html says "${text}"`);
  }
});
