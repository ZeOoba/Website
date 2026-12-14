'use strict';

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const LABELS = {
  'applicant-email': 'Applicant Email', 'building-unit': 'Property / Unit', 'building-unit-other': 'Property (specified)',
  'required-sf': 'Required SF', 'monthly-rent': 'Monthly Rent', 'security-deposit': 'Security Deposit',
  'length-of-lease': 'Length of Lease', 'desired-start-date': 'Desired Start Date', 'intended-use': 'Intended Use',
  'working-with-broker': 'Working With a Broker', 'broker-name': 'Broker Name', 'brokerage-name': 'Brokerage',
  'broker-contact': 'Broker Contact', 'referral-source': 'Referral Source', 'full-legal-name': 'Full Legal Name',
  'personal-email': 'Personal Email', 'cell-phone': 'Cell Phone', 'home-address': 'Home Address',
  'business-name': 'Business Name', 'business-address': 'Business Address', 'business-requirements': 'Business Requirements',
  'landlord-1-name': 'Landlord 1', 'landlord-1-address': 'Landlord 1 Address', 'landlord-1-phone': 'Landlord 1 Phone',
  'landlord-2-name': 'Landlord 2', 'landlord-2-address': 'Landlord 2 Address', 'landlord-2-phone': 'Landlord 2 Phone',
  'landlord-3-name': 'Landlord 3', 'landlord-3-address': 'Landlord 3 Address', 'landlord-3-phone': 'Landlord 3 Phone',
  'typed-signature': 'Signed By', 'signature-date': 'Signature Date',
  name: 'Name', company: 'Company', email: 'Email', phone: 'Phone', market: 'Market', message: 'Message',
  'submission-score': 'Score', 'scorecard-coverage': 'Scorecard Coverage', 'gate-property-type': 'Property Type Gate', 'gate-market': 'Market Gate',
  'submission-id': 'Submission ID', 'scorecard-version': 'Scorecard Version',
  'lead-landing': 'Landing Page', 'lead-referrer': 'Referred From',
};

const DOC_LABELS = {
  'upload-credit-report': 'Credit Report', 'upload-drivers-license': "Driver's License",
  'upload-articles': 'Articles of Organization', document: 'Uploaded Document',
};

function renderRows(fields) {
  return Object.keys(fields)
    .filter((k) => fields[k] !== '' && fields[k] != null)
    .map((k) => `<tr><td style="padding:6px 12px;border-bottom:1px solid #E8E4DE;font-family:Arial,sans-serif;font-size:13px;color:#596B7D;white-space:nowrap;">${escapeHtml(LABELS[k] || k)}</td><td style="padding:6px 12px;border-bottom:1px solid #E8E4DE;font-family:Arial,sans-serif;font-size:13px;color:#2D2D2D;">${escapeHtml(fields[k])}</td></tr>`)
    .join('');
}

function renderLinks(links) {
  const items = Object.keys(links)
    .filter((k) => links[k])
    .map((k) => `<li style="margin-bottom:6px;"><a href="${escapeHtml(links[k])}" style="color:#C9A96E;">${escapeHtml(DOC_LABELS[k] || k)}</a></li>`)
    .join('');
  if (!items) return '';
  return `<div style="margin-top:20px;padding:16px;background:#F5F3EF;border-left:3px solid #C9A96E;"><p style="margin:0 0 8px;font-family:Arial,sans-serif;font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#C9A96E;">Documents (stored in OneDrive)</p><ul style="margin:0;padding-left:18px;">${items}</ul></div>`;
}

function renderShell({ heading, rows, links }) {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#F5F3EF;">
<div style="max-width:640px;margin:0 auto;font-family:Georgia,'Times New Roman',serif;">
  <div style="background:#1B2A4A;padding:24px 32px;">
    <h1 style="margin:0;color:#ffffff;font-size:20px;font-weight:400;">${escapeHtml(heading)}</h1>
  </div>
  <div style="background:#ffffff;padding:24px 32px;">
    <table style="width:100%;border-collapse:collapse;">${rows}</table>
    ${links}
  </div>
  <div style="padding:16px 32px;font-family:Arial,sans-serif;font-size:11px;color:#596B7D;">Oxford Realty Advisors — automated submission notice.</div>
</div></body></html>`;
}

function renderTenantEmail({ fields, links }) {
  const applicant = (fields && fields['full-legal-name']) || (fields && fields['applicant-email']) || 'Unknown Applicant';
  const property = (fields && (fields['building-unit'] || fields['building-unit-other'])) || 'Unspecified Property';
  return {
    subject: `New Tenant Lease Application — ${applicant} · ${property}`,
    html: renderShell({ heading: `Tenant Lease Application — ${applicant}`, rows: renderRows(fields || {}), links: renderLinks(links || {}) }),
  };
}

function renderBrokerEmail({ fields, links }) {
  const company = (fields && fields.company) || 'Unknown Company';
  const market = (fields && fields.market) || 'Unspecified Market';
  return {
    subject: `New Broker Submission — ${company} · ${market}`,
    html: renderShell({ heading: `Broker OM Submission — ${company}`, rows: renderRows(fields || {}), links: renderLinks(links || {}) }),
  };
}

function renderScoreFollowupEmail({ fields, score, submissionId }) {
  const company = (fields && fields.company) || 'Unknown Company';
  const gateNote = score.gateFailed ? ' (capped — outside core criteria)' : '';
  const coverage = score.coveragePct == null ? null : `${score.coveragePct}%`;
  const withheld = !!score.insufficientData;
  const needsReview = !!score.needsReview;
  const headerRows = renderRows({
    company,
    'submission-score': needsReview
      ? `Needs review — extracted figures failed validation (${(score.reviewReasons || []).join('; ')})`
      : withheld ? `Withheld — insufficient data (only ${coverage} of the scorecard could be read)` : `${score.finalScore}/100${gateNote}`,
    ...(coverage ? { 'scorecard-coverage': coverage } : {}),
    'gate-property-type': score.gates.propertyType,
    'gate-market': score.gates.market,
    ...(submissionId ? { 'submission-id': submissionId } : {}),
    ...(score.scorecardVersion ? { 'scorecard-version': score.scorecardVersion } : {}),
  });
  const breakdownRows = (score.categories || []).map((c) => `<tr><td style="padding:6px 12px;border-bottom:1px solid #E8E4DE;font-family:Arial,sans-serif;font-size:13px;color:#596B7D;">${escapeHtml(c.label)}</td><td style="padding:6px 12px;border-bottom:1px solid #E8E4DE;font-family:Arial,sans-serif;font-size:13px;color:#2D2D2D;">${c.excluded ? 'N/A' : `${c.earned}/${c.possible}`}</td><td style="padding:6px 12px;border-bottom:1px solid #E8E4DE;font-family:Arial,sans-serif;font-size:12px;color:#596B7D;">${escapeHtml(c.internalNote || c.note)}</td></tr>`).join('');
  return {
    subject: needsReview
      ? `Deal Score Needs Review — ${company}`
      : withheld
      ? `Deal Score Withheld — ${company} · ${coverage} coverage`
      : `Deal Score Ready — ${company} · ${score.finalScore}/100`,
    html: renderShell({ heading: `Automated Score — ${company}`, rows: headerRows + breakdownRows, links: '' }),
  };
}

const SPAM_HOLD_FIELDS = ['business-name', 'applicant-email', 'cell-phone', 'building-unit', 'building-unit-other', 'required-sf', 'intended-use'];

// applications: [{ receivedAt, fields }]. Only what is needed to spot a real applicant and call them back; the
// full application and its documents follow in the normal email once it is released.
function renderSpamHoldEmail({ applications, reviewUrl }) {
  const nameOf = ({ fields }) => fields['full-legal-name'] || fields['applicant-email'] || 'Unknown applicant';
  const cell = 'padding:6px 12px;font-family:Arial,sans-serif;font-size:13px;color:#2D2D2D;';
  const intro = `<tr><td colspan="2" style="${cell}">Netlify's spam filter held ${applications.length === 1 ? 'this application' : 'these applications'}, so the normal email and document filing did not run. The applicant was not told.<br><br>If it is real, <a href="${escapeHtml(reviewUrl)}">open the spam list</a>, tick the application and choose <b>Mark as verified</b>. The normal email with the documents follows within a minute or so.</td></tr>`;
  const rows = applications.map((a) => {
    const shown = { Received: a.receivedAt };
    for (const k of SPAM_HOLD_FIELDS) shown[k] = a.fields[k];
    return `<tr><td colspan="2" style="${cell}padding-top:20px;font-size:15px;font-weight:bold;">${escapeHtml(nameOf(a))}</td></tr>${renderRows(shown)}`;
  }).join('');
  return {
    subject: applications.length === 1
      ? `Lease application held as spam — ${nameOf(applications[0])} · ${applications[0].fields['building-unit'] || 'Unspecified Property'}`
      : `${applications.length} lease applications held as spam`,
    html: renderShell({ heading: 'Lease application held as spam', rows: intro + rows, links: '' }),
  };
}

// Most of this is junk, and mail clients turn even a bare domain into a link. Full links are taken out; a dot before
// letters is defanged ("example[.]com"), which leaves figures like $8.50/SF alone.
const disarm = (text) => String(text || '')
  .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S+/gi, '[link removed]')
  .replace(/(?<=\w)\.(?=[a-z]{2,})/gi, '[.]');
const disarmEmail = (email) => (/^[\w.+-]+@[\w.-]+$/.test(email || '') ? email : disarm(email));

// groups: [{ label, reviewUrl, total, truncated, leads: [{ receivedAt, name, email, phone, note }] }], missing: form names.
function renderSpamDigestEmail({ groups, missing }) {
  const cell = 'padding:6px 12px;font-family:Arial,sans-serif;font-size:13px;color:#2D2D2D;';
  const row = (html, extra = '') => `<tr><td style="${cell}${extra}">${html}</td></tr>`;
  const total = groups.reduce((n, g) => n + g.total, 0);
  const rows = [
    row("Netlify's spam filter held these, so no normal email went out and the sender was not told. Most are likely junk. If one is real, open that form's spam list, tick it and choose <b>Mark as verified</b>."),
    ...groups.flatMap((g) => [
      row(`<b>${escapeHtml(g.label)}</b> (${g.total}) · <a href="${escapeHtml(g.reviewUrl)}">open the spam list</a>`, 'padding-top:20px;font-size:15px;'),
      ...g.leads.map((l) => row(`<b>${escapeHtml(disarm(l.name) || 'No name')}</b> · ${[disarmEmail(l.email), disarm(l.phone), l.receivedAt].filter(Boolean).map(escapeHtml).join(' · ')}${l.note ? `<br><span style="color:#596B7D;">${escapeHtml(disarm(l.note))}</span>` : ''}`, 'border-bottom:1px solid #E8E4DE;')),
      ...(g.total > g.leads.length ? [row(`${g.total - g.leads.length} more in the spam list. They will not be listed again, so look through it by hand.`)] : []),
      ...(g.truncated ? [row('This form holds too many to read them all. Look through its spam list by hand: the rest will not be listed again.')] : []),
    ]),
    ...(missing.length ? [row(`<b>Not checked:</b> Netlify no longer lists ${escapeHtml(missing.join(', '))}.`, 'padding-top:20px;')] : []),
  ].join('');
  return {
    subject: total ? `${total} website lead${total === 1 ? '' : 's'} held as spam` : 'Website leads held as spam: needs attention',
    html: renderShell({ heading: 'Website leads held as spam', rows, links: '' }),
  };
}

module.exports = { renderTenantEmail, renderBrokerEmail, renderScoreFollowupEmail, renderSpamHoldEmail, renderSpamDigestEmail };
