// Tests for functions/api/lead.js — run with:  npm test   (node --test, Node 22+)
// No network: fetch is replaced with a fake that records what would have been sent.
// Made-up people and numbers only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost, toIndianMobile } from '../functions/api/lead.js';

const CRM = 'https://crm.makutadevelopers.com/api/webhooks/website';
const SHEET = 'https://sheet.example/exec';
const ENV = { MAKUTA_CRM_WEBHOOK_SECRET: 's3cret', SHEET_WEBHOOK_URL: SHEET, SHEET_SECRET: 'sheet-secret' };

// What the page (lib/lead.js leadPayload) sends — including the old Clove-shaped fields a
// browser holding a cached copy of the page still sends.
const good = {
  property: 'Taranga',
  name: 'Test Buyer',
  email: 'buyer@example.com',
  mobileNo: '+919000000001',
  source: 'Taranga-Website',
  subSource: 'Meta Ads',
  isOtpVerified: false,
  type: 'Apartment',
  configuration: '3BHK',
  message: 'Interest: Brochure · Found us through: Meta Ads (Facebook), campaign "test" · Submitted: 1 Dec 2026, 4:00 pm IST',
  attribution: { campaign: 'test', fbclid: 'FB-TEST', landing: '/residences', firstSeen: '2026-12-01T00:00:00Z' },
};

/** crm: { status } | { throw: 'TypeError' | 'TimeoutError' } */
async function run(body, { env = ENV, crm = { status: 200 }, raw } = {}) {
  const calls = [];
  const waits = [];
  const errors = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    assert.ok(!/clove/i.test(u), 'nothing may ever be sent to Clove: ' + u);
    calls.push({ url: u, init, body: init.body ? JSON.parse(init.body) : null });
    if (u.startsWith(CRM)) {
      if (crm.throw) throw Object.assign(new Error('boom'), { name: crm.throw });
      return new Response('', { status: crm.status });
    }
    return new Response('{}', { status: 200 });
  };
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    const text = raw ?? JSON.stringify(body);
    const request = new Request('https://www.makutataranga.com/api/lead', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(text.length) },
      body: text,
    });
    const context = { request, env, waitUntil: (p) => waits.push(p) };
    const res = await onRequestPost(context);
    await Promise.all(waits);
    const find = (prefix) => calls.filter((c) => c.url.startsWith(prefix));
    const alerts = errors.filter((e) => e.startsWith('LEAD_CAPTURE_FAILED'));
    return { res, json: await res.json(), calls, crm: find(CRM), sheet: find(SHEET), alerts };
  } finally {
    console.error = origError;
  }
}

test('phone numbers become 10 digits; NRI numbers pass through as digits', () => {
  assert.equal(toIndianMobile('+919000000001'), '9000000001');
  assert.equal(toIndianMobile('09000000001'), '9000000001');
  assert.equal(toIndianMobile('+971500000001'), '971500000001');
});

test('CRM accepts → visitor gets 200, the CRM gets the lead, Sheet says "Yes", no failure logged', async () => {
  const { res, json, crm, sheet, alerts, calls } = await run(good);
  assert.equal(res.status, 200);
  assert.equal(json.ok, true);
  assert.equal(crm.length, 1);
  const c = crm[0];
  assert.equal(c.init.headers['x-webhook-secret'], 's3cret');
  assert.ok(c.init.signal instanceof AbortSignal, 'the CRM call has a timeout');
  assert.equal(c.body.projectCode, 'TARANGA');
  assert.equal(c.body.name, 'Test Buyer');
  assert.equal(c.body.phone, '9000000001');
  assert.equal(c.body.email, 'buyer@example.com');
  assert.equal(c.body.subSource, 'Meta Ads');
  assert.equal(c.body.message, good.message);
  assert.equal(c.body.attribution.channel, 'Meta Ads');
  assert.equal(c.body.attribution.campaign, 'test');
  assert.equal(c.body.attribution.fbclid, 'FB-TEST');
  assert.equal(c.body.attribution.landingPage, '/residences');
  assert.equal(c.body.configuration, undefined, 'Clove-only fields are not passed on');
  assert.equal(sheet.length, 1);
  assert.equal(sheet[0].body.delivered, 'Yes');
  assert.equal(sheet[0].body.interest, 'Brochure');
  assert.equal(sheet[0].body.campaign, 'test');
  assert.equal(alerts.length, 0);
  assert.equal(calls.length, 2, 'only the CRM and the Sheet');
});

test('no CLOVE_API_KEY is needed', async () => {
  const { res } = await run(good, { env: { MAKUTA_CRM_WEBHOOK_SECRET: 's3cret' } });
  assert.equal(res.status, 200);
});

test('CRM answers 500 → visitor gets a failure (page falls back), failure logged, Sheet keeps it', async () => {
  const { res, json, sheet, alerts } = await run(good, { crm: { status: 500 } });
  assert.equal(res.status, 502);
  assert.equal(json.ok, false);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /^LEAD_CAPTURE_FAILED CRM 500 .*Test Buyer/);
  assert.equal(sheet.length, 1);
  assert.equal(sheet[0].body.delivered, 'No — CRM 500');
});

test('CRM down (network error) → 502, failure logged, Sheet row', async () => {
  const { res, sheet, alerts } = await run(good, { crm: { throw: 'TypeError' } });
  assert.equal(res.status, 502);
  assert.equal(alerts.length, 1);
  assert.match(sheet[0].body.delivered, /^No — CRM unreachable/);
});

test('CRM too slow (timeout) → 502, not a hang', async () => {
  const { res, sheet } = await run(good, { crm: { throw: 'TimeoutError' } });
  assert.equal(res.status, 502);
  assert.match(sheet[0].body.delivered, /TimeoutError/);
});

test('CRM secret not set → 503, the CRM is not called, failure logged + Sheet row', async () => {
  const { res, crm, sheet, alerts } = await run(good, { env: { SHEET_WEBHOOK_URL: SHEET, SHEET_SECRET: 'x' } });
  assert.equal(res.status, 503);
  assert.equal(crm.length, 0);
  assert.equal(alerts.length, 1);
  assert.equal(sheet[0].body.delivered, 'No — CRM secret not set');
});

test('email-only enquiry → 422 (the CRM needs a phone), failure logged + Sheet row', async () => {
  const { res, crm, sheet, alerts } = await run({ ...good, mobileNo: '' });
  assert.equal(res.status, 422);
  assert.equal(crm.length, 0);
  assert.equal(alerts.length, 1);
  assert.equal(sheet[0].body.delivered, 'No — no phone number');
});

test('NRI number reaches the CRM as digits', async () => {
  const { res, crm } = await run({ ...good, mobileNo: '+971500000001' });
  assert.equal(res.status, 200);
  assert.equal(crm[0].body.phone, '971500000001');
});

test('bad input: broken JSON 400, oversized 413, no name / no contact 422 — nothing sent', async () => {
  const a = await run(null, { raw: '{not json' });
  assert.equal(a.res.status, 400);
  const b = await run(null, { raw: JSON.stringify({ ...good, message: 'x'.repeat(9000) }) });
  assert.equal(b.res.status, 413);
  const c = await run({ ...good, name: '' });
  assert.equal(c.res.status, 422);
  const d = await run({ ...good, mobileNo: '', email: '' });
  assert.equal(d.res.status, 422);
  assert.equal(a.calls.length + b.calls.length + c.calls.length + d.calls.length, 0);
});
