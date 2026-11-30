// Admin (?k=ADMIN_TOKEN): list people with their private links, add or remove people.
// To restore someone with their old link and ntfy topic, pass token= and topic= to create.
import { listUsers, readUser, writeUser, deleteUser, readStats, statId, newUser, validToken, cleanPrefs, ntfy, userQuiet, pruneSnooze } from '../lib/store.js';
import { isAdmin } from '../lib/auth.js';

const validTopic = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(t);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  const base = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  let stats = {};
  const view = (u) => ({
    name: u.name, link: `${base}/?t=${u.token}`, token: u.token, topic: u.topic,
    paused: !!u.paused, levels: u.levels || [], rules: u.rules || [], snooze: pruneSnooze(u.snooze || []), maxFreq: u.maxFreq || 0, quiet: userQuiet(u),
    created: u.created || null, updated: u.updated || null, lastSeen: u.lastSeen || null,
    visits: u.visits || 0, saves: u.saves || 0,
    alerts: stats[statId(u.token)] || { pushes: 0, openings: 0 },
  });

  async function create(src) {
    let rules = src.rules;
    if (typeof rules === 'string') { try { rules = JSON.parse(rules); } catch { rules = []; } }
    const prefs = cleanPrefs({ name: src.name, rules: rules || [] });
    const u = newUser(prefs.name, prefs.rules);
    if (src.token) {
      if (!validToken(src.token)) return res.status(400).json({ error: 'bad token' });
      if (await readUser(src.token)) return res.status(409).json({ error: 'token already in use' });
      u.token = src.token;
    }
    if (src.topic) {
      if (!validTopic(src.topic)) return res.status(400).json({ error: 'bad topic' });
      u.topic = src.topic;
    }
    await writeUser(u, 'add person');
    return res.json({ ok: true, user: view(u) });
  }

  if (req.method === 'GET' && req.query.action === 'create') return create(req.query); // plain-link variant
  if (req.method === 'GET' && req.query.action === 'migrate') return res.json(await migrateFromBlob());
  if (req.method === 'GET') {
    stats = await readStats();
    const users = await listUsers();
    users.sort((a, b) => String(a.created).localeCompare(String(b.created)));
    return res.json({ users: users.map(view) });
  }
  if (req.method === 'POST') {
    const { action } = req.body || {};
    if (action === 'create') return create(req.body);
    if (action === 'delete' && validToken(req.body.token)) {
      await deleteUser(req.body.token);
      return res.json({ ok: true });
    }
    if (action === 'test' && validToken(req.body.token)) {
      const u = await readUser(req.body.token);
      if (!u) return res.status(404).json({ error: 'not found' });
      return res.json({ ok: await ntfy(u.topic, `Test for ${u.name} ✅`) });
    }
    return res.status(400).json({ error: 'unknown action' });
  }
  return res.status(405).end();
}

// One-time copy of everyone from the old Vercel Blob store (users/<token>.json) into the
// encrypted prefs branch. Keeps token, topic and all prefs. People already on the new
// store are skipped, so running it twice is harmless. Safe to delete once done.
async function migrateFromBlob() {
  const { list, get } = await import('@vercel/blob');
  const out = { migrated: [], skipped: [], failed: [] };
  let cursor;
  do {
    const page = await list({ prefix: 'users/', cursor });
    for (const b of page.blobs) {
      try {
        const r = await get(b.pathname, { access: 'private', useCache: false });
        if (!r || r.statusCode !== 200 || !r.stream) throw new Error(`read ${r?.statusCode}`);
        const u = JSON.parse(await new Response(r.stream).text());
        if (!validToken(u.token)) throw new Error('no token');
        if (await readUser(u.token)) { out.skipped.push(u.name); continue; }
        await writeUser(u, `migrate ${u.name} from blob`);
        out.migrated.push(u.name);
      } catch (e) {
        out.failed.push({ file: b.pathname.slice(0, 12) + '…', error: String(e?.message || e).slice(0, 120) });
      }
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return out;
}
