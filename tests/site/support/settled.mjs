/**
 * settled.mjs: wait until a page has the layout a visitor ends up with, before measuring it.
 *
 * WHY (2026-12-14): every page loads its stylesheets as media="print" and switches them on in its first
 * animation frame. The window's load event does not wait for that frame, and after the switch the browser
 * still leaves the sheet out until its next style pass. A layout measured straight after
 * goto(..., { waitUntil: 'load' }) therefore sometimes saw a page without styles.css. link.media and link.sheet
 * already look right in that gap; only document.styleSheets says which sheets are in use.
 *
 * Both waits time out, and so fail the test, on a page whose styles or font never arrive.
 */

/** Resolves once every stylesheet the page links is applied. */
export async function stylesApplied(page) {
  await page.waitForFunction(() => {
    const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
    const applied = new Set([...document.styleSheets].filter((s) => matchMedia(s.media.mediaText || 'all').matches).map((s) => s.ownerNode));
    return links.length > 0 && links.every((l) => applied.has(l));
  }, null, { timeout: 15_000 });
}

/** Resolves once the styles are applied and text in DM Sans (header and body copy) is drawn in the real webfont. */
export async function headerSettled(page) {
  await stylesApplied(page);
  await page.waitForFunction(() => {
    document.body.getBoundingClientRect(); // lay out now, so a face the new styles need has started loading
    // The exact family: "DM Sans Fallback" is a local face that loads at once and is ~35px wider across the header.
    const faces = [...document.fonts].filter((f) => f.family.replace(/["']/g, '') === 'DM Sans').map((f) => f.status);
    return faces.includes('loaded') && !faces.includes('loading') && !faces.includes('error');
  }, null, { timeout: 15_000 });
}
