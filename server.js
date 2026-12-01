'use strict';
// Robotics Days display server — no external dependencies.
// Control panel:  http://<ip>:3000/control
// Display:        http://<ip>:3000/display

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PIN = process.env.PIN || '';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const MEDIA_DIR = path.join(ROOT, 'media');
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
for (const d of [MEDIA_DIR, DATA_DIR]) fs.mkdirSync(d, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
};
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.mov']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const ITEM_TYPES = new Set(['video', 'image', 'text', 'leaderboard', 'schedule', 'banner', 'camera', 'match']);

// "Now on the ring": one live match. b.name empty = single competitor (rally, line following, maze).
// timer: duration 0 = stopwatch (counts up); elapsed is ms accumulated while paused.
const defaultMatch = () => ({
  categoryId: '', round: '', a: { name: '', score: 0 }, b: { name: '', score: 0 },
  showScore: true, overlay: true, winner: '',
  timer: { duration: 180, running: false, startedAt: 0, elapsed: 0 },
});
const ITEM_FIELDS = ['title', 'body', 'duration', 'enabled', 'src', 'muted', 'limit', 'categoryId', 'dayId', 'camera'];

const uid = () => crypto.randomBytes(6).toString('hex');

// Categories from RoboDays '26 — 'points': more is better, 'time': less is better (seconds).
const CATEGORY_SEED = [
  ['Робо футбол', 'points'], ['Иновативни решения', 'points'], ['3D лабиринт', 'time'],
  ['LEGO мини сумо', 'points'], ['Мини сумо', 'points'], ['Рали – автономни', 'points'],
  ['Рали – управляеми', 'points'], ['Следене на линия', 'time'],
];
const seedCategories = () => CATEGORY_SEED.map(([name, mode]) => ({ id: uid(), name, group: '', mode, rows: [] }));

// Programme template based on RoboDays '26 — edit it in the control panel.
const slot = (time, text) => ({ id: uid(), time, text });
const seedSchedule = () => [
  { id: uid(), title: 'Ден 1', date: '', items: [
    slot('09:00–10:00', 'Регистрация и настаняване на участниците'),
    slot('10:00–11:00', 'Официално откриване на състезанието'),
    slot('11:00–12:00', 'Технически прегледи на роботите'),
    slot('12:00–12:30', 'Обедна почивка'),
    slot('12:30–16:00', 'Състезания: Мини сумо · LEGO мини сумо · Следене на линия · Иновативни решения'),
    slot('16:00–17:00', 'Журиране на проектите'),
    slot('17:00–18:00', 'Награждаване'),
  ] },
  { id: uid(), title: 'Ден 2', date: '', items: [
    slot('09:00–10:00', 'Регистрация и настаняване на участниците'),
    slot('10:00–11:00', 'Откриване на деня и технологична томбола'),
    slot('11:00–12:00', 'Технически прегледи на роботите'),
    slot('12:00–12:30', 'Обедна почивка'),
    slot('12:30–16:00', 'Състезания: Робо футбол · Рали · 3D лабиринт'),
    slot('16:00–17:00', 'Журиране на проектите'),
    slot('17:00–18:00', 'Награждаване'),
  ] },
];

const bannerItem = () => ({ id: uid(), type: 'banner', title: 'Банер', body: 'Добре дошли!', duration: 10, enabled: true });

function defaultState() {
  return {
    playlist: [
      bannerItem(),
      { id: uid(), type: 'schedule', title: 'Програма (днешният ден)', dayId: 'auto', duration: 20, enabled: true },
      { id: uid(), type: 'leaderboard', title: 'Класиране – всички категории', categoryId: 'all', duration: 12, limit: 0, enabled: true },
    ],
    current: null,
    queue: [],
    autoAdvance: true,
    blackout: false,
    ticker: { enabled: false, text: '', withLeaderboard: true },
    categories: seedCategories(),
    schedule: seedSchedule(),
    settings: { fit: 'contain', transitionMs: 800 },
    match: defaultMatch(),
    announce: null,  // { text, until (ms epoch) | 0 = until removed, id }
    countdown: null, // { label, target (ms epoch) }
  };
}

// Bring a saved state from an older version up to date.
function migrate(saved) {
  const d = defaultState();
  const old = !Array.isArray(saved.categories);
  const s = { ...d, ...saved };
  s.ticker = { ...d.ticker, ...saved.ticker };
  s.settings = { ...d.settings, ...saved.settings };
  s.match = { ...d.match, ...saved.match, timer: { ...d.match.timer, ...saved.match?.timer } };
  // timed announcements (their hide-timer is gone) and finished countdowns don't survive a restart
  if (s.announce?.until) s.announce = null;
  if (s.countdown && s.countdown.target < Date.now()) s.countdown = null;
  if (old) {
    s.categories = d.categories;
    s.playlist = [bannerItem(), ...s.playlist, d.playlist[1]];
  }
  if (!Array.isArray(s.schedule)) s.schedule = d.schedule;
  delete s.leaderboard;
  for (const it of s.playlist) {
    if (it.type === 'leaderboard' && !it.categoryId) it.categoryId = 'all';
    if (it.type === 'schedule' && !it.dayId) it.dayId = 'auto';
  }
  return s;
}

let state;
try {
  state = migrate(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
} catch {
  state = defaultState();
}
let mediaVersion = 1;

// ---------- persistence ----------
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(state, null, 2), (err) => {
      if (err) return console.error('Save failed:', err.message);
      fs.rename(tmp, STATE_FILE, (e) => e && console.error('Save failed:', e.message));
    });
  }, 300);
}

// ---------- live clients (Server-Sent Events) ----------
// Each client: { res, role: 'control'|'display'|'camera', peer, name, conn, lastSeen }
const clients = new Set();
function publicState() {
  let displays = 0;
  const cameras = [];
  for (const c of clients) {
    if (c.role === 'display') displays++;
    // conn changes on every reconnect, so displays know to set up a fresh video link
    if (c.role === 'camera') cameras.push({ id: c.peer, name: c.name, conn: c.conn });
  }
  return { ...state, upNext: peekNext(), serverTime: Date.now(), displays, cameras, mediaVersion };
}
function dropClient(c, event) {
  if (!clients.delete(c)) return;
  try { if (event) c.res.write(`event: ${event}\ndata: {}\n\n`); c.res.end(); } catch {}
}
// A phone that switched networks leaves its old connection half-open; the server would never
// notice. Cameras ping every 5 s; anything silent for 20 s is dropped.
setInterval(() => {
  let removed = false;
  for (const c of clients) {
    if (c.role === 'camera' && Date.now() - c.lastSeen > 20000) { dropClient(c); removed = true; }
  }
  if (removed) broadcast();
}, 5000);

// WebRTC signalling: relay a message to one specific peer (camera ↔ display).
function relaySignal(to, payload) {
  for (const c of clients) {
    if (c.peer === to) { c.res.write(`event: signal\ndata: ${JSON.stringify(payload)}\n\n`); return true; }
  }
  return false;
}
function broadcast() {
  const msg = `data: ${JSON.stringify(publicState())}\n\n`;
  for (const c of clients) c.res.write(msg);
}
function changed() { save(); broadcast(); }
setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 20000);

// ---------- playback logic ----------
const byId = (id) => state.playlist.find((i) => i.id === id);
function cleanQueue() { state.queue = state.queue.filter((id) => byId(id)); }

function nextInPlaylist() {
  const list = state.playlist;
  if (!list.length) return null;
  const start = state.current ? list.findIndex((i) => i.id === state.current.id) : -1;
  for (let k = 1; k <= list.length; k++) {
    const it = list[(start + k + list.length) % list.length];
    if (it.enabled) return it;
  }
  return null;
}
function peekNext() {
  cleanQueue();
  if (state.queue.length) return state.queue[0];
  const n = nextInPlaylist();
  return n ? n.id : null;
}
function advance(id) {
  cleanQueue();
  let next = id;
  if (next) {
    const qi = state.queue.indexOf(next);
    if (qi >= 0) state.queue.splice(qi, 1);
  } else if (state.queue.length) {
    next = state.queue.shift();
  } else {
    const n = nextInPlaylist();
    next = n && n.id;
  }
  state.current = next && byId(next) ? { id: next, playId: uid(), startedAt: Date.now() } : null;
}

function sanitizeItem(src, base = {}) {
  const out = { ...base };
  for (const k of ITEM_FIELDS) if (k in src) out[k] = src[k];
  if ('title' in out) out.title = String(out.title ?? '').slice(0, 200);
  if ('body' in out) out.body = String(out.body ?? '').slice(0, 2000);
  if ('duration' in out) out.duration = Math.max(0, Math.min(3600, Number(out.duration) || 0));
  if ('limit' in out) out.limit = Math.max(0, Math.min(100, Number(out.limit) || 0));
  if ('enabled' in out) out.enabled = !!out.enabled;
  if ('muted' in out) out.muted = !!out.muted;
  if ('src' in out) out.src = path.basename(String(out.src ?? ''));
  if ('categoryId' in out) out.categoryId = String(out.categoryId || 'all').slice(0, 40);
  if ('dayId' in out) out.dayId = String(out.dayId || 'auto').slice(0, 40);
  if ('camera' in out) out.camera = String(out.camera || '').slice(0, 40); // camera name; '' = first connected
  return out;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
// countdown size on screen: small / medium / large corner chip, or full screen
const cdSize = (s) => (['s', 'm', 'l', 'full'].includes(s) ? s : 'm');
const str = (v, max) => String(v ?? '').slice(0, max);
function needCat(id) {
  const c = state.categories.find((x) => x.id === id);
  if (!c) throw { status: 404, message: 'No such category' };
  return c;
}
function needDay(id) {
  const d = state.schedule.find((x) => x.id === id);
  if (!d) throw { status: 404, message: 'No such day' };
  return d;
}
// Time mode: empty = "no result yet" (null); points mode: empty = 0.
const scoreValue = (c, v) => (c.mode === 'time' && (v === '' || v == null || Number(v) <= 0) ? null : num(v));
const sortSlots = (d) => d.items.sort((a, b) => a.time.localeCompare(b.time, 'bg', { numeric: true }));
function moveIn(list, id, dir) {
  const i = list.findIndex((x) => x.id === id);
  const j = i + (dir < 0 ? -1 : 1);
  if (i >= 0 && j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
}

// Returns a JSON-able result, or throws {status, message}.
function handleAction(a, notAuthed) {
  const t = a.type;
  if (t === 'ended') {
    // Sent by the display when an item finishes. Only advance if it is still current.
    if (state.current && a.playId === state.current.playId && state.autoAdvance) { advance(); changed(); }
    return { ok: true };
  }
  if (t === 'videoMeta') {
    // The display reports the real video length so the control panel can show progress.
    if (state.current && a.playId === state.current.playId) { state.current.mediaDuration = num(a.duration); broadcast(); }
    return { ok: true };
  }
  if (notAuthed) throw { status: 401, message: 'PIN required' };

  switch (t) {
    case 'next': advance(); break;
    case 'play': if (!byId(a.id)) throw { status: 404, message: 'No such item' }; advance(a.id); break;
    case 'queue': if (byId(a.id)) state.queue.push(a.id); break;
    case 'queueFirst': if (byId(a.id)) state.queue.unshift(a.id); break;
    case 'unqueue': state.queue.splice(Number(a.index), 1); break;
    case 'clearQueue': state.queue = []; break;
    case 'setAuto': state.autoAdvance = !!a.value; break;
    case 'blackout': state.blackout = !!a.value; break;

    case 'addItem': {
      if (!ITEM_TYPES.has(a.item?.type)) throw { status: 400, message: 'Bad type' };
      const item = sanitizeItem(a.item, {
        id: uid(), type: a.item.type, title: '', enabled: true,
        // video: until the end; camera: until "Next" is pressed
        duration: ['video', 'camera', 'match'].includes(a.item.type) ? 0 : 15,
        ...(a.item.type === 'camera' ? { muted: true, camera: '' } : {}),
      });
      state.playlist.push(item);
      if (!state.current) advance();
      changed();
      return { ok: true, id: item.id };
    }
    case 'updateItem': {
      const i = state.playlist.findIndex((x) => x.id === a.id);
      if (i < 0) throw { status: 404, message: 'No such item' };
      state.playlist[i] = sanitizeItem(a.patch || {}, state.playlist[i]);
      break;
    }
    case 'removeItem': {
      state.playlist = state.playlist.filter((x) => x.id !== a.id);
      if (state.current?.id === a.id) advance();
      cleanQueue();
      break;
    }
    case 'moveItem': moveIn(state.playlist, a.id, a.dir); break;

    // ----- categories (each has its own leaderboard) -----
    case 'catAdd': {
      const c = { id: uid(), name: str(a.name || 'Нова категория', 100), group: str(a.group, 60), mode: a.mode === 'time' ? 'time' : 'points', rows: [] };
      state.categories.push(c);
      changed();
      return { ok: true, id: c.id };
    }
    case 'catUpdate': {
      const c = needCat(a.id);
      if ('name' in a) c.name = str(a.name, 100);
      if ('group' in a) c.group = str(a.group, 60);
      if ('mode' in a && a.mode !== c.mode) {
        c.mode = a.mode === 'time' ? 'time' : 'points';
        c.rows.forEach((r) => { r.score = scoreValue(c, r.score); });
      }
      break;
    }
    case 'catRemove':
      state.categories = state.categories.filter((c) => c.id !== a.id);
      state.playlist.forEach((it) => { if (it.categoryId === a.id) it.categoryId = 'all'; });
      break;
    case 'catMove': moveIn(state.categories, a.id, a.dir); break;
    case 'catReset': { const c = needCat(a.id); c.rows.forEach((r) => { r.score = scoreValue(c, null); }); break; }
    case 'rowAdd': {
      const c = needCat(a.catId);
      c.rows.push({ id: uid(), name: str(a.name || 'Нов отбор', 100), score: scoreValue(c, a.score) });
      break;
    }
    case 'rowUpdate': {
      const c = needCat(a.catId);
      const r = c.rows.find((x) => x.id === a.id); if (!r) break;
      if ('name' in a) r.name = str(a.name, 100);
      if ('score' in a) r.score = scoreValue(c, a.score);
      break;
    }
    case 'rowDelta': {
      const c = needCat(a.catId);
      const r = c.rows.find((x) => x.id === a.id);
      if (r) r.score = num(num(r.score) + num(a.delta));
      break;
    }
    case 'rowRemove': { const c = needCat(a.catId); c.rows = c.rows.filter((r) => r.id !== a.id); break; }

    // ----- schedule (programme per day) -----
    case 'dayAdd': {
      const d = { id: uid(), title: str(a.title || `Ден ${state.schedule.length + 1}`, 60), date: '', items: [] };
      state.schedule.push(d);
      changed();
      return { ok: true, id: d.id };
    }
    case 'dayUpdate': {
      const d = needDay(a.id);
      if ('title' in a) d.title = str(a.title, 60);
      if ('date' in a) d.date = /^\d{4}-\d{2}-\d{2}$/.test(a.date) ? a.date : '';
      break;
    }
    case 'dayRemove':
      state.schedule = state.schedule.filter((d) => d.id !== a.id);
      state.playlist.forEach((it) => { if (it.dayId === a.id) it.dayId = 'auto'; });
      break;
    case 'slotAdd': { const d = needDay(a.dayId); d.items.push(slot(str(a.time, 30), str(a.text, 300))); sortSlots(d); break; }
    case 'slotUpdate': {
      const d = needDay(a.dayId);
      const s = d.items.find((x) => x.id === a.id); if (!s) break;
      if ('time' in a) s.time = str(a.time, 30);
      if ('text' in a) s.text = str(a.text, 300);
      sortSlots(d);
      break;
    }
    case 'slotRemove': { const d = needDay(a.dayId); d.items = d.items.filter((s) => s.id !== a.id); break; }

    case 'setTicker': {
      const tk = a.ticker || {};
      state.ticker = {
        enabled: !!tk.enabled,
        text: String(tk.text ?? '').slice(0, 2000),
        withLeaderboard: !!tk.withLeaderboard,
      };
      break;
    }
    // ----- live match -----
    case 'matchSet': {
      const m = state.match, p = a.patch || {};
      if ('categoryId' in p) m.categoryId = str(p.categoryId, 40);
      if ('round' in p) m.round = str(p.round, 60);
      if ('a' in p) m.a.name = str(p.a, 100);
      if ('b' in p) m.b.name = str(p.b, 100);
      if ('showScore' in p) m.showScore = !!p.showScore;
      if ('overlay' in p) m.overlay = !!p.overlay;
      break;
    }
    case 'matchScore': {
      const side = a.side === 'b' ? 'b' : 'a';
      state.match[side].score = Math.max(0, num(state.match[side].score) + num(a.delta));
      break;
    }
    case 'matchWinner': state.match.winner = ['a', 'b'].includes(a.side) ? a.side : ''; break;
    case 'matchNext': {
      // next match in the same category/round: clear names, scores, winner, reset the timer
      const m = state.match;
      Object.assign(m, { a: { name: '', score: 0 }, b: { name: '', score: 0 }, winner: '' });
      Object.assign(m.timer, { running: false, startedAt: 0, elapsed: 0 });
      break;
    }
    case 'timerSet': Object.assign(state.match.timer, { duration: Math.max(0, Math.min(7200, num(a.duration))), running: false, startedAt: 0, elapsed: 0 }); break;
    case 'timerStart': { const t = state.match.timer; if (!t.running) Object.assign(t, { running: true, startedAt: Date.now() }); break; }
    case 'timerPause': { const t = state.match.timer; if (t.running) Object.assign(t, { running: false, elapsed: t.elapsed + Date.now() - t.startedAt, startedAt: 0 }); break; }
    case 'timerReset': Object.assign(state.match.timer, { running: false, startedAt: 0, elapsed: 0 }); break;

    // ----- announcement over everything -----
    case 'announce': {
      const text = str(a.text, 300).trim();
      if (!text) throw { status: 400, message: 'Empty announcement' };
      const secs = num(a.seconds);
      state.announce = { text, until: secs > 0 ? Date.now() + secs * 1000 : 0, id: uid() };
      if (secs > 0) {
        const id = state.announce.id;
        setTimeout(() => { if (state.announce?.id === id) { state.announce = null; changed(); } }, secs * 1000 + 50);
      }
      break;
    }
    case 'announceClear': state.announce = null; break;

    // ----- countdown chip -----
    case 'countdownSet': {
      const target = num(a.target);
      if (!(target > Date.now())) throw { status: 400, message: 'Времето трябва да е в бъдещето' };
      state.countdown = { label: str(a.label, 120), target, size: cdSize(a.size) };
      break;
    }
    case 'countdownSize': if (state.countdown) state.countdown.size = cdSize(a.size); break;
    case 'countdownClear': state.countdown = null; break;

    case 'kickCamera': {
      // Remove a camera from the list (stale entry, or a phone that should stop).
      let removed = false;
      for (const c of clients) if (c.role === 'camera' && c.peer === a.id) { dropClient(c, 'kicked'); removed = true; }
      if (removed) broadcast();
      return { ok: removed };
    }
    case 'setSettings': {
      const s = a.settings || {};
      if (['contain', 'cover'].includes(s.fit)) state.settings.fit = s.fit;
      if ('transitionMs' in s) state.settings.transitionMs = Math.max(0, Math.min(5000, num(s.transitionMs)));
      break;
    }
    case 'deleteMedia': {
      const f = safeMediaPath(a.name);
      if (f) fs.unlink(f, () => { mediaVersion++; broadcast(); });
      return { ok: true };
    }
    default: throw { status: 400, message: 'Unknown action' };
  }
  changed();
  return { ok: true };
}

// ---------- helpers ----------
function safeName(n) {
  n = path.basename(String(n || '')).normalize('NFC').replace(/[^\p{L}\p{N}._ ()-]+/gu, '_').trim();
  if (!n || n.startsWith('.')) return null;
  const ext = path.extname(n).toLowerCase();
  if (!VIDEO_EXT.has(ext) && !IMAGE_EXT.has(ext)) return null;
  return n.length > 150 ? n.slice(-150) : n;
}
function safeMediaPath(name) {
  const n = safeName(name);
  return n ? path.join(MEDIA_DIR, n) : null;
}
function safeJoin(base, rel) {
  const f = path.resolve(base, '.' + path.sep + rel);
  return f.startsWith(base + path.sep) ? f : null;
}
const authed = (req) => !PIN || req.headers['x-pin'] === PIN;

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject({ status: 413, message: 'Too large' }); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject({ status: 400, message: 'Bad JSON' }); } });
    req.on('error', reject);
  });
}

function serveFile(req, res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const headers = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': cache,
    };
    const range = req.headers.range;
    let start = 0, end = st.size - 1, status = 200;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m || (m[1] === '' && m[2] === '')) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); }
      else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), st.size - 1); }
      if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  });
}

function listMedia() {
  return fs.readdirSync(MEDIA_DIR)
    .filter((n) => !n.startsWith('.') && safeName(n) === n)
    .map((n) => {
      const st = fs.statSync(path.join(MEDIA_DIR, n));
      const ext = path.extname(n).toLowerCase();
      return { name: n, size: st.size, kind: VIDEO_EXT.has(ext) ? 'video' : 'image', mtime: st.mtimeMs };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'bg'));
}

// ---------- HTTP ----------
const PAGES = { '/': 'index.html', '/display': 'display.html', '/control': 'control.html', '/camera': 'camera.html' };
const cleanId = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 40);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/events') {
      const role = ['display', 'camera'].includes(url.searchParams.get('role')) ? url.searchParams.get('role') : 'control';
      // A camera can put itself on the big screen, so it needs the PIN (sent as a header).
      if (role === 'camera' && !authed(req)) return sendJson(res, 401, { error: 'PIN required' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const client = {
        res, role,
        peer: cleanId(url.searchParams.get('peer')) || uid(),
        name: String(url.searchParams.get('name') || 'Камера').slice(0, 40),
        conn: uid(), lastSeen: Date.now(),
      };
      // Same phone reconnecting (e.g. after changing network) replaces its old connection.
      if (role === 'camera') for (const c of clients) if (c.role === 'camera' && c.peer === client.peer) dropClient(c);
      clients.add(client);
      req.on('close', () => { if (clients.delete(client)) broadcast(); });
      broadcast(); // also updates the "displays/cameras connected" info for controls
      return;
    }
    if (p === '/api/camera/ping' && req.method === 'POST') {
      const { peer } = await readJson(req);
      let found = false;
      for (const c of clients) if (c.role === 'camera' && c.peer === cleanId(peer)) { c.lastSeen = Date.now(); found = true; }
      return sendJson(res, 200, { ok: found }); // ok:false → the camera should reconnect
    }
    if (p === '/api/signal' && req.method === 'POST') {
      const body = await readJson(req);
      const ok = relaySignal(cleanId(body.to), { from: cleanId(body.from), data: body.data });
      return sendJson(res, 200, { ok }); // ok:false = that peer has already left (normal on disconnect)
    }
    if (p === '/api/auth') return sendJson(res, 200, { required: !!PIN, ok: authed(req) });
    if (p === '/api/media' && req.method === 'GET') return sendJson(res, 200, listMedia());
    if (p === '/api/action' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, handleAction(body, !authed(req)));
    }
    if (p === '/api/upload' && req.method === 'POST') {
      if (!authed(req)) return sendJson(res, 401, { error: 'PIN required' });
      let name;
      try { name = safeName(decodeURIComponent(req.headers['x-filename'] || '')); } catch { name = null; }
      if (!name) return sendJson(res, 400, { error: 'Позволени са видео (mp4, webm, mov) и снимки (jpg, png, gif, webp).' });
      const tmp = path.join(MEDIA_DIR, '.' + uid() + '.part');
      const ws = fs.createWriteStream(tmp);
      let failed = false;
      const fail = () => { if (failed) return; failed = true; ws.destroy(); fs.unlink(tmp, () => {}); };
      req.on('aborted', fail);
      ws.on('error', () => { fail(); sendJson(res, 500, { error: 'Write failed' }); });
      ws.on('finish', () => {
        if (failed) return;
        fs.rename(tmp, path.join(MEDIA_DIR, name), (err) => {
          if (err) return sendJson(res, 500, { error: err.message });
          mediaVersion++; broadcast();
          sendJson(res, 200, { ok: true, name });
        });
      });
      req.pipe(ws);
      return;
    }
    if (p.startsWith('/media/')) {
      let rel; try { rel = decodeURIComponent(p.slice(7)); } catch { rel = ''; }
      const f = safeJoin(MEDIA_DIR, rel);
      if (!f) { res.writeHead(404); return res.end(); }
      return serveFile(req, res, f, 'no-cache');
    }
    const f = safeJoin(PUBLIC_DIR, PAGES[p] || p.slice(1));
    if (!f) { res.writeHead(404); return res.end(); }
    return serveFile(req, res, f, 'no-cache');
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message || String(e) });
  }
});

if (!state.current || !byId(state.current.id)) advance();

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log('\n  Сървърът работи!\n');
  console.log(`  Управление: http://localhost:${PORT}/control`);
  console.log(`  Дисплей:    http://localhost:${PORT}/display`);
  for (const ip of ips) console.log(`  От друг компютър в мрежата: http://${ip}:${PORT}/control  |  http://${ip}:${PORT}/display`);
  console.log(PIN ? '\n  Управлението е защитено с PIN.\n' : '\n  (Без PIN. За защита: set PIN=1234 преди старт.)\n');
});
