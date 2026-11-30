// Prefs live in this GitHub repo, on an orphan "prefs" branch, one AES-256-GCM
// encrypted file per person (users/<hash of token>.enc). The repo is public, so
// nothing readable goes there: the file name is a hash and the body is ciphertext.
// The bot reads the same files from its own checkout, so it needs no network call.
//
// Env: GH_PREFS_TOKEN (fine-grained PAT, Contents read/write on this repo only),
//      PREFS_KEY (32 random bytes, base64; same value as the repo's PREFS_KEY secret),
//      GITHUB_REPO (optional, default MerlinMan5/nyc-urban-vb).
import crypto from 'node:crypto';

const REPO = process.env.GITHUB_REPO || 'MerlinMan5/nyc-urban-vb';
const PREFS_BRANCH = 'prefs';
const MAIN_BRANCH = 'main';
const AAD = Buffer.from('nyurban-prefs-v1'); // must match bot.py

// ---------- encryption ----------

function key() {
  const k = Buffer.from(process.env.PREFS_KEY || '', 'base64');
  if (k.length !== 32) throw new Error('PREFS_KEY must be 32 bytes, base64');
  return k;
}

export function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  c.setAAD(AAD);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]);
  return JSON.stringify({ v: 1, iv: iv.toString('base64'), ct: ct.toString('base64') }) + '\n';
}

export function decrypt(text) {
  const d = JSON.parse(text);
  if (d.v !== 1) throw new Error('unknown prefs format');
  const buf = Buffer.from(d.ct, 'base64');
  const c = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(d.iv, 'base64'));
  c.setAAD(AAD);
  c.setAuthTag(buf.subarray(-16));
  return JSON.parse(Buffer.concat([c.update(buf.subarray(0, -16)), c.final()]).toString('utf8'));
}

// ---------- GitHub contents API ----------

async function gh(path, { method = 'GET', body } = {}) {
  const r = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      Authorization: `Bearer ${process.env.GH_PREFS_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'nyurban-prefs',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  return r;
}

async function ghFail(r, what) {
  const msg = await r.text().catch(() => '');
  return new Error(`GitHub ${what}: ${r.status} ${msg.slice(0, 200)}`);
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');

async function getFile(path, ref) {
  const r = await gh(`/contents/${path}?ref=${ref}`);
  if (r.status === 404) return null;
  if (!r.ok) throw await ghFail(r, `read ${path}`);
  const j = await r.json();
  return { text: unb64(j.content), sha: j.sha };
}

// First write ever: create "prefs" as an orphan branch (no workflows, no app code).
async function ensurePrefsBranch() {
  const ref = await gh(`/git/ref/heads/${PREFS_BRANCH}`);
  if (ref.ok) return;
  const readme = 'Encrypted alert preferences, written by the prefs app. Do not edit by hand.\n';
  const tree = await gh('/git/trees', { method: 'POST', body: { tree: [{ path: 'README.md', mode: '100644', type: 'blob', content: readme }] } });
  if (!tree.ok) throw await ghFail(tree, 'create tree');
  const commit = await gh('/git/commits', { method: 'POST', body: { message: 'prefs: init', tree: (await tree.json()).sha, parents: [] } });
  if (!commit.ok) throw await ghFail(commit, 'create commit');
  const made = await gh('/git/refs', { method: 'POST', body: { ref: `refs/heads/${PREFS_BRANCH}`, sha: (await commit.json()).sha } });
  if (!made.ok && made.status !== 422) throw await ghFail(made, 'create branch'); // 422 = someone else just made it
}

async function putFile(path, text, message) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await getFile(path, PREFS_BRANCH).catch(() => null);
    const r = await gh(`/contents/${path}`, {
      method: 'PUT',
      body: { message, content: b64(text), branch: PREFS_BRANCH, ...(cur ? { sha: cur.sha } : {}) },
    });
    if (r.ok) return;
    if (r.status === 404 || (r.status === 422 && /branch/i.test(await r.clone().text()))) {
      await ensurePrefsBranch();
      continue;
    }
    if (r.status === 409 || r.status === 422) continue; // sha raced with another save; refetch and retry
    throw await ghFail(r, `write ${path}`);
  }
  throw new Error(`GitHub write ${path}: gave up after retries`);
}

// ---------- people ----------

const fileFor = (token) => `users/${crypto.createHash('sha256').update(`nyurban:${token}`).digest('hex').slice(0, 24)}.enc`;

export async function readUser(token) {
  const f = await getFile(fileFor(token), PREFS_BRANCH);
  if (!f) return null;
  const u = decrypt(f.text);
  return u.token === token ? u : null;
}

export async function writeUser(user, why = 'update') {
  await putFile(fileFor(user.token), encrypt(user), `prefs: ${why}`);
}

export async function deleteUser(token) {
  const path = fileFor(token);
  const cur = await getFile(path, PREFS_BRANCH);
  if (!cur) return;
  const r = await gh(`/contents/${path}`, { method: 'DELETE', body: { message: 'prefs: remove person', sha: cur.sha, branch: PREFS_BRANCH } });
  if (!r.ok) throw await ghFail(r, `delete ${path}`);
}

export async function listUsers() {
  const r = await gh(`/git/trees/${PREFS_BRANCH}?recursive=1`);
  if (r.status === 404 || r.status === 409) return []; // no branch yet
  if (!r.ok) throw await ghFail(r, 'list');
  const files = (await r.json()).tree.filter((t) => t.type === 'blob' && /^users\/[0-9a-f]+\.enc$/.test(t.path));
  const users = await Promise.all(files.map(async (t) => {
    const b = await gh(`/git/blobs/${t.sha}`);
    if (!b.ok) return null;
    try { return decrypt(unb64((await b.json()).content)); } catch { return null; }
  }));
  return users.filter(Boolean);
}

// ---------- health check (real read + write against GitHub) ----------

// Writes health.json on the prefs branch at most once an hour, so this can be hit
// unauthenticated without spamming commits. Returns what actually worked.
export async function checkHealth() {
  const out = { ok: false, read: false, write: false, wrote: false, at: new Date().toISOString() };
  try {
    const cur = await getFile('health.json', PREFS_BRANCH);
    out.read = true;
    const last = cur ? JSON.parse(cur.text).at : null;
    if (last && Date.now() - Date.parse(last) < 60 * 60 * 1000) {
      out.write = true; out.last = last;
    } else {
      await putFile('health.json', JSON.stringify({ at: out.at }) + '\n', 'prefs: health check');
      out.write = true; out.wrote = true;
    }
    key(); // PREFS_KEY present and well-formed
    out.ok = true;
  } catch (e) {
    out.error = String(e?.message || e).slice(0, 200);
  }
  return out;
}

// ---------- written by the bot (plain files on main) ----------

export async function readCatalog() {
  const f = await getFile('catalog.json', MAIN_BRANCH).catch(() => null);
  try { return f ? JSON.parse(f.text) : { venues: {} }; } catch { return { venues: {} }; }
}

// Alert counts live in state.json, keyed by a hash of the 6-char id (same as bot.py's throttle_id).
export const statId = (token) => crypto.createHash('sha256').update(token.slice(0, 6)).digest('hex').slice(0, 12);
export async function readStats() {
  const f = await getFile('state.json', MAIN_BRANCH).catch(() => null);
  try { return (f && JSON.parse(f.text).stats) || {}; } catch { return {}; }
}


export function validToken(t) {
  return typeof t === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(t);
}

export function randomString(n, alphabet = 'abcdefghijkmnpqrstuvwxyz23456789') {
  const bytes = crypto.randomBytes(n);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function newUser(name, rules = []) {
  return {
    token: randomString(28, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'),
    topic: topicFor(name),
    name: cleanName(name),
    paused: false,
    levels: [],
    rules,
    snooze: [],
    maxFreq: 0,
    quiet: { ...QUIET_DEFAULT },
    created: new Date().toISOString(),
  };
}

// ntfy topics allow [A-Za-z0-9_-], max 64 chars. The random tail keeps it unguessable.
export function topicFor(name) {
  const slug = cleanName(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'player';
  return `my-urban-vb-notifs-${slug}-${randomString(10)}`;
}

export function cleanName(n) {
  return String(n || '').replace(/[<>]/g, '').trim().slice(0, 40) || 'Player';
}

// Only the fields a person may change on their own page.
export function cleanPrefs(body) {
  const rules = Array.isArray(body?.rules)
    ? body.rules.slice(0, 20).map((r) => ({
        venue: String(r?.venue || '').slice(0, 40),
        levels: Array.isArray(r?.levels) ? r.levels.slice(0, 30).map((x) => String(x).slice(0, 80)) : [],
      })).filter((r) => r.venue)
    : [];
  const snooze = Array.isArray(body?.snooze)
    ? pruneSnooze(body.snooze.map(String).filter((d) => /^\d{1,2}\/\d{1,2}$/.test(d))).slice(0, 60)
    : [];
  const levels = Array.isArray(body?.levels) ? body.levels.slice(0, 30).map((x) => String(x).slice(0, 80)) : [];
  return { name: cleanName(body?.name), paused: !!body?.paused, levels, rules, snooze, maxFreq: cleanFreq(body?.maxFreq), quiet: cleanQuiet(body?.quiet) };
}

// Max one push per N minutes; openings in between are batched into the next push.
// 0 = every opening; otherwise 10..240 min in 5-min steps (the bot runs every 5 min,
// so 5 would behave the same as 0).
export function cleanFreq(v) {
  const n = Math.round(Number(v) / 5) * 5;
  return Number.isFinite(n) && n >= 10 ? Math.min(n, 240) : 0;
}

// Quiet hours (ET, whole hours, end exclusive; may wrap midnight). On by default.
export const QUIET_DEFAULT = { on: true, start: 0, end: 8 };
export function cleanQuiet(q) {
  if (!q || typeof q !== 'object') return { ...QUIET_DEFAULT };
  const hr = (v, d) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= 23 ? n : d; };
  return { on: !!q.on, start: hr(q.start, QUIET_DEFAULT.start), end: hr(q.end, QUIET_DEFAULT.end) };
}
export const userQuiet = (u) => (u.quiet ? cleanQuiet(u.quiet) : { ...QUIET_DEFAULT });

// 'M/D' dates before today (ET) are dropped. Dates are year-less; anything more than
// ~6 months back is read as next year (same rule the bot uses).
export function todayET() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date()).map((x) => [x.type, Number(x.value)]));
  return p;
}
export function isPastDate(mmdd, t = todayET()) {
  const [m, d] = mmdd.split('/').map(Number);
  const year = t.year + (m < t.month - 6 ? 1 : 0);
  return year * 10000 + m * 100 + d < t.year * 10000 + t.month * 100 + t.day;
}
export function pruneSnooze(list) {
  const t = todayET();
  return [...new Set(list)].filter((d) => !isPastDate(d, t));
}

export function publicUser(u) {
  const { token, ...rest } = u;
  return { ...rest, quiet: userQuiet(u), snooze: pruneSnooze(u.snooze || []) };
}

export async function ntfy(topic, message, title = 'NY Urban volleyball') {
  const r = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: 'POST',
    body: message,
    headers: { Title: title, Priority: 'high', Tags: 'volleyball' },
  });
  return r.ok;
}
