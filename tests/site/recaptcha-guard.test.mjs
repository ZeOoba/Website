/**
 * recaptcha-guard.test.mjs: proves, in a real browser, that the three reCAPTCHA-gated forms
 * (/contact, /sell-your-building, /tenant-application) send nothing until the check is solved,
 * and that the visitor is told why.
 *
 * WHY: Netlify rejects a post without a solved token, but the Contact and Sell Your Building
 * handlers only look at the HTTP status, so a rejected lead could still read "Thank you".
 *
 * Netlify rewrites these forms when it deploys: it removes data-netlify (so script.js's own
 * validator never attaches) and swaps the placeholder for Google's widget. The tests serve the
 * pages rewritten the same way, with a stand-in for the widget. Every POST is answered locally.
 *
 * Run: npm run test:site   (needs `npm run build`; PW_CHANNEL=msedge uses an installed Edge)
 */

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startServer } from '../../scripts/serve-dist.mjs';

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

const PLACEHOLDER = /<div data-netlify-recaptcha="true"><\/div>/;
const asNetlifyServes = (html) => html
  .replace(/(<form\b[^>]*?) data-netlify="true"/g, '$1')
  .replace(PLACEHOLDER, '<div><div class="g-recaptcha"></div></div>');

async function open(pathname, { postStatus = 200 } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('dialog', (d) => d.accept());
  const posts = [];
  await page.route('**/*', async (route) => {
    const req = route.request();
    if (!req.url().startsWith(server.url)) return route.abort();
    if (req.method() === 'POST') {
      posts.push(req.postData() || '');
      return route.fulfill({ status: postStatus, contentType: 'text/html', body: '<title>received</title>' });
    }
    if (req.resourceType() !== 'document') return route.continue();
    const res = await route.fetch();
    return route.fulfill({ response: res, body: asNetlifyServes(await res.text()) });
  });
  await page.goto(server.url + pathname, { waitUntil: 'load' });
  return { context, page, posts };
}

// Google's widget adds this textarea when it loads and fills it when the visitor passes.
const loadWidget = (page) => page.evaluate(() => {
  const t = document.createElement('textarea');
  t.name = 'g-recaptcha-response';
  t.style.display = 'none';
  document.querySelector('.g-recaptcha').appendChild(t);
  window.grecaptcha = { reset() { t.value = ''; } };
});
const solve = (page, token) => page.evaluate((v) => { document.querySelector('[name="g-recaptcha-response"]').value = v; }, token);

const pdf = (name) => ({ name, mimeType: 'application/pdf', buffer: Buffer.alloc(1024, 0x25) });

async function fill(page, form) {
  await page.evaluate((sel) => {
    const f = document.querySelector(sel);
    for (const el of f.querySelectorAll('[required]')) {
      if (el.type === 'file') continue;
      if (el.type === 'checkbox' || el.type === 'radio') el.checked = true;
      else if (el.tagName === 'SELECT') el.value = [...el.options].find((o) => o.value).value;
      else if (el.type === 'date') el.value = '2026-09-28';
      else if (el.type === 'email') el.value = 'qa@example.com';
      else if (el.type === 'tel') el.value = '(555) 555-5555';
      else el.value = 'Automated Test';
    }
  }, form);
}

async function fillLease(page) {
  await fill(page, '#applicationForm');
  for (const id of ['credit-report', 'drivers-license', 'articles']) await page.setInputFiles(`#upload-${id}`, pdf(`${id}.pdf`));
  for (let i = 0; i < 3; i++) await page.click('#btnNext');
  await page.waitForSelector('#btnSubmit', { state: 'visible' });
}

const FORMS = [
  { name: 'Contact', path: '/contact', submit: '#contactForm [type="submit"]', success: '#contactSuccess', fill: (p) => fill(p, '#contactForm') },
  { name: 'Sell Your Building', path: '/sell-your-building', submit: '#ownerSubmitBtn', success: '#ownerSuccess', fill: (p) => fill(p, '#ownerForm') },
  { name: 'lease application', path: '/tenant-application', submit: '#btnSubmit', fill: fillLease },
];

const MSG = '#recaptcha-message';

async function submit(page, selector) {
  await page.click(selector);
  await page.waitForTimeout(300);
}

for (const f of FORMS) {
  test(`${f.name}: nothing is sent until the reCAPTCHA is solved, and the visitor is told why`, { timeout: 120_000 }, async () => {
    const { context, page, posts } = await open(f.path);
    try {
      await f.fill(page);

      await submit(page, f.submit);
      assert.equal(posts.length, 0, 'sent although the widget never loaded');
      assert.match(await page.innerText(MSG), /has not loaded/i);
      assert.match(await page.innerText(MSG), /info@oxfordra\.net/, 'a visitor whose browser blocks the widget needs another way to reach us');

      await loadWidget(page);
      await submit(page, f.submit);
      assert.equal(posts.length, 0, 'sent with an unsolved reCAPTCHA');
      assert.match(await page.innerText(MSG), /not a robot/i);
      assert.equal(await page.locator(MSG).count(), 1, 'a second attempt must replace the message, not stack another');

      const a11y = await page.$eval(MSG, (el) => ({
        role: el.getAttribute('role'),
        focused: document.activeElement === el,
        beforeWidget: Boolean(el.compareDocumentPosition(document.querySelector('.g-recaptcha')) & Node.DOCUMENT_POSITION_FOLLOWING),
      }));
      assert.deepEqual(a11y, { role: 'alert', focused: true, beforeWidget: true }, 'announced, focused, and one Tab before the checkbox');
      assert.equal(await page.isEnabled(f.submit), true, 'the button must stay usable');

      await solve(page, 'token-1');
      await page.waitForSelector(MSG, { state: 'detached', timeout: 5_000 });
      await submit(page, f.submit);
      assert.equal(posts.length, 1, 'a solved form must send exactly once');
      assert.match(posts[0], /g-recaptcha-response[\s\S]*token-1/);
      if (f.success) assert.equal(await page.isVisible(f.success), true);
    } finally {
      await context.close();
    }
  });
}

for (const f of FORMS.filter((x) => x.success)) {
  test(`${f.name}: after a failed send the used token is not sent again`, { timeout: 120_000 }, async () => {
    const { context, page, posts } = await open(f.path, { postStatus: 500 });
    try {
      await f.fill(page);
      await loadWidget(page);
      await solve(page, 'token-1');
      await submit(page, f.submit);
      assert.equal(posts.length, 1);
      await submit(page, f.submit);
      assert.equal(posts.length, 1, 'Google accepts a token once; resending it would be rejected');
      assert.match(await page.innerText(MSG), /not a robot/i);
      await solve(page, 'token-2');
      await submit(page, f.submit);
      assert.equal(posts.length, 2);
      assert.match(posts[1], /token-2/);
    } finally {
      await context.close();
    }
  });
}

test('lease application: a blocked send keeps the saved draft, and the draft never holds a reCAPTCHA token', { timeout: 120_000 }, async () => {
  const { context, page, posts } = await open('/tenant-application');
  try {
    await fillLease(page);
    await submit(page, '#btnSubmit');
    assert.equal(posts.length, 0);
    const draft = () => page.evaluate(() => JSON.parse(localStorage.getItem('ora_lease_app_draft_v1')));
    assert.ok(await draft(), 'the blocked send wiped the saved draft');

    await loadWidget(page);
    await solve(page, 'token-1');
    await page.click('#btnSaveDraft');
    assert.equal('g-recaptcha-response' in (await draft()), false, 'a restored token would look solved but be expired');
  } finally {
    await context.close();
  }
});
