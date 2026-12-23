// Cloudflare Pages Function — POST /api/lead.
// The site's enquiry forms post plain JSON here (same origin, so no CORS preflight).
// This function sends the enquiry to the Makuta Sales CRM, which makes the lead, gives
// it to the pre-sales team and sends the customer the usual WhatsApp. The CRM is the
// ONLY destination (Clove is no longer used — its subscription ended in Dec 2026), and
// the answer to the browser depends on that delivery: 200 only once the CRM has
// accepted it. The CRM's secret lives here as an encrypted env var — never in the browser.
//
// Env vars on the Pages project (Settings → Environment variables):
//   MAKUTA_CRM_WEBHOOK_SECRET — required, encrypted: X-Webhook-Secret for the Makuta Sales
//                               CRM (the CRM's WEBSITE_WEBHOOK_SECRET)
//   MAKUTA_CRM_WEBHOOK_URL — optional: override the CRM URL (defaults below)
//   SHEET_WEBHOOK_URL      — optional: Google Apps Script /exec URL; every lead is also appended
//   SHEET_SECRET           — shared secret the Apps Script checks (see content/lead-backup.gs)
//
// NOTE: unlike the Nirvana site, there is deliberately NO WhatsApp sales alert here — it
// was removed from this project on purpose. A lead the CRM doesn't take is kept by the
// Sheet backup + a server log line (LEAD_CAPTURE_FAILED), and the page's own fallback
// (a pre-filled email, or WhatsApp in the modal) — see lib/lead.js sendLead.
//
// Local dev: `npx wrangler pages dev out --binding MAKUTA_CRM_WEBHOOK_SECRET=...` serves
// this route. In `next dev` the route doesn't exist; the client falls back to a mailto: link.

const CRM_DEFAULT_ENDPOINT = 'https://crm.makutadevelopers.com/api/webhooks/website';
// Must match the LeadFormMapping externalId configured in the CRM (Admin → Lead Form Mappings).
const CRM_PROJECT_CODE = 'TARANGA';
// The CRM answers as soon as it has stored the delivery (well under a second), so 8 s
// only trips when it is really down — the visitor is never left waiting longer.
const CRM_TIMEOUT_MS = 8000;

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;

  // Reject oversized bodies before parsing — a lead payload is a few hundred bytes;
  // anything past 8 KB is abuse. (Full bot protection = Cloudflare Turnstile.)
  const len = Number(request.headers.get('content-length') || 0);
  if (len > 8192) return json({ ok: false, error: 'payload too large' }, 413);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'invalid JSON' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ ok: false, error: 'bad payload' }, 400);
  }
  // Light shape guard — a name + some contact handle must be present.
  if (!body.name || !(body.mobileNo || body.email)) {
    return json({ ok: false, error: 'missing required fields' }, 422);
  }

  // Whitelist + length-cap the fields we use — never relay the raw body. The page
  // (lib/lead.js) still sends a few more fields; anything not listed here is dropped.
  const cap = (v, n) => (v == null ? '' : String(v).slice(0, n));
  const lead = {
    property: cap(body.property, 120),
    name: cap(body.name, 120),
    email: cap(body.email, 160),
    mobileNo: cap(body.mobileNo, 20),
    source: cap(body.source, 120),
    subSource: cap(body.subSource, 120),
    message: cap(body.message, 1000),
  };

  // Ad attribution (keyword, match type, click IDs) for the Sheet backup and the CRM.
  const at = body.attribution && typeof body.attribution === 'object' && !Array.isArray(body.attribution)
    ? body.attribution : {};
  const attr = {
    keyword: cap(at.keyword, 120),
    matchType: cap(at.matchType, 20),
    device: cap(at.device, 20),
    campaign: cap(at.campaign, 120),
    source: cap(at.source, 80),
    medium: cap(at.medium, 80),
    gclid: cap(at.gclid, 300),
    fbclid: cap(at.fbclid, 300),
    landing: cap(at.landing, 200),
    referrer: cap(at.referrer, 200),
    firstSeen: cap(at.firstSeen, 40),
  };

  const phone = toIndianMobile(lead.mobileNo);
  if (!env.MAKUTA_CRM_WEBHOOK_SECRET) {
    leadNotInCrm(context, lead, 'CRM secret not set', attr);
    return json({ ok: false, error: 'not configured' }, 503);
  }
  if (!phone) {
    // Email-only enquiry — the CRM needs a phone number to make a lead.
    leadNotInCrm(context, lead, 'no phone number', attr);
    return json({ ok: false, error: 'phone required' }, 422);
  }

  try {
    const res = await fetch(env.MAKUTA_CRM_WEBHOOK_URL || CRM_DEFAULT_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-secret': env.MAKUTA_CRM_WEBHOOK_SECRET,
      },
      body: JSON.stringify(crmPayload(lead, phone, attr)),
      signal: AbortSignal.timeout(CRM_TIMEOUT_MS),
    });
    if (res.ok) {
      backup(context, lead, 'Yes', attr);
      return json({ ok: true }, 200);
    }
    leadNotInCrm(context, lead, 'CRM ' + res.status, attr);
    return json({ ok: false, error: 'crm ' + res.status }, 502);
  } catch (err) {
    leadNotInCrm(context, lead, 'CRM unreachable (' + String((err && err.name) || err) + ')', attr);
    return json({ ok: false, error: 'crm unreachable' }, 502);
  }
}
// Only POST is defined, so Pages returns 405 for any other method automatically.

/** A lead that did not reach the CRM: log it and keep it in the Sheet. */
function leadNotInCrm(context, lead, reason, attr) {
  captureFailure(lead, reason);
  backup(context, lead, 'No — ' + reason, attr);
}

/* ---- the Makuta Sales CRM ---------------------------------------------------
 * The CRM logs every delivery (Admin → Integration log), so a rejected one is
 * visible and replayable there.
 *
 * The CRM takes a bare 10-digit Indian mobile; the site sends "+91XXXXXXXXXX".
 * Anything else (e.g. an NRI number) is passed through as digits — the CRM reads
 * the usual NRI country shapes, and records anything it can't read as a failed
 * delivery in its Integration log rather than dropping it silently.
 * ------------------------------------------------------------------------ */
export function toIndianMobile(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d;
}

function crmPayload(lead, phone, attr) {
  // The CRM reads projectCode/name/phone/email/message; the rest is kept verbatim in its log.
  return {
    projectCode: CRM_PROJECT_CODE,
    name: lead.name,
    phone,
    email: lead.email || undefined,
    subSource: lead.subSource,
    message: lead.message,
    // Keyword/ad detail for the CRM's lead record (see "Lead Keyword Attribution –
    // CRM Field Spec"). Empty values are sent as "" — the CRM displays them as N/A.
    attribution: {
      channel: lead.subSource,
      keyword: attr.keyword,
      matchType: attr.matchType,
      device: attr.device,
      campaign: attr.campaign,
      source: attr.source,
      medium: attr.medium,
      gclid: attr.gclid,
      fbclid: attr.fbclid,
      landingPage: attr.landing,
      referrer: attr.referrer,
      firstSeen: attr.firstSeen,
    },
  };
}

/* ---- backup copy in a Google Sheet --------------------------------------
 * Every lead is also appended to a Sheet, INCLUDING the ones the CRM did not
 * take — those are precisely the leads worth recovering ("Delivered to CRM"
 * says which).
 *
 * Fire-and-forget via waitUntil: the visitor's response must never wait on
 * Google, and a slow or broken Sheet must never cost us a lead. Silently
 * inactive until SHEET_WEBHOOK_URL and SHEET_SECRET are set in Pages env vars.
 * ------------------------------------------------------------------------ */
function backup(context, lead, delivered, attr) {
  try {
    const { env } = context;
    if (!env.SHEET_WEBHOOK_URL || !env.SHEET_SECRET) return;
    context.waitUntil(appendToSheet(env, lead, delivered, attr || {}));
  } catch {
    /* a backup must never break the thing it is backing up */
  }
}

/** Pull one labelled segment out of the CRM note. lead.js builds the note as
 *  "Label: value · Label: value", so read the labels rather than positions —
 *  optional segments (Unit) shift everything after them. */
function noteField(message, label) {
  const parts = String(message || '').split(' · ');
  const want = label.toLowerCase() + ':';
  for (const part of parts) {
    const p = part.trim();
    if (p.toLowerCase().startsWith(want)) return p.slice(want.length).trim();
  }
  return '';
}

async function appendToSheet(env, lead, delivered, attr) {
  try {
    // "Google Ads (Instagram), campaign "diwali"" → detail + campaign apart, so the
    // sheet can filter on either without string-matching in a formula.
    const found = noteField(lead.message, 'Found us through');
    const m = found.match(/,\s*campaign\s+"([^"]*)"/);
    const received = (() => {
      try {
        return new Date().toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
          hour: 'numeric', minute: '2-digit', hour12: true,
        }).replace(/[\u202f\u00a0]/g, ' ');
      } catch {
        return new Date().toISOString();
      }
    })();

    await fetch(env.SHEET_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        secret: env.SHEET_SECRET,
        received,
        name: lead.name,
        phone: lead.mobileNo,
        email: lead.email,
        channel: lead.subSource,
        detail: m ? found.slice(0, m.index).trim() : found,
        campaign: m ? m[1] : '',
        interest: noteField(lead.message, 'Interest'),
        page: noteField(lead.message, 'First page seen'),
        unit: noteField(lead.message, 'Unit'),
        delivered,
        note: lead.message,
        // New Sheet columns (appended after "Full note"; see content/lead-backup.gs).
        keyword: attr.keyword,
        matchType: attr.matchType,
        device: attr.device,
        gclid: attr.gclid,
      }),
    });
  } catch (err) {
    try { console.error('SHEET_BACKUP_FAILED ' + String(err)); } catch {}
  }
}

/** Always-on log capture of a lead that didn't reach the CRM — visible in
 *  `wrangler pages deployment tail` / the CF dashboard even before the Sheet is
 *  configured. The marker string is easy to grep or alert on. No WhatsApp alert. */
function captureFailure(lead, reason) {
  try {
    console.error('LEAD_CAPTURE_FAILED ' + reason + ' ' + JSON.stringify({
      name: lead.name || '', mobileNo: lead.mobileNo || '', email: lead.email || '',
      property: lead.property || '', source: lead.source || '',
      subSource: lead.subSource || '', message: lead.message || '',
    }));
  } catch {
    /* logging must never throw */
  }
}
