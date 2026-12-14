/**
 * settled.mjs: wait until a page has the layout a visitor ends up with, before measuring it.
 *
 * WHY (2026-12-14): every page loads its stylesheets as media="print" and switches them on in its first
 * animation frame. The window's load event does not wait for that frame, and after the switch the browser
 * still leaves the sheet out until its next style pass. A layout measured straight after
 * goto(..., { waitUntil: 'load' }) therefore sometimes saw a page without styles.css. link.media and link.sheet
 * already look right in that gap; only document.styleSheets says which sheets are in use.
 *
 * Every wait here times out, and so fails the test, on a page that never gets there.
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

/**
 * Resolves once no CSS transition is running. Wait for this before a click.
 * Playwright will not click a button that moves or changes size between two frames. After such a miss it scrolls
 * the button to the top edge of the window, then the bottom edge, where the fixed announcement bar and the cookie
 * banner cover it, and it pauses longer before each new try: about 1.5 s for one click. Buttons here change size
 * when the styles switch on, when the window is resized, and for a moment after each press (.btn:active).
 */
export async function transitionsDone(page) {
  await page.waitForFunction(() => {
    document.body.getBoundingClientRect(); // apply pending styles now, so the transitions they start are listed
    return !document.getAnimations().some((a) => a instanceof CSSTransition && a.playState === 'running');
  }, null, { timeout: 15_000 });
}
