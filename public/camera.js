// Phone camera page: captures the camera and streams it to every display that asks (WebRTC).
// The server only relays the connection messages; the video goes directly phone → display.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const TEST = params.has('test'); // ?test → generated picture instead of a real camera
  // Same id for this tab even after a network change or reload, so the server replaces the old entry.
  const peer = sessionStorage.getItem('camPeer') || 'cam-' + Math.random().toString(36).slice(2, 10);
  sessionStorage.setItem('camPeer', peer);
  // Phone and display must be on the same network (no TURN relay).
  const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  let pingTimer = null;

  let pin = localStorage.getItem('camPin') || ''; // camera PIN (only allows streaming)
  let stream = null, live = false, abort = null, wakeLock = null, state = null;
  const pcs = new Map(); // session id → RTCPeerConnection (one per display)

  $('name').value = localStorage.getItem('camName') || 'Камера 1';
  $('quality').value = localStorage.getItem('camQuality') || '720';

  fetch('/api/auth', { headers: { 'X-Pin': pin } }).then((r) => r.json()).then((a) => {
    if (a.cameraRequired && !a.cameraOk) { $('pinRow').hidden = false; }
  });

  // ---------- capture ----------
  function testStream() {
    const c = document.createElement('canvas'); c.width = 1280; c.height = 720;
    const ctx = c.getContext('2d'); const t0 = performance.now();
    // setInterval (not requestAnimationFrame) so frames keep coming even in a background tab
    setInterval(() => {
      const t = (performance.now() - t0) / 1000;
      ctx.fillStyle = '#008662'; ctx.fillRect(0, 0, 1280, 720);
      ctx.fillStyle = '#391c34'; ctx.beginPath(); ctx.arc(640 + Math.sin(t) * 400, 360, 120, 0, 7); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 72px sans-serif'; ctx.fillText('ТЕСТ КАМЕРА', 60, 110);
      ctx.font = '48px monospace'; ctx.fillText(new Date().toLocaleTimeString('bg'), 60, 660);
    }, 1000 / 30);
    return c.captureStream(30);
  }

  async function getStream(deviceId) {
    if (TEST) return testStream();
    const h = Number($('quality').value);
    return navigator.mediaDevices.getUserMedia({
      video: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }),
        width: { ideal: Math.round(h * 16 / 9) }, height: { ideal: h }, frameRate: { ideal: 30 },
      },
      audio: $('audio').checked ? { echoCancellation: true, noiseSuppression: true } : false,
    });
  }

  async function listDevices() {
    if (TEST || !navigator.mediaDevices?.enumerateDevices) return [];
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const sel = $('device'); const keep = sel.value;
    sel.replaceChildren(new Option('Задна камера', ''), ...cams.map((d, i) => new Option(d.label || `Камера ${i + 1}`, d.deviceId)));
    sel.value = keep;
    return cams;
  }
  listDevices();

  // ---------- server connection (Server-Sent Events read with fetch so the PIN can go in a header) ----------
  async function connect() {
    const name = $('name').value.trim() || 'Камера';
    abort = new AbortController();
    try {
      const res = await fetch(`/events?role=camera&peer=${peer}&name=${encodeURIComponent(name)}`, { headers: { 'X-Pin': pin }, signal: abort.signal });
      if (res.status === 401) { stopLive(); $('pinRow').hidden = false; $('err').textContent = 'Грешен или липсващ PIN.'; return; }
      setConn('● свързан', 'ok');
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          let event = 'message', data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (!data) continue;
          if (event === 'signal') onSignal(JSON.parse(data));
          else if (event === 'kicked') {
            stopLive();
            $('err').textContent = 'Камерата беше премахната от управлението.';
            return;
          } else { state = JSON.parse(data); updateOnAir(); }
        }
      }
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
    if (live) { setConn('няма връзка — опитвам отново…', ''); setTimeout(() => live && connect(), 2000); }
  }

  function signal(to, data) {
    return fetch('/api/signal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, from: peer, data }) }).catch(() => {});
  }

  async function onSignal({ from, data }) {
    if (!data || !stream) return;
    if (data.type === 'offer') {
      pcs.get(data.sid)?.close();
      const pc = new RTCPeerConnection(ICE);
      pcs.set(data.sid, pc);
      stream.getTracks().forEach((t) => pc.addTrack(t, stream));
      pc.onicecandidate = (e) => e.candidate && signal(from, { sid: data.sid, type: 'candidate', candidate: e.candidate });
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { pc.close(); pcs.delete(data.sid); }
        updateViewers();
      };
      await pc.setRemoteDescription(data.sdp);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      signal(from, { sid: data.sid, type: 'answer', sdp: pc.localDescription });
    } else if (data.type === 'candidate') {
      try { await pcs.get(data.sid)?.addIceCandidate(data.candidate); } catch {}
    } else if (data.type === 'bye') {
      pcs.get(data.sid)?.close(); pcs.delete(data.sid); updateViewers();
    }
  }

  // ---------- UI ----------
  function setConn(text, cls) { const c = $('conn'); c.textContent = text; c.className = 'pill ' + cls; }
  function updateViewers() {
    const n = [...pcs.values()].filter((pc) => pc.connectionState === 'connected').length;
    if (live) setConn(n ? `● излъчва към ${n} ${n === 1 ? 'дисплей' : 'дисплея'}` : '● свързан, чака дисплей', 'ok');
  }
  function updateOnAir() {
    if (!state) return;
    const name = $('name').value.trim() || 'Камера';
    const first = state.cameras?.[0];
    // on air if any screen (each has its own playback) shows this camera
    const mine = (state.screens || []).some((s) => {
      const cur = !s.link && s.current && state.playlist.find((i) => i.id === s.current.id);
      return cur?.type === 'camera' && (cur.camera ? cur.camera === name : first?.id === peer);
    });
    $('onair').hidden = !mine;
  }

  async function startLive() {
    $('err').textContent = '';
    if (!$('pinRow').hidden) { pin = $('pin').value.trim(); localStorage.setItem('camPin', pin); }
    localStorage.setItem('camName', $('name').value.trim());
    localStorage.setItem('camQuality', $('quality').value);
    if (!TEST && !window.isSecureContext) {
      $('err').textContent = 'Камерата работи само през https:// (или localhost). Отвори онлайн адреса.';
      return;
    }
    try {
      stream = await getStream($('device').value);
    } catch (e) {
      $('err').textContent = 'Няма достъп до камерата: ' + (e.message || e.name);
      return;
    }
    $('preview').srcObject = stream;
    listDevices();
    live = true;
    document.body.classList.add('live');
    $('setup').hidden = true;
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
    connect();
    // Heartbeat: tells the server we're alive; if it has forgotten us (network change), reconnect.
    clearInterval(pingTimer);
    pingTimer = setInterval(async () => {
      if (!live) return;
      const r = await fetch('/api/camera/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ peer, viewers: [...pcs.values()].filter((pc) => pc.connectionState === 'connected').length }) })
        .then((x) => x.json()).catch(() => null);
      if (r && !r.ok && live) reconnect();
    }, 5000);
  }
  function reconnect() {
    abort?.abort();
    setConn('свързване отново…', '');
    setTimeout(() => live && connect(), 300);
  }
  addEventListener('online', () => live && reconnect());

  function stopLive() {
    live = false;
    clearInterval(pingTimer);
    abort?.abort();
    pcs.forEach((pc) => pc.close()); pcs.clear();
    stream?.getTracks().forEach((t) => t.stop()); stream = null;
    $('preview').srcObject = null;
    wakeLock?.release().catch(() => {}); wakeLock = null;
    document.body.classList.remove('live');
    $('setup').hidden = false;
  }

  // Switch to the next camera (front/back) without dropping the connection.
  async function flip() {
    const cams = await listDevices();
    if (cams.length < 2) return;
    const curId = stream.getVideoTracks()[0]?.getSettings().deviceId;
    const next = cams[(cams.findIndex((c) => c.deviceId === curId) + 1) % cams.length];
    const fresh = await getStream(next.deviceId);
    const track = fresh.getVideoTracks()[0];
    for (const pc of pcs.values()) {
      const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
      await sender?.replaceTrack(track);
    }
    stream.getVideoTracks().forEach((t) => { t.stop(); stream.removeTrack(t); });
    stream.addTrack(track);
    $('preview').srcObject = stream;
    $('device').value = next.deviceId;
  }

  $('start').addEventListener('click', startLive);
  $('stop').addEventListener('click', () => confirm('Да спра ли излъчването?') && stopLive());
  $('flip').addEventListener('click', () => flip().catch((e) => alert(e.message)));
  document.addEventListener('visibilitychange', async () => {
    if (live && document.visibilityState === 'visible' && !wakeLock) { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {} }
  });
})();
