/**
 * Warns Jeff before the 2Captcha account runs out of money. Without a balance no Registro
 * Público login works, so signups and daily checks stop (happened Dec 19 2026: 11 checks missed).
 *
 * Checked every hour. Below LOW: one email, repeated every 3 days until funds are added.
 * Below URGENT: one email a day. Goes to the same inbox as the daily report. Internal (English).
 */
import fs from 'fs';
import path from 'path';
import cron from 'node-cron';
import { DATA_DIR } from './dataPaths.js';
import { sendEmail } from './email.js';

export const LOW = 3;
export const URGENT = 1;
const DAY = 24 * 60 * 60 * 1000;
const FILE = path.join(DATA_DIR, 'captcha-balance.json');

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
}

function save(state) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(state, null, 2));
}

/** Which warning is due now: 'urgent', 'low' or null. */
export function warningDue(balance, state = {}, now = Date.now()) {
  const level = balance < URGENT ? 'urgent' : balance < LOW ? 'low' : null;
  if (!level) return null;
  const since = now - (state.warnedAt || 0);
  if (level === 'urgent') return state.warnedLevel !== 'urgent' || since >= DAY ? level : null;
  return !state.warnedAt || since >= 3 * DAY ? level : null;
}

export function warningEmail(balance, level) {
  const amount = `$${Math.max(0, balance).toFixed(2)}`;
  const subject = level === 'urgent'
    ? `ADD FUNDS NOW: 2Captcha has ${amount} left`
    : `Add funds soon: 2Captcha has ${amount} left`;
  const lines = [
    `Your 2Captcha balance is ${amount}.`,
    'Atlas Panama needs it to log in to the Registro Público. If it reaches zero, new signups and the daily checks stop working.',
    'What to do:',
    '1. Go to https://2captcha.com and log in.',
    '2. Click "Add funds" and add $10.',
    'Nothing else is needed. These emails stop by themselves once the money is there.'
  ];
  return { subject, text: lines.join('\n\n'), html: lines.map(l => `<p>${l}</p>`).join('') };
}

export async function fetchBalance() {
  const key = (process.env.CAPTCHA_API_KEY || '').trim();
  if (!key) throw new Error('CAPTCHA_API_KEY is not set');
  let body;
  try {
    const res = await fetch(`https://2captcha.com/res.php?action=getbalance&json=1&key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(20000) });
    body = await res.json();
  } catch (err) {
    throw new Error(`2Captcha did not answer (${err.name})`); // never include the URL: it has the key
  }
  const balance = Number(body.request);
  if (body.status !== 1 || !Number.isFinite(balance)) throw new Error(`2Captcha answered: ${String(body.request).slice(0, 80)}`);
  return balance;
}

export async function checkCaptchaBalance() {
  const balance = await fetchBalance();
  const state = { ...load(), balance, checkedAt: new Date().toISOString() };
  if (balance >= LOW) {
    state.warnedAt = null;
    state.warnedLevel = null;
  }
  const level = warningDue(balance, state);
  if (level) {
    const sent = await sendEmail({ to: process.env.DAILY_REPORT_EMAIL || 'operations@atlaspanama.com', ...warningEmail(balance, level) });
    if (sent) Object.assign(state, { warnedAt: Date.now(), warnedLevel: level }); // not sent: tried again next hour
  }
  save(state);
  return { balance, warned: level };
}

/** Last balance read, for the daily report: { balance, checkedAt } or {}. */
export const lastBalance = load;

let handle = null;
export function startCaptchaBalanceCheck() {
  if (handle) return;
  const run = () => checkCaptchaBalance().catch(err => console.error('[2Captcha] Balance check failed:', err.message));
  handle = cron.schedule('20 * * * *', run, { scheduled: true, timezone: 'America/Panama' });
  run();
  console.log('[2Captcha] Hourly balance check started.');
}
