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
import { stylesApplied, transitionsDone } from './support/settled.mjs';

let server;
let browser;

before(async () => {
  server = await startServer({ port: 0 });
  // The lease form glides back to its top after every step. Playwright chases the moving Continue button while it
  // slides under the cookie banner and off the screen: 2 to 4 s a click, and over 30 s on a busy machine. The page
  // asks for the glide in script, so reducedMotion: 'reduce' does not stop it; this switch makes every scroll a jump.
  browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined, args: ['--disable-smooth-scrolling'] });
}, { timeout: 120_000 });

after(async () => {
  if (browser) await browser.close();
  if (server) await server.close();
});

const PLACEHOLDER = /<div data-netlify-recaptcha="true"><\/div>/;
const asNetlifyServes = (html) => html
  .replace(/(<form\b[^>]*?) data-netlify="true"/g, '$1')
  .replace(PLACEHOLDER, '<div><div class="g-recaptcha"></div></div>');

async function open(pathname, { postStatus = 200, holdPostUntil, withoutScriptJs = false, draft } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (draft) await context.addInitScript((d) => localStorage.setItem('ora_lease_app_draft_v1', d), JSON.stringify(draft));
  const page = await context.newPage();
  page.on('dialog', (d) => d.accept());
  const posts = [];
  await page.route('**/*', async (route) => {
    const req = route.request();
    if (!req.url().startsWith(server.url)) return route.abort();
    if (withoutScriptJs && new URL(req.url()).pathname === '/script.js') return route.abort();
    if (req.method() === 'POST') {
      posts.push(req.postData() || '');
      await holdPostUntil;
      return route.fulfill({ status: postStatus, contentType: 'text/html', body: '<title>received</title>' });
    }
    if (req.resourceType() !== 'document') return route.continue();
    const res = await route.fetch();
    return route.fulfill({ response: res, body: asNetlifyServes(await res.text()) });
  });
  await page.goto(server.url + pathname, { waitUntil: 'load' });
  await stylesApplied(page); // the phone-width tests measure layout
  return { context, page, posts };
}

// An ordinary click (never forced), made once the button is in the middle of the window and has stopped moving.
// Playwright does not scroll a button that is on screen but behind the cookie banner; a visitor would. Scrolling
// comes first because it starts the fade-and-slide of a form that had not been on screen yet, two frames later.
async function press(page, selector) {
  await page.locator(selector).evaluate((el) => new Promise((resolve) => {
    el.scrollIntoView({ block: 'center' });
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
  await transitionsDone(page);
  await page.click(selector);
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
  for (let i = 0; i < 3; i++) await press(page, '#btnNext');
  await page.waitForSelector('#btnSubmit', { state: 'visible' });
}

const FORMS = [
  { name: 'Contact', path: '/contact', submit: '#contactForm [type="submit"]', success: '#contactSuccess', error: '#contactError', fill: (p) => fill(p, '#contactForm') },
  { name: 'Sell Your Building', path: '/sell-your-building', submit: '#ownerSubmitBtn', success: '#ownerSuccess', error: '#ownerError', fill: (p) => fill(p, '#ownerForm') },
  { name: 'lease application', path: '/tenant-application', submit: '#btnSubmit', fill: fillLease },
];

const MSG = '#recaptcha-message';

async function submit(page, selector) {
  await press(page, selector);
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
    await press(page, '#btnSaveDraft');
    assert.equal('g-recaptcha-response' in (await draft()), false, 'a restored token would look solved but be expired');
  } finally {
    await context.close();
  }
});

for (const f of FORMS.filter((x) => x.success)) {
  test(`${f.name}: still sends nothing unsolved when script.js fails to load`, { timeout: 120_000 }, async () => {
    const { context, page, posts } = await open(f.path, { withoutScriptJs: true });
    try {
      await f.fill(page);
      await submit(page, f.submit);
      assert.equal(posts.length, 0, 'sent with no reCAPTCHA token');
      assert.equal(await page.isVisible(f.success), false, 'a lead that was not sent must not read as sent');
      assert.match(await page.innerText(f.error), /not a robot/i);
      assert.equal(await page.isEnabled(f.submit), true);
    } finally {
      await context.close();
    }
  });
}

test('lease application: more clicks while it is sending neither resend the token nor leave a draft behind', { timeout: 120_000 }, async () => {
  // The send stays in flight until the page reports its last click, however late its timers run: a fixed
  // delay let a busy machine leave the page before that click (2026-12-14).
  let lastClickDone;
  const holdPostUntil = new Promise((resolve) => { lastClickDone = resolve; });
  const { context, page, posts } = await open('/tenant-application', { holdPostUntil });
  page.on('console', (m) => { if (m.text() === 'last click done') lastClickDone(); });
  try {
    await fillLease(page);
    await loadWidget(page);
    await solve(page, 'token-1');
    // The page clicks twice itself: Playwright cannot reach a page that is already navigating.
    await page.evaluate((m) => {
      const button = document.getElementById('btnSubmit');
      setTimeout(() => button.click(), 0);
      setTimeout(() => button.click(), 300);
      setTimeout(() => { document.getElementById('typed-signature').focus(); document.getElementById('typed-signature').blur(); }, 700);
      setTimeout(() => { button.click(); sessionStorage.setItem('third-click', document.querySelector(m)?.textContent ?? ''); console.log('last click done'); }, 1_100);
    }, MSG);
    await page.waitForURL('**/application-received');
    assert.match(await page.evaluate(() => sessionStorage.getItem('third-click')), /still sending/i);
    assert.equal(posts.length, 1);
    assert.equal(await page.evaluate(() => localStorage.getItem('ora_lease_app_draft_v1')), null, 'a sent application must not stay in the browser as a draft');
  } finally {
    await context.close();
  }
});

test('lease application: still sends nothing unsolved when script.js fails to load', { timeout: 120_000 }, async () => {
  const { context, page, posts } = await open('/tenant-application', { withoutScriptJs: true });
  try {
    await fillLease(page);
    await submit(page, '#btnSubmit');
    assert.equal(posts.length, 0, 'sent with no reCAPTCHA token');
    assert.match(await page.innerText('#draftStatus'), /not a robot/i);
    assert.ok(await page.evaluate(() => localStorage.getItem('ora_lease_app_draft_v1')), 'the blocked send wiped the saved draft');
  } finally {
    await context.close();
  }
});

test('lease application: coming back to the page with the Back button clears the used check', { timeout: 120_000 }, async () => {
  const { context, page } = await open('/tenant-application');
  try {
    await loadWidget(page);
    await solve(page, 'token-1');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    assert.equal(await page.inputValue('[name="g-recaptcha-response"]'), '');
  } finally {
    await context.close();
  }
});

test('lease application: Enter on an early step moves on instead of being blocked with no visible reason', { timeout: 120_000 }, async () => {
  const { context, page, posts } = await open('/tenant-application');
  try {
    await fill(page, '#applicationForm');
    await page.press('#monthly-rent', 'Enter');
    assert.equal(posts.length, 0);
    assert.match(await page.innerText('#stepLabel'), /step 2 of 4/i);
    assert.equal(await page.locator(MSG).count(), 0, 'no stale message waiting on step 4');
  } finally {
    await context.close();
  }
});

test('lease application: a token in a draft saved before this change is not restored', { timeout: 120_000 }, async () => {
  const { context, page } = await open('/tenant-application', { draft: { 'monthly-rent': '5000', 'g-recaptcha-response': 'old-token', __step: 1, __savedAt: new Date().toISOString() } });
  try {
    assert.equal(await page.inputValue('#monthly-rent'), '5000', 'precondition: the draft was restored');
    // The widget may exist before the draft is restored, so restore again with it in place.
    await loadWidget(page);
    await page.addScriptTag({ url: '/application-script.js?again' });
    assert.equal(await page.inputValue('[name="g-recaptcha-response"]'), '');
  } finally {
    await context.close();
  }
});

test('lease application: Save Draft still works when a send was interrupted and the visitor is still on the page', { timeout: 120_000 }, async () => {
  const { context, page } = await open('/tenant-application');
  try {
    await fillLease(page);
    await loadWidget(page);
    await solve(page, 'token-1');
    // Stands in for the Stop button: every handler sees a send going ahead, then the browser stays here.
    await page.evaluate(() => window.addEventListener('submit', (e) => e.preventDefault()));
    await submit(page, '#btnSubmit');
    assert.equal(await page.evaluate(() => localStorage.getItem('ora_lease_app_draft_v1')), null, 'precondition: the send cleared the draft');
    await press(page, '#btnSaveDraft');
    assert.ok(await page.evaluate(() => localStorage.getItem('ora_lease_app_draft_v1')), 'Save Draft saved nothing');
    assert.match(await page.innerText('#draftStatus'), /draft saved/i);
  } finally {
    await context.close();
  }
});

for (const f of FORMS.filter((x) => x.success)) {
  test(`${f.name}: the 304px reCAPTCHA widget fits a 320px phone`, { timeout: 120_000 }, async () => {
    const { context, page } = await open(f.path);
    try {
      await page.setViewportSize({ width: 320, height: 800 });
      const box = await page.evaluate(() => {
        const widget = document.querySelector('.g-recaptcha');
        widget.innerHTML = '<div style="width:304px;height:78px"></div>'; // the size Google draws
        const { left, right } = widget.firstChild.getBoundingClientRect();
        return { left, right, width: document.documentElement.clientWidth, scrolls: document.documentElement.scrollWidth };
      });
      assert.ok(box.left >= 0 && box.right <= box.width, `widget runs off the screen: ${JSON.stringify(box)}`);
      assert.ok(box.scrolls <= box.width, `the page scrolls sideways: ${JSON.stringify(box)}`);
    } finally {
      await context.close();
    }
  });
}

test('lease application: Enter on an earlier step never sends, even with the reCAPTCHA already solved', { timeout: 120_000 }, async () => {
  const { context, page, posts } = await open('/tenant-application');
  try {
    await fillLease(page);
    await loadWidget(page);
    await solve(page, 'token-1');
    for (let i = 0; i < 3; i++) await press(page, '#btnBack');

    await page.fill('#applicant-email', '');
    await page.press('#monthly-rent', 'Enter');
    await page.waitForTimeout(300);
    assert.equal(posts.length, 0, 'sent an application with no email address');
    assert.match(await page.innerText('#stepLabel'), /step 1 of 4/i);
    assert.match(await page.getAttribute('#applicant-email', 'class') ?? '', /invalid/, 'the visitor must see which answer is missing');

    await page.fill('#applicant-email', 'qa@example.com');
    await page.press('#monthly-rent', 'Enter');
    await page.waitForTimeout(300);
    assert.equal(posts.length, 0, 'Enter on step 1 sent the application');
    assert.match(await page.innerText('#stepLabel'), /step 2 of 4/i);

    for (let i = 0; i < 2; i++) await press(page, '#btnNext');
    await press(page, '#btnSubmit');
    await page.waitForURL('**/application-received');
    assert.equal(posts.length, 1, 'the finished application still sends, with the check solved earlier');
    assert.match(posts[0], /token-1/);
  } finally {
    await context.close();
  }
});

for (const width of [320, 352, 375, 390, 440]) {
  test(`lease application: no step scrolls sideways at ${width}px, and the reCAPTCHA stays inside the form column`, { timeout: 120_000 }, async () => {
    const { context, page } = await open('/tenant-application');
    try {
      await page.setViewportSize({ width, height: 800 });
      await fill(page, '#applicationForm');
      // The page repeats the chosen file's name, and a long one has nowhere to break.
      await page.setInputFiles('#upload-articles', pdf('Articles_of_Organization_Smith_Family_Holdings_Management_LLC_signed_final_copy.pdf'));
      await page.evaluate(() => { document.querySelector('.g-recaptcha').innerHTML = '<div style="width:304px;height:78px"></div>'; }); // the size Google draws
      for (let step = 1; step <= 4; step++) {
        if (step > 1) await press(page, '#btnNext');
        assert.match(await page.innerText('#stepLabel'), new RegExp(`step ${step} of 4`, 'i'));
        const scrolls = await page.evaluate(() => document.documentElement.scrollWidth);
        assert.ok(scrolls <= width, `step ${step} is ${scrolls}px wide`);
      }
      const { widget, column } = await page.evaluate(() => {
        const el = document.querySelector('.g-recaptcha');
        return { widget: el.firstChild.getBoundingClientRect().right, column: el.closest('.app-captcha').getBoundingClientRect().right };
      });
      assert.ok(widget <= column + 0.5, `the widget ends at ${widget}px, past the form column (${column}px)`);
    } finally {
      await context.close();
    }
  });
}
