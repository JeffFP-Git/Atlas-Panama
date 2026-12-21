/**
 * Dated reminders emailed to Jeff (internal, English). The live server sends them, so they
 * don't depend on any computer or Claude session. Each is sent once, on its date or as soon
 * after it as the server can. To add one, add an entry with a new id.
 */
import fs from 'fs';
import path from 'path';
import cron from 'node-cron';
import { DATA_DIR } from './dataPaths.js';
import { sendEmail } from './email.js';
import { panamaDateString } from './analytics.js';

const FILE = path.join(DATA_DIR, 'owner-reminders-sent.json');

export const REMINDERS = [
  {
    id: 'xprize-2027',
    date: '2027-04-05',
    subject: 'Reminder: has the 2027 Google XPRIZE contest been published?',
    lines: [
      'You asked for this reminder in December 2026.',
      'Check whether Google, XPRIZE or the Moonshots people have published the 2027 "Build with Gemini XPRIZE" contest: the dates, the rules and who can enter.',
      'Last year it reportedly opened on May 19 and closed on August 17, 2026, so it may open sooner than July.',
      'Where to look: https://www.xprize.org and the Moonshots podcast.',
      'You already have your tickets for Moonshots LIVE in November 2027.',
      'If nothing is published yet, ask Claude Code to remind you again in May.'
    ]
  }
];

function loadSent() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
}

export const dueReminders = (today, sent, list = REMINDERS) => list.filter(r => r.date <= today && !sent[r.id]);

export async function sendDueReminders(today = panamaDateString()) {
  const sent = loadSent();
  for (const r of dueReminders(today, sent)) {
    const ok = await sendEmail({
      to: process.env.DAILY_REPORT_EMAIL || 'operations@atlaspanama.com',
      subject: r.subject,
      text: r.lines.join('\n\n'),
      html: r.lines.map(l => `<p>${l}</p>`).join('')
    });
    if (!ok) continue; // tried again tomorrow
    sent[r.id] = new Date().toISOString();
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(sent, null, 2));
  }
}

let handle = null;
export function startOwnerReminders() {
  if (handle) return;
  const run = () => sendDueReminders().catch(err => console.error('[Reminders] Failed:', err.message));
  handle = cron.schedule('5 8 * * *', run, { scheduled: true, timezone: 'America/Panama' });
  console.log(`[Reminders] ${REMINDERS.length} dated reminder(s) loaded; checked daily at 08:05 America/Panama.`);
}
