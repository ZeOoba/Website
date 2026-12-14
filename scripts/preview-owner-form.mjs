/**
 * preview-owner-form.mjs: keeps preview deploys away from the live seller form's settings.
 *
 * Netlify stores one settings record per form NAME for the whole site, shared by production and
 * previews, and that record includes "requires reCAPTCHA". A preview that registers
 * owner-submission-intake with a reCAPTCHA can switch the requirement on for the live page before
 * the live page has the widget, and real sellers would be rejected. Previews therefore register
 * the form under a separate name. The lead functions ignore that name; Netlify's own all-forms
 * email still covers it.
 */
const LIVE = 'owner-submission-intake';

export function isolatePreviewOwnerForm(html, context) {
  if (!context || context === 'production' || context === 'dev') return html;
  if (html.split(`"${LIVE}"`).length !== 3) {
    throw new Error(`expected "${LIVE}" exactly twice in sell-your-building.html (form name and hidden form-name)`);
  }
  return html.replaceAll(`"${LIVE}"`, `"${LIVE}-preview"`);
}
