// A person's own preferences, addressed by their private link token (?t=...).
import { readUser, writeUser, readCatalog, validToken, cleanPrefs, publicUser, pruneSnooze } from '../lib/store.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const t = req.query.t;
  if (!validToken(t)) return res.status(404).json({ error: 'unknown link' });
  const user = await readUser(t);
  if (!user) return res.status(404).json({ error: 'unknown link' });

  if (req.method === 'GET') {
    const catalog = await readCatalog();
    const pruned = pruneSnooze(user.snooze || []);
    const stale = pruned.length !== (user.snooze || []).length;
    if (stale) user.snooze = pruned;
    // Every write is a commit on the prefs branch, so visit telemetry is batched to 1 per 30 min.
    if (stale || !user.lastSeen || Date.now() - Date.parse(user.lastSeen) > 30 * 60 * 1000) {
      user.lastSeen = new Date().toISOString();
      user.visits = (user.visits || 0) + 1;
      try { await writeUser(user, 'visit'); } catch {}
    }
    return res.json({ user: publicUser(user), catalog });
  }
  if (req.method === 'POST') {
    const prefs = cleanPrefs(req.body || {});
    const now = new Date().toISOString();
    const updated = { ...user, ...prefs, updated: now, saves: (user.saves || 0) + 1, lastSeen: now };
    await writeUser(updated, 'save');
    return res.json({ ok: true, user: publicUser(updated) });
  }
  res.setHeader('Allow', 'GET, POST');
  return res.status(405).end();
}
