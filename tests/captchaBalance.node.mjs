// Run: node --test tests/captchaBalance.node.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { warningDue, warningEmail } from '../lib/captchaBalance.js';

const H = 3600e3;
const now = Date.parse('2027-01-10T12:00:00Z');

test('low balance: warned once, then every 3 days', () => {
  assert.equal(warningDue(9.8, {}, now), null);
  assert.equal(warningDue(2.9, {}, now), 'low');
  assert.equal(warningDue(2.8, { warnedAt: now - H, warnedLevel: 'low' }, now), null);
  assert.equal(warningDue(2.5, { warnedAt: now - 73 * H, warnedLevel: 'low' }, now), 'low');
});

test('urgent balance: warned right away, then daily', () => {
  assert.equal(warningDue(0.9, { warnedAt: now - H, warnedLevel: 'low' }, now), 'urgent');
  assert.equal(warningDue(0.8, { warnedAt: now - 2 * H, warnedLevel: 'urgent' }, now), null);
  assert.equal(warningDue(-0.002, { warnedAt: now - 25 * H, warnedLevel: 'urgent' }, now), 'urgent');
  assert.match(warningEmail(-0.002, 'urgent').subject, /\$0\.00/);
});
