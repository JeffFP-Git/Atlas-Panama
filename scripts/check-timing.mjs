// How long each evening's Registro checks took: node scripts/check-timing.mjs 2026-12-21 [more dates]
// Reads the finish time saved with each daily record on the live site. Changes nothing.
import fs from 'fs';
const env = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const key = env.match(/^API_KEY=(.*)$/m)[1].trim().replace(/^["']|["']$/g, '');
const get = async p => (await fetch('https://atlaspanama.com' + p, { headers: { Authorization: `Bearer ${key}` } })).json();
const r = await get('/subscribe/requests');
const subs = (r.requests || r.items || r).filter(s => s.confirmed);
const panama = d => d.toLocaleString('en-GB', { timeZone: 'America/Panama' });
for (const day of process.argv.slice(2)) {
  const done = [];
  for (let i = 0; i < subs.length; i += 8) {
    await Promise.all(subs.slice(i, i + 8).map(async s => {
      const c = await get(`/admin/compare?id=${s.id}&date=${day}&full=1`).catch(() => null);
      if (c?.date === day && c.currentRecord?.generatedAt) done.push(new Date(c.currentRecord.generatedAt));
    }));
  }
  done.sort((a, b) => a - b);
  if (!done.length) { console.log(day, 'no checks found'); continue; }
  const gaps = done.slice(1).map((d, i) => (d - done[i]) / 1000).sort((a, b) => a - b);
  console.log(`${day}: ${done.length} checks, first finished ${panama(done[0])}, last ${panama(done.at(-1))}; seconds per check: median ${Math.round(gaps[gaps.length >> 1])}, slowest 10% over ${Math.round(gaps[Math.floor(gaps.length * 0.9)])}`);
}
