/**
 * Account-page billing rules against Stripe TEST mode (never runs with a live key).
 *   node tests/accountBilling.stripe.mjs            all parts, at the same time
 *   node tests/accountBilling.stripe.mjs monthly    one part (monthly | annual | portal | new)
 * Each part uses its own temporary data folder and Stripe test clocks, and cleans up.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PARTS = ['monthly', 'annual', 'portal', 'new'];
const part = process.argv[2];
if (!part) {
  const { execFile } = await import('node:child_process');
  const results = await Promise.all(PARTS.map(name => new Promise(resolve => {
    execFile(process.execPath, [process.argv[1], name], { timeout: 170000 }, (err, out, errOut) => {
      console.log((out + (err ? errOut : '')).replace(/^Warning.*$/gm, '').split('\n').filter(l => /✓|FAILED|Error|^\S.*:$|^\w+: |[!=]==|^\s+at .*tests/.test(l)).join('\n'));
      resolve(!err);
    });
  })));
  console.log(results.every(Boolean) ? 'All passed.' : 'FAILED');
  process.exit(results.every(Boolean) ? 0 : 1);
}

if (!/^sk_test_/.test(process.env.STRIPE_SECRET_KEY || '')) throw new Error('Needs a Stripe TEST key.');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-billing-'));
const { getStripeClient, ensurePrices } = await import('../lib/stripe.js');
const storage = await import('../lib/introPipelineStorage.js');
const billing = await import('../lib/billing.js');
const trials = await import('../lib/trials.js');
const stripe = getStripeClient();
const { monthlyPriceId, annualPriceId } = await ensurePrices();
const DAY = 86400, now = () => Math.floor(Date.now() / 1000);
const clocks = [];
let folio = 100;

async function advance(clock, to) {
  await stripe.testHelpers.testClocks.advance(clock, { frozen_time: to });
  for (;;) {
    const c = await stripe.testHelpers.testClocks.retrieve(clock);
    if (c.status === 'ready') return;
    await new Promise(r => setTimeout(r, 1500));
  }
}
/** A subscriber whose subscription started `daysAgo`, with `count` items. */
async function subscriber(name, { price, count, daysAgo }) {
  const clock = (await stripe.testHelpers.testClocks.create({ frozen_time: now() - daysAgo * DAY })).id;
  clocks.push(clock);
  const customer = await stripe.customers.create({ test_clock: clock, email: `${name}@example.com`, payment_method: 'pm_card_visa', invoice_settings: { default_payment_method: 'pm_card_visa' } });
  const sub = await stripe.subscriptions.create({ customer: customer.id, items: [{ price, quantity: count }] });
  await advance(clock, now());
  const email = `${name}@example.com`;
  const items = Array.from({ length: count }, () => record(email, { stripeSubscriptionId: sub.id, stripeCustomerId: customer.id, plan: price === annualPriceId ? 'annual' : 'monthly', confirmed: true, status: 'confirmed', confirmedAt: new Date().toISOString() }));
  trials.recordEmail(email);
  return { email, clock, customer: customer.id, sub: sub.id, items };
}
function record(email, extra = {}) {
  const r = storage.createSubscriptionRequest({ tipo: 'inmueble', email, folio: String(folio++), codigo: '8606', language: 'en' });
  storage.updateSubscriptionRequest(r.id, { status: 'completed', ...extra });
  return r.id;
}
const get = id => storage.getSubscriptionRequest(id);
const state = id => billing.stateOf(get(id));
const qty = async s => (await stripe.subscriptions.retrieve(s.sub)).items.data[0].quantity;
async function approve(email, ids, opts = {}) {
  const q = await billing.quote(email, ids, opts.plan);
  return billing.approve(email, ids, { plan: opts.plan, at: q.at, key: q.key, startTrial: opts.startTrial });
}
const step = m => console.log('  ✓', m);

const scenarios = {
async monthly() {
  const m = await subscriber('monthly', { price: monthlyPriceId, count: 5, daysAgo: 10 });
  const [a, b, c, d, e] = m.items;
  let done = await billing.cancelItems(m.email, [a, b], 'sold');
  assert.equal(done.length, 2); assert.ok(done[0].until);
  assert.equal(await qty(m), 3); assert.equal(state(a), 'ending'); assert.equal(state(c), 'active');
  step('cancel 2 of 5: quantity 3, both monitored until the period ends');

  let r = await approve(m.email, [a]);
  assert.deepEqual([r.quote.changes[0].fromAmount, r.quote.changes[0].toAmount, r.quote.changes[0].proration.amount], [300, 400, 0]);
  assert.equal(await qty(m), 4); assert.equal(state(a), 'active');
  step('renew one before the period ends: $3 -> $4, nothing charged');

  const x = record(m.email);
  r = await approve(m.email, [x]);
  const change = r.quote.changes[0];
  assert.deepEqual([change.fromAmount, change.toAmount, change.proration.when], [400, 500, 'next_bill']);
  assert.equal(await qty(m), 5); assert.equal(state(x), 'active'); assert.equal(get(x).stripeSubscriptionId, m.sub);
  const pending = await stripe.invoiceItems.list({ customer: m.customer, pending: true });
  assert.equal(pending.data.reduce((n, i) => n + i.amount, 0), change.proration.amount);
  step(`add one: $4 -> $5, ${change.proration.amount}c pro rata on the next bill, exactly as quoted`);

  const again = await billing.quote(m.email, [x]);
  assert.equal(again.changes.length, 0);
  const dup = record(m.email, { folio: get(x).folio });
  assert.deepEqual((await billing.quote(m.email, [dup])).groups.duplicate, [dup]);
  step('approving twice or adding a duplicate changes nothing');

  const y = record(m.email);
  const stale = await billing.quote(m.email, [y]);
  await billing.cancelItems(m.email, [c]);
  await assert.rejects(billing.approve(m.email, [y], { at: stale.at, key: stale.key }), { code: 'quote_changed' });
  const twice = await billing.quote(m.email, [y]);
  const both = await Promise.allSettled([1, 2].map(() => billing.approve(m.email, [y], { at: twice.at, key: twice.key })));
  assert.deepEqual(both.map(z => z.status).sort(), ['fulfilled', 'rejected']); assert.equal(await qty(m), 5);
  step('an outdated quote is refused; a double click is charged once');

  await billing.cancelItems('someone-else@example.com', [d]);
  assert.equal(state(d), 'active');
  assert.equal((await billing.quote('someone-else@example.com', [a, d])).changes.length, 0);
  step("another person's ids are ignored");

  const end = Date.parse(get(b).endsAt) / 1000;
  await advance(m.clock, end + 2 * 3600);
  const inv = (await stripe.invoices.list({ customer: m.customer, limit: 10 })).data;
  const last = inv.sort((p, q2) => q2.created - p.created)[0];
  assert.ok(last.total > 500 && last.total < 700, `renewal total ${last.total}`);
  step(`next month's bill: $${last.total / 100} (5 items + the two pro rata parts)`);
  storage.updateSubscriptionRequest(b, { endsAt: new Date(Date.now() - 1000).toISOString() });
  await billing.processEndings();
  assert.equal(state(b), 'ended'); assert.equal(get(b).status, 'cancelled'); assert.equal(state(a), 'active');
  step('the cancelled item stops when its paid period is over');

},
async annual() {
  let r;
  const n = await subscriber('annual', { price: annualPriceId, count: 2, daysAgo: 182 });
  const z = record(n.email);
  const before = (await stripe.invoices.list({ customer: n.customer })).data.length;
  r = await approve(n.email, [z]);
  assert.equal(r.quote.changes[0].proration.when, 'today');
  const charged = (await stripe.invoices.list({ customer: n.customer })).data;
  assert.equal(charged.length, before + 1); assert.equal(charged[0].status, 'paid');
  assert.equal(charged[0].total, r.quote.changes[0].proration.amount);
  step(`add one: $20 -> $30 a year, $${charged[0].total / 100} charged today, exactly as quoted`);

  await billing.cancelItems(n.email, [...n.items, z], 'too_expensive');
  let s = await stripe.subscriptions.retrieve(n.sub);
  assert.equal(s.cancel_at_period_end, true); assert.equal(s.cancellation_details.feedback, 'too_expensive');
  assert.equal(state(z), 'ending');
  step('cancel all: Stripe subscription ends at period end');
  r = await approve(n.email, [z]);
  s = await stripe.subscriptions.retrieve(n.sub);
  assert.equal(s.cancel_at_period_end, false); assert.equal(s.items.data[0].quantity, 1); assert.equal(state(n.items[0]), 'ending');
  step('renew just one of them: quantity 1, the other two still end');
  await billing.cancelItems(n.email, [z]);
  const w = record(n.email);
  const count = (await stripe.invoices.list({ customer: n.customer })).data.length;
  r = await approve(n.email, [w]);
  s = await stripe.subscriptions.retrieve(n.sub);
  assert.equal(s.items.data[0].quantity, 1); assert.equal(s.cancel_at_period_end, false); assert.equal(state(z), 'ending');
  const latest = (await stripe.invoices.list({ customer: n.customer })).data;
  assert.equal(latest.length, count + 1); assert.equal(latest[0].total, r.quote.changes[0].proration.amount);
  step(`add a new one while everything is ending: only the new one is charged ($${latest[0].total / 100})`);

  const bad = await stripe.paymentMethods.attach('pm_card_chargeCustomerFail', { customer: n.customer });
  await stripe.subscriptions.update(n.sub, { default_payment_method: bad.id });
  const v = record(n.email);
  await assert.rejects(approve(n.email, [v]), { code: 'card_declined' });
  assert.equal(await qty(n), 1); assert.equal(state(v), 'ready');
  assert.equal((await stripe.invoices.list({ customer: n.customer, status: 'open' })).data.length, 0);
  step('declined card: nothing changes, no unpaid bill left behind');

},
async portal() {
  let r;
  const p = await subscriber('portal', { price: monthlyPriceId, count: 3, daysAgo: 3 });
  await stripe.subscriptions.update(p.sub, { cancel_at_period_end: true });
  await billing.quote(p.email, []);
  assert.ok(p.items.every(id => state(id) === 'ending'));
  await stripe.subscriptions.update(p.sub, { cancel_at_period_end: false });
  await billing.quote(p.email, []);
  assert.ok(p.items.every(id => state(id) === 'active')); assert.equal(await qty(p), 3);
  step('cancel, then renew, on Stripe: our records follow');

  const t1 = record(p.email, { confirmed: true, status: 'confirmed', trialStatus: 'trialing_nocard', trialEndsAt: billing.panamaDate(Date.now() + 20 * DAY * 1000) });
  r = await approve(p.email, [t1]);
  assert.equal(r.quote.later.count, 1); assert.equal(await qty(p), 3); assert.ok(get(t1).keepAfterTrial);
  storage.updateSubscriptionRequest(t1, { trialEndsAt: billing.panamaDate(Date.now() - DAY * 1000) });
  const converted = await billing.convertKeptTrials();
  assert.equal(converted.length, 1); assert.equal(await qty(p), 4); assert.equal(get(t1).stripeSubscriptionId, p.sub); assert.equal(state(t1), 'active');
  step('free trial approved in advance: free until it ends, then joins the subscription');

  await stripe.subscriptions.cancel(p.sub);
  await billing.quote(p.email, []);
  assert.ok(p.items.every(id => state(id) === 'ended'));
  r = await billing.quote(p.email, p.items, 'annual');
  assert.equal(r.checkout.ids.length, 3); assert.equal(r.checkout.amount, 3000);
  step('subscription gone: renewing goes through a new Stripe checkout');

},
async new() {
  const f1 = record('new@example.com'), f2 = record('new@example.com');
  let started = [];
  const q = await billing.quote('new@example.com', [f1, f2]);
  assert.deepEqual([q.groups.startTrial.length, q.checkout.ids.length], [1, 1]);
  await approve('new@example.com', [f1], { startTrial: id => started.push(id) });
  assert.deepEqual(started, [f1]);
  storage.updateSubscriptionRequest(f1, { confirmed: true, status: 'confirmed', trialStatus: 'trialing_nocard', trialEndsAt: billing.panamaDate(Date.now() + 90 * DAY * 1000) });
  await billing.cancelItems('new@example.com', [f1]);
  assert.equal(state(f1), 'ended'); assert.ok(billing.canResumeTrial(get(f1)));
  await approve('new@example.com', [f1]);
  assert.equal(state(f1), 'trial');
  step('first one free, second one pays; a stopped trial can be resumed');
}
};

try {
  console.log(`${part}: `);
  await scenarios[part]();
} catch (err) {
  console.error('\nFAILED:', err);
  process.exitCode = 1;
} finally {
  await Promise.all(clocks.map(id => stripe.testHelpers.testClocks.del(id).catch(() => {})));
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  process.exit();
}
