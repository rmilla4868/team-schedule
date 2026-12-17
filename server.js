// Team schedule — server for Railway (or any Node host).
// Saves to Postgres when DATABASE_URL is set, otherwise to data.json (for local testing only).
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const TZ = (() => {
  const want = (process.env.SCHEDULE_TZ || 'America/Chicago').trim();
  try { new Intl.DateTimeFormat('en-US', { timeZone: want }); return want; }
  catch { console.error(`SCHEDULE_TZ "${want}" isn't a real time zone (it should look like America/Chicago). Using America/Chicago.`); return 'America/Chicago'; }
})();
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) console.warn('SESSION_SECRET is not set: everyone will be signed out whenever the app restarts.');

/* ---------------- storage: one table of JSON documents ---------------- */
let store;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  // Railway's private address (*.railway.internal) doesn't use SSL; public addresses usually do.
  let useSsl = process.env.PGSSL === 'off' ? false : !process.env.DATABASE_URL.includes('railway.internal');
  const mkPool = () => new Pool({ connectionString: process.env.DATABASE_URL, ssl: useSsl ? { rejectUnauthorized: false } : false, connectionTimeoutMillis: 10000 });
  let pool = mkPool();
  store = {
    async init() {
      try { await pool.query('CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL, PRIMARY KEY (col, id))'); }
      catch (e) {
        if (/ssl/i.test(e.message)) { useSsl = !useSsl; await pool.end().catch(() => {}); pool = mkPool(); console.log('Retrying the database ' + (useSsl ? 'with' : 'without') + ' SSL.'); }
        throw e;
      }
    },
    async all(col) { return (await pool.query('SELECT data FROM docs WHERE col=$1', [col])).rows.map(r => r.data); },
    async get(col, id) { const r = await pool.query('SELECT data FROM docs WHERE col=$1 AND id=$2', [col, id]); return r.rows[0] ? r.rows[0].data : null; },
    async put(col, id, data) { await pool.query('INSERT INTO docs (col,id,data) VALUES ($1,$2,$3) ON CONFLICT (col,id) DO UPDATE SET data=EXCLUDED.data', [col, id, data]); },
    async del(col, id) { await pool.query('DELETE FROM docs WHERE col=$1 AND id=$2', [col, id]); },
  };
} else {
  const file = process.env.DATA_FILE || path.join(__dirname, 'data.json');
  let db = {};
  const save = () => fs.writeFileSync(file, JSON.stringify(db));
  store = {
    async init() { if (fs.existsSync(file)) db = JSON.parse(fs.readFileSync(file, 'utf8')); console.warn('No DATABASE_URL: saving to ' + file + ' (fine for testing, not for Railway).'); },
    async all(col) { return Object.values(db[col] || {}); },
    async get(col, id) { return (db[col] || {})[id] || null; },
    async put(col, id, data) { (db[col] = db[col] || {})[id] = data; save(); },
    async del(col, id) { if (db[col]) delete db[col][id]; save(); },
  };
}

/* ---------------- passwords and sessions ---------------- */
const norm = e => String(e || '').trim().toLowerCase();
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pw), salt, 64).toString('hex');
}
function checkPw(pw, stored) {
  if (!stored) return false;
  const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(String(pw), salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function makeCookie(email, ver) {
  const v = Buffer.from(JSON.stringify({ e: email, v: ver, x: Date.now() + 30 * 864e5 })).toString('base64url');
  return v + '.' + sign(v);
}
function readCookie(req) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [v, s] = m[1].split('.');
  if (!v || !s) return null;
  const good = Buffer.from(sign(v)), got = Buffer.from(s);
  if (good.length !== got.length || !crypto.timingSafeEqual(good, got)) return null;
  try { const o = JSON.parse(Buffer.from(v, 'base64url').toString()); return o.x > Date.now() ? o : null; } catch { return null; }
}
const secure = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
const setCookie = (res, val, age) => res.setHeader('Set-Cookie', `sid=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`);

/* ---------------- first run: starting data ---------------- */
async function seed() {
  if (!(await store.get('settings', 'main'))) {
    await store.put('settings', 'main', {
      open: '07:30', close: '15:30', minCov: 2,
      teams: [{ id: 'en', name: 'English', target: 2 }, { id: 'zh', name: 'Mandarin', target: 2 }],
      feishu: { enabled: true, time: '06:45', weekdaysOnly: true, lastSent: '' },
    });
    const E = ['email', '07:00', '07:30'];
    const P = [
      ['payton', 'Payton', 'en', [E, ['break', '09:30', '09:45'], ['lunch', '11:00', '11:30'], ['break', '14:00', '14:15']]],
      ['robert', 'Robert', 'en', [E, ['break', '10:30', '10:45'], ['lunch', '12:00', '12:30'], ['break', '14:15', '14:30']]],
      ['anthony', 'Anthony', 'en', [E, ['break', '08:45', '09:00'], ['lunch', '13:00', '13:30'], ['break', '14:45', '15:00']]],
      ['helen', 'Helen', 'zh', [E, ['break', '09:30', '09:45'], ['lunch', '11:30', '12:00'], ['break', '13:30', '13:45']]],
      ['haven', 'Haven', 'zh', [E, ['break', '09:00', '09:15'], ['lunch', '12:00', '12:30'], ['break', '14:00', '14:15']]],
      ['elena', 'Elena', 'zh', [E, ['break', '10:15', '10:30'], ['lunch', '12:30', '13:00'], ['break', '14:45', '15:00']]],
    ];
    let i = 0;
    for (const [id, name, team, b] of P) await store.put('people', id, { id, name, team, email: '', order: ++i, start: '07:00', end: '15:30', blocks: b.map(([type, start, end]) => ({ type, start, end })) });
    console.log('Loaded the starting schedule.');
  }
  await migrate();
  const ae = norm(process.env.ADMIN_EMAIL), ap = process.env.ADMIN_PASSWORD;
  if (ae && ap) {
    const u = await store.get('users', ae);
    if (!u || u.role !== 'manager') { await store.put('users', ae, { email: ae, role: 'manager', pw: hashPw(ap), ver: 1 }); console.log('Manager account ready: ' + ae); }
  }
}

// One-time data changes. Each runs once, then is remembered in settings.migrations.
const MIGRATIONS = {
  // Biweekly 1x1s from the manager's Lark calendar (next ones: Tue Dec 22 and Wed Dec 23, 2026)
  '2026-12-1x1s': async () => {
    const people = await store.all('people'), ids = new Set(people.map(p => p.id));
    const list = [
      ['payton', '2026-12-08', '09:00', '09:30'], ['robert', '2026-12-08', '10:00', '10:30'], ['elena', '2026-12-08', '11:00', '11:30'],
      ['anthony', '2026-12-09', '09:00', '09:30'], ['haven', '2026-12-09', '10:00', '10:30'], ['helen', '2026-12-09', '10:30', '11:00'],
    ];
    for (const [person, date, start, end] of list) if (ids.has(person))
      await store.put('items', '1x1-' + person, { id: '1x1-' + person, person, date, start, end, title: '1x1', repeat: 'biweekly' });
  },
};
async function migrate() {
  const st = (await store.get('settings', 'main')) || {};
  const done = new Set(st.migrations || []);
  let changed = false;
  for (const [k, fn] of Object.entries(MIGRATIONS)) if (!done.has(k)) { await fn(); done.add(k); changed = true; console.log('Applied data update: ' + k); }
  if (changed) await store.put('settings', 'main', { ...(await store.get('settings', 'main')), migrations: [...done] });
}

/* ---------------- app ---------------- */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'same-origin'); next(); });

// mutations must be JSON (stops cross-site form posts)
app.use('/api', (req, res, next) => {
  // DELETE carries no body, and browsers can't send it cross-site without permission, so only check POST/PUT/PATCH
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) return res.status(415).json({ error: 'JSON only' });
  next();
});

async function who(req) {
  const c = readCookie(req);
  if (!c) return null;
  const u = await store.get('users', c.e);
  if (!u || (u.ver || 1) !== c.v) return null;
  return u;
}
const need = role => async (req, res, next) => {
  const u = await who(req);
  if (!u) return res.status(401).json({ error: 'Please sign in.' });
  if (role === 'manager' && u.role !== 'manager') return res.status(403).json({ error: 'Managers only.' });
  req.user = u; next();
};
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const tries = new Map();
app.post('/api/login', wrap(async (req, res) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress;
  const t = tries.get(ip) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 15 * 60e3) { t.n = 0; t.at = Date.now(); }
  if (t.n >= 10) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes.' });
  const email = norm(req.body.email), u = await store.get('users', email);
  if (!u || !checkPw(req.body.password || '', u.pw)) { t.n++; tries.set(ip, t); return res.status(401).json({ error: 'Wrong email or password.' }); }
  tries.delete(ip);
  setCookie(res, makeCookie(email, u.ver || 1), 30 * 86400);
  res.json({ ok: true });
}));
app.post('/api/logout', (req, res) => { setCookie(res, '', 0); res.json({ ok: true }); });

app.get('/api/me', wrap(async (req, res) => {
  const u = await who(req);
  if (!u) return res.status(401).json({ error: 'Please sign in.' });
  res.json({ email: u.email, role: u.role });
}));

app.post('/api/password', need(), wrap(async (req, res) => {
  const { current, next: nw } = req.body;
  if (!checkPw(current || '', req.user.pw)) return res.status(400).json({ error: 'Current password is wrong.' });
  if (String(nw || '').length < 8) return res.status(400).json({ error: 'Use at least 8 characters.' });
  const u = { ...req.user, pw: hashPw(nw), ver: (req.user.ver || 1) + 1 };
  await store.put('users', u.email, u);
  setCookie(res, makeCookie(u.email, u.ver), 30 * 86400);
  res.json({ ok: true });
}));

// Everything a viewer may see. Members only ever get their own person and items.
app.get('/api/state', need(), wrap(async (req, res) => {
  const [people, items, settings, users] = await Promise.all([store.all('people'), store.all('items'), store.get('settings', 'main'), store.all('users')]);
  if (req.user.role === 'manager') {
    const { feishu = {} } = settings || {};
    return res.json({
      role: 'manager', people, items, settings,
      logins: users.filter(u => u.role === 'member').map(u => u.email),
      managers: users.filter(u => u.role === 'manager').map(u => u.email),
      feishuReady: !!process.env.FEISHU_WEBHOOK, feishu,
      timeoff: timeoff.entries, timeoffInfo: timeoffInfo(),
    });
  }
  const me = people.find(p => norm(p.email) === req.user.email);
  res.json({
    role: 'member',
    people: me ? [me] : [],
    items: me ? items.filter(i => i.person === me.id) : [],
    timeoff: me ? timeoff.entries.filter(t => t.person === me.id) : [],
    settings: { open: settings?.open, close: settings?.close },
  });
}));

const clean = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
const okId = id => /^[A-Za-z0-9_-]{1,64}$/.test(id);
const okT = t => /^\d{2}:\d{2}$/.test(t);

app.put('/api/people/:id', need('manager'), wrap(async (req, res) => {
  if (!okId(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const b = req.body;
  if (!okT(b.start) || !okT(b.end) || !Array.isArray(b.blocks)) return res.status(400).json({ error: 'Bad schedule' });
  const p = { ...clean(b, ['name', 'team', 'email', 'order', 'start', 'end', 'rippling']), id: req.params.id, email: norm(b.email),
    blocks: b.blocks.filter(x => okT(x.start) && okT(x.end)).map(x => clean(x, ['type', 'start', 'end', 'label'])) };
  const old = await store.get('people', p.id);
  // if a person's email changes, move their login with it
  if (old && norm(old.email) && norm(old.email) !== p.email) {
    const u = await store.get('users', norm(old.email));
    if (u && u.role === 'member') { await store.del('users', u.email); if (p.email && !(await store.get('users', p.email))) await store.put('users', p.email, { ...u, email: p.email, ver: (u.ver || 1) + 1 }); }
  }
  await store.put('people', p.id, p);
  rematchTimeoff().catch(() => {});
  if (await notePerson(old, p).catch(() => false)) res.setHeader('X-Held', '1');
  res.json(p);
}));
app.delete('/api/people/:id', need('manager'), wrap(async (req, res) => {
  const p = await store.get('people', req.params.id);
  if (p && p.email) { const u = await store.get('users', norm(p.email)); if (u && u.role === 'member') await store.del('users', u.email); }
  await store.del('people', req.params.id);
  if (p && await notePerson(p, null).catch(() => false)) res.setHeader('X-Held', '1');
  for (const i of await store.all('items')) if (i.person === req.params.id) await store.del('items', i.id);
  res.json({ ok: true });
}));
app.put('/api/items/:id', need('manager'), wrap(async (req, res) => {
  const b = req.body;
  if (!okId(req.params.id) || !okT(b.start) || !okT(b.end) || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) return res.status(400).json({ error: 'Bad item' });
  const people = await store.all('people'), p = people.find(x => x.id === b.person);
  if (!p) return res.status(400).json({ error: 'Unknown person' });
  const m = t => +t.slice(0, 2) * 60 + +t.slice(3);
  if ((p.blocks || []).some(x => x.type === 'lunch' && m(b.start) < m(x.end) && m(x.start) < m(b.end))) return res.status(400).json({ error: 'That overlaps a lunch. Lunches can’t be moved.' });
  const it = { ...clean(b, ['date', 'person', 'title', 'start', 'end']), repeat: normRep(b.repeat), id: req.params.id };
  const oldIt = await store.get('items', it.id);
  await store.put('items', it.id, it);
  if (await noteItem(oldIt, it, p).catch(() => false)) res.setHeader('X-Held', '1');
  res.json(it);
}));
app.delete('/api/items/:id', need('manager'), wrap(async (req, res) => {
  const it = await store.get('items', req.params.id);
  await store.del('items', req.params.id);
  if (it && await noteItem(it, null, await store.get('people', it.person)).catch(() => false)) res.setHeader('X-Held', '1');
  res.json({ ok: true });
}));
app.put('/api/settings', need('manager'), wrap(async (req, res) => {
  const old = (await store.get('settings', 'main')) || {};
  const b = req.body, s = { ...old };
  if (okT(b.open || '')) s.open = b.open;
  if (okT(b.close || '')) s.close = b.close;
  if (b.minCov !== undefined) s.minCov = Math.max(0, +b.minCov || 0);
  if (Array.isArray(b.teams)) s.teams = b.teams.map(t => ({ id: String(t.id).slice(0, 64), name: String(t.name || 'Team').slice(0, 60), target: Math.max(0, +t.target || 0) }));
  if (b.feishu) s.feishu = { ...(old.feishu || {}), enabled: !!b.feishu.enabled, time: okT(b.feishu.time || '') ? b.feishu.time : (old.feishu?.time || '06:45'), weekdaysOnly: !!b.feishu.weekdaysOnly, postChanges: b.feishu.postChanges !== false };
  await store.put('settings', 'main', s);
  res.json(s);
}));

// Logins for team members: their work email + a password the manager sets
app.post('/api/people/:id/password', need('manager'), wrap(async (req, res) => {
  const p = await store.get('people', req.params.id);
  if (!p || !p.email) return res.status(400).json({ error: 'Add their work email first.' });
  if (String(req.body.password || '').length < 8) return res.status(400).json({ error: 'Use at least 8 characters.' });
  const ex = await store.get('users', p.email);
  if (ex && ex.role === 'manager') return res.status(400).json({ error: 'That email is a manager login.' });
  await store.put('users', p.email, { email: p.email, role: 'member', pw: hashPw(req.body.password), ver: (ex?.ver || 0) + 1 });
  res.json({ ok: true });
}));
app.delete('/api/people/:id/password', need('manager'), wrap(async (req, res) => {
  const p = await store.get('people', req.params.id);
  if (p && p.email) { const u = await store.get('users', p.email); if (u && u.role === 'member') await store.del('users', p.email); }
  res.json({ ok: true });
}));
app.post('/api/managers', need('manager'), wrap(async (req, res) => {
  const email = norm(req.body.email);
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter an email.' });
  if (String(req.body.password || '').length < 8) return res.status(400).json({ error: 'Use at least 8 characters.' });
  const ex = await store.get('users', email);
  await store.put('users', email, { email, role: 'manager', pw: hashPw(req.body.password), ver: (ex?.ver || 0) + 1 });
  res.json({ ok: true });
}));
app.delete('/api/managers/:email', need('manager'), wrap(async (req, res) => {
  const email = norm(req.params.email);
  if (email === req.user.email) return res.status(400).json({ error: 'You can’t remove yourself.' });
  const u = await store.get('users', email);
  if (u && u.role === 'manager') await store.del('users', email);
  res.json({ ok: true });
}));

/* ---------------- Rippling time off (iCal feed) ---------------- */
// Reads RIPPLING_ICS_URL every 30 minutes and matches each entry to a person by name
// (their schedule name, or the "Name in Rippling" set on their card).
let timeoff = { entries: [], fetchedAt: 0, error: '', found: 0 };
function icsUnfold(txt) { return txt.replace(/\r?\n[ \t]/g, '').split(/\r?\n/); }
function icsText(v) { return v.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim(); }
function icsWhen(key, val) { // -> { date: 'YYYY-MM-DD', hm: 'HH:MM' | null }
  if (/VALUE=DATE(?!-)/.test(key) || /^\d{8}$/.test(val)) return { date: `${val.slice(0, 4)}-${val.slice(4, 6)}-${val.slice(6, 8)}`, hm: null };
  const mm = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(val);
  if (!mm) return null;
  if (mm[7] === 'Z') { // UTC: convert to the schedule's time zone
    const dt = new Date(Date.UTC(+mm[1], +mm[2] - 1, +mm[3], +mm[4], +mm[5]));
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(dt).map(x => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
  }
  return { date: `${mm[1]}-${mm[2]}-${mm[3]}`, hm: `${mm[4]}:${mm[5]}` }; // local or TZID time: treated as schedule time
}
function parseIcs(txt) {
  const out = []; let ev = null;
  for (const line of icsUnfold(txt)) {
    if (line === 'BEGIN:VEVENT') { ev = {}; continue; }
    if (line === 'END:VEVENT') { if (ev && ev.start && ev.summary && ev.status !== 'CANCELLED') out.push(ev); ev = null; continue; }
    if (!ev) continue;
    const i = line.indexOf(':'); if (i < 0) continue;
    const key = line.slice(0, i).toUpperCase(), val = line.slice(i + 1).trim(), name = key.split(';')[0];
    if (name === 'SUMMARY') ev.summary = icsText(val);
    else if (name === 'DTSTART') ev.start = icsWhen(key, val);
    else if (name === 'DTEND') ev.end = icsWhen(key, val);
    else if (name === 'STATUS') ev.status = val.toUpperCase();
  }
  return out;
}
const addDay = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const wordRe = s => new RegExp('(^|[^\\p{L}])' + s.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+') + '($|[^\\p{L}])', 'iu');
function matchTimeoff(events, people) {
  const names = people.map(p => ({ p, res: [p.name, ...String(p.rippling || '').split(',')].map(s => s.trim()).filter(s => s.length > 1).map(s => [s, wordRe(s)]) }));
  const today = localNow().day, lo = addDay(today, -35), hi = addDay(today, 180), entries = [];
  for (const ev of events) {
    const from = ev.start.date;
    let to = ev.end ? ev.end.date : from;
    if (ev.end && !ev.end.hm && to > from) to = addDay(to, -1); // all-day DTEND is exclusive
    if (ev.end && ev.end.hm && ev.end.hm === '00:00' && to > from) to = addDay(to, -1);
    if (to < lo || from > hi) continue;
    // prefer the longest matching name, so "Helen Wu" beats "Helen"
    let best = null;
    for (const { p, res } of names) for (const [s, re] of res) if (re.test(ev.summary) && (!best || s.length > best.s.length)) best = { p, s };
    if (!best) continue;
    // "Haven Lee - PTO", "PTO: Haven Lee", "Haven Lee (Vacation)" -> the part without the person's name
    const parts = ev.summary.split(/\s[-–—:|]\s|\s*[()]\s*|:\s/).map(x => x.trim()).filter(Boolean);
    const rest = parts.filter(x => !wordRe(best.s).test(x));
    const label = rest.length && rest.length < parts.length ? rest.join(' · ') : 'Time off';
    const timed = !!ev.start.hm && !(ev.end && ev.end.hm === '00:00' && ev.start.hm === '00:00');
    entries.push({ person: best.p.id, from, to, start: timed ? ev.start.hm : null, end: timed && ev.end ? ev.end.hm : null, label: label.slice(0, 40) });
  }
  return entries;
}
async function refreshTimeoff() {
  const url = (process.env.RIPPLING_ICS_URL || '').trim().replace(/^webcal:\/\//i, 'https://');
  if (!url) return;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'team-schedule' } });
    if (!r.ok) throw new Error('Rippling answered ' + r.status);
    const txt = await r.text();
    if (!txt.includes('BEGIN:VCALENDAR')) throw new Error('That link didn’t return a calendar feed');
    const events = parseIcs(txt), people = await store.all('people'), before = timeoff.entries, hadData = !!timeoff.fetchedAt;
    timeoff = { entries: matchTimeoff(events, people), fetchedAt: Date.now(), error: '', found: events.length };
    if (hadData) noteTimeoff(before, timeoff.entries, people).catch(e => console.error('Time-off notice failed:', e.message));
    await store.put('timeoff', 'cache', { events, fetchedAt: timeoff.fetchedAt });
    console.log(`Rippling: ${events.length} entries, ${timeoff.entries.length} for your team`);
  } catch (e) {
    timeoff = { ...timeoff, error: e.message };
    console.error('Rippling feed failed:', e.message);
  }
}
async function rematchTimeoff() { // after people change, re-match from the saved feed without refetching
  const c = await store.get('timeoff', 'cache');
  if (c && c.events) timeoff = { ...timeoff, entries: matchTimeoff(c.events, await store.all('people')), fetchedAt: timeoff.fetchedAt || c.fetchedAt, found: c.events.length };
}
// Tell Feishu when Rippling adds or removes time off for today (or the next workday, after hours)
async function noteTimeoff(before, after, people) {
  const st = await store.get('settings', 'main'), w = windowState(st);
  if (!process.env.FEISHU_WEBHOOK || !w.f.enabled || w.f.postChanges === false) return;
  const key = t => [t.person, t.from, t.to, t.start, t.end, t.label].join('|');
  const A = new Map(before.map(t => [key(t), t])), B = new Map(after.map(t => [key(t), t]));
  const byId = Object.fromEntries(people.map(p => [p.id, p]));
  const days = w.open ? [w.today] : [...new Set([w.today, w.next])], held = [];
  const hours = (t, p) => t.start || t.end ? `, ${fmt(t.start ? m(t.start) : m(p.start))}–${fmt(t.end ? m(t.end) : m(p.end))}` : '';
  for (const d of days) {
    const when = d === w.today ? ' today' : ` on ${dayName(d)}`, on = t => d >= t.from && d <= t.to;
    const notes = [];
    for (const [k, t] of B) if (!A.has(k) && on(t) && byId[t.person]) notes.push([k, `${byId[t.person].name} is off${when} (${t.label}${hours(t, byId[t.person])}), from Rippling`]);
    for (const [k, t] of A) if (!B.has(k) && on(t) && byId[t.person]) notes.push([k, `${byId[t.person].name}’s time off${when} (${t.label}) was removed in Rippling`]);
    for (const [k, text] of notes) {
      if (w.open) queue('off:' + k + ':' + d, text); else held.push(['off:' + k + ':' + d, d, text]);
    }
  }
  if (held.length) await hold(st, held);
}
function offOn(p, d) { // minutes off for person p on day d: [{s, e, label}]
  const out = [];
  for (const t of timeoff.entries) {
    if (t.person !== p.id || d < t.from || d > t.to) continue;
    const s = t.start && d === t.from ? Math.max(m(t.start), m(p.start)) : m(p.start);
    const e = t.end && d === t.to ? Math.min(m(t.end), m(p.end)) : m(p.end);
    if (e > s) out.push({ s, e, label: t.label });
  }
  return out;
}
app.post('/api/timeoff/refresh', need('manager'), wrap(async (req, res) => {
  if (!process.env.RIPPLING_ICS_URL) return res.status(400).json({ error: 'RIPPLING_ICS_URL is not set in Railway.' });
  await refreshTimeoff();
  if (timeoff.error) return res.status(400).json({ error: timeoff.error });
  res.json({ ok: true });
}));
const timeoffInfo = () => ({ ready: !!process.env.RIPPLING_ICS_URL, fetchedAt: timeoff.fetchedAt, error: timeoff.error, found: timeoff.found });

/* ---------------- repeating items ---------------- */
function normRep(r) { return r === true ? 'daily' : (['daily', 'weekly', 'biweekly'].includes(r) ? r : ''); }
function occurs(i, d) {
  if (i.date === d) return true;
  const r = normRep(i.repeat);
  if (!r || i.date > d) return false;
  if (r === 'daily') return true;
  const n = Math.round((Date.parse(d + 'T12:00:00Z') - Date.parse(i.date + 'T12:00:00Z')) / 864e5);
  return n % (r === 'weekly' ? 7 : 14) === 0;
}

/* ---------------- Feishu daily post ---------------- */
const m = t => +t.slice(0, 2) * 60 + +t.slice(3);
const fmt = x => { let h = Math.floor(x / 60), mm = x % 60; const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12; return h + ':' + String(mm).padStart(2, '0') + ' ' + ap; };
const LABEL = { email: 'Email', phones: 'Phones', break: 'Break', lunch: 'Lunch', other: 'Other' };
const ICON = { email: '🟨', phones: '🟦', break: '🟥', lunch: '🟫', task: '🟪', off: '⬛', other: '⬜' };
function stat(p, t, items, off = []) {
  if (t < m(p.start) || t >= m(p.end)) return null;
  for (const o of off) if (t >= o.s && t < o.e) return { type: 'off', label: o.label || 'Time off' };
  for (const b of p.blocks || []) if (b.type === 'lunch' && t >= m(b.start) && t < m(b.end)) return { type: 'lunch', label: b.label || 'Lunch' };
  for (const i of items) if (i.person === p.id && t >= m(i.start) && t < m(i.end)) return { type: 'task', label: i.title };
  for (const b of p.blocks || []) if (t >= m(b.start) && t < m(b.end)) return { type: b.type, label: b.label || LABEL[b.type] || b.type };
  return { type: 'phones', label: 'Phones' };
}
function segs(p, items, off = []) {
  const out = [];
  for (let t = m(p.start); t < m(p.end); t += 15) {
    const s = stat(p, t, items, off), l = out[out.length - 1];
    if (l && l.type === s.type && l.label === s.label && l.e === t) l.e = t + 15; else out.push({ ...s, s: t, e: t + 15 });
  }
  return out;
}
const esc = s => String(s).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
function localNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}:${parts.minute}`, wd: parts.weekday };
}
async function buildCard(day, changes) {
  const [people, all, st] = await Promise.all([store.all('people'), store.all('items'), store.get('settings', 'main')]);
  const items = all.filter(i => occurs(i, day));
  const teams = st?.teams || [], ids = new Set(teams.map(t => t.id));
  people.sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  const groups = teams.map(t => ({ ...t, people: people.filter(p => p.team === t.id) }));
  const rest = people.filter(p => !ids.has(p.team));
  if (rest.length) groups.push({ name: teams.length ? 'No team' : 'Team', people: rest });
  const d = new Date(day + 'T12:00:00Z');
  const title = 'Schedule for ' + d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const els = [];
  if (changes && changes.length) els.push({ tag: 'div', text: { tag: 'lark_md', content: '**What changed**\n' + changes.map(c => '• ' + esc(c)).join('\n') } }, { tag: 'hr' });
  const offs = people.map(p => [p, offOn(p, day)]).filter(([, o]) => o.length);
  const offLine = offs.length ? '\n**Off:** ' + offs.map(([p, o]) => {
    const full = o.length === 1 && o[0].s <= m(p.start) && o[0].e >= m(p.end);
    return esc(p.name) + ' (' + esc(o[0].label) + (full ? '' : ', ' + o.map(x => fmt(x.s) + '–' + fmt(x.e)).join(', ')) + ')';
  }).join(' · ') : '';
  els.push({ tag: 'div', text: { tag: 'lark_md', content: '🟨 Email  🟦 Phones  🟥 Break  🟫 Lunch  🟪 Added  ⬛ Off\nEach square is 30 minutes.' + offLine } });
  for (const g of groups.filter(g => g.people.length)) {
    els.push({ tag: 'hr' });
    els.push({ tag: 'div', text: { tag: 'lark_md', content: `**${esc(g.name)}**` } });
    for (const p of g.people) {
      let bar = '';
      const off = offOn(p, day);
      for (let t = m(p.start); t < m(p.end); t += 30) {
        const a = stat(p, t, items, off), b = t + 15 < m(p.end) ? stat(p, t + 15, items, off) : a;
        bar += ICON[(a.type !== 'phones' ? a : b).type] || ICON.other;
      }
      const list = segs(p, items, off).filter(s => s.type !== 'phones').map(s => s.type === 'task'
        ? `<font color='red'>**${fmt(s.s)} ${esc(s.label)}**</font>`
        : `${fmt(s.s)} ${esc(s.label)}`).join(' · ');
      els.push({ tag: 'div', text: { tag: 'lark_md', content: `**${esc(p.name)}**  ${fmt(m(p.start))}–${fmt(m(p.end))}\n${bar}\n${list || 'Phones all day'}` } });
    }
  }
  if (process.env.APP_URL) els.push({ tag: 'action', actions: [{ tag: 'button', type: 'primary', text: { tag: 'plain_text', content: 'Open the schedule' }, url: process.env.APP_URL }] });
  return { config: { wide_screen_mode: true }, header: { template: changes ? 'orange' : 'blue', title: { tag: 'plain_text', content: (changes ? 'Updated: ' : '') + title } }, elements: els };
}
async function sendFeishu(day, changes) {
  const url = process.env.FEISHU_WEBHOOK;
  if (!url) throw new Error('FEISHU_WEBHOOK is not set in Railway.');
  const body = { msg_type: 'interactive', card: await buildCard(day, changes) };
  if (process.env.FEISHU_SECRET) {
    const ts = Math.floor(Date.now() / 1000).toString();
    body.timestamp = ts;
    body.sign = crypto.createHmac('sha256', ts + '\n' + process.env.FEISHU_SECRET).update('').digest('base64');
  }
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j.code && j.code !== 0)) throw new Error('Feishu said: ' + (j.msg || r.status));
  return j;
}
app.post('/api/feishu/test', need('manager'), wrap(async (req, res) => {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.body.day || '') ? req.body.day : localNow().day;
  try { await sendFeishu(day); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
}));

app.get('/api/feishu/preview', need('manager'), wrap(async (req, res) => res.json(await buildCard(req.query.day || localNow().day))));

/* ---------------- posting schedule changes ---------------- */
// During business hours, changes to today are collected for a minute (up to 3 while edits keep coming)
// and posted as one updated card. Outside business hours, changes to today or the next workday are held,
// and the manager is asked right away whether to post now; if not, they go out with the next morning post.
const pending = new Map(); let pendT = null, pendFirst = 0, seq = 0;
const span = (a, b) => `${fmt(m(a))}–${fmt(m(b))}`;
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const wdOf = d => new Date(d + 'T12:00:00Z').getUTCDay(); // 0 Sun .. 6 Sat
const dayName = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
function postDays(f) { // can the morning post run on day d?
  return d => !(f.weekdaysOnly && (wdOf(d) === 0 || wdOf(d) === 6));
}
function windowState(st) {
  const f = st?.feishu || {}, n = localNow(), ok = postDays(f);
  const open = ok(n.day) && n.hm >= (f.time || '06:45') && n.hm < (st?.close || '15:30');
  let next = ok(n.day) && n.hm < (f.time || '06:45') ? n.day : addDays(n.day, 1);
  for (let i = 0; i < 7 && !ok(next); i++) next = addDays(next, 1);
  return { open, today: n.day, next, f };
}
function itemText(oldIt, it, p, d, today, prevText) {
  const name = p ? p.name : 'Someone', was = !!oldIt && occurs(oldIt, d), now = !!it && occurs(it, d);
  const when = d === today ? '' : ` on ${dayName(d)}`;
  if (!was && !now) return undefined;
  if (!was && now) return `Added: ${it.title} for ${name}${when}, ${span(it.start, it.end)}`;
  if (was && !now) return prevText && prevText.startsWith('Added:') ? null : `Removed: ${name}’s ${oldIt.title}${when} (${span(oldIt.start, oldIt.end)})`;
  if (oldIt.start === it.start && oldIt.end === it.end && oldIt.title === it.title && oldIt.person === it.person) return undefined;
  if (prevText && prevText.startsWith('Added:')) return `Added: ${it.title} for ${name}${when}, ${span(it.start, it.end)}`;
  return `Changed: ${name}’s ${it.title}${when} is now ${span(it.start, it.end)} (was ${span(oldIt.start, oldIt.end)})`;
}
function personText(a, b) {
  if (!a && b) return `Added ${b.name} to the schedule (${span(b.start, b.end)})`;
  if (a && !b) return `Removed ${a.name} from the schedule`;
  const out = [];
  if (a.start !== b.start || a.end !== b.end) out.push(`shift is now ${span(b.start, b.end)} (was ${span(a.start, a.end)})`);
  if (a.team !== b.team) out.push('moved to another team');
  const bs = x => `${x.type}|${x.start}|${x.end}`, A = (a.blocks || []).map(bs), B = (b.blocks || []).map(bs);
  const gone = (a.blocks || []).filter(x => !B.includes(bs(x))), added = (b.blocks || []).filter(x => !A.includes(bs(x)));
  for (const x of added) {
    const lab = x.label || LABEL[x.type] || x.type, i = gone.findIndex(g => g.type === x.type);
    if (i >= 0) { const g = gone.splice(i, 1)[0]; out.push(`${lab.toLowerCase()} moved to ${span(x.start, x.end)} (was ${span(g.start, g.end)})`); }
    else out.push(`new ${lab.toLowerCase()} ${span(x.start, x.end)}`);
  }
  for (const g of gone) out.push(`${(g.label || LABEL[g.type] || g.type).toLowerCase()} at ${span(g.start, g.end)} removed`);
  if (a.name !== b.name) out.push(`renamed from ${a.name}`);
  return out.length ? `${b.name}: ${out.join('; ')}` : undefined;
}
const heldOf = f => (f.held && f.held.entries) || {};
async function hold(st, list) { // list of [key, day, text|null]
  const f = st.feishu || {}, entries = { ...heldOf(f) };
  for (const [key, day, text] of list) {
    if (text === null) delete entries[key];
    else entries[key] = { day, text, deferred: false, at: Date.now() };
  }
  await store.put('settings', 'main', { ...st, feishu: { ...f, held: { entries } } });
  return Object.values(entries).some(e => !e.deferred);
}
async function noteItem(oldIt, it, p) {
  const st = await store.get('settings', 'main'), w = windowState(st), id = (it || oldIt).id;
  if (!process.env.FEISHU_WEBHOOK || !w.f.enabled || w.f.postChanges === false) return false;
  if (w.open) {
    const key = 'item:' + id, t = itemText(oldIt, it, p, w.today, w.today, pending.get(key));
    if (t !== undefined) queue(key, t);
    return false;
  }
  const list = [], ents = heldOf(w.f);
  for (const d of [...new Set([w.today, w.next])]) {
    const key = 'item:' + id + ':' + d, t = itemText(oldIt, it, p, d, w.today, ents[key]?.text);
    if (t !== undefined) list.push([key, d, t]);
  }
  return list.length ? hold(st, list) : false;
}
async function notePerson(a, b) {
  const st = await store.get('settings', 'main'), w = windowState(st), t = personText(a, b);
  if (t === undefined || !process.env.FEISHU_WEBHOOK || !w.f.enabled || w.f.postChanges === false) return false;
  const id = (b || a).id;
  if (w.open) { queue('person:' + id + ':' + (++seq), t); return false; }
  return hold(st, [['person:' + id + ':' + (++seq), w.next, t]]);
}
function queue(key, text) {
  if (text === null) pending.delete(key); else pending.set(key, text);
  clearTimeout(pendT);
  if (!pending.size) { pendFirst = 0; return; }
  if (!pendFirst) pendFirst = Date.now();
  const d = +process.env.CHANGE_DELAY_MS || 60e3, wait = Math.max(0, Math.min(d, pendFirst + 3 * d - Date.now()));
  pendT = setTimeout(flushChanges, wait);
}
async function flushChanges() {
  const changes = [...pending.values()]; pending.clear(); pendFirst = 0;
  if (!changes.length) return;
  try { await sendFeishu(localNow().day, changes); console.log('Posted ' + changes.length + ' change(s) to Feishu'); }
  catch (e) { console.error('Posting changes failed:', e.message); }
}
// Manager's answer to "Post to Feishu now?"
app.post('/api/feishu/held', need('manager'), wrap(async (req, res) => {
  const st = await store.get('settings', 'main'), f = st?.feishu || {}, entries = heldOf(f);
  if (!req.body.send) { // hold for the next morning post
    for (const k in entries) entries[k] = { ...entries[k], deferred: true };
    await store.put('settings', 'main', { ...st, feishu: { ...f, held: { entries } } });
    return res.json({ ok: true, sent: false });
  }
  const byDay = {};
  for (const e of Object.values(entries)) (byDay[e.day] = byDay[e.day] || []).push(e.text);
  try {
    for (const [d, list] of Object.entries(byDay).sort()) await sendFeishu(d, list);
    const s2 = await store.get('settings', 'main');
    await store.put('settings', 'main', { ...s2, feishu: { ...s2.feishu, held: null } });
    res.json({ ok: true, sent: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
}));

async function tick() {
  try {
    const st = await store.get('settings', 'main'), f = st?.feishu;
    if (!f || !f.enabled || !process.env.FEISHU_WEBHOOK) return;
    const n = localNow();
    if (f.weekdaysOnly && (n.wd === 'Sat' || n.wd === 'Sun')) return;
    if (n.hm < (f.time || '06:45') || f.lastSent === n.day) return;
    // only send within 2 hours of the set time, so a restart late in the day doesn't post a stale schedule
    if (m(n.hm) - m(f.time || '06:45') > 120) return;
    // held changes for today go out with the morning post; older ones no longer matter
    const entries = heldOf(f), changes = Object.values(entries).filter(e => e.day === n.day).sort((a, b) => a.at - b.at).map(e => e.text);
    const keep = Object.fromEntries(Object.entries(entries).filter(([, e]) => e.day > n.day));
    await store.put('settings', 'main', { ...st, feishu: { ...f, lastSent: n.day, held: { entries: keep } } });
    let err = '';
    try { await sendFeishu(n.day, changes.length ? changes : undefined); console.log('Posted schedule to Feishu for ' + n.day); } catch (e) { err = e.message; console.error('Feishu post failed:', err); }
    const s2 = await store.get('settings', 'main');
    await store.put('settings', 'main', { ...s2, feishu: { ...s2.feishu, lastResult: err ? `Failed on ${n.day}: ${err}` : `Posted ${n.day} at ${n.hm}` } });
  } catch (e) { console.error('Feishu check failed:', e.message); }
}

/* ---------------- pages ---------------- */
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/', wrap(async (req, res) => { if (!(await who(req))) return res.redirect('/login'); res.sendFile(path.join(__dirname, 'public', 'app.html')); }));
app.use((err, req, res, next) => {
  console.error(req.method, req.path, err);
  const code = err.status || err.statusCode || 500;
  res.status(code).json({ error: (code === 500 ? 'Server error: ' : '') + (err.message || 'unknown problem') });
});

function describeDb() {
  const u = process.env.DATABASE_URL;
  if (!u) return 'not set';
  if (u.includes('${{')) return 'still contains ${{ }} (Railway did not fill it in: check the database name matches)';
  try { const x = new URL(u); return `${x.protocol}//${x.hostname}:${x.port || 5432}`; } catch { return 'not a valid address (it should start with postgresql://)'; }
}
async function start() {
  console.log('Database address: ' + describeDb());
  for (let i = 1; ; i++) {
    try { await store.init(); break; }
    catch (e) {
      console.error(`Could not connect to the database (try ${i} of 10): ${e.message}`);
      if (i >= 10) {
        console.error('Giving up. In Railway, open team-schedule > Variables and check DATABASE_URL is exactly ${{Postgres.DATABASE_URL}}');
        process.exit(1);
      }
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  await seed();
  app.listen(PORT, '0.0.0.0', () => console.log('Team schedule running on port ' + PORT + ' (' + TZ + ')'));
  setInterval(tick, 60e3);
  await rematchTimeoff().catch(() => {});
  await refreshTimeoff();
  setInterval(refreshTimeoff, 30 * 60e3);
  tick();
}
start().catch(e => { console.error('Could not start:', e.message); process.exit(1); });
