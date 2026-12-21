/**
 * Daily Scheduler - Non-blocking scheduled job system
 *
 * This module handles scheduling and running daily jobs for subscriptions.
 * All jobs run asynchronously and do NOT block the API or event loop:
 * - Scheduled jobs (cron) use setImmediate() to run in background
 * - Immediate jobs are fire-and-forget with error handling
 * - All operations are async and non-blocking
 *
 * The API remains fully responsive while jobs run in the background.
 *
 * Each run pulls a full record (see lib/entityRecordExtraction.js /
 * lib/propertyRecordExtraction.js), compares it against the subscription's
 * most recent saved snapshot (lib/snapshotStore.js, keyed by subscription ID),
 * renders today's PDF with any changed Prelación rows highlighted
 * (lib/pdfReport.js), saves today's snapshot, and emails the subscriber either
 * a "no changes" or "something changed" update (lib/email.js).
 */

import cron from 'node-cron';
import { getPuppeteerLib } from './puppet.js';
import * as auth from './auth.js';
import { extractEntityFullRecord } from './entityRecordExtraction.js';
import { extractPropertyFullRecord } from './propertyRecordExtraction.js';
import { searchPropertyMatches } from './propertySearch.js';
import { renderRecordToPdf } from './pdfReport.js';
import { compareRecords, describeChangesPlainLanguage, highlightsFor } from './changeDetection.js';
import * as snapshots from './snapshotStore.js';
import * as digestState from './digestState.js';
import * as storage from './introPipelineStorage.js';
import * as rpAccounts from './rpAccounts.js';
import { startRetentionPurge } from './retention.js';
import { sendDigestEmail, sendTrialEndingEmail, sendNoCardTrialEmail, sendCheckDelayedEmail, sendKeepChoiceEmail, sendAccountChangedEmail } from './email.js';
import { keepUrlFor } from './keepSelections.js';
import { accountUrlFor } from './accountAuth.js';
import { processEndings, convertKeptTrials } from './billing.js';
import { getStripeClient, PRICING } from './stripe.js';
import { sendCheckFailuresAlert } from './adminAlerts.js';
import * as checkFailures from './checkFailures.js';

// Store active cron jobs
const activeJobs = new Map(); // requestId -> cronTask
// Store job metadata for listing
const jobMetadata = new Map(); // requestId -> { subscription, runTime, isTest, scheduledAt }

// Optional hook: when set, scheduled jobs will enqueue work elsewhere (e.g. API job queue)
// so that all jobs can be serialized.
let enqueueRunHandler = null; // async (subscription, meta) => void

export function setEnqueueRunHandler(fn) {
  enqueueRunHandler = typeof fn === 'function' ? fn : null;
}

// ---------------------------------------------------------------------------
// Self-healing catch-up checker.
//
// node-cron cannot be fully trusted as the only trigger: on 2026-09-15, a real
// subscription's 19:00 job was registered at boot (confirmed in the log), the
// server ran continuously through and well past 19:00, and the job simply never
// fired — no error, nothing in the logs, node-cron itself tested fine in
// isolation immediately afterward. This is a documented class of node-cron
// failure (see CLAUDE.md) — an in-memory scheduler with no built-in monitoring
// can silently miss a fire.
//
// Rather than trust a timer callback fired, this checker periodically looks at
// real state — "does today's snapshot already exist for this subscription?" —
// and runs the job itself if it's overdue. This self-corrects a missed cron
// fire within CHECK_INTERVAL_MS, and also covers the separate case of the
// server being down at the scheduled time entirely. node-cron is kept as the
// first-attempt, near-exact-time trigger since it's cheap and usually fine;
// this is the safety net that makes correctness not depend on it working.
// ---------------------------------------------------------------------------
const CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const runningIds = new Set(); // subscription ids currently mid-run, from either trigger path
let selfHealingHandle = null;

function currentPanamaTimeParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    // hourCycle 'h23' (not hour12:false): with hour12:false, midnight comes back as
    // hour 24, which made the catch-up checker treat 00:00–00:59 as "past 19:00" and
    // run every daily check just after midnight instead of at 19:00.
    timeZone: 'America/Panama', hourCycle: 'h23', hour: '2-digit', minute: '2-digit'
  }).formatToParts(now);
  return {
    hour: Number(parts.find(p => p.type === 'hour').value),
    minute: Number(parts.find(p => p.type === 'minute').value)
  };
}

function isPastRunTime(runTime) {
  const [h, m] = runTime.split(':').map(Number);
  const { hour, minute } = currentPanamaTimeParts();
  return hour > h || (hour === h && minute >= m);
}

/** Shared execution path for both the cron trigger and the catch-up checker, guarded against double-running. */
async function runSubscriptionNow(subscription, meta) {
  if (runningIds.has(subscription.id)) {
    console.log(`[Scheduler] Skipping trigger for ${subscription.id} — a run is already in progress.`);
    return;
  }
  runningIds.add(subscription.id);
  const jobStartTime = Date.now();
  try {
    console.log(`[Scheduler] Starting job for subscription ${subscription.id} (source: ${meta.source})...`);
    if (enqueueRunHandler) {
      await enqueueRunHandler(subscription, meta);
    } else if (subscription.tipo === 'inmueble') {
      await runPropertyIntelDaily(subscription);
    } else {
      await runFincaDaily(subscription);
    }
    const elapsed = Date.now() - jobStartTime;
    console.log(`[Scheduler] ✅ Completed job for subscription ${subscription.id} in ${elapsed}ms (source: ${meta.source})`);
  } catch (error) {
    const elapsed = Date.now() - jobStartTime;
    console.error(`[Scheduler] ❌ Job failed for subscription ${subscription.id} after ${elapsed}ms (source: ${meta.source}):`, error);
  } finally {
    runningIds.delete(subscription.id);
  }
}

async function checkAndRunDueJobs() {
  await flushFailureNotices().catch(err => console.error('[Scheduler] Failure notice flush failed:', err));
  const today = snapshots.todayDateString();
  for (const meta of jobMetadata.values()) {
    if (meta.isTest) continue;
    const subscription = meta.subscription;
    if (runningIds.has(subscription.id)) continue;
    const latest = snapshots.getLatestSnapshot(subscription.id);
    if (latest && latest.dateStr === today) continue; // already ran today
    // A failed check waits an hour before the next try (it used to retry every 15
    // minutes and email each time) — and keeps retrying past midnight until it succeeds.
    if (checkFailures.inBackoff(subscription.id)) continue;
    if (!isPastRunTime(meta.runTime) && !checkFailures.getFailure(subscription.id)) continue; // not due yet
    console.log(`[Scheduler] Catch-up: subscription ${subscription.id} hasn't run today and its time (${meta.runTime}) has passed — running now.`);
    // Fire and forget — runSubscriptionNow handles its own errors/logging.
    runSubscriptionNow(subscription, { source: 'catchup', runTime: meta.runTime });
  }
}

/** Starts the periodic self-healing check. Safe to call multiple times — only sets up once. */
export function startSelfHealingChecker() {
  if (selfHealingHandle) return;
  selfHealingHandle = setInterval(() => {
    checkAndRunDueJobs().catch(err => console.error('[Scheduler] Catch-up check failed:', err));
  }, CHECK_INTERVAL_MS);
  // Also check shortly after startup, in case the server started after today's runTime already passed
  // (e.g. a restart at 20:00 for a subscription scheduled at 19:00).
  setTimeout(() => {
    checkAndRunDueJobs().catch(err => console.error('[Scheduler] Initial catch-up check failed:', err));
  }, 30 * 1000);
  console.log(`[Scheduler] Self-healing catch-up checker started (every ${CHECK_INTERVAL_MS / 60000} min).`);
}

// forceFreshLogin: skip the saved-session shortcut and log in with whichever account
// rpAccounts currently points at. Needed on a retry after switching accounts — the
// saved session cookies are for a single shared session (not per-account), so reusing
// them here could silently keep using the account that just failed.
async function loginAndGetPage(browser, { forceFreshLogin = false } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  let loggedIn = false;
  if (!forceFreshLogin) {
    await auth.restoreSessionCookies(page);
    loggedIn = await auth.isLoggedIn(page);
  }
  if (!loggedIn) {
    const account = rpAccounts.getCurrentAccount();
    loggedIn = await auth.performLogin(page, account);
    if (!loggedIn) {
      const diag = auth.getLastLoginDiagnostics ? auth.getLastLoginDiagnostics() : null;
      const diagStr = diag
        ? ` [captcha plugin: ${diag.pluginLoaded === null ? 'unknown' : (diag.pluginLoaded ? 'loaded' : 'NOT LOADED')}, checkbox auto-verified: ${diag.verifiedViaCheckbox}, solve attempts: ${JSON.stringify(diag.solveAttempts)}]`
        : '';
      throw new Error(`Registro Público login failed (account: ${account.username})${diagStr}`);
    }
    await auth.saveSessionCookies(page);
  }
  return page;
}

/** Signed link to the subscriber's "My subscriptions" page. Only for emails sent to them. */
export function manageUrlFor(subscription) {
  return subscription?.email ? accountUrlFor(subscription.email) : null;
}

/** Attachment name, e.g. "FUNDACION THELMA - Registro Publico revision 2026-10-05.pdf" or "Finca 33372 - …". */
export function pdfFileNameFor(subscription, dateStr) {
  const base = subscription.tipo === 'inmueble'
    ? `Finca ${subscription.folio}`
    : (subscription.name || subscription.nameOrFolio || `RUC ${subscription.ruc}`);
  const safe = String(base).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${safe} - Registro Publico revision ${dateStr}.pdf`;
}

export function displayNameFor(subscription) {
  const official = subscription.tipo === 'inmueble'
    ? `Folio ${subscription.folio}${subscription.codigo ? ` / Código ${subscription.codigo}` : ''}`
    : (subscription.name || subscription.nameOrFolio || `RUC ${subscription.ruc}`);
  // Owner's own nickname (bulk signups), e.g. "Rumbo Nuevo Lote 1 (Folio 30448141 / Código 8606)"
  return subscription.nickname ? `${subscription.nickname} (${official})` : official;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const MONITORING_MAX_ATTEMPTS = 2; // one retry — covers a brief connectivity drop (known issue, see CLAUDE.md)
const MONITORING_RETRY_DELAY_MS = 15 * 1000;

/**
 * Runs one attempt of a monitoring check: fresh browser, login, extract -> compare ->
 * render PDF -> save snapshot. Throws on any failure — the caller (runMonitoringCheck)
 * is what handles retries/alerting.
 *
 * Does NOT email the subscriber directly (that used to happen here, one email per
 * subscription) — sending is now a separate step, runDailyDigestDispatch below, which
 * groups every subscription sharing a recipient email into one combined update and
 * applies the routine-update frequency gate. This function's job is just to make sure
 * today's snapshot/PDF exist; the dispatcher reads them back later the same day.
 */
async function runMonitoringCheckOnce(subscription, extractFn, displayName, dateStr, forceFreshLogin = false) {
  const puppeteerLib = await getPuppeteerLib();
  const browser = await puppeteerLib.launch({
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  try {
    const page = await loginAndGetPage(browser, { forceFreshLogin });
    let record = await extractFn(page);
    record.generatedAt = new Date().toISOString();

    // Compare with the previous DAY's snapshot (same as the digest email does) — not
    // the latest one, which may be an earlier run from today — with any section that
    // was wrongly read as empty that day filled in from older days.
    const previous = await snapshots.getHealedPreviousSnapshot(subscription.id, dateStr);
    let comparison = compareRecords(previous?.record || null, record);

    // Confirm a change before reporting it: read the record again from scratch. Only a
    // change seen in both readings counts (a page that hadn't finished loading once made
    // two entries look "removed", Oct 2026). If the second reading shows no change, it wins.
    if (comparison.hasChanges && !comparison.isFirstRun) {
      try {
        await page.close().catch(() => {});
        const page2 = await loginAndGetPage(browser);
        const record2 = await extractFn(page2);
        record2.generatedAt = new Date().toISOString();
        const comparison2 = compareRecords(previous?.record || null, record2);
        const readingsAgree = !compareRecords(record, record2).hasChanges;
        console.log(`[Daily Job] Change re-check for ${displayName}: second reading ${comparison2.hasChanges ? 'also shows changes' : 'shows NO change'}${readingsAgree ? ' (readings agree)' : ' (readings differ — using the second)'}.`);
        record = record2;
        comparison = comparison2;
        await page2.close().catch(() => {});
      } catch (err) {
        console.error(`[Daily Job] Change re-check failed for ${displayName} (keeping first reading):`, err.message);
      }
    }
    // A first check has nothing to compare against: it's a baseline, not a change.
    const realChange = comparison.hasChanges && !comparison.isFirstRun;
    const changeLines = realChange ? describeChangesPlainLanguage(comparison, subscription.language) : [];

    const pdfPath = snapshots.snapshotPdfPath(subscription.id, dateStr);
    await renderRecordToPdf(browser, record, pdfPath, {
      highlights: highlightsFor(comparison, record),
      highlightNote: realChange ? changeLines.join(' ') : undefined,
      lang: subscription.language === 'en' ? 'en' : 'es',
      hasChanges: realChange,
      isFirstRun: comparison.isFirstRun,
      previousCheckDate: previous?.dateStr,
      checkDate: dateStr
    });

    snapshots.saveSnapshot(subscription.id, dateStr, record);

    console.log(`[Daily Job] Monitoring check completed for ${displayName} (hasChanges=${comparison.hasChanges}, isFirstRun=${comparison.isFirstRun}) — email will go out via the digest dispatcher`);
    return { success: true, hasChanges: comparison.hasChanges, isFirstRun: comparison.isFirstRun, pdfPath };
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Runs a daily monitoring check for a subscription, retrying once on failure (covers
 * a brief internet/RP connectivity drop — see CLAUDE.md's known-issues note on this)
 * before giving up. On final failure, sends both the subscriber-facing "we couldn't
 * check today" email and a separate, detailed internal alert (lib/adminAlerts.js) with
 * the subscriber identified and full error detail, so problems can be tracked down fast.
 */
async function runMonitoringCheck(subscription, extractFn) {
  rpAccounts.assertLoginsNotPaused();
  const jobId = `monitor-${subscription.id}-${Date.now()}`;
  console.log(`[Daily Job ${jobId}] Starting monitoring check for subscription ${subscription.id}`);

  const displayName = displayNameFor(subscription);
  const dateStr = snapshots.todayDateString();
  let lastError;

  // Scale attempts to the number of configured accounts (minimum 2, the original
  // "covers a brief connectivity drop" reasoning) — so a genuinely blocked account
  // doesn't eat the whole retry budget meant for transient blips; each attempt gets
  // its own account via advanceToNextAccount() below.
  const maxAttempts = Math.max(MONITORING_MAX_ATTEMPTS, rpAccounts.accountCount());

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // Retries (attempt > 1) force a fresh login rather than reusing the saved
      // session — matters once advanceToNextAccount() below has switched accounts.
      const result = await runMonitoringCheckOnce(subscription, extractFn, displayName, dateStr, attempt > 1);
      onCheckSucceeded(subscription);
      return result;
    } catch (error) {
      lastError = error;
      console.error(`[Daily Job] Attempt ${attempt}/${maxAttempts} failed for subscription ${subscription.id}:`, error);
      // Try a different Registro Público account next time, in case this failure was
      // that account being rate-limited/blocked rather than a generic connectivity blip.
      rpAccounts.advanceToNextAccount();
      if (attempt < maxAttempts) {
        console.log(`[Daily Job] Retrying subscription ${subscription.id} in ${MONITORING_RETRY_DELAY_MS / 1000}s...`);
        await sleep(MONITORING_RETRY_DELAY_MS);
      }
    }
  }

  // All attempts exhausted. No email here: one failure used to email the subscriber and
  // the admin on every retry. Record it; flushFailureNotices sends one notice per
  // subscriber per episode and one combined admin alert.
  checkFailures.recordFailure(subscription, lastError, dateStr);
  scheduleFailureFlush();
  throw lastError;
}

// ---------------------------------------------------------------------------
// Failure notices (Nov 2026). Failures from one evening run trickle in over many
// minutes, so notices wait until FLUSH_QUIET_MS pass with no new failure (at most
// FLUSH_MAX_WAIT_MS after the first) and then go out together.
// ---------------------------------------------------------------------------
const FLUSH_QUIET_MS = 10 * 60 * 1000;
const FLUSH_MAX_WAIT_MS = 45 * 60 * 1000;
let flushTimer = null;
let flushFirstScheduledAt = 0;

function scheduleFailureFlush() {
  const now = Date.now();
  if (!flushTimer) flushFirstScheduledAt = now;
  clearTimeout(flushTimer);
  const delay = Math.max(0, Math.min(FLUSH_QUIET_MS, flushFirstScheduledAt + FLUSH_MAX_WAIT_MS - now));
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushFailureNotices().catch(err => console.error('[Scheduler] Failure notice flush failed:', err));
  }, delay);
}

/** Sends pending notices: one per subscriber (once per episode) + one combined admin alert (once per day). */
export async function flushFailureNotices() {
  if (flushTimer) return; // a burst is still settling; its timer will flush
  const failures = checkFailures.listFailures();
  if (failures.length === 0) return;
  const today = snapshots.todayDateString();
  const subsById = new Map(storage.listSubscriptionRequests({ confirmed: true, status: 'confirmed' }).map(s => [s.id, s]));

  // Subscription no longer active (cancelled/deleted): drop its failure record.
  for (const f of failures) if (!subsById.has(f.subscriptionId)) checkFailures.forget(f.subscriptionId);
  const active = failures.filter(f => subsById.has(f.subscriptionId));

  // Subscribers: one email per address listing every newly delayed item.
  const groups = new Map();
  for (const f of active.filter(f => !f.subscriberNotified)) {
    const sub = subsById.get(f.subscriptionId);
    const key = String(sub.email).toLowerCase();
    if (!groups.has(key)) groups.set(key, { email: sub.email, language: sub.language === 'en' ? 'en' : 'es', ids: [], names: [] });
    groups.get(key).ids.push(sub.id);
    groups.get(key).names.push(displayNameFor(sub));
  }
  for (const g of groups.values()) {
    try {
      await sendCheckDelayedEmail({ recipientEmail: g.email, language: g.language, displayNames: g.names });
      checkFailures.markSubscriberNotified(g.ids);
      console.log(`[Scheduler] Sent delayed-check notice to ${g.email} (${g.names.length} item(s)).`);
    } catch (err) {
      console.error(`[Scheduler] Failed to send delayed-check notice to ${g.email}:`, err?.message);
    }
  }

  // Admin: one combined alert covering everything not yet reported today.
  const unreported = active.filter(f => f.adminReportedDate !== today);
  if (unreported.length > 0) {
    try {
      await sendCheckFailuresAlert({
        dateStr: today,
        failures: unreported.map(f => ({ ...f, displayName: displayNameFor(subsById.get(f.subscriptionId)) }))
      });
      checkFailures.markAdminReported(unreported.map(f => f.subscriptionId), today);
      console.log(`[Scheduler] Sent combined failure alert (${unreported.length} subscription(s)).`);
    } catch (err) {
      console.error('[Scheduler] Failed to send combined failure alert:', err?.message);
    }
  }
}

/** A check succeeded: close its failure episode; if the subscriber was told it was delayed, send the owed report. */
function onCheckSucceeded(subscription) {
  if (!checkFailures.recordSuccess(subscription.id)) return;
  runDailyDigestDispatch({ onlyOwed: true }).catch(err => console.error('[Digest] Owed-report dispatch failed:', err));
}

/**
 * Run the daily monitoring check for a property (Finca) subscription.
 */
export async function runPropertyIntelDaily(subscription) {
  return runMonitoringCheck(subscription, async (page) => {
    try {
      return await extractPropertyFullRecord(page, { folio: subscription.folio, codigo: subscription.codigo });
    } catch (err) {
      if (!/no longer findable/.test(err.message || '')) throw err;
      // The Código de Ubicación can change on a correction (Jeff, Nov 2026: Finca 99920
      // went from 8712 to 8705 when its corregimiento was corrected at ANATI before a
      // transfer). The owner doesn't change, so search the Folio alone and pick the one
      // result with the same owner.
      const newCodigo = await findRelocatedCodigo(page, subscription);
      if (!newCodigo) throw err;
      const oldCodigo = subscription.codigo;
      console.log(`[Daily Job] ${subscription.id}: Folio ${subscription.folio} moved from Código ${oldCodigo} to ${newCodigo} (same owner) — following it.`);
      storage.updateSubscriptionRequest(subscription.id, { codigo: newCodigo, previousCodigo: oldCodigo, codigoChangedAt: new Date().toISOString() });
      subscription.codigo = newCodigo;
      const record = await extractPropertyFullRecord(page, { folio: subscription.folio, codigo: newCodigo });
      record.codigoChangedFrom = oldCodigo;
      return record;
    }
  });
}

function normalizeOwner(v) {
  return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

/** Owner(s) we know for this property: from the signup match, else from the last saved record. */
function knownOwnersFor(subscription) {
  const owners = [];
  if (subscription.ownerName) owners.push(subscription.ownerName);
  const latest = snapshots.getLatestSnapshot(subscription.id);
  for (const [k, v] of Object.entries(latest?.record?.datosGenerales || {})) {
    if (/PROPIETARIO|TITULAR/i.test(k) && v) owners.push(v);
  }
  return [...new Set(owners.map(normalizeOwner).filter(Boolean))];
}

/** Searches the Folio without a Código; returns the new Código if exactly one result has a known owner. */
async function findRelocatedCodigo(page, subscription) {
  const owners = knownOwnersFor(subscription);
  if (owners.length === 0) return null;
  let result;
  try {
    result = await searchPropertyMatches(page, { folio: subscription.folio });
  } catch (err) {
    console.error(`[Daily Job] ${subscription.id}: Folio-only search failed:`, err.message);
    return null;
  }
  const candidates = (result.matches || []).filter(m => {
    const codigo = String(m['CODIGO UBICACIÓN'] || m['Código de Ubicación'] || '').trim();
    if (!codigo || codigo === String(subscription.codigo)) return false;
    const owner = normalizeOwner(m['PROPIETARIOS'] || m['Propietarios']);
    return owner && owners.some(o => owner === o || owner.includes(o) || o.includes(owner));
  });
  if (candidates.length !== 1) {
    console.log(`[Daily Job] ${subscription.id}: Folio-only search found ${candidates.length} result(s) with the same owner — not following automatically.`);
    return null;
  }
  return String(candidates[0]['CODIGO UBICACIÓN'] || candidates[0]['Código de Ubicación']).trim();
}

/**
 * Run the daily monitoring check for a Mercantil or Fundación (entity) subscription.
 */
export async function runFincaDaily(subscription) {
  return runMonitoringCheck(subscription, (page) =>
    extractEntityFullRecord(page, { entityType: subscription.tipo, ruc: subscription.ruc })
  );
}

// ---------------------------------------------------------------------------
// Digest dispatch: groups every confirmed subscription by recipient email
// (+ language) and sends ONE combined update per recipient, instead of one
// email per subscription. Runs as a separate daily pass, well after individual
// checks should be done — deliberately decoupled from the per-subscription
// scheduling above (which stays untouched) rather than trying to synchronize
// "have all of this recipient's items finished checking yet" in real time,
// which would be far more fragile. Reads back today's already-saved snapshots
// rather than passing results through memory, matching this codebase's existing
// self-healing philosophy of trusting on-disk state over in-memory state.
//
// Frequency: changes and first-ever-check items always send immediately —
// only the routine "nothing changed" case is gated by DIGEST_INTERVAL_DAYS.
// Currently one fixed interval for everyone (weekly); per-subscriber choice
// (weekly/monthly/only-when-changed) is planned post-launch — see CLAUDE.md.
// ---------------------------------------------------------------------------
const DIGEST_INTERVAL_DAYS = 7;
const DIGEST_DISPATCH_TIME = '23:30'; // safely after DAILY_RUN_TIME so today's checks have finished

function daysBetween(earlierDateStr, laterDateStr) {
  const a = new Date(`${earlierDateStr}T00:00:00Z`);
  const b = new Date(`${laterDateStr}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

/**
 * Runs one digest dispatch pass: for every confirmed subscription checked today,
 * groups by recipient email + language, and sends one combined update per group
 * that's due (changed, first-run, or past the routine-update interval).
 */
export async function runDailyDigestDispatch({ onlyOwed = false } = {}) {
  const dateStr = snapshots.todayDateString();
  if (!onlyOwed) checkFailures.setLastDigestDispatchDate(dateStr);
  const confirmedSubscriptions = storage.listSubscriptionRequests({ confirmed: true, status: 'confirmed' });

  // One email per recipient address, even if they signed up in different languages:
  // use the language of their most recent signup (the list is sorted newest first).
  const groups = new Map(); // email -> { email, language, items: [] }
  for (const subscription of confirmedSubscriptions) {
    // Owed = the subscriber was told this check was delayed; send the report as soon as one exists.
    const owed = checkFailures.isOwed(subscription.id);
    if (onlyOwed && !owed) continue;
    const today = snapshots.getLatestSnapshot(subscription.id);
    if (!today) continue;
    if (today.dateStr !== dateStr && !owed) continue; // hasn't been checked yet today — dispatcher will catch it on a later pass
    const itemDate = today.dateStr;
    const previous = await snapshots.getHealedPreviousSnapshot(subscription.id, itemDate);
    const comparison = compareRecords(previous?.record || null, today.record);
    const key = String(subscription.email).toLowerCase();
    if (!groups.has(key)) groups.set(key, { email: subscription.email, language: subscription.language === 'en' ? 'en' : 'es', items: [] });
    const lang = groups.get(key).language;
    // A first-ever check has nothing to compare against, so the raw diff marks every
    // row as "added" — that's a baseline, not a change, and must not trigger the
    // change wording, legal disclaimer, or change subject line.
    const hasChanges = comparison.hasChanges && !comparison.isFirstRun;
    groups.get(key).items.push({
      displayName: displayNameFor(subscription),
      manageUrl: manageUrlFor(subscription),
      hasChanges,
      isFirstRun: comparison.isFirstRun,
      changeLines: hasChanges ? describeChangesPlainLanguage(comparison, lang) : [],
      pdfPath: snapshots.snapshotPdfPath(subscription.id, itemDate),
      pdfName: pdfFileNameFor(subscription, itemDate),
      previousCheckDate: previous?.dateStr,
      owedReport: owed,
      subscriptionId: subscription.id,
      checkedAt: today.record?.generatedAt || null
    });
  }

  for (const group of groups.values()) {
    // Changed items first, then newly started ones, then routine no-change items.
    const rank = i => (i.hasChanges ? 0 : i.isFirstRun ? 1 : 2);
    group.items.sort((a, b) => rank(a) - rank(b));
    const anyChanges = group.items.some(i => i.hasChanges);
    const anyFirstRun = group.items.some(i => i.isFirstRun);
    const lastSent = digestState.getLastSentDate(group.email);
    const dueForRoutineUpdate = !lastSent || daysBetween(lastSent, dateStr) >= DIGEST_INTERVAL_DAYS;

    // Already emailed today (e.g. an owed report after a delay): only send again for a
    // change or first check found by a later reading, so nothing arrives twice.
    if (!onlyOwed && lastSent === dateStr) {
      const lastSentAt = digestState.getLastSentAt(group.email);
      group.items = group.items.filter(i => (i.hasChanges || i.isFirstRun || i.owedReport) && (!lastSentAt || !i.checkedAt || i.checkedAt > lastSentAt));
      if (group.items.length === 0) {
        console.log(`[Digest] ${group.email} already got today's update; nothing new since.`);
        continue;
      }
    }
    const anyOwed = group.items.some(i => i.owedReport);
    if (!anyChanges && !anyFirstRun && !anyOwed && !dueForRoutineUpdate) {
      console.log(`[Digest] Holding routine update for ${group.email} — last sent ${lastSent}, not due yet.`);
      continue;
    }

    try {
      await sendDigestEmail({ recipientEmail: group.email, language: group.language, items: group.items });
      digestState.setLastSentDate(group.email, dateStr);
      checkFailures.clearOwed(group.items.filter(i => i.owedReport).map(i => i.subscriptionId));
      console.log(`[Digest] Sent combined update to ${group.email} (${group.items.length} item(s), ${anyChanges ? 'includes changes' : 'no changes'}).`);
    } catch (err) {
      console.error(`[Digest] Failed to send combined update to ${group.email}:`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// Free-trial ending reminder: once, about 3 days before a trial ends, tell the
// subscriber when the first charge happens and how to cancel at no cost.
// ---------------------------------------------------------------------------
const TRIAL_REMINDER_DAYS_BEFORE = 3;
const TRIAL_REMINDER_TIME = '10:00'; // America/Panama — daytime, away from the evening jobs

/** Direct link to Stripe checkout for one plan (used in no-card trial emails). */
function payUrlFor(subscription, plan) {
  const baseUrl = process.env.API_BASE_URL || process.env.FRONTEND_URL || 'http://localhost:3000';
  return `${baseUrl}/subscribe/request/${encodeURIComponent(subscription.id)}/checkout?token=${encodeURIComponent(subscription.accessToken)}&plan=${plan}`;
}

/**
 * No-card free trial: 5 days and 1 day before it ends, email pay links; the day after
 * it ends without payment, stop monitoring and email the same links to reactivate.
 * (Status 'cancelled' + cancelledAt means the retention purge deletes it after 60 days.)
 */
export async function runNoCardTrialLifecycle() {
  const today = snapshots.todayDateString();
  const subs = storage.listSubscriptionRequests({ confirmed: true, status: 'confirmed' })
    .filter(s => s.trialStatus === 'trialing_nocard' && s.trialEndsAt && !s.stripeSubscriptionId && !s.keepAfterTrial);
  // People already paying for something renew on their account page, with the card on file.
  const paying = new Set(storage.listSubscriptionRequests({ confirmed: true, status: 'confirmed' }).filter(s => s.stripeSubscriptionId).map(s => String(s.email).toLowerCase()));

  // Someone with several free trials gets ONE email per step listing them all, with a
  // link to the /keep page (tick which ones to keep, pay once) — Jeff, Nov 2026.
  const byEmail = new Map();
  for (const s of subs) {
    const key = String(s.email).toLowerCase();
    if (!byEmail.has(key)) byEmail.set(key, []);
    byEmail.get(key).push(s);
  }

  for (const group of byEmail.values()) {
    const steps = { expired: [], ending1: [], ending5: [] };
    for (const s of group) {
      const daysLeft = daysBetween(today, s.trialEndsAt);
      if (daysLeft < 0) steps.expired.push(s);
      else if (daysLeft <= 1 && !s.noCardReminder1Sent) steps.ending1.push(s);
      else if (daysLeft <= 5 && !s.noCardReminder5Sent) steps.ending5.push(s);
    }

    // Expired: stop monitoring first, whatever happens with the email.
    for (const s of steps.expired) {
      stopDailyJob(s.id);
      storage.updateSubscriptionRequest(s.id, { status: 'cancelled', scheduled: false, cancelledAt: new Date().toISOString(), trialStatus: 'expired' });
      console.log(`[Trial] ${s.id}: no-card trial ended ${s.trialEndsAt} without payment — monitoring stopped.`);
    }

    const markSent = (kind, s) => {
      if (kind === 'ending1') storage.updateSubscriptionRequest(s.id, { noCardReminder1Sent: true, noCardReminder5Sent: true });
      if (kind === 'ending5') storage.updateSubscriptionRequest(s.id, { noCardReminder5Sent: true });
    };

    for (const kind of ['expired', 'ending1', 'ending5']) {
      const items = steps[kind];
      if (items.length === 0) continue;
      try {
        const isPaying = paying.has(String(items[0].email).toLowerCase());
        if (group.length > 1 || isPaying) {
          const keepUrl = isPaying ? accountUrlFor(items[0].email) : keepUrlFor(items[0].email);
          await sendKeepChoiceEmail({
            kind, recipientEmail: items[0].email, language: items[0].language, keepUrl,
            displayNames: items.map(displayNameFor), trialEndsAt: items.map(s => s.trialEndsAt).sort()[0]
          });
        } else {
          const s = items[0];
          await sendNoCardTrialEmail({ kind, recipientEmail: s.email, displayName: displayNameFor(s), language: s.language, trialEndsAt: s.trialEndsAt, monthlyUrl: payUrlFor(s, 'monthly'), annualUrl: payUrlFor(s, 'annual') });
        }
        for (const s of items) markSent(kind, s);
      } catch (err) {
        console.error(`[Trial] No-card trial ${kind} email failed for ${items[0].email}:`, err.message);
      }
    }
  }
}

export async function runTrialReminders() {
  // Items cancelled on the account page whose paid period is over, and free trials that
  // were approved in advance to continue (lib/billing.js), before the trial-ended step.
  await processEndings().catch(err => console.error('[Billing] Endings failed:', err));
  for (const r of await convertKeptTrials().catch(err => { console.error('[Billing] Kept trials failed:', err); return []; })) {
    await sendAccountChangedEmail({ recipientEmail: r.email, language: r.language, names: r.names, changes: [r.change], accountUrl: accountUrlFor(r.email) })
      .catch(err => console.error(`[Billing] Email to ${r.email} failed:`, err.message));
  }
  await runNoCardTrialLifecycle().catch(err => console.error('[Trial] No-card lifecycle failed:', err));
  const today = snapshots.todayDateString();
  const due = storage.listSubscriptionRequests({ confirmed: true, status: 'confirmed' })
    .filter(s => s.trialStatus === 'trialing' && s.trialEndsAt && !s.trialReminderSent && !s.endsAt)
    .filter(s => { const d = daysBetween(today, s.trialEndsAt); return d >= 0 && d <= TRIAL_REMINDER_DAYS_BEFORE; });
  for (const s of due) {
    try {
      // Already cancelled in the Customer Portal (ends at period end)? Then no reminder.
      if (s.stripeSubscriptionId) {
        const sub = await getStripeClient().subscriptions.retrieve(s.stripeSubscriptionId);
        if (sub.cancel_at_period_end || sub.status === 'canceled') {
          storage.updateSubscriptionRequest(s.id, { trialReminderSent: true });
          continue;
        }
      }
      await sendTrialEndingEmail({
        recipientEmail: s.email,
        displayName: displayNameFor(s),
        language: s.language,
        planLabel: PRICING[s.plan]?.label || null,
        trialEndsAt: s.trialEndsAt,
        manageUrl: manageUrlFor(s)
      });
      storage.updateSubscriptionRequest(s.id, { trialReminderSent: true });
      console.log(`[Trial] Sent trial-ending reminder for ${s.id} (ends ${s.trialEndsAt}).`);
    } catch (err) {
      console.error(`[Trial] Reminder failed for ${s.id}:`, err.message);
    }
  }
}

let trialReminderHandle = null;
export function startTrialReminders() {
  if (trialReminderHandle) return;
  const [hour, minute] = TRIAL_REMINDER_TIME.split(':').map(Number);
  trialReminderHandle = cron.schedule(`${minute} ${hour} * * *`, () => {
    runTrialReminders().catch(err => console.error('[Trial] Reminder pass failed:', err));
  }, { scheduled: true, timezone: 'America/Panama' });
  console.log(`[Trial] Trial-ending reminders scheduled for ${TRIAL_REMINDER_TIME} America/Panama.`);
}

let digestDispatchHandle = null;

/** Starts the once-daily digest dispatcher. Safe to call multiple times — only sets up once. */
export function startDigestDispatcher() {
  if (digestDispatchHandle) return;
  const [hour, minute] = DIGEST_DISPATCH_TIME.split(':').map(Number);
  digestDispatchHandle = cron.schedule(`${minute} ${hour} * * *`, () => {
    setImmediate(() => {
      runDailyDigestDispatch().catch(err => console.error('[Digest] Dispatch pass failed:', err));
    });
  }, { scheduled: true, timezone: 'America/Panama' });
  console.log(`[Digest] Daily digest dispatcher scheduled for ${DIGEST_DISPATCH_TIME} America/Panama.`);
}

/**
 * Schedule a daily job for a subscription
 * This is non-blocking - it only registers a cron task that will run asynchronously
 * @param {Object} subscription - The subscription request
 * @param {string} runTime - Time in format "HH:MM" (24-hour format), defaults to "19:00" (evening —
 *   Registro Público is typically updated through the business day, so an evening check catches
 *   the day's changes; it also matches the user's preference for evening PDF generation)
 */
export function scheduleDailyJob(subscription, runTime = '19:00') {
  // Stop existing job if any
  stopDailyJob(subscription.id);

  const [hour, minute] = runTime.split(':').map(Number);
  const cronExpression = `${minute} ${hour} * * *`; // Run daily at specified time

  console.log(`[Scheduler] Scheduling daily job for subscription ${subscription.id} at ${runTime} (non-blocking)`);

  const task = cron.schedule(cronExpression, () => {
    // Run job asynchronously without blocking the event loop or API requests.
    // This is the first-attempt, near-exact-time trigger — see the self-healing
    // catch-up checker above for what covers it if this never fires.
    setImmediate(() => {
      runSubscriptionNow(subscription, { source: 'cron', runTime });
    });
  }, {
    scheduled: true,
    timezone: 'America/Panama' // Panama timezone
  });

  activeJobs.set(subscription.id, task);
  jobMetadata.set(subscription.id, {
    subscription,
    runTime,
    isTest: false,
    scheduledAt: new Date().toISOString()
  });
  return task;
}

/**
 * Schedule a one-time test job that runs after a specified delay (in seconds)
 * @param {Object} subscription - The subscription request
 * @param {number} delaySeconds - Number of seconds to wait before running (default: 20)
 * @returns {Object} - Object with jobId and scheduledAt timestamp
 */
export function scheduleTestJob(subscription, delaySeconds = 20) {
  const testJobId = `test-${subscription.id}-${Date.now()}`;

  console.log(`[Scheduler] Scheduling test job ${testJobId} for subscription ${subscription.id} in ${delaySeconds} seconds`);

  // Use setTimeout for one-time execution
  const timeoutId = setTimeout(async () => {
    const jobStartTime = Date.now();
    try {
      console.log(`[Scheduler] Starting test job ${testJobId} for subscription ${subscription.id}...`);
      if (enqueueRunHandler) {
        await enqueueRunHandler(subscription, { source: 'test', delaySeconds, testJobId });
      } else {
        if (subscription.tipo === 'inmueble') {
          await runPropertyIntelDaily(subscription);
        } else {
          await runFincaDaily(subscription);
        }
      }
      const elapsed = Date.now() - jobStartTime;
      console.log(`[Scheduler] ✅ Completed test job ${testJobId} in ${elapsed}ms`);
    } catch (error) {
      const elapsed = Date.now() - jobStartTime;
      console.error(`[Scheduler] ❌ Test job ${testJobId} failed after ${elapsed}ms:`, error);
    } finally {
      // Clean up after test job completes
      activeJobs.delete(testJobId);
      jobMetadata.delete(testJobId);
    }
  }, delaySeconds * 1000);

  // Store the timeout ID so we can cancel it if needed
  activeJobs.set(testJobId, { stop: () => clearTimeout(timeoutId), isTimeout: true });
  jobMetadata.set(testJobId, {
    subscription,
    runTime: `in ${delaySeconds} seconds`,
    isTest: true,
    scheduledAt: new Date().toISOString(),
    willRunAt: new Date(Date.now() + delaySeconds * 1000).toISOString()
  });

  return { jobId: testJobId, scheduledAt: jobMetadata.get(testJobId).scheduledAt, willRunAt: jobMetadata.get(testJobId).willRunAt };
}

/**
 * Stop a daily job
 */
export function stopDailyJob(requestId) {
  const task = activeJobs.get(requestId);
  if (task) {
    if (task.isTimeout) {
      task.stop(); // clearTimeout
    } else {
      task.stop(); // cron task stop
    }
    activeJobs.delete(requestId);
    jobMetadata.delete(requestId);
    console.log(`[Scheduler] Stopped job for subscription ${requestId}`);
  }
}

/**
 * Get list of all scheduled jobs with metadata
 * @returns {Array} - Array of job metadata objects
 */
export function listScheduledJobs() {
  const jobs = [];
  for (const [jobId, metadata] of jobMetadata.entries()) {
    jobs.push({
      jobId,
      subscriptionId: metadata.subscription.id,
      tipo: metadata.subscription.tipo,
      nameOrFolio: metadata.subscription.nameOrFolio,
      folio: metadata.subscription.folio,
      codigo: metadata.subscription.codigo,
      email: metadata.subscription.email,
      runTime: metadata.runTime,
      isTest: metadata.isTest,
      scheduledAt: metadata.scheduledAt,
      willRunAt: metadata.willRunAt || null
    });
  }
  return jobs.sort((a, b) => new Date(b.scheduledAt) - new Date(a.scheduledAt));
}

/**
 * Load and schedule all confirmed subscriptions
 */
export function loadAndScheduleAll(subscriptions, runTime = '19:00') {
  console.log(`[Scheduler] Loading ${subscriptions.length} confirmed subscriptions...`);

  for (const subscription of subscriptions) {
    if (subscription.confirmed === true && subscription.status === 'confirmed') {
      scheduleDailyJob(subscription, runTime);
    }
  }

  console.log(`[Scheduler] Scheduled ${activeJobs.size} daily jobs`);
  startSelfHealingChecker();
  startDigestDispatcher();
  startRetentionPurge();
  startTrialReminders();
}

export default {
  setEnqueueRunHandler,
  scheduleDailyJob,
  scheduleTestJob,
  stopDailyJob,
  listScheduledJobs,
  loadAndScheduleAll,
  runPropertyIntelDaily,
  runFincaDaily,
  startSelfHealingChecker,
  runDailyDigestDispatch,
  startDigestDispatcher
};
