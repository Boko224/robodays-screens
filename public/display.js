// Display page: plays whatever the server says is "current", crossfading between items.
// The next video is preloaded in the background so the switch is instant.
(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  // ?preview=current | ?preview=next → silent thumbnail for the control panel: never changes anything,
  // isn't counted as a display, no sound, no camera connection.
  const previewMode = params.get('preview');
  const kiosk = params.has('kiosk') || !!previewMode; // ?kiosk → no start overlay (use with Chrome --autoplay-policy flag)
  let unlocked = kiosk && !previewMode;               // true once a user gesture allowed sound
  let clockOffset = 0;                                // server time − local time

  const stage = document.getElementById('stage');
  const blackoutEl = document.getElementById('blackout');
  const tickerTrack = document.querySelector('.ticker-track');
  const offlineEl = document.getElementById('offline');
  const startEl = document.getElementById('start');

  let state = null;
  let shown = null;          // { playId, item, layer, video, timer, waiting, ended, page }
  let pendingPlayId = null;  // playId currently being prepared
  const preloads = new Map(); // itemId -> <video> preloaded for "up next"

  // ---------- start / fullscreen ----------
  function goFullscreen() {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
  }
  // Which screen this display is: a name typed at start (kept in this browser), or ?screen=Име in the link.
  // The panel can then control each screen on its own or sync several to show the same.
  // Kept per tab (sessionStorage), so two windows on one computer (one per monitor) can be different screens;
  // localStorage only pre-fills the name last typed in this browser.
  let screenName = (params.get('screen') || sessionStorage.getItem('screenName') || localStorage.getItem('screenName') || '').trim();
  let screenId = previewMode ? params.get('screen') || '' : sessionStorage.getItem('screenId') || '';
  if (kiosk) { startEl.remove(); document.body.classList.add('started'); }
  else {
    const input = document.getElementById('screenName');
    input.value = screenName;
    fetch('/api/screens').then((r) => r.json()).then((names) => {
      const pick = document.getElementById('screenPick');
      for (const n of names) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = n;
        if (n.toLowerCase() === input.value.trim().toLowerCase()) b.className = 'on';
        b.onclick = () => { input.value = n; pick.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); };
        pick.append(b);
      }
    }).catch(() => {});
    document.getElementById('nameForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name) return;
      if (name.toLowerCase() !== screenName.toLowerCase()) { screenId = ''; sessionStorage.removeItem('screenId'); }
      screenName = name; localStorage.setItem('screenName', name);
      unlocked = true;
      startEl.remove();
      document.body.classList.add('started');
      goFullscreen();
      connect();
      if (shown?.video) { shown.video.muted = !!shown.item.muted; shown.video.play().catch(() => {}); }
    });
  }
  document.addEventListener('dblclick', () => {
    if (document.fullscreenElement) document.exitFullscreen(); else goFullscreen();
  });

  // ---------- connection ----------
  let offlineTimer = null;
  const myPeer = 'disp-' + Math.random().toString(36).slice(2, 10);
  let es = null;
  // Reconnects by hand (not EventSource's own retry) so it always sends the latest screen id.
  function connect() {
    es?.close();
    es = new EventSource(previewMode ? '/events?role=preview'
      : `/events?role=display&peer=${myPeer}&sid=${encodeURIComponent(screenId)}&screen=${encodeURIComponent(screenName)}`);
    es.addEventListener('signal', (e) => onSignal(JSON.parse(e.data)));
    es.addEventListener('screen', (e) => {
      const s = JSON.parse(e.data);
      const renamed = s.name !== screenName || s.id !== screenId;
      screenId = s.id; screenName = s.name;
      sessionStorage.setItem('screenId', s.id); sessionStorage.setItem('screenName', s.name); localStorage.setItem('screenName', s.name);
      if (renamed || !connect.tagged) showTag();
      connect.tagged = true;
    });
    es.onmessage = (e) => {
      clearTimeout(offlineTimer); offlineEl.classList.remove('on');
      state = project(JSON.parse(e.data));
      clockOffset = state.serverTime - Date.now();
      apply();
    };
    es.onerror = () => {
      clearTimeout(offlineTimer);
      offlineTimer = setTimeout(() => offlineEl.classList.add('on'), 3000);
      es.close();
      setTimeout(connect, 2000);
    };
  }
  // The display's name in the corner for a few seconds, so it is clear which screen is which.
  function showTag() {
    const t = document.getElementById('screenTag');
    t.textContent = '🖥 ' + screenName; t.classList.add('on');
    clearTimeout(showTag.timer); showTag.timer = setTimeout(() => t.classList.remove('on'), 6000);
  }
  // Each screen has its own playback (or mirrors another); copy the one this display follows to the top level.
  function project(s) {
    const mine = s.screens?.find((x) => x.id === screenId) || s.screens?.[0];
    if (!mine) return s;
    const lead = (mine.link && s.screens.find((x) => x.id === mine.link)) || mine;
    return { ...s, current: lead.current, upNext: lead.upNext, queue: lead.queue, autoAdvance: lead.autoAdvance, blackout: lead.blackout };
  }
  if (kiosk) connect();

  // Drive files carry a content tag, so a replaced file is fetched again and an unchanged one is not
  const mediaUrl = (src) => '/media/' + encodeURIComponent(src) + (state?.mediaTags?.[src] ? '?v=' + state.mediaTags[src] : '');
  const itemById = (id) => state.playlist.find((i) => i.id === id);
  const transitionMs = () => Number(state?.settings?.transitionMs ?? 800);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function post(body) {
    return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  function sendEnded(entry) {
    if (previewMode || entry.ended) return;
    entry.ended = true;
    post({ type: 'ended', playId: entry.playId })
      .catch(() => { entry.ended = false; setTimeout(() => shown === entry && sendEnded(entry), 2000); });
  }

  // What this page should show: the current item, or (thumbnail of) the next one.
  function target() {
    if (previewMode === 'next') return state.upNext ? { id: state.upNext, playId: 'next:' + state.upNext } : null;
    return state.current;
  }

  // ---------- main reconcile ----------
  function apply() {
    const root = document.documentElement.style;
    root.setProperty('--t', transitionMs() + 'ms');
    root.setProperty('--fit', state.settings?.fit || 'contain');
    blackoutEl.classList.toggle('on', previewMode !== 'next' && !!state.blackout);
    if (previewMode !== 'next') renderTicker();
    updateOverlays();

    const cur = target();
    if (!cur || !itemById(cur.id)) { clearStage(); managePreload(); return; }

    if (!shown || shown.playId !== cur.playId) {
      if (pendingPlayId !== cur.playId) switchTo(cur);
    } else {
      shown.item = itemById(cur.id);
      refreshLayer(shown);
      if (shown.waiting && state.autoAdvance) sendEnded(shown);
    }
    managePreload();
  }

  function clearStage() {
    if (!shown) return;
    const old = shown; shown = null;
    old.layer.classList.remove('visible');
    clearTimeout(old.timer);
    setTimeout(() => dispose(old), transitionMs() + 100);
  }

  // ---------- building blocks ----------
  function makeVideo(src) {
    const v = document.createElement('video');
    v.dataset.src = src;
    v.preload = 'auto';
    v.muted = true;
    v.playsInline = true;
    v.src = mediaUrl(src);
    v.load();
    return v;
  }
  function takePreload(item) {
    const v = preloads.get(item.id);
    if (!v) return null;
    preloads.delete(item.id);
    if (v.dataset.src !== item.src || v.error) { release(v); return null; }
    return v;
  }
  function release(v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch {} }

  function waitReady(v) {
    return new Promise((resolve) => {
      if (v.readyState >= 3 || v.error) return resolve();
      const done = () => { clearTimeout(t); v.removeEventListener('canplay', done); v.removeEventListener('error', done); resolve(); };
      const t = setTimeout(done, 6000);
      v.addEventListener('canplay', done);
      v.addEventListener('error', done);
    });
  }

  function logo(cls) { const i = new Image(); i.src = '/logo.png'; i.className = cls; i.alt = ''; return i; }
  // The trailing "speed lines" from the logo.
  function speedLines(cls) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 160 100');
    svg.setAttribute('class', 'speed' + (cls ? ' ' + cls : ''));
    const rows = [
      [[50, 18], [80, 80]], [[0, 55], [65, 95]], [[30, 22], [62, 98]], [[10, 90], [110, 50]],
      [[45, 115]], [[20, 40], [70, 90]], [[40, 60], [110, 50]],
    ];
    rows.forEach((segs, i) => segs.forEach(([x, w]) => {
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', x); r.setAttribute('y', 2 + i * 14); r.setAttribute('width', w);
      r.setAttribute('height', 7); r.setAttribute('rx', 3.5);
      svg.appendChild(r);
    }));
    return svg;
  }
  // Shared header for leaderboard + schedule: title, chips, lines, logo
  function header() {
    const head = el('div', 'hd');
    const main = el('div', 'hd-main');
    main.append(el('div', 'hd-title'), el('div', 'hd-chips'));
    head.append(main, el('div', 'spacer'), speedLines(), logo('hd-logo'));
    return head;
  }
  function setHeader(layer, title, chips) {
    const t = layer.querySelector('.hd-title');
    if (t.textContent !== title) {
      t.textContent = title;
      // long titles: shrink the font until it fits next to the logo instead of cutting it with "…"
      const fit = () => {
        const hd = layer.querySelector('.hd');
        const logoW = hd.querySelector('.hd-logo')?.offsetWidth || 0;
        const avail = hd.clientWidth - logoW - innerWidth * 0.04;
        if (avail <= 0) return;
        t.style.fontSize = '';
        let px = parseFloat(getComputedStyle(t).fontSize);
        const min = innerHeight * 0.03;
        while (t.scrollWidth > avail && px > min) { px *= 0.93; t.style.fontSize = px + 'px'; }
      };
      requestAnimationFrame(fit);
      setTimeout(fit, 500); // again once the logo image has its size
    }
    const box = layer.querySelector('.hd-chips');
    box.replaceChildren(...chips.filter(Boolean).map(([cls, text]) => el('span', 'chip ' + cls, text)));
  }

  async function buildLayer(item) {
    const layer = el('div', 'layer layer-' + item.type);
    let video = null;
    if (item.type === 'video') {
      video = takePreload(item) || makeVideo(item.src);
      layer.appendChild(video);
      await waitReady(video);
    } else if (item.type === 'image') {
      const img = new Image();
      img.className = 'media';
      img.src = mediaUrl(item.src);
      try { await img.decode(); } catch {}
      layer.appendChild(img);
    } else if (item.type === 'text') {
      layer.append(logo('tx-logo'), speedLines('tx-lines'), el('div', 'tx-title', item.title || ''), el('div', 'tx-body', item.body || ''), el('div', 'tx-bar'));
    } else if (item.type === 'banner') {
      const img = logo('bn-logo');
      try { await img.decode(); } catch {}
      layer.append(img, el('div', 'bn-body', item.body || ''), el('div', 'tx-bar'));
    } else if (item.type === 'qr') {
      // title + link on the left, big QR code on the right
      const text = el('div', 'qr-text');
      text.append(logo('qr-logo'), el('div', 'qr-title', item.title || 'Сканирай'), el('div', 'qr-url'));
      const img = new Image(); img.className = 'qr-img'; img.alt = '';
      layer.append(text, img, el('div', 'tx-bar'));
      fillQr(layer, item);
      try { await img.decode(); } catch {}
    } else if (['leaderboard', 'schedule', 'plan', 'match', 'raffle', 'sponsors'].includes(item.type)) {
      const wrap = el('div', 'board');
      wrap.append(header(), el('div', 'board-body'));
      layer.appendChild(wrap);
    } else if (item.type === 'camera') {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.autoplay = true;
      const wait = el('div', 'cam-wait');
      wait.append(logo('cw-logo'), el('div', 'cw-text', 'Свързване с камерата…'));
      layer.append(v, wait);
      const cam = { video: v, wait, pc: null, sid: null, camId: null };
      v.addEventListener('playing', () => setCamWait(cam, null));
      const c = pickCamera(item);
      // thumbnails don't open their own video link (it would double the phone's upload)
      if (previewMode) setCamWait(cam, (item.camera || 'Камера') + ' — на живо');
      else if (c) { connectCamera(cam, c); await waitPlaying(v, 6000); }
      else setCamWait(cam, 'Камерата не е свързана');
      return { layer, video: null, cam };
    }
    return { layer, video };
  }

  // QR slide: item.title = heading, item.body = the link/text inside the code
  function fillQr(layer, item) {
    const link = (item.body || '').trim();
    layer.querySelector('.qr-title').textContent = item.title || 'Сканирай';
    layer.querySelector('.qr-url').textContent = link.replace(/^https?:\/\//, '').replace(/\/$/, '');
    const img = layer.querySelector('.qr-img');
    const src = link ? '/api/qr?text=' + encodeURIComponent(link) : '';
    if (img.dataset.src !== src) { img.dataset.src = src; if (src) img.src = src; else img.removeAttribute('src'); }
  }

  function dispose(entry) {
    clearTimeout(entry.timer);
    if (entry.video) release(entry.video);
    if (entry.cam) { closeCamera(entry.cam); entry.cam.video.srcObject = null; }
    entry.layer.remove();
  }

  // ---------- live camera (WebRTC, video goes straight from the phone) ----------
  // Phone and display must be on the same network (no TURN relay).
  const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  const camSessions = new Map(); // session id → { pc }
  const rid = () => Math.random().toString(36).slice(2, 10);
  const signal = (to, data) => fetch('/api/signal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, from: myPeer, data }),
  }).catch(() => {});

  // item.camera = camera name; empty = the first connected camera
  function pickCamera(item) {
    const cams = state.cameras || [];
    return item.camera ? cams.find((c) => c.name === item.camera) : cams[0];
  }
  function setCamWait(cam, text) {
    cam.wait.classList.toggle('hide', !text);
    if (text) cam.wait.querySelector('.cw-text').textContent = text;
  }
  function waitPlaying(v, ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); v.removeEventListener('playing', done); resolve(); };
      const t = setTimeout(done, ms);
      v.addEventListener('playing', done);
    });
  }
  function connectCamera(cam, target) {
    closeCamera(cam);
    const sid = rid();
    const pc = new RTCPeerConnection(ICE);
    Object.assign(cam, { pc, sid, camId: target.id, conn: target.conn });
    camSessions.set(sid, { pc });
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.onicecandidate = (e) => e.candidate && signal(target.id, { sid, type: 'candidate', candidate: e.candidate });
    pc.ontrack = (e) => {
      const s = e.streams[0] || new MediaStream([e.track]);
      if (cam.video.srcObject !== s) { cam.video.srcObject = s; cam.video.play().catch(() => {}); }
    };
    // Lost link (e.g. the phone changed network): give it a few seconds, then build a fresh one.
    const retry = () => {
      if (cam.pc !== pc) return;
      closeCamera(cam);
      // usually: phone and display are on different networks (no TURN relay)
      setCamWait(cam, 'Няма връзка с камерата — телефонът и този компютър трябва да са в една мрежа. Опитвам отново…');
      setTimeout(() => { if (shown?.cam === cam) refreshCamera(shown); }, 1500);
    };
    pc.onconnectionstatechange = () => {
      clearTimeout(cam.dropTimer);
      if (pc.connectionState === 'failed') retry();
      else if (pc.connectionState === 'disconnected') cam.dropTimer = setTimeout(retry, 5000);
    };
    pc.createOffer()
      .then((o) => pc.setLocalDescription(o))
      .then(() => signal(target.id, { sid, type: 'offer', sdp: pc.localDescription }));
  }
  function closeCamera(cam) {
    clearTimeout(cam.dropTimer);
    if (cam.pc) {
      signal(cam.camId, { sid: cam.sid, type: 'bye' });
      cam.pc.close();
      camSessions.delete(cam.sid);
    }
    Object.assign(cam, { pc: null, sid: null, camId: null, conn: null });
  }
  async function onSignal({ data }) {
    const s = data && camSessions.get(data.sid);
    if (!s) return;
    try {
      if (data.type === 'answer') await s.pc.setRemoteDescription(data.sdp);
      else if (data.type === 'candidate') await s.pc.addIceCandidate(data.candidate);
    } catch {}
  }
  // Keep the shown camera connected: follow the right phone, reconnect if it comes back.
  function refreshCamera(entry) {
    if (previewMode) return;
    const cam = entry.cam;
    cam.video.muted = !unlocked || entry.item.muted !== false;
    const want = pickCamera(entry.item);
    if (!want) {
      closeCamera(cam);
      setCamWait(cam, entry.item.camera ? `Камера „${entry.item.camera}“ не е свързана — чакам…` : 'Няма свързана камера — чакам…');
    } else if (want.id !== cam.camId || want.conn !== cam.conn || !cam.sid) {
      // different phone, the same phone reconnected, or no link yet
      setCamWait(cam, 'Свързване с камерата…');
      connectCamera(cam, want);
    }
  }

  async function switchTo(cur) {
    const item = itemById(cur.id);
    pendingPlayId = cur.playId;
    const built = await buildLayer(item);
    // Something newer was requested while we were loading → throw this one away.
    if (pendingPlayId !== cur.playId || target()?.playId !== cur.playId) { dispose(built); return; }
    pendingPlayId = null;

    const entry = { playId: cur.playId, item: itemById(cur.id) || item, layer: built.layer, video: built.video, cam: built.cam, timer: null, waiting: false, ended: false, page: 0 };
    stage.appendChild(entry.layer);
    renderBoard(entry, false);
    void entry.layer.offsetWidth; // commit opacity:0 before fading in
    entry.layer.classList.add('visible');

    const old = shown;
    shown = entry;
    startPlayback(entry);
    if (old) {
      clearTimeout(old.timer);
      fadeAudio(old.video);
      // Remove the old layer only once the new one is fully opaque (fallback timer just in case).
      let done = false;
      const finish = () => { if (done) return; done = true; dispose(old); };
      entry.layer.addEventListener('transitionend', (e) => { if (e.target === entry.layer) finish(); });
      setTimeout(finish, transitionMs() + 3000);
      if (transitionMs() === 0) finish();
    }
  }

  function startPlayback(entry) {
    const { item } = entry;
    const seconds = Math.max(1, Number(item.duration) || 10);
    if (entry.video) {
      const v = entry.video;
      v.loop = false;
      v.muted = !unlocked || !!item.muted;
      v.volume = 1;
      v.onended = () => onItemEnd(entry);
      v.onerror = () => setTimeout(() => shown === entry && sendEnded(entry), 1500);
      if (v.error) { setTimeout(() => shown === entry && sendEnded(entry), 1500); return; }
      const p = v.play();
      if (p) p.catch(() => { v.muted = true; v.play().catch(() => {}); });
      if (item.duration > 0) entry.timer = setTimeout(() => onItemEnd(entry), item.duration * 1000);
      if (previewMode === 'current' && state.current?.startedAt) {
        // thumbnail joins the video where the big screen is
        const at = (Date.now() + clockOffset - state.current.startedAt) / 1000;
        if (at > 0 && (!Number.isFinite(v.duration) || at < v.duration)) v.currentTime = at;
      } else if (previewMode === 'next') {
        v.pause(); v.currentTime = Math.min(1, v.duration || 1); // still frame
      }
      if (!previewMode && Number.isFinite(v.duration)) post({ type: 'videoMeta', playId: entry.playId, duration: v.duration }).catch(() => {});
    } else if (item.type === 'camera' || item.type === 'match' || item.type === 'raffle') {
      // Camera, live match and raffle stay on until "Next" unless a duration is set.
      if (item.type === 'camera') refreshCamera(entry);
      if (item.duration > 0) entry.timer = setTimeout(() => onItemEnd(entry), item.duration * 1000);
    } else if (item.type === 'leaderboard' && item.categoryId === 'all') {
      // "All categories": show each category for `duration` seconds, then end.
      const nextPage = () => {
        if (shown !== entry) return;
        const pages = boardCategories(entry).length;
        if (entry.page + 1 < pages) { entry.page++; flipPage(entry); entry.timer = setTimeout(nextPage, seconds * 1000); return; }
        if (!state.autoAdvance) {
          entry.waiting = true;
          if (pages > 1) { entry.page = 0; flipPage(entry); }
          entry.timer = setTimeout(nextPage, seconds * 1000);
          return;
        }
        sendEnded(entry);
      };
      entry.timer = setTimeout(nextPage, seconds * 1000);
    } else {
      entry.timer = setTimeout(() => onItemEnd(entry), seconds * 1000);
    }
  }

  function onItemEnd(entry) {
    if (shown !== entry) return;
    clearTimeout(entry.timer);
    if (!state.autoAdvance) {
      // Hold mode: keep showing (videos loop) until auto mode is turned back on or "Next" is pressed.
      entry.waiting = true;
      if (entry.video) { entry.video.currentTime = 0; entry.video.play().catch(() => {}); }
      return;
    }
    sendEnded(entry);
  }

  function fadeAudio(v) {
    if (!v || v.muted) return;
    const steps = 15, start = v.volume;
    let i = 0;
    const iv = setInterval(() => {
      i++;
      try { v.volume = Math.max(0, start * (1 - i / steps)); } catch {}
      if (i >= steps) clearInterval(iv);
    }, Math.max(10, transitionMs() / steps));
  }

  // Page change inside the "all categories" leaderboard: quick fade of the board only.
  function flipPage(entry) {
    const body = entry.layer.querySelector('.board');
    body.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 350, fill: 'forwards' }).onfinish = () => {
      renderBoard(entry, false);
      body.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 450, fill: 'forwards' });
    };
  }

  function refreshLayer(entry) {
    const { item, layer } = entry;
    if (item.type === 'text') {
      layer.querySelector('.tx-title').textContent = item.title || '';
      layer.querySelector('.tx-body').textContent = item.body || '';
    } else if (item.type === 'banner') {
      layer.querySelector('.bn-body').textContent = item.body || '';
    } else if (item.type === 'camera') {
      refreshCamera(entry);
    } else if (item.type === 'qr') {
      fillQr(layer, item);
    } else renderBoard(entry, true);
  }
  function renderBoard(entry, animate) {
    if (entry.item.type === 'leaderboard') renderLeaderboard(entry, animate);
    else if (entry.item.type === 'schedule') renderSchedule(entry);
    else if (entry.item.type === 'plan') renderPlan(entry);
    else if (entry.item.type === 'match') renderMatch(entry);
    else if (entry.item.type === 'raffle') renderRaffle(entry);
    else if (entry.item.type === 'sponsors') renderSponsors(entry);
  }

  function managePreload() {
    if (previewMode) return;
    const nextId = state.upNext;
    const item = nextId && itemById(nextId);
    const want = item && item.type === 'video' && item.src && (!shown || shown.item.id !== item.id) ? item : null;
    for (const [id, v] of preloads) {
      if (!want || id !== want.id || v.dataset.src !== want.src) { release(v); preloads.delete(id); }
    }
    if (want && !preloads.has(want.id)) preloads.set(want.id, makeVideo(want.src));
    if (item && item.type === 'image' && item.src) { const img = new Image(); img.src = mediaUrl(item.src); }
  }

  // Row sizing shared by boards: fixed number of slots so few rows don't become huge.
  function sizeRows(list, count, minSlots) {
    const wide = innerWidth / innerHeight > 2.5;
    const maxPerCol = wide ? 6 : 10;
    const cols = Math.max(1, Math.ceil(count / maxPerCol));
    const perCol = Math.max(wide ? Math.min(minSlots, 4) : minSlots, Math.ceil(count / cols));
    list.style.gridTemplateRows = `repeat(${perCol}, 1fr)`;
    list.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    const available = list.clientHeight || innerHeight * 0.7;
    list.style.setProperty('--row-h', `${available / perCol}px`);
  }

  // ---------- leaderboard ----------
  const fmtTime = (s) => {
    if (s == null) return '—';
    if (s < 60) return s.toFixed(2) + ' s';
    const m = Math.floor(s / 60);
    return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`;
  };
  const fmtScore = (cat, s) => (cat.mode === 'time' ? fmtTime(s) : String(s ?? 0));

  // Points: higher first. Time: fastest first, no result yet at the bottom without a rank.
  function sortedRows(cat) {
    const has = (r) => (cat.mode === 'time' ? r.score != null && r.score > 0 : true);
    const val = (r) => Number(r.score) || 0;
    const rows = [...cat.rows].sort((a, b) => {
      if (has(a) !== has(b)) return has(a) ? -1 : 1;
      const d = cat.mode === 'time' ? val(a) - val(b) : val(b) - val(a);
      return d || a.name.localeCompare(b.name, 'bg');
    });
    let rank = 0, prev = null;
    rows.forEach((r, i) => {
      if (!has(r)) { r.rank = null; return; }
      if (val(r) !== prev) { rank = i + 1; prev = val(r); }
      r.rank = rank;
    });
    return rows;
  }
  const hasResults = (cat) => cat.rows.some((r) => (cat.mode === 'time' ? r.score > 0 : r.score !== 0));

  // Which categories this leaderboard item shows (one, or all that have teams).
  function boardCategories(entry) {
    const cats = state.categories || [];
    if (entry.item.categoryId && entry.item.categoryId !== 'all') {
      const c = cats.find((x) => x.id === entry.item.categoryId);
      return c ? [c] : [];
    }
    const withRows = cats.filter((c) => c.rows.length);
    return withRows.length ? withRows : cats.slice(0, 1);
  }

  function renderLeaderboard(entry, animate) {
    const layer = entry.layer;
    const body = layer.querySelector('.board-body');
    const cats = boardCategories(entry);
    if (entry.page >= cats.length) entry.page = 0;
    const cat = cats[entry.page];
    if (!cat) { setHeader(layer, 'Класиране', []); body.replaceChildren(el('div', 'empty', 'Няма категории')); return; }

    setHeader(layer, cat.name, [
      cat.group && ['group', cat.group],
      ['mode', cat.mode === 'time' ? 'най-добро време' : 'точки'],
      ['live', 'НА ЖИВО'],
      cats.length > 1 && ['page', `${entry.page + 1} / ${cats.length}`],
    ]);

    let list = body.querySelector('.lb-list');
    if (!list || list.dataset.cat !== cat.id) {
      list = el('div', 'lb-list'); list.dataset.cat = cat.id;
      body.replaceChildren(list);
      animate = false;
    }
    let rows = sortedRows(cat);
    const limit = Number(entry.item.limit) || 0;
    if (limit > 0) rows = rows.slice(0, limit);
    sizeRows(list, rows.length, 6);
    const podium = hasResults(cat);

    // FLIP: remember old positions
    const before = new Map();
    for (const c of list.children) if (c.dataset.id) before.set(c.dataset.id, c.getBoundingClientRect());
    const existing = new Map([...list.children].filter((c) => c.dataset.id).map((c) => [c.dataset.id, c]));
    list.querySelector('.empty')?.remove();

    rows.forEach((r) => {
      let row = existing.get(r.id);
      if (!row) {
        row = el('div', 'lb-row');
        row.dataset.id = r.id;
        row.append(el('div', 'lb-rank'), el('div', 'lb-name'), el('div', 'lb-score'));
      }
      existing.delete(r.id);
      row.className = 'lb-row' + (podium && r.rank && r.rank <= 3 ? ' p' + r.rank : '') + (r.rank ? '' : ' nores');
      row.querySelector('.lb-rank').textContent = r.rank ?? '–';
      row.querySelector('.lb-name').textContent = r.name;
      const scoreEl = row.querySelector('.lb-score');
      const s = fmtScore(cat, r.score);
      if (scoreEl.textContent !== s) {
        const hadScore = scoreEl.textContent !== '';
        scoreEl.textContent = s;
        if (animate && hadScore) scoreEl.animate([{ transform: 'scale(1.4)' }, { transform: 'scale(1)' }], { duration: 700, easing: 'ease-out' });
      }
      list.appendChild(row); // moves into sorted order
    });
    existing.forEach((row) => row.remove());
    if (!rows.length) list.appendChild(el('div', 'empty', 'Все още няма участници'));

    if (!animate) return;
    for (const row of list.children) {
      const b = before.get(row.dataset.id);
      if (!b) { row.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500 }); continue; }
      const a = row.getBoundingClientRect();
      const dx = b.left - a.left, dy = b.top - a.top;
      if (dx || dy) row.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 900, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  }

  // ---------- schedule ----------
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  function pickDay(dayId) {
    const days = state.schedule || [];
    if (dayId && dayId !== 'auto') return days.find((d) => d.id === dayId) || days[0];
    return days.find((d) => d.date === todayStr()) || days[0];
  }
  // "09:00–10:00" → [540, 600] (minutes); missing end = next slot's start
  function parseRange(t) {
    const m = String(t).match(/(\d{1,2})[:.](\d{2})(?:\s*[-–—]\s*(\d{1,2})[:.](\d{2}))?/);
    if (!m) return null;
    return [m[1] * 60 + +m[2], m[3] != null ? m[3] * 60 + +m[4] : null];
  }
  const fmtDate = (iso) => { if (!iso) return ''; const [y, mo, d] = iso.split('-'); return `${d}.${mo}.${y}`; };

  function renderSchedule(entry) {
    const layer = entry.layer;
    const body = layer.querySelector('.board-body');
    const day = pickDay(entry.item.dayId);
    if (!day) { setHeader(layer, 'Програма', []); body.replaceChildren(el('div', 'empty', 'Няма въведена програма')); return; }
    const isToday = day.date === todayStr();
    setHeader(layer, 'Програма', [['group', day.title], day.date && ['mode', fmtDate(day.date)]]);

    const now = new Date(); const mins = now.getHours() * 60 + now.getMinutes();
    const list = el('div', 'sc-list');
    const ranges = day.items.map((s) => parseRange(s.time));
    day.items.forEach((s, i) => {
      const r = ranges[i];
      let status = '';
      if (isToday && r) {
        const end = r[1] ?? ranges[i + 1]?.[0] ?? r[0] + 60;
        status = mins >= end ? 'past' : mins >= r[0] ? 'now' : '';
      }
      const row = el('div', 'sc-row ' + status);
      row.append(el('div', 'sc-time', s.time), el('div', 'sc-text', s.text));
      if (status === 'now') row.append(el('div', 'sc-now', 'СЕГА'));
      list.appendChild(row);
    });
    if (!day.items.length) list.appendChild(el('div', 'empty', 'Няма въведена програма'));
    body.replaceChildren(list);
    sizeRows(list, day.items.length, 7);
  }
  // ---------- timetable of a category (who presents when) ----------
  // Timetable of a category → [{ row, name, from, to }] in minutes from midnight (null = no time yet).
  function planTimes(c) {
    const p = c?.plan; if (!p) return [];
    const toMin = (v) => { const [hh, mm] = v.split(':').map(Number); return hh * 60 + mm; };
    const manual = p.mode === 'manual';
    let t = toMin(p.start);
    return p.rows.map((row, i) => {
      const names = (row.teams || []).map((id) => c.rows.find((r) => r.teamId === id)?.name || '?');
      const duel = c.format === 'sumo' || c.format === 'football';
      const name = !row.teams ? row.name : !names.length ? '…' : duel ? names.concat(names.length < 2 ? '…' : []).join(' срещу ') : names.join(' · ');
      if (manual && !row.at) return { row, name, from: null, to: null }; // no time yet
      const from = manual ? toMin(row.at) : t;
      let to = from + (row.minutes || p.minutes);
      if (manual) { // a later start cuts the previous one short
        const next = p.rows.slice(i + 1).find((r) => r.at && r.at > row.at);
        if (next) to = Math.min(to, toMin(next.at));
      }
      t = to + p.gap;
      return { row, name, from, to };
    });
  }
  const slotText = (s) => (s.from == null ? '—' : `${hhmm(s.from)}–${hhmm(s.to)}`);
  const hhmm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  function renderPlan(entry) {
    const body = entry.layer.querySelector('.board-body');
    const c = (state.categories || []).find((x) => x.id === entry.item.categoryId);
    const slots = planTimes(c);
    const isToday = !!c?.plan?.date && c.plan.date === todayStr();
    const now = new Date(); const mins = now.getHours() * 60 + now.getMinutes();
    const cur = isToday ? slots.findIndex((s) => s.from != null && mins < s.to) : -1; // first one that isn't over
    const next = isToday ? slots.findIndex((s) => s.from > mins && s.row.teams) : -1;
    const status = (s) => (!isToday || s.from == null ? '' : mins >= s.to ? 'past' : mins >= s.from ? 'now' : '');
    // long lists: during the day start from the last finished one; what still doesn't fit goes on pages
    const size = innerWidth / innerHeight > 2.5 ? 12 : 10;
    let list = slots.map((s, i) => ({ ...s, i }));
    if (list.length > size && cur > 1) list = list.slice(cur - 1);
    const pages = Math.max(1, Math.ceil(list.length / size));
    entry.planAt ??= Date.now();
    const page = Math.floor((Date.now() - entry.planAt) / 8000) % pages;
    const sig = JSON.stringify([slots, slots.map(status), next, page, pages, c?.name, c?.group, c?.plan?.date, innerWidth, innerHeight]);
    if (entry.planSig === sig) return;
    entry.planSig = sig;
    setHeader(entry.layer, c ? c.name : 'График', [['group', 'График'], c?.group && ['mode', c.group], c?.plan?.date && ['mode', fmtDate(c.plan.date)], pages > 1 && ['mode', `${page + 1} / ${pages}`]]);
    if (!slots.length) { body.replaceChildren(el('div', 'empty', 'Графикът още не е готов')); return; }
    const box = el('div', 'sc-list');
    const part = list.slice(page * size, (page + 1) * size);
    for (const s of part) {
      const st = status(s);
      const row = el('div', `sc-row ${st}${s.row.teams ? '' : ' break'}`);
      row.append(el('div', 'sc-time', slotText(s)), el('div', 'sc-text', s.name));
      if (s.row.teams && s.row.name) row.querySelector('.sc-text').append(el('span', 'sc-group', s.row.name));
      if (st === 'now') row.append(el('div', 'sc-now', 'СЕГА'));
      else if (s.i === next) row.append(el('div', 'sc-now soon', 'СЛЕДВА'));
      box.appendChild(row);
    }
    body.replaceChildren(box);
    sizeRows(box, part.length, 7);
  }
  setInterval(() => { if (shown?.item.type === 'plan') renderPlan(shown); }, 1000);

  // keep the "СЕГА" marker current
  setInterval(() => { if (shown?.item.type === 'schedule') renderSchedule(shown); }, 30000);
  addEventListener('resize', () => { if (shown) renderBoard(shown, false); });

  // ---------- live match ("now on the ring") ----------
  const pad2 = (n) => String(n).padStart(2, '0');
  function matchElapsed() {
    const t = state.match?.timer;
    if (!t) return 0;
    return t.elapsed + (t.running ? Date.now() + clockOffset - t.startedAt : 0);
  }
  const matchCat = () => (state.categories || []).find((x) => x.id === state.match?.categoryId);
  const fmtSec = (ms) => (ms / 1000).toFixed(2).replace('.', ',') + ' s';
  const fmtPts = (n) => String(n).replace('.', ',');
  // countdown (duration > 0): m:ss, red in the last 10 s, "over" at 0.
  // Stopwatch (duration 0): m:ss.d; for timed categories turns red past the time limit (+ penalty seconds shown).
  function timerView() {
    const m = state.match, t = m?.timer || { duration: 0 };
    const e = Math.max(0, matchElapsed());
    if (!t.duration) {
      const lim = (matchCat()?.limit || 0) * 1000;
      const cls = m?.format === 'timed' && lim && e >= lim ? 'over' : m?.format === 'timed' && lim && e >= lim - 30000 ? 'warn' : t.running ? 'run' : '';
      return { text: `${Math.floor(e / 60000)}:${pad2(Math.floor(e / 1000) % 60)}.${Math.floor(e / 100) % 10}`, cls };
    }
    const left = Math.max(0, t.duration * 1000 - e);
    const s = Math.ceil(left / 1000);
    return { text: `${Math.floor(s / 60)}:${pad2(s % 60)}`, cls: left === 0 ? 'over' : left <= 10000 ? 'warn' : t.running ? 'run' : '' };
  }
  // sumo: robots start 5 s after the signal → "ТРЪГВАТ СЛЕД 3" during the first seconds of a round
  function hintText() {
    const m = state.match;
    if (m?.format === 'sumo' && m.timer.running) {
      const e = matchElapsed();
      if (e < 5000) return `Тръгват след ${Math.ceil((5000 - e) / 1000)}`;
    }
    if (m?.format === 'timed' && m.pen) return `+${m.pen} s наказание`;
    return '';
  }
  function matchCategory() {
    const c = matchCat();
    return c ? c.name + (c.group ? ` (${c.group})` : '') : '';
  }
  function matchChips(m) {
    const extra = {
      sumo: `Рунд ${m.round}`,
      timed: `Опит ${m.round} / 3`,
      football: { overtime: 'Продължение · златен гол', penalties: 'Дузпи' }[m.phase],
      rally: m.phase === 'replay' ? 'Преиграване 1:00' : '',
    }[m.format];
    return [m.stage && ['group', m.stage], extra && ['mode', extra], ['live', 'НА ЖИВО']];
  }

  // one screen per format (see FORMATS in server.js)
  function renderMatch(entry) {
    const m = state.match, layer = entry.layer;
    setHeader(layer, matchCategory() || 'Мач', matchChips(m));
    const body = layer.querySelector('.board-body');
    const fmt = m.format || 'sumo';
    const named = m.players.map((p, i) => ({ ...p, i })).filter((p) => fmt !== 'rally' || p.name.trim());
    const layout = fmt === 'sumo' || fmt === 'football' ? 'duel' : fmt === 'rally' ? 'rally' : 'solo';
    const key = layout + ':' + named.length;
    if (body.dataset.key !== key) {
      body.dataset.key = key;
      const wrap = el('div', 'mt-wrap ' + layout);
      const card = (cls) => { const d = el('div', 'mt-side ' + cls); d.append(el('div', 'mt-name'), el('div', 'mt-score'), el('div', 'mt-extra')); return d; };
      if (layout === 'duel') {
        const row = el('div', 'mt-row');
        row.append(card('p0'), el('div', 'mt-vs', 'VS'), card('p1'));
        wrap.append(row);
      } else if (layout === 'rally') {
        const grid = el('div', 'mt-grid n' + Math.max(1, named.length));
        named.forEach((p, k) => grid.append(card('p' + k)));
        if (!named.length) grid.append(el('div', 'empty', 'Въведи участниците'));
        wrap.append(grid);
      } else {
        wrap.append(el('div', 'mt-label'), el('div', 'mt-name solo-name'), el('div', 'mt-attempts'));
      }
      wrap.append(el('div', 'mt-hint js-hint'), el('div', 'mt-timer js-timer'));
      body.replaceChildren(wrap);
    }
    const wrap = body.firstChild;
    wrap.classList.toggle('no-score', !m.showScore);
    const bump = (elm, text) => {
      if (elm.textContent === text) return;
      const had = elm.textContent !== '';
      elm.textContent = text;
      if (had) elm.animate([{ transform: 'scale(1.35)' }, { transform: 'scale(1)' }], { duration: 600, easing: 'ease-out' });
    };

    if (layout === 'solo') {
      const p = m.players[0] || { name: '', attempts: [] };
      wrap.querySelector('.mt-label').textContent = fmt === 'jury' ? 'Презентира' : 'На старт';
      wrap.querySelector('.solo-name').textContent = p.name || '—';
      const box = wrap.querySelector('.mt-attempts');
      const done = (p.attempts || []).filter((x) => !x.dnf && x.ms != null).map((x) => x.ms);
      const best = done.length ? Math.min(...done) : null;
      box.replaceChildren(...(fmt === 'timed' ? (p.attempts || []).map((x, i) => {
        const c = el('div', 'mt-att' + (x.dnf ? ' dnf' : x.ms === best ? ' best' : ''));
        c.append(el('span', 'k', `Опит ${i + 1}`), el('span', 'v', x.dnf ? 'Не финишира' : fmtSec(x.ms) + (x.pen ? ` (+${x.pen})` : '')));
        return c;
      }) : []));
    } else {
      named.forEach((p, k) => {
        const d = wrap.querySelector('.mt-side.p' + k);
        if (!d) return;
        d.querySelector('.mt-name').textContent = (m.winner === p.i ? '🏆 ' : '') + (p.name || '—');
        bump(d.querySelector('.mt-score'), fmtPts(p.score));
        const extra = d.querySelector('.mt-extra');
        if (fmt === 'sumo') {
          // won rounds as dots ● ○ (2 needed)
          extra.replaceChildren(...[0, 1].map((n) => el('span', 'dot' + (p.score > n ? ' on' : ''))));
        } else if (fmt === 'football') {
          extra.replaceChildren(
            ...Array.from({ length: p.yellow || 0 }, () => el('span', 'card yellow')),
            ...Array.from({ length: p.red || 0 }, () => el('span', 'card red')));
        } else extra.replaceChildren();
        d.classList.toggle('win', m.winner === p.i);
        d.classList.toggle('lose', m.winner >= 0 && m.winner !== p.i);
      });
      // rally: highlight the leader while no winner is set
      if (fmt === 'rally' && m.winner < 0 && named.length > 1) {
        const top = Math.max(...named.map((p) => p.score));
        named.forEach((p, k) => wrap.querySelector('.mt-side.p' + k)?.classList.toggle('lead', top > 0 && p.score === top));
      }
    }
    updateLive();
  }
  // one-line summary for the caption over the camera
  function matchSummary(m) {
    const ps = m.players.filter((p) => p.name.trim());
    const w = (p) => (m.winner >= 0 && m.players[m.winner] === p ? '🏆 ' : '');
    if (m.format === 'sumo' || m.format === 'football') return null; // duel layout
    if (m.format === 'rally') return ps.map((p) => `${w(p)}${p.name} ${fmtPts(p.score)}`).join('   ·   ');
    const p = m.players[0];
    if (!p?.name) return '';
    return m.format === 'timed' ? `${p.name} · опит ${m.round}/3` : `Презентира: ${p.name}`;
  }

  // ---------- raffle (технологична томбола) ----------
  // The server picks the winner; here we only animate: names flicker, slow down and stop on it.
  const SPIN_MS = 7000;
  function raffleEntries(text) { // same rules as the server: lines / commas, "1-200" ranges
    const out = [];
    for (const part of String(text || '').split(/[\n,;]+/)) {
      const s = part.trim(); if (!s) continue;
      const m = s.match(/^(\d+)\s*[-–]\s*(\d+)$/);
      if (m && +m[2] >= +m[1] && +m[2] - +m[1] <= 5000) for (let n = +m[1]; n <= +m[2]; n++) out.push(String(n));
      else out.push(s);
    }
    return [...new Set(out)];
  }
  function renderRaffle(entry) {
    const R = state.raffle || { drawn: [] };
    const layer = entry.layer;
    setHeader(layer, R.title || 'Томбола', [['live', 'НА ЖИВО']]);
    const body = layer.querySelector('.board-body');
    if (!body.querySelector('.rf-wrap')) {
      const wrap = el('div', 'rf-wrap');
      const drum = el('div', 'rf-drum'); drum.append(el('div', 'rf-name'));
      wrap.append(el('div', 'rf-label'), drum, el('div', 'rf-prev'));
      body.replaceChildren(wrap);
    }
    const spin = R.spin;
    const spinning = spin && now() - spin.at < SPIN_MS;
    // previous winners (the one being drawn appears only after it stops)
    const prev = R.drawn.filter((d, i) => !(spinning && i === R.drawn.length - 1)).slice(-12).reverse();
    const box = layer.querySelector('.rf-prev');
    box.replaceChildren(...(prev.length ? [el('span', 'rf-prev-k', 'Изтеглени:'), ...prev.map((d) => el('span', 'rf-chip', d.name))] : []));
    if (!spin) {
      const n = raffleEntries(R.entries).length - R.drawn.length;
      layer.querySelector('.rf-label').textContent = n > 0 ? `${n} в играта` : 'Добави участници в управлението';
      layer.querySelector('.rf-name').textContent = '?';
      layer.querySelector('.rf-drum').className = 'rf-drum';
      entry.spinId = null;
      return;
    }
    if (entry.spinId === spin.id) return; // already animating / shown
    entry.spinId = spin.id;
    if (spinning && !previewMode) spinTo(entry, spin); else showRaffleWinner(entry, spin.winner, false);
  }
  function spinTo(entry, spin) {
    const pool = raffleEntries(state.raffle.entries).filter((x) => x !== spin.winner);
    const name = entry.layer.querySelector('.rf-name');
    const drum = entry.layer.querySelector('.rf-drum');
    entry.layer.querySelector('.rf-label').textContent = 'Теглим…';
    drum.className = 'rf-drum spinning';
    const tick = () => {
      if (shown !== entry || entry.spinId !== spin.id) return;
      const p = (now() - spin.at) / SPIN_MS;
      if (p >= 1 || !pool.length) return showRaffleWinner(entry, spin.winner, true);
      name.textContent = pool[Math.floor(Math.random() * pool.length)];
      setTimeout(tick, 45 + 420 * p * p * p); // fast at first, slowing down
    };
    tick();
  }
  function showRaffleWinner(entry, winner, celebrate) {
    entry.layer.querySelector('.rf-label').textContent = '🎉 Печеливш';
    entry.layer.querySelector('.rf-name').textContent = winner;
    entry.layer.querySelector('.rf-drum').className = 'rf-drum won';
    if (celebrate) { confetti(entry.layer); renderRaffle(entry); }
  }
  function confetti(layer) {
    const colors = ['#391c34', '#008662', '#ec011e', '#fbbf24', '#5b3955'];
    for (let i = 0; i < 120; i++) {
      const c = el('i', 'confetti');
      c.style.left = Math.random() * 100 + 'vw';
      c.style.background = colors[i % colors.length];
      c.style.animationDelay = Math.random() * 0.6 + 's';
      c.style.animationDuration = 2.4 + Math.random() * 1.6 + 's';
      c.style.transform = `rotate(${Math.random() * 360}deg)`;
      layer.appendChild(c);
      setTimeout(() => c.remove(), 5000);
    }
  }

  // ---------- sponsors ----------
  function renderSponsors(entry) {
    const S = state.sponsors || { files: [] };
    setHeader(entry.layer, S.title || 'Партньори', []);
    const body = entry.layer.querySelector('.board-body');
    const key = S.files.join('|');
    if (body.dataset.key === key) return;
    body.dataset.key = key;
    if (!S.files.length) { body.replaceChildren(el('div', 'empty', 'Маркирай логата със ★ в „Видеа и снимки“')); return; }
    const n = S.files.length;
    const grid = el('div', 'sp-grid');
    grid.style.gridTemplateColumns = `repeat(${n <= 3 ? n : n <= 8 ? 4 : 5}, 1fr)`;
    for (const f of S.files) {
      const cell = el('div', 'sp-cell');
      const img = new Image(); img.src = mediaUrl(f); img.alt = '';
      cell.appendChild(img);
      grid.appendChild(cell);
    }
    body.replaceChildren(grid);
  }

  // ---------- overlays: camera caption, announcement, countdown ----------
  const matchbar = document.getElementById('matchbar');
  const announceEl = document.getElementById('announce');
  const countdownEl = document.getElementById('countdown');
  const now = () => Date.now() + clockOffset;

  function updateOverlays() {
    const m = state.match;
    const tgt = target();
    const item = tgt && itemById(tgt.id);
    // TV-style caption over the live camera
    const showBar = previewMode !== 'next' && item?.type === 'camera' && m?.overlay && m.players?.some((p) => p.name.trim());
    matchbar.classList.toggle('on', !!showBar);
    document.body.classList.toggle('has-matchbar', !!showBar); // moves the countdown chip out of the caption's way
    if (showBar) {
      const summary = matchSummary(m);
      const solo = summary !== null;
      matchbar.classList.toggle('solo', solo);
      matchbar.querySelector('.mb-cat').textContent = [matchCategory(), m.stage].filter(Boolean).join(' · ') || 'НА ЖИВО';
      if (solo) {
        matchbar.querySelector('.mb-a').textContent = summary;
      } else {
        const [p0, p1] = m.players;
        matchbar.querySelector('.mb-a').textContent = (m.winner === 0 ? '🏆 ' : '') + (p0.name || '—');
        matchbar.querySelector('.mb-b').textContent = (m.winner === 1 ? '🏆 ' : '') + (p1.name || '—');
        matchbar.querySelector('.mb-score').textContent = m.showScore ? `${p0.score} : ${p1.score}` : 'vs';
      }
    }
    // announcement over everything
    const an = state.announce;
    const showAn = previewMode !== 'next' && !!an && (!an.until || an.until > now());
    if (showAn) announceEl.querySelector('.an-text').textContent = an.text;
    announceEl.classList.toggle('on', showAn);
    updateLive();
  }

  const fmtLeft = (ms) => {
    const s = Math.ceil(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return (h ? h + ':' + pad2(m) : String(m)) + ':' + pad2(s % 60);
  };
  // runs 10×/s: timers, countdown, expiring announcement
  function updateLive() {
    if (!state) return;
    const tv = timerView();
    for (const el of document.querySelectorAll('.js-timer')) {
      if (el.textContent !== tv.text) el.textContent = tv.text;
      if (el.dataset.state !== tv.cls) el.dataset.state = tv.cls;
    }
    if (state.match) {
      const hint = hintText();
      for (const el of document.querySelectorAll('.js-hint')) if (el.textContent !== hint) el.textContent = hint;
    }
    const cd = state.countdown;
    const left = cd ? cd.target - now() : 0;
    const showCd = previewMode !== 'next' && !!cd && left > -60000; // "СЕГА" stays for a minute
    countdownEl.classList.toggle('on', showCd);
    if (showCd) {
      const size = 'size-' + (cd.size || 'm');
      if (!countdownEl.classList.contains(size)) {
        countdownEl.classList.remove('size-s', 'size-m', 'size-l', 'size-full');
        countdownEl.classList.add(size);
      }
      countdownEl.querySelector('.cd-label').textContent = cd.label || 'Започва след';
      countdownEl.querySelector('.cd-time').textContent = left > 0 ? fmtLeft(left) : 'СЕГА';
      countdownEl.classList.toggle('soon', left <= 60000);
    }
    const an = state.announce;
    if (an?.until && an.until <= now() && announceEl.classList.contains('on')) announceEl.classList.remove('on');
  }
  setInterval(updateLive, 100);

  // ---------- ticker ----------
  // Content changes are applied only when the text has fully scrolled off screen,
  // so the ticker never visibly jumps.
  let tickerContent = null, tickerPending = null;
  function tickerText() {
    const t = state.ticker || {};
    const parts = [];
    if (t.text) parts.push(...t.text.split('\n').map((s) => s.trim()).filter(Boolean));
    if (t.withLeaderboard) {
      for (const cat of state.categories || []) {
        if (!hasResults(cat)) continue;
        const top = sortedRows(cat).filter((r) => r.rank).slice(0, 3);
        parts.push(`🏆 ${cat.name}${cat.group ? ' (' + cat.group + ')' : ''}:  ` + top.map((r) => `${r.rank}. ${r.name} — ${fmtScore(cat, r.score)}`).join('   ·   '));
      }
    }
    return parts.join('      ◆      ');
  }
  function setTicker(content) {
    tickerContent = content;
    tickerTrack.textContent = content;
    tickerTrack.style.animation = 'none';
    void tickerTrack.offsetWidth;
    const distance = innerWidth + tickerTrack.scrollWidth;
    const speed = Math.max(120, innerHeight * 0.22); // px per second
    tickerTrack.style.animation = `tick ${distance / speed}s linear infinite`;
  }
  function renderTicker() {
    const content = tickerText();
    const on = !!state.ticker?.enabled && content.length > 0;
    const wasOn = document.body.classList.contains('has-ticker');
    document.body.classList.toggle('has-ticker', on);
    if (!on) { tickerContent = null; tickerPending = null; return; }
    if (!wasOn || tickerContent === null) setTicker(content);
    else if (content !== tickerContent) tickerPending = content;
    if (shown && on !== wasOn) requestAnimationFrame(() => renderBoard(shown, false));
  }
  tickerTrack.addEventListener('animationiteration', () => {
    if (tickerPending !== null) { const c = tickerPending; tickerPending = null; setTicker(c); }
  });
})();
