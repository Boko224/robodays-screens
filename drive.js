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
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const MAX_DEPTH = 5, MAX_FOLDERS = 100; // subfolders read below the connected folder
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
  const d = { email: '', folder: '', folderName: '', error: '', folders: [], files: new Map() }; // name → { id, size, tag, folder, mtime, file }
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

  // Everything directly inside the given folders (a few per request, all pages).
  async function children(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 25) {
      let page = '';
      do {
        const q = new URLSearchParams({
          q: `(${ids.slice(i, i + 25).map((id) => `'${id}' in parents`).join(' or ')}) and trashed = false`, pageSize: '1000',
          fields: 'nextPageToken,files(id,name,mimeType,size,md5Checksum,createdTime,modifiedTime,parents)',
          supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
        });
        if (page) q.set('pageToken', page);
        const j = await (await call(`${API}?${q}`)).json();
        out.push(...(j.files || []));
        page = j.nextPageToken || '';
      } while (page);
    }
    return out;
  }

  async function list(folder) {
    const info = await (await call(`${API}/${folder}?fields=name,mimeType&supportsAllDrives=true`)).json();
    const paths = new Map([[folder, '']]); // folder id → its path inside the connected folder ("Видеа / Ден 1")
    const found = [];
    let level = [folder];
    for (let depth = 0; level.length && depth < MAX_DEPTH; depth++) {
      const next = [];
      for (const f of await children(level)) {
        const parent = paths.get((f.parents || []).find((p) => paths.has(p)) || folder);
        if (f.mimeType === FOLDER_TYPE) {
          if (paths.has(f.id) || paths.size > MAX_FOLDERS) continue;
          paths.set(f.id, (parent ? parent + ' / ' : '') + f.name.trim());
          next.push(f.id);
        } else found.push({ ...f, folder: parent });
      }
      level = next;
    }
    // Playlists refer to files by name. When two folders hold the same name, the older file keeps it
    // and the newer one gets its folder in front, so existing playlist items never change.
    found.sort((a, b) => String(a.createdTime).localeCompare(String(b.createdTime)) || a.id.localeCompare(b.id));
    const files = new Map();
    for (const f of found) {
      const ext = EXT_BY_TYPE[f.mimeType];
      const base = safeName(f.name) || (ext && safeName(f.name + ext));
      if (!base) continue;
      const name = [base, safeName(`${f.folder.split(' / ').pop() || 'Drive'} - ${base}`), safeName(`${f.id.slice(-6)} - ${base}`)].find((n) => n && !files.has(n));
      if (!name) continue;
      const tag = (f.md5Checksum || f.modifiedTime).replace(/\W/g, '').slice(0, 12);
      files.set(name, { id: f.id, size: Number(f.size) || 0, tag, folder: f.folder, mtime: Date.parse(f.modifiedTime), file: path.join(dir, `${f.id}-${tag}${path.extname(name)}`) });
    }
    return { folderName: info.name, files, folders: [...paths.values()].filter(Boolean).sort((a, b) => a.localeCompare(b, 'bg')) };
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
    const snapshot = () => JSON.stringify([d.folderName, d.error, d.folders, [...d.files].map(([n, f]) => [n, f.tag, f.folder])]);
    const before = snapshot();
    let fresh = null;
    try {
      const r = folder ? await list(folder) : { folderName: '', files: new Map(), folders: [] };
      if (folder === d.folder) { fresh = r.files; Object.assign(d, { folderName: r.folderName, folders: r.folders, error: '' }); }
    } catch (e) { if (folder === d.folder) d.error = e.message; } // keep the last known files
    if (fresh && JSON.stringify([...fresh]) !== JSON.stringify([...d.files])) d.files = fresh;
    if (snapshot() !== before) onChange();
    busy = false;
    if (again) { again = false; return sync(); }
    if (!d.filling) { d.filling = true; fillCache(d.files).catch((e) => console.error('Drive:', e.message)).finally(() => { d.filling = false; }); }
  }

  return {
    enabled: () => !!client,
    status: () => ({ enabled: !!client, folder: d.folder, folderName: d.folderName, error: d.error, count: d.files.size, folders: d.folders }),
    email: () => d.email,
    setFolder(id) { if (id !== d.folder) Object.assign(d, { folder: id, folderName: '', error: '', folders: [], files: new Map() }); return sync(); },
    sync,
    has: (name) => d.files.has(name),
    localFile: (name) => { const f = d.files.get(name); return f && cached(f) ? f.file : null; },
    tags: () => Object.fromEntries([...d.files].map(([n, f]) => [n, f.tag])),
    list: () => [...d.files].map(([name, f]) => ({ name, size: f.size, kind: isVideo(name) ? 'video' : 'image', mtime: f.mtime, drive: true, folder: f.folder })),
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
