/**
 * Per-item cancel / renew / add for the client account page (Dec 2026).
 *
 * One Stripe subscription can cover many properties/entities: its quantity is the number
 * of items that will RENEW. Rules:
 *  - Cancel one paid item: quantity goes down now with no refund, and we keep monitoring
 *    it until the period already paid for ends (record.endsAt). Cancelling the last one
 *    sets the whole Stripe subscription to cancel at period end.
 *  - Renew before endsAt: quantity goes back up at no charge (that period was paid).
 *  - Add an item (new, or one that already ended): quantity goes up on the card on file.
 *    The rest of the current period is charged pro rata: on the next bill for monthly
 *    plans (a few cents), right away for annual plans.
 *  - Free-trial item kept in advance (record.keepAfterTrial): joins the subscription the
 *    day its trial ends.
 *  - No Stripe subscription yet: one Stripe checkout (lib/keepSelections.js), as on /keep.
 *
 * Every change is quoted first; approving sends back the quote's key, and it is refused
 * if anything changed meanwhile, so nobody is billed an amount they didn't see.
 */
import crypto from 'crypto';
import * as storage from './introPipelineStorage.js';
import * as trials from './trials.js';
import { getStripeClient, PRICING } from './stripe.js';
import { scheduleDailyJob, stopDailyJob, displayNameFor } from './dailyScheduler.js';

const norm = v => String(v || '').trim().toLowerCase();
export const panamaDate = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Panama' });
const isLive = r => r.confirmed === true && r.status === 'confirmed';

export class BillingError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

// One change at a time per subscriber (double clicks, two open tabs, the daily job).
const locks = new Map();
export function withLock(email, fn) {
  const key = norm(email);
  const run = (locks.get(key) || Promise.resolve()).catch(() => {}).then(fn);
  const settled = run.catch(() => {}).then(() => { if (locks.get(key) === settled) locks.delete(key); });
  locks.set(key, settled);
  return run;
}

export function recordsFor(email) {
  return storage.listSubscriptionRequests().filter(r => norm(r.email) === norm(email));
}

/** active | ending | trial | ended | ready | choose | searching | refine | no_match | error | null (not shown) */
export function stateOf(r) {
  if (isLive(r)) {
    if (r.stripeSubscriptionId) return !r.endsAt ? 'active' : Date.parse(r.endsAt) > Date.now() ? 'ending' : 'ended';
    if (r.trialStatus === 'trialing_nocard' && r.trialEndsAt) return r.trialEndsAt >= panamaDate() ? 'trial' : 'ended';
    return 'active';
  }
  if (r.status === 'cancelled') return r.confirmedAt || r.stripeSubscriptionId || r.trialStatus ? 'ended' : null;
  return {
    completed: 'ready', needs_disambiguation: 'choose', needs_refinement: 'refine',
    no_match: 'no_match', error: 'error', pending: 'searching', processing: 'searching'
  }[r.status] || null;
}

/** Same registry record, however it was signed up. */
export function identityKey(r) {
  if (r.tipo === 'inmueble') return `f|${norm(r.folio)}|${norm(r.codigo)}`;
  return `e|${norm(r.ruc) || norm(r.folio) || norm(r.name || r.nameOrFolio)}`;
}

/** An unused free trial the person stopped early can simply be resumed. */
export function canResumeTrial(r) {
  return r.status === 'cancelled' && r.trialStatus === 'trialing_nocard' && !r.stripeSubscriptionId && r.trialEndsAt >= panamaDate();
}

export function stopRecord(id, extra = {}) {
  stopDailyJob(id);
  return storage.updateSubscriptionRequest(id, { scheduled: false, status: 'cancelled', cancelledAt: new Date().toISOString(), ...extra });
}

function activate(id, updates) {
  storage.updateSubscriptionRequest(id, { cancelledAt: null, endsAt: null, cancelReason: null, keepAfterTrial: null, ...updates });
  scheduleDailyJob(storage.confirmSubscription(id, true));
}

// ---------------------------------------------------------------- Stripe state

function viewOf(sub) {
  const item = sub.items.data[0];
  const card = sub.default_payment_method?.card || sub.customer?.invoice_settings?.default_payment_method?.card || null;
  const periodEnd = item.current_period_end || sub.current_period_end;
  const byDate = !!sub.cancel_at && !sub.cancel_at_period_end;
  return {
    id: sub.id, customer: sub.customer?.id || sub.customer, itemId: item.id, status: sub.status,
    dead: ['canceled', 'incomplete_expired'].includes(sub.status),
    canAdd: ['active', 'trialing'].includes(sub.status),
    cancelling: !!sub.cancel_at_period_end || byDate, cancelByDate: byDate,
    currency: item.price.currency, paymentMethod: sub.default_payment_method?.id || null,
    plan: item.price.recurring?.interval === 'year' ? 'annual' : 'monthly',
    unit: item.price.unit_amount, qty: item.quantity,
    periodStart: item.current_period_start || sub.current_period_start,
    periodEnd: byDate ? sub.cancel_at : periodEnd,
    card: card ? { brand: card.brand, last4: card.last4 } : null
  };
}

/**
 * Reads the subscriber's records and Stripe subscriptions and brings our records in line
 * with anything done directly in Stripe (cancelled or renewed in Stripe's own page).
 * Call inside withLock.
 */
export async function loadAccount(email) {
  const stripe = getStripeClient();
  const paid = recordsFor(email).filter(r => isLive(r) && r.stripeSubscriptionId);
  const ids = [...new Set(paid.map(r => r.stripeSubscriptionId))];
  const subs = await Promise.all(ids.map(async id => viewOf(await stripe.subscriptions.retrieve(id, {
    expand: ['default_payment_method', 'customer.invoice_settings.default_payment_method']
  }))));
  for (const sub of subs) {
    const items = paid.filter(r => r.stripeSubscriptionId === sub.id);
    if (sub.dead) {
      for (const r of items) stopRecord(r.id);
    } else if (sub.cancelling) {
      for (const r of items) if (!r.endsAt) storage.updateSubscriptionRequest(r.id, { endsAt: new Date(sub.periodEnd * 1000).toISOString() });
    } else if (items.every(r => r.endsAt)) {
      // We only mark every item as ending when Stripe is set to cancel, so this person
      // pressed "renew" on Stripe's page: keep them all, and bill for all of them.
      if (sub.qty !== items.length) {
        await stripe.subscriptions.update(sub.id, { items: [{ id: sub.itemId, quantity: items.length }], proration_behavior: 'none' });
        sub.qty = items.length;
      }
      for (const r of items) storage.updateSubscriptionRequest(r.id, { endsAt: null, cancelReason: null });
    }
  }
  const records = recordsFor(email);
  const alive = subs.filter(s => !s.dead);
  for (const s of alive) s.renewing = records.filter(r => r.stripeSubscriptionId === s.id && stateOf(r) === 'active').length;
  return { email, records, subs: alive };
}

/** The Stripe subscription new items join: the biggest one in good standing. */
function targetSub(subs) {
  return subs.filter(s => s.canAdd).sort((a, b) => (a.cancelling - b.cancelling) || (b.renewing - a.renewing))[0] || null;
}

/** How the rest of the current period is charged for `add` new items. */
function prorationFor(sub, add, at) {
  if (!add || sub.status === 'trialing') return { amount: 0, when: 'none' };
  const left = Math.max(0, sub.periodEnd - at) / (sub.periodEnd - sub.periodStart);
  const amount = Math.round(sub.unit * add * left);
  // Stripe can't charge a card less than 50 cents on its own: those go on the next bill.
  return { amount, when: sub.plan === 'annual' && amount >= 50 ? 'today' : 'next_bill' };
}

// ---------------------------------------------------------------- quote + approve

function buildQuote(account, ids, { plan, at }) {
  const byId = new Map(account.records.map(r => [r.id, r]));
  const g = { undo: [], resumeTrial: [], startTrial: [], keepLater: [], add: [], duplicate: [] };
  const monitored = new Set(account.records.filter(r => ['active', 'ending', 'trial'].includes(stateOf(r))).map(identityKey));
  let trialFree = trials.isEmailEligible(account.email);
  for (const id of [...new Set(ids.map(String))]) {
    const r = byId.get(id);
    const state = r && stateOf(r);
    if (state === 'ending') g.undo.push(id);
    else if (state === 'trial') { if (!r.keepAfterTrial) g.keepLater.push(id); }
    else if (state === 'ended' || state === 'ready') {
      if (monitored.has(identityKey(r))) { g.duplicate.push(id); continue; }
      monitored.add(identityKey(r));
      if (canResumeTrial(r)) g.resumeTrial.push(id);
      else if (state === 'ready' && trialFree) { g.startTrial.push(id); trialFree = false; }
      else g.add.push(id);
    }
  }

  const target = targetSub(account.subs);
  const blocked = !target && account.subs.length > 0 && (g.add.length || g.keepLater.length)
    ? 'payment_problem' : null; // a subscription exists but its card is failing: fix that first
  let checkout = null;
  if (!target && !blocked && (g.add.length || g.keepLater.length)) {
    const now = g.add.length ? g.add : g.keepLater;
    const p = PRICING[plan === 'annual' ? 'annual' : 'monthly'];
    const firstCharge = g.add.length ? null : now.map(id => byId.get(id).trialEndsAt).sort()[0];
    checkout = { ids: now, later: g.add.length ? g.keepLater : [], plan: plan === 'annual' ? 'annual' : 'monthly', amount: p.amountCents * now.length, unit: p.amountCents, firstCharge };
  }

  const changes = [];
  for (const sub of account.subs) {
    const undo = g.undo.filter(id => byId.get(id).stripeSubscriptionId === sub.id).length;
    const add = !checkout && !blocked && sub === target ? g.add.length : 0;
    if (!undo && !add) continue;
    const base = sub.renewing + undo;
    changes.push({
      sub: sub.id, plan: sub.plan, undo, add, base, to: base + add,
      fromAmount: sub.renewing * sub.unit, toAmount: (base + add) * sub.unit,
      proration: prorationFor(sub, add, at), nextCharge: panamaDate(sub.periodEnd * 1000), card: sub.card
    });
  }
  changes.sort((a, b) => b.add - a.add); // the only step a card can refuse goes first
  const later = !checkout && !blocked && g.keepLater.length
    ? { count: g.keepLater.length, from: g.keepLater.map(id => byId.get(id).trialEndsAt).sort()[0], plan: target.plan, unit: target.unit, card: target.card, sub: target.id }
    : null;
  const quote = { groups: g, changes, later, checkout, blocked, at };
  quote.key = crypto.createHash('sha256').update(JSON.stringify(quote)).digest('hex').slice(0, 32);
  quote.names = Object.fromEntries(ids.filter(id => byId.has(String(id))).map(id => [id, displayNameFor(byId.get(String(id)))]));
  return quote;
}

export function quote(email, ids, plan) {
  return withLock(email, async () => buildQuote(await loadAccount(email), ids, { plan, at: Math.floor(Date.now() / 1000) }));
}

/**
 * Puts `change` on Stripe. Throws BillingError('card_declined') if an immediate charge
 * fails, leaving the subscription as it was.
 *
 * The pro rata part is our own invoice line, not Stripe's proration: for newer ("flexible")
 * subscriptions Stripe prorates against what was originally billed, so after a cancellation
 * in the same period it would charge less than quoted, or even credit the cancelled items.
 */
async function applyToStripe(sub, change, at, key) {
  const stripe = getStripeClient();
  const opts = step => (key ? { idempotencyKey: `acct-${key}-${sub.id}-${step}` } : undefined);
  const { amount, when } = change.proration;
  await stripe.subscriptions.update(sub.id, {
    items: [{ id: sub.itemId, quantity: change.to }],
    proration_behavior: 'none',
    ...(sub.cancelByDate ? { cancel_at: '' } : { cancel_at_period_end: false })
  }, opts('quantity'));
  if (!amount) return;

  const line = {
    customer: sub.customer, amount, currency: sub.currency,
    description: `${change.add} × agregadas: resto del período actual / added: rest of the current period`
  };
  let invoice = null;
  try {
    if (when === 'next_bill') {
      await stripe.invoiceItems.create({ ...line, subscription: sub.id }, opts('line'));
      return;
    }
    invoice = await stripe.invoices.create({
      customer: sub.customer, collection_method: 'charge_automatically', auto_advance: false,
      pending_invoice_items_behavior: 'exclude',
      ...(sub.paymentMethod ? { default_payment_method: sub.paymentMethod } : {}),
      metadata: { atlasSubscription: sub.id, reason: 'items added mid-period' }
    }, opts('invoice'));
    await stripe.invoiceItems.create({ ...line, invoice: invoice.id }, opts('line'));
    await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false });
    const paid = await stripe.invoices.pay(invoice.id);
    if (paid.status !== 'paid') throw new BillingError('card_declined');
  } catch (err) {
    // Not charged: undo everything, so the person is exactly where they started.
    if (invoice) {
      const current = await stripe.invoices.retrieve(invoice.id).catch(() => null);
      if (current?.status === 'paid') return; // the charge did go through; only the answer was lost
      await (current?.status === 'draft' ? stripe.invoices.del(invoice.id) : stripe.invoices.voidInvoice(invoice.id))
        .catch(e => console.error(`[Billing] Could not void ${invoice.id}:`, e.message));
    }
    await stripe.subscriptions.update(sub.id, {
      items: [{ id: sub.itemId, quantity: sub.qty }], proration_behavior: 'none',
      ...(sub.cancelByDate ? { cancel_at: sub.periodEnd } : { cancel_at_period_end: sub.cancelling })
    });
    if (err?.type === 'StripeCardError') throw new BillingError('card_declined', err.message);
    throw err;
  }
}

function attach(r, sub, extra = {}) {
  const trialStatus = r.trialStatus === 'expired' ? 'converted_after_expiry'
    : r.trialStatus === 'trialing_nocard' ? 'converted' : (r.trialStatus || 'none');
  trials.recordEmail(r.email);
  activate(r.id, { stripeCustomerId: sub.customer, stripeSubscriptionId: sub.id, plan: sub.plan, trialStatus, ...extra });
}

/**
 * Carries out an approved quote. startTrial(id) activates a first-time free trial.
 * @returns {{ quote, needsCheckout: boolean }} needsCheckout: the caller opens Stripe
 *   checkout for quote.checkout (nothing in it has been charged or activated).
 */
export function approve(email, ids, { plan, at, key, startTrial }) {
  return withLock(email, async () => {
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isInteger(at) || at > now + 5 || at < now - 3600) throw new BillingError('quote_changed');
    const account = await loadAccount(email);
    const q = buildQuote(account, ids, { plan, at });
    if (q.key !== key) throw new BillingError('quote_changed');
    if (q.blocked) throw new BillingError(q.blocked);
    const byId = new Map(account.records.map(r => [r.id, r]));
    const approvedAt = new Date().toISOString();

    for (const change of q.changes) {
      const sub = account.subs.find(s => s.id === change.sub);
      await applyToStripe(sub, change, at, key);
      for (const id of q.groups.undo) {
        if (byId.get(id).stripeSubscriptionId === sub.id) storage.updateSubscriptionRequest(id, { endsAt: null, cancelReason: null });
      }
      if (change.add) {
        for (const id of q.groups.add) attach(byId.get(id), sub, { billingApproval: { at: approvedAt, from: change.fromAmount, to: change.toAmount, plan: sub.plan } });
      }
      console.log(`[Billing] ${sub.id}: ${change.fromAmount / 100} -> ${change.toAmount / 100} ${sub.plan} (${change.add} added, ${change.undo} renewed).`);
    }
    if (q.later) for (const id of q.groups.keepLater) storage.updateSubscriptionRequest(id, { keepAfterTrial: approvedAt });
    for (const id of q.groups.resumeTrial) activate(id, {});
    for (const id of q.groups.startTrial) startTrial(id);
    return { quote: q, needsCheckout: !!q.checkout };
  });
}

// ---------------------------------------------------------------- cancel

const STRIPE_FEEDBACK = { too_expensive: 'too_expensive', unused: 'unused', sold: 'other', other: 'other' };

/**
 * Cancels the given items. Paid ones stay monitored until the end of the paid period;
 * a kept-in-advance free trial goes back to a plain trial; other free trials stop now;
 * unfinished signups are dismissed.
 * @returns {Array<{ id, name, until: string|null }>} until: YYYY-MM-DD, null = stopped now
 */
export function cancelItems(email, ids, reason) {
  return withLock(email, async () => {
    const stripe = getStripeClient();
    const cancelReason = STRIPE_FEEDBACK[reason] ? reason : null;
    const account = await loadAccount(email);
    const chosen = new Set(ids.map(String));
    const picked = account.records.filter(r => chosen.has(r.id));
    const done = [];

    for (const sub of account.subs) {
      const items = picked.filter(r => r.stripeSubscriptionId === sub.id && stateOf(r) === 'active');
      if (!items.length) continue;
      const remaining = sub.renewing - items.length;
      if (remaining > 0) {
        await stripe.subscriptions.update(sub.id, { items: [{ id: sub.itemId, quantity: remaining }], proration_behavior: 'none' });
      } else {
        await stripe.subscriptions.update(sub.id, {
          cancel_at_period_end: true,
          ...(cancelReason ? { cancellation_details: { feedback: STRIPE_FEEDBACK[cancelReason], ...(cancelReason === 'sold' ? { comment: 'Sold it / no longer owns it' } : {}) } } : {})
        });
      }
      const endsAt = new Date(sub.periodEnd * 1000).toISOString();
      for (const r of items) {
        storage.updateSubscriptionRequest(r.id, { endsAt, cancelReason });
        done.push({ id: r.id, name: displayNameFor(r), until: panamaDate(endsAt) });
      }
      console.log(`[Billing] ${sub.id}: ${items.length} item(s) cancelled, ${remaining} keep renewing.`);
    }

    for (const r of picked) {
      const state = stateOf(r);
      if (state === 'trial' && r.keepAfterTrial) {
        storage.updateSubscriptionRequest(r.id, { keepAfterTrial: null });
        done.push({ id: r.id, name: displayNameFor(r), until: r.trialEndsAt });
      } else if (state === 'trial' || (state === 'active' && !r.stripeSubscriptionId)) {
        stopRecord(r.id, { cancelReason });
        done.push({ id: r.id, name: displayNameFor(r), until: null });
      } else if (['ready', 'choose', 'refine', 'no_match', 'error'].includes(state)) {
        storage.updateSubscriptionRequest(r.id, { status: 'rejected' });
      }
    }
    return done;
  });
}

// ---------------------------------------------------------------- daily job

/** Stops cancelled items whose paid period is over. */
export async function processEndings() {
  const due = () => storage.listSubscriptionRequests().filter(r => isLive(r) && r.stripeSubscriptionId && r.endsAt && Date.parse(r.endsAt) <= Date.now());
  for (const email of new Set(due().map(r => norm(r.email)))) {
    try {
      await withLock(email, async () => {
        await loadAccount(email); // un-marks items the person renewed on Stripe's own page
        for (const r of due().filter(x => norm(x.email) === email)) {
          stopRecord(r.id);
          console.log(`[Billing] ${r.id}: paid period over, monitoring stopped.`);
        }
      });
    } catch (err) {
      console.error(`[Billing] Could not process endings for ${email}:`, err.message);
    }
  }
}

/**
 * Trials that ended and were approved to continue: join the subscriber's subscription.
 * Anything that can't be billed loses its mark and follows the normal "trial ended" path.
 * @returns {Array<{ email, language, names, change }>} for the confirmation emails
 */
export async function convertKeptTrials() {
  const today = panamaDate();
  const due = storage.listSubscriptionRequests().filter(r => isLive(r) && r.keepAfterTrial && !r.stripeSubscriptionId && r.trialEndsAt < today);
  const results = [];
  for (const email of new Set(due.map(r => norm(r.email)))) {
    const ids = due.filter(r => norm(r.email) === email).map(r => r.id);
    try {
      await withLock(email, async () => {
        const at = Math.floor(Date.now() / 1000);
        const account = await loadAccount(email);
        const records = account.records.filter(r => ids.includes(r.id) && r.keepAfterTrial && !r.stripeSubscriptionId);
        const sub = targetSub(account.subs);
        if (!sub || !records.length) throw new BillingError('no_subscription');
        const change = {
          add: records.length, undo: 0, base: sub.renewing, to: sub.renewing + records.length, plan: sub.plan,
          fromAmount: sub.renewing * sub.unit, toAmount: (sub.renewing + records.length) * sub.unit,
          proration: prorationFor(sub, records.length, at), nextCharge: panamaDate(sub.periodEnd * 1000), card: sub.card
        };
        await applyToStripe(sub, change, at, null);
        for (const r of records) attach(r, sub);
        results.push({ email: records[0].email, language: records[0].language, names: records.map(displayNameFor), change });
      });
    } catch (err) {
      console.error(`[Billing] Kept trials for ${email} could not join the subscription:`, err.message);
      // A connection problem is retried tomorrow; a refused card or no subscription is final.
      if (err instanceof BillingError) for (const id of ids) storage.updateSubscriptionRequest(id, { keepAfterTrial: null });
    }
  }
  return results;
}
