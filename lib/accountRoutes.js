/**
 * Client account pages and API (Dec 2026): /login, /account and /account/*.
 * Who is asking is decided only by the session (lib/accountAuth.js); every id sent by
 * the browser is matched against that person's own records in lib/billing.js.
 */
import path from 'path';
import * as storage from './introPipelineStorage.js';
import * as trials from './trials.js';
import * as auth from './accountAuth.js';
import * as billing from './billing.js';
import * as keep from './keepSelections.js';
import { displayNameFor } from './dailyScheduler.js';
import { createMultiCheckoutSession, createManageSession, getStripeClient, PRICING } from './stripe.js';
import { sendLoginCodeEmail, sendAccountChangedEmail, sendAccountCancelledEmail } from './email.js';
import { sendAdminAlertEmail } from './adminAlerts.js';

const SEARCHES_PER_HOUR = 30;
const baseUrl = () => process.env.API_BASE_URL || process.env.FRONTEND_URL || 'http://localhost:3000';
const ipOf = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
const clean = (v, max = 120) => String(v || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * deps: enqueueSearch(requestId), startNoCardTrial(requestId), activateSelection(selectionId, session),
 *       selectMatch(request, index), matchLabel(tipo, match)
 */
export function registerAccountRoutes(app, deps) {
  const page = file => (req, res) => res.sendFile(path.join(process.cwd(), 'public', file));

  app.get('/login', (req, res, next) => (auth.sessionEmail(req) ? res.redirect(303, '/account') : page('login.html')(req, res, next)));
  app.get('/account', (req, res, next) => (auth.sessionEmail(req) ? page('account.html')(req, res, next) : res.redirect(303, '/login')));

  // Signed link in our emails
  app.get('/account/open', (req, res) => {
    const { e, x, t } = req.query;
    const email = auth.normEmail(e);
    if (auth.verifyAccountLink(email, x, t)) {
      if (auth.sessionEmail(req) !== email) auth.startSession(res, email, { viaLink: true });
      return res.redirect(303, '/account');
    }
    return res.redirect(303, `/login?expired=1${auth.isEmail(email) ? `&e=${encodeURIComponent(email)}` : ''}`);
  });

  app.post('/account/login', async (req, res) => {
    const email = auth.normEmail(req.body?.email);
    if (req.body?.website) return res.json({ ok: true }); // hidden field: a bot
    if (!auth.isEmail(email)) return res.status(400).json({ ok: false, error: 'valid_email_required' });
    const code = auth.createCode(email, ipOf(req));
    if (!code) return res.status(429).json({ ok: false, error: 'too_many_requests' });
    const sent = await sendLoginCodeEmail({
      recipientEmail: email, language: req.body?.language, code,
      url: `${baseUrl()}/login#e=${encodeURIComponent(email)}&c=${code}` // after "#": never reaches server logs
    }).catch(() => false);
    return sent ? res.json({ ok: true }) : res.status(502).json({ ok: false, error: 'send_failed' });
  });

  app.post('/account/login/verify', (req, res) => {
    const email = auth.normEmail(req.body?.email);
    const result = auth.checkCode(email, req.body?.code);
    if (result !== 'ok') return res.status(400).json({ ok: false, error: result });
    auth.startSession(res, email);
    return res.json({ ok: true });
  });

  // ---- everything below needs a session ----
  const guarded = handler => async (req, res) => {
    const email = auth.sessionEmail(req);
    if (!email) return res.status(401).json({ ok: false, error: 'login_required' });
    res.set('Cache-Control', 'no-store');
    try {
      return await handler(req, res, email);
    } catch (err) {
      if (err instanceof billing.BillingError) return res.status(409).json({ ok: false, error: err.code });
      console.error(`[Account] ${req.method} ${req.path} failed:`, err.message);
      sendAdminAlertEmail({ subject: `Account page error: ${email}`, context: `${req.method} ${req.path}`, error: err }).catch(() => {});
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  };
  // Anything that changes the account: a session opened from an email link must enter a code first.
  const guardedChange = handler => guarded(async (req, res, email) => (auth.isVerified(req)
    ? handler(req, res, email)
    : res.status(403).json({ ok: false, error: 'code_required' })));
  const idsOf = req => (Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 1000) : []);

  app.post('/account/logout', (req, res) => { auth.endSession(req, res); res.json({ ok: true }); });

  app.get('/account/data', guarded(async (req, res, email) => {
    let records, subs = [], billingError = false;
    try {
      ({ records, subs } = await billing.withLock(email, () => billing.loadAccount(email)));
    } catch (err) {
      // Stripe unreachable: still show the list, but without billing actions.
      console.error('[Account] Could not load billing:', err.message);
      billingError = true;
      records = billing.recordsFor(email);
    }
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const shown = records.map(r => ({ r, state: billing.stateOf(r) })).filter(({ r, state }) =>
      state && (!['refine', 'no_match', 'error', 'searching'].includes(state) || (r.viaAccount && Date.parse(r.createdAt) > dayAgo)));
    // An old ended entry is noise once the same property is being monitored again.
    const liveKeys = new Set(shown.filter(x => ['active', 'ending', 'trial'].includes(x.state)).map(x => billing.identityKey(x.r)));
    const seenEnded = new Set();
    const items = shown.filter(({ r, state }) => {
      if (state !== 'ended') return true;
      const key = billing.identityKey(r);
      if (liveKeys.has(key) || seenEnded.has(key)) return false;
      seenEnded.add(key);
      return true;
    }).map(({ r, state }) => ({
      id: r.id, state, tipo: r.tipo, name: displayNameFor(r), owner: r.tipo === 'inmueble' ? (r.ownerName || null) : null,
      plan: r.plan || null, sub: r.stripeSubscriptionId || null, endsAt: r.endsAt ? billing.panamaDate(r.endsAt) : null, trialEndsAt: r.trialEndsAt || null,
      keepAfterTrial: !!r.keepAfterTrial, resumable: billing.canResumeTrial(r),
      duplicate: state === 'ready' && liveKeys.has(billing.identityKey(r)),
      matches: state === 'choose' ? (r.matches || []).map((m, i) => ({ index: i, label: deps.matchLabel(r.tipo, m) })) : undefined
    }));
    return res.json({
      ok: true, email, items, billingError, trialEligible: trials.isEmailEligible(email),
      language: records[0] ? (records[0].language === 'en' ? 'en' : 'es') : null,
      prices: { monthly: PRICING.monthly.amountCents, annual: PRICING.annual.amountCents },
      billing: subs.map(s => ({
        id: s.id, plan: s.plan, unit: s.unit, count: s.renewing, amount: s.renewing * s.unit, status: s.status,
        nextCharge: billing.panamaDate(s.periodEnd * 1000), card: s.card
      }))
    });
  }));

  // Search for a new property/entity (no emails: the page shows the result)
  app.post('/account/items', guardedChange(async (req, res, email) => {
    const b = req.body || {};
    const tipo = b.tipo;
    if (!['inmueble', 'mercantil', 'fundacion'].includes(tipo)) return res.status(400).json({ ok: false, error: 'valid_tipo_required' });
    const f = { folio: clean(b.folio, 40), codigo: clean(b.codigo, 20), ownerName: clean(b.ownerName), name: clean(b.name), ruc: clean(b.ruc, 60) };
    if (tipo === 'inmueble' ? !f.folio && !f.ownerName : !f.name && !f.ruc) return res.status(400).json({ ok: false, error: 'details_required' });
    const mine = billing.recordsFor(email);
    if (mine.filter(r => r.viaAccount && Date.now() - Date.parse(r.createdAt) < 3600000).length >= SEARCHES_PER_HOUR) {
      return res.status(429).json({ ok: false, error: 'too_many_requests' });
    }
    const prop = tipo === 'inmueble';
    const request = storage.createSubscriptionRequest({
      tipo, email: mine[0]?.email || email, language: b.language === 'en' ? 'en' : 'es',
      name: prop ? null : (f.name || null), ruc: prop ? null : (f.ruc || null),
      folio: prop ? (f.folio || null) : null, codigo: prop ? (f.codigo || null) : null, ownerName: prop ? (f.ownerName || null) : null
    });
    storage.updateSubscriptionRequest(request.id, { viaAccount: true, source: 'account', nickname: clean(b.nickname, 80) || null });
    deps.enqueueSearch(request.id);
    return res.json({ ok: true, id: request.id });
  }));

  app.post('/account/items/select', guardedChange(async (req, res, email) => {
    const r = billing.recordsFor(email).find(x => x.id === String(req.body?.id || ''));
    const index = Number(req.body?.index);
    if (!r || r.status !== 'needs_disambiguation' || !Array.isArray(r.matches) || !Number.isInteger(index) || !r.matches[index]) {
      return res.status(400).json({ ok: false, error: 'invalid_selection' });
    }
    deps.selectMatch(r, index);
    return res.json({ ok: true });
  }));

  app.post('/account/quote', guarded(async (req, res, email) => {
    const quote = await billing.quote(email, idsOf(req), req.body?.plan);
    return res.json({ ok: true, quote });
  }));

  app.post('/account/approve', guardedChange(async (req, res, email) => {
    const { plan, at, key } = req.body || {};
    const language = req.body?.language === 'en' ? 'en' : 'es';
    const { quote, needsCheckout } = await billing.approve(email, idsOf(req), { plan, at, key, startTrial: deps.startNoCardTrial });
    const g = quote.groups;
    const names = [...g.add, ...g.undo, ...g.resumeTrial, ...g.keepLater].filter(id => !quote.checkout || g.undo.includes(id) || g.resumeTrial.includes(id)).map(id => quote.names[id]);
    if (names.length) {
      sendAccountChangedEmail({ recipientEmail: email, language, names, changes: quote.changes, later: quote.later, accountUrl: auth.accountUrlFor(email) })
        .catch(err => console.error('[Account] Confirmation email failed:', err.message));
    }
    if (!needsCheckout) return res.json({ ok: true, done: names.length + g.startTrial.length });

    const c = quote.checkout;
    let trialEnd = null; // Stripe needs the first charge to be at least 48h away
    if (c.firstCharge) {
      const end = Math.floor(Date.parse(`${c.firstCharge}T23:59:00-05:00`) / 1000);
      if (end - Date.now() / 1000 > 49 * 3600) trialEnd = end;
    }
    const selectionId = keep.createSelection({ email, ids: c.ids, plan: c.plan, later: c.later });
    const session = await createMultiCheckoutSession({
      email, language, plan: c.plan, quantity: c.ids.length, selectionId, trialEnd,
      successUrl: `${baseUrl()}/account/paid?selection=${selectionId}&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${baseUrl()}/account`
    });
    return res.json({ ok: true, url: session.url });
  }));

  app.get('/account/paid', async (req, res) => {
    const selectionId = String(req.query.selection || '');
    try {
      const session = await getStripeClient().checkout.sessions.retrieve(String(req.query.session_id || ''));
      const done = session.status === 'complete' && ['paid', 'no_payment_required'].includes(session.payment_status);
      if (done && session.metadata?.selectionId === selectionId) {
        await deps.activateSelection(selectionId, session);
        return res.redirect(303, '/account?result=paid');
      }
    } catch (err) {
      console.error('[Account] Return from checkout failed:', err.message); // the webhook still activates it
    }
    return res.redirect(303, '/account');
  });

  app.post('/account/cancel', guardedChange(async (req, res, email) => {
    const done = await billing.cancelItems(email, idsOf(req), req.body?.reason);
    if (done.length) {
      sendAccountCancelledEmail({ recipientEmail: email, language: req.body?.language, items: done, accountUrl: auth.accountUrlFor(email) })
        .catch(err => console.error('[Account] Cancellation email failed:', err.message));
    }
    return res.json({ ok: true, done });
  }));

  // Stripe's own page: change card, see invoices
  app.post('/account/portal', guardedChange(async (req, res, email) => {
    const r = billing.recordsFor(email).find(x => x.stripeCustomerId && x.stripeSubscriptionId === String(req.body?.sub || ''));
    if (!r) return res.status(404).json({ ok: false, error: 'not_found' });
    return res.json({ ok: true, url: await createManageSession(r.stripeCustomerId, req.body?.language, `${baseUrl()}/account`) });
  }));
}
