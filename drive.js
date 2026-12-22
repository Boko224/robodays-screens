'use strict';
// Media from a Google Drive folder. The folder is shared (Viewer) with the service account whose key is
// in FIREBASE_SERVICE_ACCOUNT, so nothing extra has to be configured on the server.
// Files are listed every minute and copied to a local cache; until a file is copied it is streamed
// straight from Drive. The cache may vanish (Render) — it is simply downloaded again.
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const API = 'https://www.googleapis.com/drive/v3/files';
const CACHE_LIMIT = 1.5e9; // bytes kept on the server's disk; anything beyond is streamed
const EXT_BY_TYPE = {
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
};

// Accepts a folder link or a bare id.
function folderId(text) {
  const s = String(text || '').trim();
  const m = /\/folders\/([\w-]{10,})/.exec(s) || /[?&]id=([\w-]{10,})/.exec(s) || /^([\w-]{10,})$/.exec(s);
  return m ? m[1] : '';
}

// opts: { key (service-account JSON text), dir (cache), safeName, isVideo(name), onChange }
function createDrive({ key, dir, safeName, isVideo, onChange }) {
  const d = { email: '', folder: '', folderName: '', error: '', files: new Map() }; // name → { id, size, tag, mtime, file }
  let client = null, busy = false, again = false;
  if (key) {
    try {
      const { JWT } = require('google-auth-library');
      const k = JSON.parse(key);
      client = new JWT({ email: k.client_email, key: k.private_key, scopes: ['https://www.googleapis.com/auth/drive.readonly'] });
      d.email = k.client_email;
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) { client = null; d.error = 'Ключът за Google е невалиден: ' + e.message; }
  }

  async function call(url, headers = {}) {
    const { token } = await client.getAccessToken();
    const r = await fetch(url, { headers: { ...headers, Authorization: 'Bearer ' + token } });
    if (r.ok) return r;
    const body = await r.json().catch(() => ({}));
    const msg = body.error?.message || 'HTTP ' + r.status;
    const e = new Error(r.status === 404 ? 'Няма достъп до папката — сподели я с адреса по-долу.'
      : /has not been used|is disabled/i.test(msg) ? 'Google Drive API не е включен за Firebase проекта.' : msg);
    e.status = r.status;
    throw e;
  }

  async function list(folder) {
    const info = await (await call(`${API}/${folder}?fields=name,mimeType&supportsAllDrives=true`)).json();
    const files = new Map();
    let page = '';
    do {
      const q = new URLSearchParams({
        q: `'${folder}' in parents and trashed = false`, pageSize: '1000', orderBy: 'name',
        fields: 'nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime)',
        supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
      });
      if (page) q.set('pageToken', page);
      const j = await (await call(`${API}?${q}`)).json();
      for (const f of j.files || []) {
        const ext = EXT_BY_TYPE[f.mimeType];
        const name = safeName(f.name) || (ext && safeName(f.name + ext));
        if (!name || files.has(name)) continue;
        const tag = (f.md5Checksum || f.modifiedTime).replace(/\W/g, '').slice(0, 12);
        files.set(name, { id: f.id, size: Number(f.size) || 0, tag, mtime: Date.parse(f.modifiedTime), file: path.join(dir, `${f.id}-${tag}${path.extname(name)}`) });
      }
      page = j.nextPageToken || '';
    } while (page);
    return { folderName: info.name, files };
  }

  const cached = (f) => fs.existsSync(f.file);
  async function fillCache(files) {
    const keep = new Set([...files.values()].map((f) => path.basename(f.file)));
    for (const n of fs.readdirSync(dir)) if (!keep.has(n)) fs.unlink(path.join(dir, n), () => {});
    let used = 0;
    for (const f of files.values()) {
      if (used + f.size > CACHE_LIMIT) continue;
      used += f.size;
      if (cached(f)) continue;
      if (d.files !== files) return; // the folder changed meanwhile
      const tmp = f.file + '.part';
      try {
        const r = await call(`${API}/${f.id}?alt=media&supportsAllDrives=true`);
        await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(tmp));
        fs.renameSync(tmp, f.file);
      } catch (e) { fs.unlink(tmp, () => {}); console.error('Drive:', e.message); }
    }
  }

  async function sync() {
    if (!client) return;
    if (busy) { again = true; return; }
    busy = true;
    const folder = d.folder;
    const snapshot = () => JSON.stringify([d.folderName, d.error, [...d.files].map(([n, f]) => [n, f.tag])]);
    const before = snapshot();
    let fresh = null;
    try {
      const r = folder ? await list(folder) : { folderName: '', files: new Map() };
      if (folder === d.folder) { fresh = r.files; Object.assign(d, { folderName: r.folderName, error: '' }); }
    } catch (e) { if (folder === d.folder) d.error = e.message; } // keep the last known files
    if (fresh && JSON.stringify([...fresh]) !== JSON.stringify([...d.files])) d.files = fresh;
    if (snapshot() !== before) onChange();
    busy = false;
    if (again) { again = false; return sync(); }
    if (!d.filling) { d.filling = true; fillCache(d.files).catch((e) => console.error('Drive:', e.message)).finally(() => { d.filling = false; }); }
  }

  return {
    enabled: () => !!client,
    status: () => ({ enabled: !!client, folder: d.folder, folderName: d.folderName, error: d.error, count: d.files.size }),
    email: () => d.email,
    setFolder(id) { if (id !== d.folder) Object.assign(d, { folder: id, folderName: '', error: '', files: new Map() }); return sync(); },
    sync,
    has: (name) => d.files.has(name),
    localFile: (name) => { const f = d.files.get(name); return f && cached(f) ? f.file : null; },
    tags: () => Object.fromEntries([...d.files].map(([n, f]) => [n, f.tag])),
    list: () => [...d.files].map(([name, f]) => ({ name, size: f.size, kind: isVideo(name) ? 'video' : 'image', mtime: f.mtime, drive: true })),
    // Not in the cache yet: pass the (range) request on to Drive.
    async stream(name, req, res, type) {
      const f = d.files.get(name);
      const r = await call(`${API}/${f.id}?alt=media&supportsAllDrives=true`, req.headers.range ? { Range: req.headers.range } : {});
      const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
      for (const k of ['content-length', 'content-range']) if (r.headers.get(k)) headers[k] = r.headers.get(k);
      res.writeHead(r.status, headers);
      if (req.method === 'HEAD') { r.body?.cancel(); return res.end(); }
      await pipeline(Readable.fromWeb(r.body), res).catch(() => {}); // the browser often closes early
    },
  };
}

module.exports = { createDrive, folderId };
