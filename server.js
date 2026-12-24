'use strict';
// Robotics Days display server — no external dependencies.
// Control panel:  http://<ip>:3000/control
// Display:        http://<ip>:3000/display

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createDrive, folderId } = require('./drive'); // videos/photos from a Google Drive folder
const QRCode = require('qrcode'); // QR codes for the "QR код" slide (generated here, works offline)

const PORT = Number(process.env.PORT) || 3000;
const PIN = process.env.PIN || '';
// Judges get their own PIN: they can only enter results, not control the screens.
const JUDGE_PIN = process.env.JUDGE_PIN || '';
// Phones that stream a live camera get their own PIN too: they can only stream.
const CAMERA_PIN = process.env.CAMERA_PIN || '';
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
const ITEM_TYPES = new Set(['video', 'image', 'text', 'leaderboard', 'schedule', 'banner', 'camera', 'match', 'raffle', 'sponsors', 'qr', 'plan']);
// Иновативни решения: each criterion 0–10; projects new to RoboDays get +15 (regulations).
const JURY_CRITERIA = 6, JURY_NEW_BONUS = 15;
// What a judge (judge PIN) may do: only results in the leaderboards.
// A judge changes the leaderboard only by recording an approved live match, or by sending a jury sheet.
const JUDGE_ACTIONS = new Set(['jurySheet', 'matchRequest', 'matchCancelRequest', 'matchRelease']);
// Running the live match: a judge may do these only after the control panel approved his request
// (state.matchControl.judge === his name).
const MATCH_ACTIONS = new Set(['matchName', 'matchScore', 'matchCard', 'matchWinner', 'matchRound', 'matchPhase',
  'attemptPenalty', 'attemptFinish', 'attemptRemove', 'matchRecord', 'matchNext',
  'timerSet', 'timerStart', 'timerPause', 'timerReset']);
// Raffle entries: one per line; "1-200" expands to numbers; commas also separate.
function raffleEntries(text) {
  const out = [];
  for (const part of String(text || '').split(/[\n,;]+/)) {
    const s = part.trim();
    if (!s) continue;
    const m = s.match(/^(\d+)\s*[-–]\s*(\d+)$/);
    if (m && Number(m[2]) >= Number(m[1]) && Number(m[2]) - Number(m[1]) <= 5000) {
      for (let n = Number(m[1]); n <= Number(m[2]); n++) out.push(String(n));
    } else out.push(s);
  }
  return [...new Set(out)];
}

// Match formats, from the RoboDays '27 regulations:
//  sumo     – Мини сумо / LEGO мини сумо: battle to 2 won rounds, 3:00 per round, robots start 5 s after the signal
//  football – Робо футбол: goals, 3:00 playing time, cards; knockout tie → 2:00 golden goal, then penalties; group 3/1/0
//  timed    – Следене на линия / LEGO / 3D лабиринт: one robot, 3 attempts, best time; time limit; maze +15 s per touch
//  rally    – Рали: up to 4 robots, 3:00, +1 lap / −1 backwards / −0.5 obstacle; tie → 1:00 replay
//  jury     – Иновативни решения: presentation to the jury
const FORMATS = {
  sumo: { players: 2, timer: 180 },
  football: { players: 2, timer: 180 },
  timed: { players: 1, timer: 0 },
  rally: { players: 4, timer: 180 },
  jury: { players: 1, timer: 0 },
};
// Usual length of a timetable slot, in minutes: the longest the regulations allow plus time to set up.
// (sumo: 3 rounds x 3 min; football/rally: 3 min; timed: 3 attempts up to the limit; jury: not in the regulations)
const slotMinutes = (c) => ({ sumo: 12, football: 8, rally: 6, jury: 15 })[c.format] || Math.ceil((3 * (c.limit || 300)) / 60);
function guessFormat(name = '') {
  if (/сумо/i.test(name)) return 'sumo';
  if (/футбол/i.test(name)) return 'football';
  if (/линия|лабиринт/i.test(name)) return 'timed';
  if (/рали/i.test(name)) return 'rally';
  if (/иновативн/i.test(name)) return 'jury';
  return 'sumo';
}
const newPlayer = (name = '') => ({ name, score: 0, yellow: 0, red: 0, attempts: [] });
// timer: duration 0 = stopwatch (counts up); elapsed is ms accumulated while paused.
// round = sumo round / timed attempt number; pen = penalty seconds on the current attempt; winner = player index or −1
const defaultMatch = () => ({
  categoryId: '', format: 'sumo', stage: '', players: [newPlayer(), newPlayer()],
  round: 1, phase: '', pen: 0, winner: -1, showScore: true, overlay: true,
  timer: { duration: 180, running: false, startedAt: 0, elapsed: 0 },
});
const ITEM_FIELDS = ['title', 'body', 'duration', 'enabled', 'src', 'muted', 'limit', 'categoryId', 'dayId', 'camera'];

const uid = () => crypto.randomBytes(6).toString('hex');

// Categories of RoboDays '27 — 'points': more is better, 'time': less is better (seconds).
const CATEGORY_SEED = [
  ['Робо футбол', 'points'], ['Иновативни решения', 'points'], ['3D лабиринт', 'time'],
  ['LEGO мини сумо', 'points'], ['Мини сумо', 'points'], ['Рали – автономни', 'points'],
  ['Рали – управляеми', 'points'], ['Следене на линия', 'time'], ['LEGO следене на линия', 'time'],
];
// time limit / penalty per attempt for the timed categories (regulations)
const timedRules = (name) => (/лабиринт/i.test(name) ? { limit: 360, penalty: 15 } : /линия/i.test(name) ? { limit: 300, penalty: 0 } : {});
const makeCategory = (name, mode) => {
  const c = { id: uid(), name, group: '', mode, format: guessFormat(name), ...timedRules(name), rows: [] };
  c.plan = emptyPlan(c);
  return c;
};
const seedCategories = () => CATEGORY_SEED.map(([name, mode]) => makeCategory(name, mode));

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

// auto = the default screen nobody has named yet (the first display that picks a name takes it over)
function newScreen(id, name, auto = false, link = null) {
  return { id, name, auto, link, current: null, queue: [], autoAdvance: true, blackout: false };
}

function defaultState() {
  return {
    playlist: [
      bannerItem(),
      { id: uid(), type: 'schedule', title: 'Програма (днешният ден)', dayId: 'auto', duration: 20, enabled: true },
      { id: uid(), type: 'leaderboard', title: 'Класиране – всички категории', categoryId: 'all', duration: 12, limit: 0, enabled: true },
    ],
    // every named display ("screen") has its own playback; link = id of the screen it mirrors (shows the same)
    screens: [newScreen('main', 'Екран 1', true)],
    ticker: { enabled: false, text: '', withLeaderboard: true },
    categories: seedCategories(),
    schedule: seedSchedule(),
    settings: { fit: 'contain', transitionMs: 800 },
    match: defaultMatch(),
    announce: null,  // { text, until (ms epoch) | 0 = until removed, id }
    countdown: null, // { label, target (ms epoch) }
    raffle: { title: 'Технологична томбола', entries: '', drawn: [], spin: null }, // spin: { id, winner, at }
    sponsors: { title: 'Благодарим на нашите партньори', files: [] },
    // judges ask to run a match; the control panel approves → that judge controls the live match
    matchRequests: [], // { id, judge, categoryId, stage, names[], at, status: 'pending' | 'rejected' }
    matchControl: null, // { judge, since } — who runs the live match from /judge
    // registered teams; a team can take part in several categories (each has a leaderboard row linked by teamId)
    drive: { folder: '' }, // Google Drive folder the videos/photos are read from
    teams: [], // { id, name, note (school/city), mentor, members: [names] }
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
  if (saved.match && !Array.isArray(saved.match.players)) {
    // older version: a/b/round/winner
    const o = saved.match || {};
    s.match.players = [newPlayer(o.a?.name), newPlayer(o.b?.name)];
    s.match.players[0].score = Number(o.a?.score) || 0; s.match.players[1].score = Number(o.b?.score) || 0;
    s.match.stage = o.round || ''; s.match.winner = o.winner === 'a' ? 0 : o.winner === 'b' ? 1 : -1;
    for (const k of ['a', 'b', 'round']) delete s.match[k];
    s.match.round = 1;
  }
  // timed announcements (their hide-timer is gone) and finished countdowns don't survive a restart
  if (s.announce?.until) s.announce = null;
  if (s.countdown && s.countdown.target < Date.now()) s.countdown = null;
  if (old) {
    s.categories = d.categories;
    s.playlist = [bannerItem(), ...s.playlist, d.playlist[1]];
  }
  // every category gets a match format (+ time limit/penalty for timed ones); add new '27 categories
  for (const c of s.categories) {
    if (!c.format) c.format = guessFormat(c.name);
    if (c.limit == null) Object.assign(c, timedRules(c.name));
    if (!c.plan) c.plan = emptyPlan(c);
    for (const r of c.plan.rows) if (!('teams' in r)) { r.teams = r.teamId ? [r.teamId] : null; delete r.teamId; }
  }
  for (const [name, mode] of CATEGORY_SEED) {
    if (!s.categories.some((c) => c.name === name)) s.categories.push(makeCategory(name, mode));
  }
  // team registry: build it from the participants already in the leaderboards (same name = same team)
  if (!Array.isArray(s.teams)) s.teams = [];
  for (const c of s.categories) {
    for (const r of c.rows) {
      if (r.teamId && s.teams.some((t) => t.id === r.teamId)) continue;
      let t = s.teams.find((x) => x.name.trim().toLowerCase() === r.name.trim().toLowerCase());
      if (!t) { t = { id: uid(), name: r.name.trim(), note: '' }; s.teams.push(t); }
      // same team spelled differently: prefer the spelling with capitals ("Speedy" over "speedy")
      if (t.name === t.name.toLowerCase() && r.name.trim() !== r.name.trim().toLowerCase()) t.name = r.name.trim();
      r.teamId = t.id;
    }
  }
  // every linked row shows its team's (single) name
  for (const c of s.categories) for (const r of c.rows) {
    const t = r.teamId && s.teams.find((x) => x.id === r.teamId);
    if (t) r.name = t.name;
  }
  // single playback from older versions → the first screen
  if (!Array.isArray(saved.screens) || !saved.screens.length) {
    const main = newScreen('main', 'Екран 1', true);
    Object.assign(main, { current: saved.current || null, queue: saved.queue || [], autoAdvance: saved.autoAdvance ?? true, blackout: !!saved.blackout });
    s.screens = [main];
  }
  for (const k of ['current', 'queue', 'autoAdvance', 'blackout', 'upNext']) delete s[k];
  s.drive = { ...d.drive, ...saved.drive };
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
const drive = createDrive({
  key: process.env.FIREBASE_SERVICE_ACCOUNT, dir: path.join(DATA_DIR, 'drive'), safeName,
  isVideo: (n) => VIDEO_EXT.has(path.extname(n).toLowerCase()),
  onChange: () => { mediaVersion++; broadcast(); },
});
setInterval(() => state.drive.folder && drive.sync(), 60000);

// ---------- online persistence: Firebase Firestore ----------
// Render's free disk is wiped on every restart/deploy, so when FIREBASE_SERVICE_ACCOUNT
// (the service-account JSON) is set, the whole state is also kept in Firestore:
// one document robodays/state holding the state as a JSON string (no Firestore type limits).
let cloudDoc = null;
const cloud = { enabled: false, ok: false, error: '', savedAt: 0 };
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    const { initializeApp, cert } = require('firebase-admin/app');
    const { getFirestore } = require('firebase-admin/firestore');
    const app = initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    cloudDoc = getFirestore(app).collection('robodays').doc('state');
    cloud.enabled = true;
  } catch (e) {
    cloud.error = 'Firebase ключът е невалиден: ' + e.message;
    console.error(cloud.error);
  }
}
async function cloudLoad() {
  if (!cloudDoc) return;
  try {
    const snap = await cloudDoc.get();
    if (snap.exists && snap.data()?.json) {
      state = migrate(JSON.parse(snap.data().json));
      console.log('  Състоянието е заредено от Firebase.');
    } else {
      console.log('  Firebase е празен — записвам текущото състояние.');
      await cloudWrite();
    }
    cloud.ok = true;
  } catch (e) {
    cloud.error = 'Firebase не отговаря: ' + e.message;
    console.error(cloud.error);
  }
}
async function cloudWrite() {
  if (!cloudDoc) return;
  try {
    await cloudDoc.set({ json: JSON.stringify(state), savedAt: Date.now() });
    Object.assign(cloud, { ok: true, error: '', savedAt: Date.now() });
  } catch (e) {
    Object.assign(cloud, { ok: false, error: 'Записът във Firebase се провали: ' + e.message });
    console.error(cloud.error);
  }
}

// ---------- persistence ----------
let saveTimer = null, cloudTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(state, null, 2), (err) => {
      if (err) return console.error('Save failed:', err.message);
      fs.rename(tmp, STATE_FILE, (e) => e && console.error('Save failed:', e.message));
    });
  }, 300);
  // cloud: at most one write per 1.5 s (bursts of clicks become one write)
  if (cloudDoc && !cloudTimer) cloudTimer = setTimeout(() => { cloudTimer = null; cloudWrite(); }, 1500);
}
// Render stops the old instance on restart/deploy with SIGTERM — write pending changes first.
async function flushAndExit() {
  if (cloudTimer) { clearTimeout(cloudTimer); cloudTimer = null; await cloudWrite(); }
  process.exit(0);
}
process.on('SIGTERM', flushAndExit);
process.on('SIGINT', flushAndExit);

// ---------- live clients (Server-Sent Events) ----------
// Each client: { res, role: 'control'|'display'|'camera', peer, name, conn, lastSeen }
const clients = new Set();
function publicState() {
  let displays = 0;
  const cameras = [], perScreen = {};
  for (const c of clients) {
    if (c.role === 'display') { displays++; perScreen[c.screen] = (perScreen[c.screen] || 0) + 1; }
    // conn changes on every reconnect, so displays know to set up a fresh video link
    // viewers = displays the phone is actually streaming to (reported with its ping) — 0 while on screen = network problem
    if (c.role === 'camera') cameras.push({ id: c.peer, name: c.name, conn: c.conn, viewers: c.viewers || 0 });
  }
  // storage: where the data survives — 'firebase' (ok), 'firebase-error', or 'disk' (local file only)
  const storage = cloud.enabled ? (cloud.ok ? 'firebase' : 'firebase-error') : cloud.error ? 'firebase-error' : 'disk';
  const screens = state.screens.map((s) => ({ ...s, upNext: s.link ? null : peekNext(s), displays: perScreen[s.id] || 0 }));
  return { ...state, screens, serverTime: Date.now(), displays, cameras, mediaVersion, mediaTags: drive.tags(), driveStatus: drive.status(), storage, storageError: cloud.error };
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
function cleanQueue(s) { s.queue = s.queue.filter((id) => byId(id)); }

// ----- screens -----
const screenById = (id) => state.screens.find((s) => s.id === id);
// the screen whose playback this one shows (itself, or the one it is synced to)
function leaderOf(id) {
  const s = screenById(id) || state.screens[0];
  return (s.link && screenById(s.link)) || s;
}
const leaders = () => state.screens.filter((s) => !s.link || !screenById(s.link));
// A display connects with its name (and the id it was given before, so a rename in the panel sticks).
function screenFor(sid, name) {
  let s = screenById(sid);
  if (s) return s;
  name = String(name || '').trim().slice(0, 40);
  if (!name) return state.screens[0];
  s = state.screens.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (s) return s;
  const first = state.screens[0];
  if (state.screens.length === 1 && first.auto) { first.name = name; first.auto = false; save(); return first; }
  // a new display starts synced to the first screen, so it shows something right away
  s = newScreen(uid(), name, false, leaderOf(first.id).id);
  state.screens.push(s); save();
  return s;
}
// Tell the display which screen it belongs to (after connecting, a rename or a removal).
function sendScreen(c) {
  const s = screenById(c.screen) || state.screens[0];
  c.screen = s.id;
  try { c.res.write(`event: screen\ndata: ${JSON.stringify({ id: s.id, name: s.name })}\n\n`); } catch {}
}
function linkScreen(id, toId) {
  const s = screenById(id), to = leaderOf(toId);
  if (!s || to.id === s.id) return;
  s.link = to.id; s.queue = [];
  for (const x of state.screens) if (x.link === s.id) x.link = to.id; // its followers follow the new leader
}
// Stop mirroring: keep showing the same item (same playId → no visible change), then go on independently.
function unlinkScreen(s) {
  const l = s.link && screenById(s.link);
  s.link = null;
  if (l) Object.assign(s, { current: l.current ? { ...l.current } : null, queue: [], autoAdvance: l.autoAdvance, blackout: l.blackout });
}

function nextInPlaylist(s) {
  const list = state.playlist;
  if (!list.length) return null;
  const start = s.current ? list.findIndex((i) => i.id === s.current.id) : -1;
  for (let k = 1; k <= list.length; k++) {
    const it = list[(start + k + list.length) % list.length];
    if (it.enabled) return it;
  }
  return null;
}
function peekNext(s) {
  cleanQueue(s);
  if (s.queue.length) return s.queue[0];
  const n = nextInPlaylist(s);
  return n ? n.id : null;
}
function advance(s, id) {
  cleanQueue(s);
  let next = id;
  if (next) {
    const qi = s.queue.indexOf(next);
    if (qi >= 0) s.queue.splice(qi, 1);
  } else if (s.queue.length) {
    next = s.queue.shift();
  } else {
    const n = nextInPlaylist(s);
    next = n && n.id;
  }
  s.current = next && byId(next) ? { id: next, playId: uid(), startedAt: Date.now() } : null;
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
const resetTimer = (m, duration) => { m.timer = { duration: Math.max(0, num(duration)), running: false, startedAt: 0, elapsed: 0 }; };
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
// ---- teams ----
// team members: list of names (array, or text with one name per line / commas), max 10
const cleanMembers = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\n,;]+/))
  .map((x) => str(x, 80).trim()).filter(Boolean).slice(0, 10);
const teamByName = (name) => state.teams.find((t) => t.name.trim().toLowerCase() === String(name).trim().toLowerCase());
// make sure the team has a row in this category's leaderboard
function joinCategory(c, t, by) {
  let r = c.rows.find((x) => x.teamId === t.id) || c.rows.find((x) => !x.teamId && x.name.trim().toLowerCase() === t.name.toLowerCase());
  if (!r) { r = { id: uid(), name: t.name, score: scoreValue(c, null), ...(by && { by }) }; c.rows.push(r); }
  r.teamId = t.id; r.name = t.name;
  return r;
}
// a typed name (match, rows) → registered team (created if new)
function ensureTeam(name) {
  const n = str(name, 100).trim();
  if (!n) return null;
  let t = teamByName(n);
  if (!t) { t = { id: uid(), name: n, note: '' }; state.teams.push(t); }
  return t;
}
const sortSlots = (d) => d.items.sort((a, b) => a.time.localeCompare(b.time, 'bg', { numeric: true }));
// Timetable of a category (who presents when).
// auto: only the start, the minutes per team and the order are stored; the times are worked out from them,
//       so moving a team or a longer slot shifts everyone after it.
// manual: every row has its own time (at, '' = not set yet) and the rows are kept in order of time.
// rows: { id, teams: [ids] | null (a break), name (a break's text or the group), minutes (0 = the usual), at }
// per: how many compete at once (0 = as in the regulations: sumo/football 2, rally up to 4, the others 1)
function emptyPlan(c) { return { date: '', mode: 'auto', start: '11:00', minutes: slotMinutes(c), gap: 0, per: 0, rows: [] }; }
const planPer = (c) => c.plan?.per || FORMATS[c.format]?.players || 1;
const planRow = (teams, name = '', minutes = 0) => ({ id: uid(), teams, name, minutes, at: '' });
// split into n parts whose sizes differ by at most one (5 rally robots → 3 + 2, not 4 + 1)
function split(list, n) {
  const out = Array.from({ length: n }, () => []);
  list.forEach((x, i) => out[i % n].push(x));
  return out;
}
// everyone against everyone; whoever has rested longest plays next
function roundRobin(groups) { // [{ name, ids }] → rows
  const left = groups.flatMap((g) => g.ids.flatMap((x, i) => g.ids.slice(i + 1).map((y) => ({ teams: [x, y], name: g.name }))));
  const last = new Map(), rows = [];
  while (left.length) {
    const rest = (m) => m.teams.map((t) => rows.length - (last.get(t) ?? -1000)).sort((x, y) => x - y);
    let best = 0, score = rest(left[0]);
    left.forEach((m, i) => { const s = rest(m); if (s[0] > score[0] || (s[0] === score[0] && s[1] > score[1])) { best = i; score = s; } });
    const [m] = left.splice(best, 1);
    m.teams.forEach((t) => last.set(t, rows.length));
    rows.push(planRow(m.teams, m.name));
  }
  return rows;
}
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const sortPlan = (p) => { if (p.mode === 'manual') p.rows.sort((x, y) => (x.at || '99').localeCompare(y.at || '99')); };
// switching to manual starts from the worked-out times; times typed earlier are kept
function planToManual(p) {
  const [hh, mm] = p.start.split(':').map(Number);
  let t = hh * 60 + mm;
  for (const r of p.rows) {
    if (!r.at) r.at = `${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    t += (r.minutes || p.minutes) + p.gap;
  }
}
const planOf = (c) => (c.plan ||= emptyPlan(c));
const planTeams = (c, ids) => [...new Set(ids)].filter((id) => c.rows.some((r) => r.teamId === id)).slice(0, 4);
const planMin = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(num(v))));
// a team that left the category leaves its timetable too
function prunePlan(c) {
  if (!c.plan) return;
  const gone = new Set();
  for (const r of c.plan.rows) {
    if (!r.teams) continue;
    const keep = r.teams.filter((id) => c.rows.some((x) => x.teamId === id));
    if (keep.length !== r.teams.length) { r.teams = keep; gone.add(r); }
  }
  // its matches go too, unless the opponent would be left without any slot
  const per = planPer(c);
  c.plan.rows = c.plan.rows.filter((r) => !gone.has(r) || (r.teams.length && (per !== 2 || r.teams.some((id) => !c.plan.rows.some((o) => o !== r && o.teams?.includes(id))))));
}
function moveIn(list, id, dir) {
  const i = list.findIndex((x) => x.id === id);
  const j = i + (dir < 0 ? -1 : 1);
  if (i >= 0 && j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
}

// Returns a JSON-able result, or throws {status, message}.
function handleAction(a, notAuthed, judge = false) {
  const t = a.type;
  if (t === 'ended') {
    // Sent by the display when an item finishes. Only advance if it is still current.
    // Several screens can share a playId (just unsynced), so every one still showing it moves on.
    const hit = leaders().filter((s) => s.current && a.playId === s.current.playId && s.autoAdvance);
    if (hit.length) { hit.forEach((s) => advance(s)); changed(); }
    return { ok: true };
  }
  if (t === 'videoMeta') {
    // The display reports the real video length so the control panel can show progress.
    const hit = leaders().filter((s) => s.current && a.playId === s.current.playId);
    if (hit.length) { hit.forEach((s) => { s.current.mediaDuration = num(a.duration); }); broadcast(); }
    return { ok: true };
  }
  const judgeRunsMatch = judge && MATCH_ACTIONS.has(t) && !!a.judge && state.matchControl?.judge === a.judge;
  if (notAuthed && !(judge && JUDGE_ACTIONS.has(t)) && !judgeRunsMatch) {
    throw { status: 401, message: MATCH_ACTIONS.has(t) && judge ? 'Мачът не е одобрен за теб' : 'PIN required' };
  }
  const by = a.judge ? { name: str(a.judge, 40), at: Date.now() } : null; // judges page: who changed a result

  const scr = leaderOf(a.screen); // playback actions act on the chosen screen (or the one it is synced to)
  switch (t) {
    case 'next': advance(scr); break;
    case 'play': if (!byId(a.id)) throw { status: 404, message: 'No such item' }; advance(scr, a.id); break;
    case 'queue': if (byId(a.id)) scr.queue.push(a.id); break;
    case 'queueFirst': if (byId(a.id)) scr.queue.unshift(a.id); break;
    case 'unqueue': scr.queue.splice(Number(a.index), 1); break;
    case 'clearQueue': scr.queue = []; break;
    case 'setAuto': scr.autoAdvance = !!a.value; break;
    case 'blackout': scr.blackout = !!a.value; break;

    // ----- screens -----
    case 'screenRename': {
      const s = screenById(a.id); const name = str(a.name, 40).trim();
      if (!s || !name) break;
      if (state.screens.some((x) => x !== s && x.name.toLowerCase() === name.toLowerCase())) throw { status: 400, message: 'Вече има екран с това име' };
      s.name = name; s.auto = false;
      for (const c of clients) if (c.role === 'display' && c.screen === s.id) sendScreen(c);
      break;
    }
    case 'screenAdd': {
      const name = str(a.name, 40).trim();
      if (!name) throw { status: 400, message: 'Липсва име' };
      if (state.screens.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw { status: 400, message: 'Вече има екран с това име' };
      const s = newScreen(uid(), name);
      Object.assign(s, { current: scr.current ? { ...scr.current } : null }); // starts with what the chosen screen shows
      state.screens.push(s);
      changed();
      return { ok: true, id: s.id };
    }
    case 'screenRemove': {
      const s = screenById(a.id);
      if (!s || state.screens.length < 2) throw { status: 400, message: 'Трябва да остане поне един екран' };
      const followers = state.screens.filter((x) => x.link === s.id);
      if (followers.length) { // the first follower takes over its playback, the rest follow it
        const heir = followers[0];
        Object.assign(heir, { link: null, current: s.current, queue: s.queue, autoAdvance: s.autoAdvance, blackout: s.blackout });
        followers.slice(1).forEach((x) => { x.link = heir.id; });
      }
      state.screens = state.screens.filter((x) => x !== s);
      for (const c of clients) if (c.role === 'display' && c.screen === s.id) sendScreen(c);
      break;
    }
    // link: screen id to mirror, or null/'' = play on its own
    case 'screenLink': {
      const s = screenById(a.id); if (!s) break;
      if (a.to) linkScreen(s.id, a.to); else unlinkScreen(s);
      break;
    }
    case 'screenSyncAll': { const to = leaderOf(a.to || a.screen); for (const s of state.screens) if (s !== to) linkScreen(s.id, to.id); break; }
    case 'screenUnsyncAll': for (const s of state.screens) if (s.link) unlinkScreen(s); break;

    case 'addItem': {
      if (!ITEM_TYPES.has(a.item?.type)) throw { status: 400, message: 'Bad type' };
      const item = sanitizeItem(a.item, {
        id: uid(), type: a.item.type, title: '', enabled: true,
        // video: until the end; camera: until "Next" is pressed
        duration: ['video', 'camera', 'match', 'raffle'].includes(a.item.type) ? 0 : 15,
        ...(a.item.type === 'camera' ? { muted: true, camera: '' } : {}),
      });
      state.playlist.push(item);
      for (const x of leaders()) if (!x.current) advance(x);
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
      for (const x of leaders()) if (x.current?.id === a.id) advance(x);
      state.screens.forEach(cleanQueue);
      break;
    }
    case 'moveItem': moveIn(state.playlist, a.id, a.dir); break;

    // ----- categories (each has its own leaderboard) -----
    case 'catAdd': {
      const c = makeCategory(str(a.name || 'Нова категория', 100), a.mode === 'time' ? 'time' : 'points');
      c.group = str(a.group, 60);
      if (FORMATS[a.format]) { c.format = a.format; c.plan.minutes = slotMinutes(c); }
      if ('limit' in a) c.limit = num(a.limit);
      if ('penalty' in a) c.penalty = num(a.penalty);
      state.categories.push(c);
      changed();
      return { ok: true, id: c.id };
    }
    case 'catUpdate': {
      const c = needCat(a.id);
      if ('name' in a) c.name = str(a.name, 100);
      if ('group' in a) c.group = str(a.group, 60);
      if ('format' in a && FORMATS[a.format] && a.format !== c.format) {
        c.format = a.format;
        if (!planOf(c).rows.length) c.plan.minutes = slotMinutes(c); // nothing planned yet: the new format's usual length
      }
      if ('limit' in a) c.limit = Math.max(0, num(a.limit));
      if ('penalty' in a) c.penalty = Math.max(0, num(a.penalty));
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
      // adding a participant = registering/linking a team and joining this category
      const c = needCat(a.catId);
      const t = ensureTeam(a.name || 'Нов отбор');
      const r = joinCategory(c, t, by);
      if (a.score !== undefined && a.score !== '') r.score = scoreValue(c, a.score);
      break;
    }

    // ----- teams registry -----
    case 'teamAdd': {
      const n = str(a.name, 100).trim();
      if (!n) throw { status: 400, message: 'Въведи име на отбора' };
      if (teamByName(n)) throw { status: 400, message: `Отбор „${n}“ вече съществува` };
      const t = { id: uid(), name: n, note: str(a.note, 120), mentor: str(a.mentor, 100).trim(), members: cleanMembers(a.members) };
      state.teams.push(t);
      for (const id of Array.isArray(a.categories) ? a.categories : []) {
        const c = state.categories.find((x) => x.id === id);
        if (c) joinCategory(c, t, by);
      }
      changed();
      return { ok: true, id: t.id };
    }
    case 'teamUpdate': {
      const t = state.teams.find((x) => x.id === a.id); if (!t) throw { status: 404, message: 'Няма такъв отбор' };
      if ('name' in a) {
        const n = str(a.name, 100).trim();
        if (!n) throw { status: 400, message: 'Името не може да е празно' };
        const other = teamByName(n);
        if (other && other.id !== t.id) throw { status: 400, message: `Отбор „${n}“ вече съществува` };
        t.name = n;
        state.categories.forEach((c) => c.rows.forEach((r) => { if (r.teamId === t.id) r.name = n; })); // rename everywhere
      }
      if ('note' in a) t.note = str(a.note, 120);
      if ('mentor' in a) t.mentor = str(a.mentor, 100).trim();
      if ('members' in a) t.members = cleanMembers(a.members);
      break;
    }
    case 'teamJoin': { const t = state.teams.find((x) => x.id === a.teamId); if (!t) throw { status: 404, message: 'Няма такъв отбор' }; joinCategory(needCat(a.catId), t, by); break; }
    case 'teamLeave': { const c = needCat(a.catId); c.rows = c.rows.filter((r) => r.teamId !== a.teamId); prunePlan(c); break; }
    case 'teamRemove':
      state.teams = state.teams.filter((t) => t.id !== a.id);
      state.categories.forEach((c) => { c.rows = c.rows.filter((r) => r.teamId !== a.id); prunePlan(c); });
      break;
    case 'rowUpdate': {
      const c = needCat(a.catId);
      const r = c.rows.find((x) => x.id === a.id); if (!r) break;
      if ('name' in a) {
        const n = str(a.name, 100).trim();
        const t = r.teamId && state.teams.find((x) => x.id === r.teamId);
        const other = teamByName(n);
        if (t && n && (!other || other.id === t.id)) {
          t.name = n; // linked team: the new name applies in every category
          state.categories.forEach((cc) => cc.rows.forEach((x) => { if (x.teamId === t.id) x.name = n; }));
        } else r.name = n;
      }
      if ('score' in a) r.score = scoreValue(c, a.score);
      if (by) r.by = by;
      break;
    }
    case 'rowDelta': {
      const c = needCat(a.catId);
      const r = c.rows.find((x) => x.id === a.id);
      if (r) { r.score = num(num(r.score) + num(a.delta)); if (by) r.by = by; }
      break;
    }
    case 'jurySheet': {
      // one judge's marks for one project; the project's score = average of all judges' totals
      const c = needCat(a.catId);
      const r = c.rows.find((x) => x.id === a.id); if (!r) throw { status: 404, message: 'No such project' };
      const judgeName = str(a.judge || 'Жури', 40).trim() || 'Жури';
      const marks = Array.from({ length: JURY_CRITERIA }, (_, i) => Math.max(0, Math.min(10, num(a.marks?.[i]))));
      r.sheets = r.sheets || {};
      r.sheets[judgeName] = { marks, isNew: !!a.isNew, at: Date.now() };
      const totals = Object.values(r.sheets).map((s) => s.marks.reduce((x, y) => x + y, 0) + (s.isNew ? JURY_NEW_BONUS : 0));
      r.score = Math.round((totals.reduce((x, y) => x + y, 0) / totals.length) * 10) / 10;
      r.by = { name: judgeName, at: Date.now() };
      break;
    }

    // ----- raffle (технологична томбола) -----
    case 'raffleSet': {
      if ('title' in a) state.raffle.title = str(a.title, 100);
      if ('entries' in a) state.raffle.entries = str(a.entries, 100000);
      break;
    }
    case 'raffleDraw': {
      // the server picks the winner (crypto random) among entries not drawn yet; the display animates to it
      const R = state.raffle;
      const done = new Set(R.drawn.map((d) => d.name));
      const pool = raffleEntries(R.entries).filter((e) => !done.has(e));
      if (!pool.length) throw { status: 400, message: 'Няма останали участници за теглене' };
      const winner = pool[crypto.randomInt(pool.length)];
      R.spin = { id: uid(), winner, at: Date.now() };
      R.drawn.push({ name: winner, at: Date.now() });
      break;
    }
    case 'raffleUndo': state.raffle.drawn.pop(); state.raffle.spin = null; break;
    case 'raffleReset': state.raffle.drawn = []; state.raffle.spin = null; break;

    // ----- sponsors (logos from the uploaded images) -----
    case 'sponsorToggle': {
      const f = path.basename(String(a.name || ''));
      const S = state.sponsors;
      S.files = S.files.includes(f) ? S.files.filter((x) => x !== f) : [...S.files, f];
      break;
    }
    case 'sponsorsTitle': state.sponsors.title = str(a.title, 120); break;
    case 'rowRemove': { const c = needCat(a.catId); c.rows = c.rows.filter((r) => r.id !== a.id); prunePlan(c); break; }

    // ----- timetable of a category -----
    case 'planSet': {
      const p = planOf(needCat(a.catId));
      if ('date' in a) p.date = /^\d{4}-\d{2}-\d{2}$/.test(a.date) ? a.date : '';
      if (isTime(a.start)) p.start = a.start;
      if ('minutes' in a) p.minutes = planMin(a.minutes, 1, 240);
      if ('gap' in a) p.gap = planMin(a.gap, 0, 60);
      if ('per' in a) p.per = planMin(a.per, 0, 4);
      if ((a.mode === 'auto' || a.mode === 'manual') && a.mode !== (p.mode || 'auto')) {
        p.mode = a.mode;
        if (p.mode === 'manual') planToManual(p);
        sortPlan(p);
      }
      break;
    }
    case 'planMake': {
      // each: everyone once, as many at a time as the regulations say (adds only who is missing)
      // all / groups: everyone against everyone, in one group or in groups of about 4 (starts over)
      const c = needCat(a.catId), p = planOf(c), per = planPer(c);
      const ids = [...new Set(c.rows.map((r) => r.teamId).filter(Boolean))];
      if (a.how === 'all' || a.how === 'groups') {
        const n = a.how === 'all' ? 1 : Math.max(1, Math.round(ids.length / 4));
        const groups = split(ids, n).map((g, i) => ({ ids: g, name: n > 1 ? 'Група ' + 'АБВГДЕЖЗИКЛМНОПРСТ'[i % 18] : '' }));
        const count = groups.reduce((s, g) => s + (g.ids.length * (g.ids.length - 1)) / 2, 0);
        if (!count) throw { status: 400, message: 'Трябват поне два отбора' };
        if (count > 200) throw { status: 400, message: `Стават ${count} мача — раздели отборите на групи` };
        p.rows = roundRobin(groups);
      } else {
        const missing = ids.filter((id) => !p.rows.some((r) => r.teams?.includes(id)));
        if (per > 1) for (const r of p.rows) while (r.teams && r.teams.length < per && missing.length) r.teams.push(missing.shift());
        if (missing.length) for (const g of split(missing, Math.ceil(missing.length / per))) p.rows.push(planRow(g));
      }
      if (p.mode === 'manual') { planToManual(p); sortPlan(p); }
      break;
    }
    case 'planAdd': { // a slot (teams, may be empty) or a break
      const c = needCat(a.catId), p = planOf(c);
      p.rows.push(Array.isArray(a.teams)
        ? planRow(planTeams(c, a.teams))
        : planRow(null, str(a.name || 'Почивка', 100), a.minutes ? planMin(a.minutes, 1, 240) : 0));
      break;
    }
    case 'planRow': {
      const c = needCat(a.catId), p = planOf(c);
      const r = p.rows.find((x) => x.id === a.id); if (!r) break;
      if ('minutes' in a) r.minutes = num(a.minutes) > 0 ? planMin(a.minutes, 1, 240) : 0;
      if ('name' in a && !r.teams) r.name = str(a.name, 100);
      if (Array.isArray(a.teams) && r.teams) r.teams = planTeams(c, a.teams);
      if ('at' in a) { r.at = isTime(a.at) ? a.at : ''; sortPlan(p); }
      break;
    }
    case 'planMove': moveIn(planOf(needCat(a.catId)).rows, a.id, a.dir); break;
    case 'planRemove': { const p = planOf(needCat(a.catId)); p.rows = p.rows.filter((r) => r.id !== a.id); break; }
    case 'planClear': planOf(needCat(a.catId)).rows = []; break;
    case 'planShuffle': { // draw: the teams swap places with each other; slots, times and breaks stay
      const p = planOf(needCat(a.catId));
      const ids = [...new Set(p.rows.flatMap((r) => r.teams || []))], to = [...ids];
      for (let i = to.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [to[i], to[j]] = [to[j], to[i]]; }
      const swap = new Map(ids.map((id, i) => [id, to[i]]));
      for (const r of p.rows) if (r.teams) r.teams = r.teams.map((id) => swap.get(id));
      break;
    }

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
      if ('categoryId' in p) {
        m.categoryId = str(p.categoryId, 40);
        const c = state.categories.find((x) => x.id === m.categoryId);
        const fmt = c ? c.format || guessFormat(c.name) : m.format;
        if (fmt !== m.format) {
          // switching format: right number of competitors, the format's timer, fresh round
          m.format = fmt;
          m.players = Array.from({ length: FORMATS[fmt].players }, (_, i) => newPlayer(m.players[i]?.name || ''));
          Object.assign(m, { round: 1, phase: '', pen: 0, winner: -1 });
          resetTimer(m, FORMATS[fmt].timer);
        }
      }
      if ('stage' in p) m.stage = str(p.stage, 60);
      if ('showScore' in p) m.showScore = !!p.showScore;
      if ('overlay' in p) m.overlay = !!p.overlay;
      break;
    }
    case 'matchName': { const pl = state.match.players[a.i]; if (pl) pl.name = str(a.name, 100); break; }
    case 'matchScore': {
      const m = state.match, pl = m.players[a.i];
      if (!pl) break;
      // rally points can go below zero (penalties) and come in halves
      pl.score = Math.round((num(pl.score) + num(a.delta)) * 2) / 2;
      if (m.format !== 'rally') pl.score = Math.max(0, pl.score);
      if (m.format === 'sumo' && pl.score >= 2) m.winner = a.i; // 2 won rounds win the battle
      break;
    }
    case 'matchCard': {
      const pl = state.match.players[a.i];
      if (pl && (a.color === 'yellow' || a.color === 'red')) pl[a.color] = Math.max(0, num(pl[a.color]) + num(a.delta));
      break;
    }
    case 'matchWinner': state.match.winner = Number.isInteger(a.i) && state.match.players[a.i] ? a.i : -1; break;
    case 'matchRound': {
      // sumo: next round / timed: next attempt — fresh timer
      const m = state.match;
      m.round = Math.max(1, num(m.round) + (num(a.delta) || 1));
      m.pen = 0;
      resetTimer(m, m.timer.duration);
      break;
    }
    case 'matchPhase': {
      // football: regular time 3:00, extra time 2:00 golden goal, penalties (no clock)
      const m = state.match;
      m.phase = ['overtime', 'penalties', 'replay'].includes(a.phase) ? a.phase : '';
      resetTimer(m, { overtime: 120, penalties: 0, replay: 60 }[m.phase] ?? FORMATS[m.format].timer);
      break;
    }
    case 'attemptPenalty': {
      const m = state.match, c = state.categories.find((x) => x.id === m.categoryId);
      m.pen = Math.max(0, num(m.pen) + num(a.delta) * (c?.penalty || 15));
      break;
    }
    case 'attemptFinish': {
      // timed: stop the clock and store this attempt (time + penalties, or DNF)
      const m = state.match, pl = m.players[0], t = m.timer;
      const ms = t.elapsed + (t.running ? Date.now() - t.startedAt : 0);
      Object.assign(t, { running: false, startedAt: 0, elapsed: ms });
      pl.attempts.push({ ms: a.dnf ? null : ms + num(m.pen) * 1000, dnf: !!a.dnf, pen: num(m.pen) });
      break;
    }
    case 'attemptRemove': state.match.players[0]?.attempts.splice(num(a.index), 1); break;
    case 'matchRecord': {
      // write the result into the category's leaderboard
      const m = state.match, c = needCat(m.categoryId);
      const row = (name) => { const r = joinCategory(c, ensureTeam(name)); if (by) r.by = by; return r; }; // the team's row in this category (registered if new)
      const named = m.players.filter((p) => p.name.trim());
      if (!named.length) throw { status: 400, message: 'Няма участници' };
      let note = '';
      if (m.format === 'football') {
        const [p1, p2] = m.players;
        if (!p1.name.trim() || !p2.name.trim()) throw { status: 400, message: 'Трябват двама участници' };
        if (p1.score === p2.score) { row(p1.name).score += 1; row(p2.name).score += 1; note = 'равенство: +1 т. на двамата'; }
        else { const w = p1.score > p2.score ? p1 : p2; row(w.name).score += 3; row(w === p1 ? p2.name : p1.name); note = `${w.name}: +3 т.`; }
      } else if (m.format === 'sumo') {
        if (m.winner < 0) throw { status: 400, message: 'Първо отбележи победител' };
        const w = m.players[m.winner]; row(w.name).score += 1; m.players.forEach((p) => p.name.trim() && row(p.name));
        note = `${w.name}: +1 победа`;
      } else if (m.format === 'rally') {
        named.forEach((p) => { row(p.name).score += p.score; });
        note = 'точките от рунда са добавени';
      } else if (m.format === 'timed') {
        const best = named[0].attempts.filter((x) => !x.dnf && x.ms != null).map((x) => x.ms / 1000).sort((x, y) => x - y)[0];
        const r = row(named[0].name);
        if (best != null && (r.score == null || r.score <= 0 || best < r.score)) r.score = Math.round(best * 100) / 100;
        note = best != null ? `най-добро време ${best.toFixed(2)} s` : 'без финиширал опит';
      } else {
        named.forEach((p) => row(p.name));
        note = 'участникът е добавен (точките се въвеждат от журито)';
      }
      changed();
      return { ok: true, note };
    }
    // ----- judges run matches (request → approve) -----
    case 'matchRequest': {
      const c = needCat(a.categoryId);
      const judgeName = str(a.judge, 40).trim();
      if (!judgeName) throw { status: 400, message: 'Липсва име на съдията' };
      const names = (Array.isArray(a.names) ? a.names : []).map((n) => str(n, 100).trim()).slice(0, 4);
      if (!names.some(Boolean)) throw { status: 400, message: 'Въведи поне един участник' };
      // one open request per judge; drop his older ones and stale rejections (> 10 min)
      state.matchRequests = state.matchRequests.filter((r) => r.judge !== judgeName && !(r.status === 'rejected' && Date.now() - r.at > 600000));
      state.matchRequests.push({ id: uid(), judge: judgeName, categoryId: c.id, stage: str(a.stage, 60), names, at: Date.now(), status: 'pending' });
      break;
    }
    case 'matchCancelRequest': state.matchRequests = state.matchRequests.filter((r) => r.judge !== str(a.judge, 40)); break;
    case 'matchApprove': {
      // control panel: load the request into the live match, give the judge control, show it on screen
      const r = state.matchRequests.find((x) => x.id === a.id);
      if (!r) throw { status: 404, message: 'Заявката вече я няма' };
      const c = needCat(r.categoryId);
      const m = state.match;
      m.categoryId = c.id;
      m.format = c.format || guessFormat(c.name);
      m.players = Array.from({ length: FORMATS[m.format].players }, (_, i) => newPlayer(r.names[i] || ''));
      Object.assign(m, { stage: r.stage, round: 1, phase: '', pen: 0, winner: -1 });
      resetTimer(m, FORMATS[m.format].timer);
      state.matchControl = { judge: r.judge, since: Date.now() };
      state.matchRequests = state.matchRequests.filter((x) => x.id !== r.id);
      let it = state.playlist.find((i) => i.type === 'match');
      if (!it) { it = { id: uid(), type: 'match', title: 'Мач на живо', duration: 0, enabled: false }; state.playlist.push(it); }
      if (a.show !== false) advance(scr, it.id);
      break;
    }
    case 'matchReject': {
      const r = state.matchRequests.find((x) => x.id === a.id);
      if (r) Object.assign(r, { status: 'rejected', at: Date.now() });
      break;
    }
    case 'matchRevoke': state.matchControl = null; break; // control panel takes the match back
    case 'matchRelease': if (state.matchControl?.judge === str(a.judge, 40)) state.matchControl = null; break;

    case 'matchNext': {
      // next match in the same category/stage: clear competitors, scores, attempts; fresh timer
      const m = state.match;
      m.players = m.players.map(() => newPlayer());
      Object.assign(m, { round: 1, phase: '', pen: 0, winner: -1 });
      resetTimer(m, FORMATS[m.format]?.timer ?? m.timer.duration);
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
    case 'driveSet': {
      const id = folderId(a.folder);
      if (a.folder && !id) throw { status: 400, message: 'Това не прилича на линк към папка в Google Drive' };
      state.drive.folder = id;
      drive.setFolder(id); mediaVersion++;
      break;
    }
    case 'driveSync': drive.sync(); return { ok: true };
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
// judges: their own PIN; without one configured, the main PIN (or nothing locally) works
const judgeAuthed = (req) => authed(req) || (!!JUDGE_PIN && req.headers['x-judge-pin'] === JUDGE_PIN) || (!JUDGE_PIN && !PIN);
const cameraAuthed = (req) => authed(req) || (!!CAMERA_PIN && req.headers['x-pin'] === CAMERA_PIN);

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
  const local = fs.readdirSync(MEDIA_DIR)
    .filter((n) => !n.startsWith('.') && safeName(n) === n && !drive.has(n)) // same name in Drive wins
    .map((n) => {
      const st = fs.statSync(path.join(MEDIA_DIR, n));
      const ext = path.extname(n).toLowerCase();
      return { name: n, size: st.size, kind: VIDEO_EXT.has(ext) ? 'video' : 'image', mtime: st.mtimeMs };
    });
  return [...drive.list(), ...local]
    .sort((a, b) => a.name.localeCompare(b.name, 'bg'));
}

// ---------- HTTP ----------
const PAGES = { '/': 'index.html', '/display': 'display.html', '/control': 'control.html', '/camera': 'camera.html', '/judge': 'judge.html' };
const cleanId = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 40);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/events') {
      const role = ['display', 'camera'].includes(url.searchParams.get('role')) ? url.searchParams.get('role') : 'control';
      // A camera can put itself on the big screen, so it needs the PIN (sent as a header).
      if (role === 'camera' && !cameraAuthed(req)) return sendJson(res, 401, { error: 'PIN required' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const client = {
        res, role,
        peer: cleanId(url.searchParams.get('peer')) || uid(),
        name: String(url.searchParams.get('name') || 'Камера').slice(0, 40),
        conn: uid(), lastSeen: Date.now(),
      };
      // Same phone reconnecting (e.g. after changing network) replaces its old connection.
      if (role === 'camera') for (const c of clients) if (c.role === 'camera' && c.peer === client.peer) dropClient(c);
      if (role === 'display') { client.screen = screenFor(cleanId(url.searchParams.get('sid')), url.searchParams.get('screen')).id; sendScreen(client); }
      clients.add(client);
      req.on('close', () => { if (clients.delete(client)) broadcast(); });
      broadcast(); // also updates the "displays/cameras connected" info for controls
      return;
    }
    if (p === '/api/qr') {
      // QR code as SVG in the brand plum on white
      const text = String(url.searchParams.get('text') || '').slice(0, 1000);
      if (!text) { res.writeHead(400); return res.end(); }
      const svg = await QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#391c34', light: '#ffffff' } });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
      return res.end(svg);
    }
    if (p === '/api/camera/ping' && req.method === 'POST') {
      const { peer, viewers } = await readJson(req);
      let found = false, changedViewers = false;
      for (const c of clients) {
        if (c.role === 'camera' && c.peer === cleanId(peer)) {
          c.lastSeen = Date.now(); found = true;
          const v = Math.max(0, Math.min(20, num(viewers)));
          if (c.viewers !== v) { c.viewers = v; changedViewers = true; }
        }
      }
      if (changedViewers) broadcast();
      return sendJson(res, 200, { ok: found }); // ok:false → the camera should reconnect
    }
    if (p === '/api/signal' && req.method === 'POST') {
      const body = await readJson(req);
      const ok = relaySignal(cleanId(body.to), { from: cleanId(body.from), data: body.data });
      return sendJson(res, 200, { ok }); // ok:false = that peer has already left (normal on disconnect)
    }
    if (p === '/api/pins') {
      // only for the control panel (main PIN): the PINs to hand out to judges and camera phones
      if (!authed(req)) return sendJson(res, 401, { error: 'PIN required' });
      return sendJson(res, 200, { protected: !!PIN, judgePin: JUDGE_PIN || PIN, cameraPin: CAMERA_PIN || PIN, driveEmail: drive.email() });
    }
    if (p === '/api/auth') {
      return sendJson(res, 200, {
        required: !!PIN, ok: authed(req),
        judgeRequired: !!(JUDGE_PIN || PIN), judgeOk: judgeAuthed(req),
        cameraRequired: !!(CAMERA_PIN || PIN), cameraOk: cameraAuthed(req),
      });
    }
    // names only, for the display's "which screen am I" picker
    if (p === '/api/screens') return sendJson(res, 200, state.screens.filter((s) => !s.auto).map((s) => s.name));
    if (p === '/api/media' && req.method === 'GET') return sendJson(res, 200, listMedia());
    if (p === '/api/action' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, handleAction(body, !authed(req), judgeAuthed(req)));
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
      if (drive.has(rel)) {
        const cached = drive.localFile(rel);
        // ?v=<content tag> in the address changes with the file, so browsers may keep it
        if (cached) return serveFile(req, res, cached, url.searchParams.has('v') ? 'public, max-age=86400' : 'no-cache');
        return await drive.stream(rel, req, res, MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream');
      }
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

// Load the saved state from Firebase (if configured) before accepting connections.
(async () => {
  await cloudLoad();
  for (const s of leaders()) if (!s.current || !byId(s.current.id)) advance(s);
  if (state.drive.folder) await Promise.race([drive.setFolder(state.drive.folder), new Promise((r) => setTimeout(r, 8000))]);
  server.listen(PORT, '0.0.0.0', onListening);
})();

function onListening() {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log('\n  Сървърът работи!\n');
  console.log(`  Управление: http://localhost:${PORT}/control`);
  console.log(`  Дисплей:    http://localhost:${PORT}/display`);
  for (const ip of ips) console.log(`  От друг компютър в мрежата: http://${ip}:${PORT}/control  |  http://${ip}:${PORT}/display`);
  console.log(PIN ? '\n  Управлението е защитено с PIN.\n' : '\n  (Без PIN. За защита: set PIN=1234 преди старт.)\n');
  console.log(cloud.enabled ? (cloud.ok ? '  Данните се пазят и във Firebase.\n' : '  ⚠ ' + cloud.error + '\n') : '');
}
