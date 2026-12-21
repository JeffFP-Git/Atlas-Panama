// Run: node --test tests/digestSize.node.mjs   (Postmark is faked; nothing is sent)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SMTP_HOST = 'smtp.postmarkapp.com';
process.env.SMTP_USER = 'fake'; process.env.SMTP_PASS = 'fake'; process.env.SMTP_FROM = 'test@example.com';
const sent = [];
globalThis.fetch = async (_url, opts) => {
  sent.push({ size: opts.body.length, body: JSON.parse(opts.body) });
  return new Response(JSON.stringify({ ErrorCode: 0, MessageID: 'x' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
const { sendDigestEmail, splitBySize } = await import('../lib/email.js');

test('splitBySize keeps every item, in order, within the limit', () => {
  assert.deepEqual(splitBySize([3, 3, 3, 9, 1], x => x, 6), [[3, 3], [3], [9], [1]]);
  assert.deepEqual(splitBySize([], x => x, 6), []);
});

test('a big digest is split into emails under 10 MB, changed items first; a small one is not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-'));
  const item = (n, kb, extra = {}) => {
    const pdfPath = path.join(dir, `${n}.pdf`);
    fs.writeFileSync(pdfPath, Buffer.alloc(kb * 1024, 1));
    return { displayName: `Finca ${n}`, hasChanges: false, isFirstRun: true, changeLines: [], pdfPath, pdfName: `${n}.pdf`, ...extra };
  };
  for (const language of ['en', 'es']) {
    sent.length = 0;
    const items = [...Array(42)].map((_, n) => item(n, 250));
    items.push(item('changed', 250, { hasChanges: true, isFirstRun: false, changeLines: ['x'] }));
    assert.equal(await sendDigestEmail({ recipientEmail: 'a@example.com', language, items }), true);
    assert.equal(sent.length, 2);
    assert.ok(sent.every(m => m.size < 10 * 1024 * 1024));
    assert.equal(sent[0].body.Attachments[0].Name, 'changed.pdf');
    assert.equal(new Set(sent.flatMap(m => m.body.Attachments.map(a => a.Name))).size, 43);
    assert.match(sent[1].body.Subject, language === 'es' ? /más informes.*2 de 2/ : /more reports.*2 of 2/);
  }
  sent.length = 0;
  await sendDigestEmail({ recipientEmail: 'a@example.com', language: 'en', items: [...Array(42)].map((_, n) => item(n, 80)) });
  assert.equal(sent.length, 1);
  fs.rmSync(dir, { recursive: true });
});
