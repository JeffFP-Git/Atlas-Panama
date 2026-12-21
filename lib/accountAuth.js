/**
 * Client login (Dec 2026). No passwords: the subscriber types their email, we send a
 * 6-digit code (plus a button that fills it in), and a correct code opens a session.
 * "Create account" is the same flow: a verified email with no subscriptions simply gets
 * an empty account page where they add their first property.
 *
 * Links in our own emails carry the address, an expiry and a signature, and sign the
 * person in directly, but only to look: reports get forwarded, so the first change asks for
 * a code (isVerified). NOTE: a subscription
 * record's accessToken must never be accepted here: /subscribe/submit returns it to
 * whoever filled in the form, for any email address they typed.
 *
 * Sessions: random cookie (HttpOnly, SameSite=Lax); only its SHA-256 is stored, in
 * $DATA_DIR/account-sessions.json, so logins survive a redeploy.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DATA_DIR } from './dataPaths.js';

const FILE = path.join(DATA_DIR, 'account-sessions.json');
const COOKIE = 'ap_session';
const DAY = 24 * 60 * 60 * 1000;
const SESSION_DAYS = 30;       // after typing a code
const LINK_SESSION_DAYS = 1;   // after clicking a link in one of our emails
const LINK_VALID_DAYS = 45;
const CODE_MINUTES = 15;
const MAX_ATTEMPTS = 5;
const HOUR = 60 * 60 * 1000;

export const normEmail = v => String(v || '').trim().toLowerCase();
export const isEmail = v => v.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(v);
const sha = v => crypto.createHash('sha256').update(v).digest('hex');
const secret = () => process.env.KEEP_LINK_SECRET || process.env.API_KEY || '';
const baseUrl = () => process.env.API_BASE_URL || process.env.FRONTEND_URL || 'http://localhost:3000';

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---- signed links in our emails ----
const linkSignature = (email, exp) => crypto.createHmac('sha256', secret()).update(`account:${email}:${exp}`).digest('hex').slice(0, 40);

export function accountUrlFor(email) {
  const e = normEmail(email);
  if (!e || !secret()) return `${baseUrl()}/login`;
  const exp = Math.floor((Date.now() + LINK_VALID_DAYS * DAY) / 1000);
  return `${baseUrl()}/account/open?e=${encodeURIComponent(e)}&x=${exp}&t=${linkSignature(e, exp)}`;
}

export function verifyAccountLink(email, exp, token) {
  const e = normEmail(email);
  if (!secret() || !/^\d+$/.test(String(exp || '')) || Number(exp) * 1000 < Date.now()) return false;
  return safeEqual(linkSignature(e, exp), String(token || ''));
}

// ---- one-time codes (memory only: a redeploy just means asking for a new one) ----
const codes = new Map();    // email -> { hash, expires, attempts }
const requests = new Map(); // "e:<email>" | "ip:<ip>" | "all" -> [timestamps]

function overLimit(key, max) {
  const recent = (requests.get(key) || []).filter(t => Date.now() - t < HOUR);
  requests.set(key, recent);
  return recent.length >= max;
}

/** Returns a new code to email, or null when too many were requested in the last hour. */
export function createCode(email, ip) {
  if (requests.size > 5000) for (const k of [...requests.keys()]) if (!overLimit(k, 1)) requests.delete(k);
  const keys = [[`e:${email}`, 5], [`ip:${ip}`, 15], ['all', 300]];
  if (keys.some(([k, max]) => overLimit(k, max))) return null;
  for (const [k] of keys) requests.get(k).push(Date.now());
  for (const [k, v] of codes) if (v.expires < Date.now()) codes.delete(k);
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  codes.set(email, { hash: sha(`${email}:${code}`), expires: Date.now() + CODE_MINUTES * 60000, attempts: 0 });
  return code;
}

/** 'ok' | 'wrong' | 'expired'. A code works once and allows a few tries. */
export function checkCode(email, code) {
  const entry = codes.get(email);
  if (!entry || entry.expires < Date.now() || entry.attempts >= MAX_ATTEMPTS) return 'expired';
  entry.attempts++;
  if (!safeEqual(entry.hash, sha(`${email}:${String(code || '').replace(/\D/g, '')}`))) return 'wrong';
  codes.delete(email);
  return 'ok';
}

// ---- sessions ----
function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
}
function save(state) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(state));
}
function cookieOf(req) {
  const m = /(?:^|;\s*)ap_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function setCookie(res, value, maxAgeSeconds) {
  const secure = baseUrl().startsWith('https') ? '; Secure' : '';
  res.append('Set-Cookie', `${COOKIE}=${value}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; SameSite=Lax${secure}`);
}

export function startSession(res, email, { viaLink = false } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const days = viaLink ? LINK_SESSION_DAYS : SESSION_DAYS;
  const state = load();
  for (const [k, v] of Object.entries(state)) if (v.expires < Date.now()) delete state[k];
  state[sha(token)] = { email: normEmail(email), expires: Date.now() + days * DAY, ...(viaLink ? { viaLink: true } : {}) };
  save(state);
  setCookie(res, token, days * 86400);
}

export function sessionEmail(req) {
  const token = cookieOf(req);
  if (!token) return null;
  const s = load()[sha(token)];
  return s && s.expires > Date.now() ? s.email : null;
}

/** True when this session was opened with a code, not just with a link from an email. */
export function isVerified(req) {
  const token = cookieOf(req);
  const s = token && load()[sha(token)];
  return !!s && s.expires > Date.now() && !s.viaLink;
}

export function endSession(req, res) {
  const token = cookieOf(req);
  if (token) {
    const state = load();
    delete state[sha(token)];
    save(state);
  }
  setCookie(res, '', 0);
}
