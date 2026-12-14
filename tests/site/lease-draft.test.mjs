/**
 * lease-draft.test.mjs: proves, in a real browser, that a restored lease application draft cannot be sent
 * with an answer missing, and that a missing answer is named in text a screen reader announces.
 *
 * WHY: a draft can hold a building that has since come off the site. The browser blanks the dropdown, and the
 * page used to jump to step 4 anyway, where only step 4 is checked, so the application went out with no building.
 *
 * Run: npm run test:site   (needs `npm run build`; PW_CHANNEL=msedge uses an installed Edge)
 */

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startServer } from '../../scripts/serve-dist.mjs';
import { press, stylesApplied } from './support/settled.mjs';

const T = { timeout: 120_000 };
let server;
let browser;

before(async () => {
  server = await startServer({ port: 0 });
  // The form glides back to its top after every step, which slides the next button under the cookie banner while
  // Playwright chases it. The page asks for the glide in script, so only this switch makes every scroll a jump.
  browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined, args: ['--disable-smooth-scrolling'] });
}, T);

after(async () => {
  if (browser) await browser.close();
  if (server) await server.close();
});

const LISTED = 'Not sure / Other'; // the one choice that never leaves the list
const UNLISTED = '1 Removed Road, Columbus, OH';
const draft = (over = {}) => ({
  'applicant-email': 'qa@example.com',
  'building-unit': LISTED,
  'building-unit-other': 'Any flex unit',
  'required-sf': '2,000–5,000 SF',
  'monthly-rent': '1000',
  'security-deposit': '1000',
  'length-of-lease': '3 years',
  'desired-start-date': '2027-02-01',
  'intended-use': 'Storage',
  'working-with-broker': 'No',
  'full-legal-name': 'Automated Test',
  'cell-phone': '(555) 555-5555',
  'home-address': '1 Test St',
  'business-name': 'Test LLC',
  'business-address': '1 Test St',
  'landlord-1-name': 'Test',
  'landlord-1-address': '1 Test St',
  'landlord-1-phone': '(555) 555-5555',
  'typed-signature': 'Automated Test',
  'agree-terms': 'Yes',
  __step: 4,
  __savedAt: new Date().toISOString(),
  ...over,
});

async function open(saved) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (saved) await context.addInitScript((d) => localStorage.setItem('ora_lease_app_draft_v1', d), JSON.stringify(saved));
  const page = await context.newPage();
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  const posts = [];
  await page.route('**/*', async (route) => {
    const req = route.request();
    if (!req.url().startsWith(server.url)) return route.abort();
    if (req.method() === 'POST') {
      posts.push(req.postData() || '');
      return route.fulfill({ status: 200, contentType: 'text/html', body: 'received' });
    }
    if (req.resourceType() !== 'document') return route.continue();
    // Netlify strips data-netlify from the form and swaps in Google's widget, which adds the token field.
    const res = await route.fetch();
    const html = (await res.text())
      .replace(/(<form\b[^>]*?) data-netlify="true"/g, '$1')
      .replace('<div data-netlify-recaptcha="true"></div>', '<div><div class="g-recaptcha"><textarea name="g-recaptcha-response" style="display:none"></textarea></div></div>');
    return route.fulfill({ response: res, body: html });
  });
  await page.goto(`${server.url}/tenant-application`, { waitUntil: 'load' });
  await stylesApplied(page); // the phone-width test measures layout
  return { context, page, posts, dialogs };
}

const step = (page) => page.evaluate(() => Number([...document.querySelectorAll('.app-step')].find((s) => s.offsetParent).dataset.step));
const errorFor = (page, selector) => page.$eval(selector, (el) => {
  const note = document.getElementById(el.getAttribute('aria-describedby') || '');
  return { text: note && note.offsetParent ? note.textContent : '', invalid: el.getAttribute('aria-invalid') };
});
const summary = (page) => page.evaluate(() => {
  const el = document.getElementById('stepErrors');
  return el ? { text: el.textContent, role: el.getAttribute('role'), visible: Boolean(el.offsetParent) } : { text: '(no summary on the page)' };
});
const submit = (page) => page.evaluate(() => document.getElementById('applicationForm').requestSubmit(document.getElementById('btnSubmit')));

async function send(page) {
  for (const id of ['credit-report', 'drivers-license', 'articles']) {
    await page.setInputFiles(`#upload-${id}`, { name: `${id}.pdf`, mimeType: 'application/pdf', buffer: Buffer.alloc(1024, 0x25) });
  }
  await page.evaluate(() => { document.querySelector('[name="g-recaptcha-response"]').value = 'token-1'; });
  await submit(page);
  await page.waitForTimeout(400);
}

test('control: a complete draft reopens on step 4 and can be sent', T, async () => {
  const { context, page, posts } = await open(draft());
  try {
    assert.equal(await step(page), 4);
    await send(page);
    assert.equal(posts.length, 1);
    assert.match(posts[0], /Any flex unit/);
  } finally { await context.close(); }
});

test('a draft whose building is no longer listed cannot be sent until one is chosen, and keeps the rest', T, async () => {
  const { context, page, posts, dialogs } = await open(draft({ 'building-unit': UNLISTED }));
  try {
    await send(page);
    assert.equal(posts.length, 0, 'sent with no building chosen');
    assert.equal(await step(page), 1);
    assert.match(dialogs.join('\n'), /no longer listed/i);
    assert.equal(await page.inputValue('#length-of-lease'), '3 years');
    assert.equal(await page.inputValue('#business-name'), 'Test LLC');

    await page.selectOption('#building-unit', LISTED);
    for (let i = 0; i < 3; i++) await press(page, '#btnNext');
    assert.equal(await step(page), 4, 'every other answer must still be there');
    await send(page);
    assert.equal(posts.length, 1);
    assert.match(posts[0], /Not sure \/ Other/);
  } finally { await context.close(); }
});

for (const savedStep of [1, 4]) {
  test(`an unlisted building in a draft saved on step ${savedStep} is explained at the field, which shows its placeholder`, T, async () => {
    const { context, page } = await open(draft({ 'building-unit': UNLISTED, __step: savedStep }));
    try {
      assert.match((await errorFor(page, '#building-unit')).text, /no longer listed.*choose/i);
      assert.match((await summary(page)).text, /no longer listed/i);
      assert.equal(await page.$eval('#building-unit', (s) => s.selectedIndex), 0);
    } finally { await context.close(); }
  });
}

test('a draft with any earlier answer missing reopens on that step, not on the saved one', T, async () => {
  for (const [over, want, label] of [[{ 'building-unit': '' }, 1, /Building/], [{ 'cell-phone': '' }, 2, /Cell Phone/]]) {
    const { context, page, posts } = await open(draft(over));
    try {
      assert.equal(await step(page), want);
      assert.match((await summary(page)).text, label);
      await send(page);
      assert.equal(posts.length, 0);
    } finally { await context.close(); }
  }
});

test('a leftover bad address in a hidden optional field does not hold the draft back', T, async () => {
  const { context, page } = await open(draft({ 'personal-email': 'not-an-email' }));
  try {
    assert.equal(await step(page), 4);
  } finally { await context.close(); }
});

const pretty = (ms) => new Date(ms).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
const DAY = 24 * 60 * 60 * 1000;
const sentDate = (post) => post.match(/name="signature-date"\r\n\r\n([^\r]*)/)?.[1];

test('a restored draft is dated the day it is sent, not the day it was saved', T, async () => {
  const { context, page, posts } = await open(draft({ 'signature-date': pretty(Date.now() - 5 * DAY) }));
  try {
    assert.equal(await page.inputValue('#signature-date'), pretty(Date.now()), 'the date on screen');
    await send(page);
    assert.equal(posts.length, 1);
    assert.equal(sentDate(posts[0]), pretty(Date.now()), 'the date sent');
  } finally { await context.close(); }
});

test('an application left open overnight is dated the day it is sent', T, async () => {
  const { context, page, posts } = await open(draft());
  try {
    const tomorrow = Date.now() + DAY;
    await page.clock.setFixedTime(tomorrow);
    await send(page);
    assert.equal(posts.length, 1);
    assert.equal(sentDate(posts[0]), pretty(tomorrow));
  } finally { await context.close(); }
});

test('each missing answer is named at the field and in one announced summary', T, async () => {
  const { context, page } = await open();
  try {
    await press(page, '#btnNext');
    assert.equal(await step(page), 1);
    assert.deepEqual(await errorFor(page, '#applicant-email'), { text: 'Email is required.', invalid: 'true' });
    assert.deepEqual(await errorFor(page, '#building-unit'), { text: 'Building / Unit is required.', invalid: 'true' });
    assert.deepEqual(await errorFor(page, '[name="working-with-broker"]'), { text: 'Choose Yes or No.', invalid: 'true' });
    assert.deepEqual(await summary(page), {
      text: 'Not finished yet. Please check: Email, Building / Unit, Square Footage, Proposed Monthly Rent, Proposed Security Deposit, Length of Lease, Desired Starting Date, Intended Use, Working with a broker.',
      role: 'alert',
      visible: true,
    });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'applicant-email');
    assert.equal(await page.locator('.field-error').count(), 9, 'the Yes/No pair gets one message, not two');

    await press(page, '#btnNext');
    assert.equal(await page.locator('.field-error').count(), 9, 'a second try must replace the messages, not stack more');
  } finally { await context.close(); }
});

test('an answer in the wrong format says what is expected', T, async () => {
  const { context, page } = await open(draft({ __step: 2 }));
  try {
    await page.fill('#cell-phone', '555');
    await press(page, '#btnNext');
    assert.match((await errorFor(page, '#cell-phone')).text, /10-digit/);
    await press(page, '#btnBack');
    assert.equal((await summary(page)).text, '', 'the summary belongs to the step that was checked');
    await page.fill('#applicant-email', 'nope');
    await press(page, '#btnNext');
    assert.match((await errorFor(page, '#applicant-email')).text, /valid email/i);
  } finally { await context.close(); }
});

test('step 4 names missing documents, an oversized file and the certification', T, async () => {
  const { context, page, posts } = await open(draft({ 'agree-terms': undefined }));
  try {
    await page.setInputFiles('#upload-drivers-license', { name: 'scan.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(2 * 1024 * 1024, 0x25) });
    await submit(page);
    assert.equal((await errorFor(page, '#upload-credit-report')).text, 'Attach your Credit Report.');
    assert.match((await errorFor(page, '#upload-drivers-license')).text, /smaller file/i);
    assert.equal((await errorFor(page, '#agree-terms')).text, 'Tick this box to continue.');
    assert.match((await summary(page)).text, /Credit Report, Driver's License, .*Certification/);
    assert.equal(posts.length, 0);
  } finally { await context.close(); }
});

test('fixing an answer clears its message and leaves the others', T, async () => {
  const { context, page } = await open();
  try {
    await press(page, '#btnNext');
    assert.equal((await errorFor(page, '#applicant-email')).invalid, 'true', 'precondition');
    await page.fill('#applicant-email', 'qa@example.com');
    assert.deepEqual(await errorFor(page, '#applicant-email'), { text: '', invalid: null });
    assert.equal(await page.$eval('#applicant-email', (el) => el.classList.contains('invalid')), false);
    await press(page, '[name="working-with-broker"][value="No"]', 'check');
    assert.deepEqual(await errorFor(page, '[name="working-with-broker"]'), { text: '', invalid: null });
    assert.equal(await page.locator('[name="working-with-broker"].invalid').count(), 0);
    assert.equal((await errorFor(page, '#building-unit')).text, 'Building / Unit is required.');
    assert.equal((await summary(page)).text, '', 'an out-of-date list must not stay on screen');
  } finally { await context.close(); }
});

test('a message goes away with its field when the visitor hides it', T, async () => {
  const { context, page } = await open(draft({ __step: 2 }));
  try {
    await press(page, '#use-different-email', 'check');
    await page.fill('#personal-email', 'nope');
    await press(page, '#btnNext');
    assert.match((await summary(page)).text, /Personal Email/, 'precondition');
    await press(page, '#use-different-email', 'uncheck');
    assert.equal((await summary(page)).text, '');
  } finally { await context.close(); }
});

test('a message follows the problem when one mistake becomes another', T, async () => {
  const { context, page } = await open();
  try {
    await press(page, '#btnNext');
    await page.fill('#applicant-email', 'jane@');
    assert.match((await errorFor(page, '#applicant-email')).text, /valid email/i);
  } finally { await context.close(); }
});

test('a document keeps its message until it is the right size', T, async () => {
  const { context, page } = await open(draft());
  const licence = '#upload-drivers-license';
  const scan = (mb) => ({ name: 'scan.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(mb * 1024 * 1024, 0x25) });
  try {
    await submit(page);
    assert.match((await errorFor(page, licence)).text, /^Attach/, 'precondition');
    await page.setInputFiles(licence, scan(2));
    assert.deepEqual(await errorFor(page, licence), { text: "Choose a smaller file for Driver's License.", invalid: 'true' });
    await page.setInputFiles(licence, []);
    assert.match((await errorFor(page, licence)).text, /^Attach/);
    await page.setInputFiles(licence, scan(1));
    assert.deepEqual(await errorFor(page, licence), { text: '', invalid: null });
  } finally { await context.close(); }
});

test('coming back to a step does not show old messages without their summary', T, async () => {
  const { context, page } = await open(draft({ __step: 2 }));
  try {
    await page.fill('#cell-phone', '555');
    await press(page, '#btnNext');
    await press(page, '#btnBack');
    await press(page, '#btnNext');
    assert.equal(await step(page), 2);
    assert.deepEqual([(await summary(page)).text, (await errorFor(page, '#cell-phone')).text], ['', '']);
  } finally { await context.close(); }
});

test('labels that are questions or repeat across the form are named clearly', T, async () => {
  const { context, page } = await open(draft({ 'building-unit-other': '', 'landlord-1-name': '' }));
  try {
    assert.equal((await errorFor(page, '#building-unit-other')).text, 'Property or address is required.');
    await page.fill('#building-unit-other', 'Any');
    for (let i = 0; i < 3; i++) await press(page, '#btnNext');
    assert.equal(await step(page), 3);
    assert.equal((await errorFor(page, '#landlord-1-name')).text, 'Landlord 1 name is required.');
  } finally { await context.close(); }
});

test('the messages fit a 320px phone', T, async () => {
  const { context, page } = await open();
  try {
    await page.setViewportSize({ width: 320, height: 800 });
    await press(page, '#btnNext');
    assert.ok((await summary(page)).visible, 'precondition: the messages are showing');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  } finally { await context.close(); }
});
