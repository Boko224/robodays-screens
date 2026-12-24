// Control panel: everything here sends small actions to the server, which pushes the new
// state to the display(s) and to every open control panel.
(() => {
  'use strict';
  let state = null, media = [], mediaVersion = -1, clockOffset = 0;
  let pin = localStorage.getItem('pin') || '';
  let selCat = sessionStorage.getItem('selCat') || '';
  let selDay = sessionStorage.getItem('selDay') || '';
  let selScreen = localStorage.getItem('selScreen') || ''; // which display (screen) the playback controls act on

  const TYPE_LABEL = { banner: 'банер', video: 'видео', image: 'снимка', text: 'текст', leaderboard: 'класиране', schedule: 'програма', camera: 'камера', match: 'мач', raffle: 'томбола', sponsors: 'спонсори', qr: 'QR код', plan: 'график' };
  const GROUPS = ['Младша група', 'Старша група'];

  // ---------- tiny DOM helper ----------
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k in el && typeof v !== 'string') el[k] = v;
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }
  function select(options, value, onchange) {
    const s = h('select', { onchange }, options.map(([v, l]) => h('option', { value: v }, l)));
    s.value = value;
    return s;
  }
  const $ = (s) => document.querySelector(s);
  const byId = (id) => state.playlist.find((i) => i.id === id);
  const catById = (id) => state.categories.find((c) => c.id === id);
  const dayById = (id) => state.schedule.find((d) => d.id === id);
  const catLabel = (c) => c.name + (c.group ? ` (${c.group})` : '');
  function label(it) {
    if (it.title) return it.title;
    if (it.type === 'leaderboard') return 'Класиране: ' + (it.categoryId === 'all' ? 'всички' : catById(it.categoryId)?.name || '?');
    if (it.type === 'plan') return 'График: ' + (catById(it.categoryId) ? catLabel(catById(it.categoryId)) : '?');
    if (it.type === 'schedule') return 'Програма: ' + (it.dayId === 'auto' ? 'днешният ден' : dayById(it.dayId)?.title || '?');
    return it.src || TYPE_LABEL[it.type];
  }
  const fmtTime = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : (b / 1e6).toFixed(1) + ' MB');

  // ---------- server calls ----------
  async function api(type, data = {}) {
    const r = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pin': pin },
      body: JSON.stringify({ type, screen: selScreen, ...data }),
    });
    if (r.status === 401) { askPin(); throw new Error('PIN'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { alert('Грешка: ' + (j.error || r.status)); throw new Error(j.error); }
    return j;
  }
  function askPin() {
    const p = prompt('Въведи PIN за управление:');
    if (p !== null) { pin = p; localStorage.setItem('pin', p); loadPins(); }
  }
  fetch('/api/auth', { headers: { 'X-Pin': pin } }).then((r) => r.json()).then((a) => { if (a.required && !a.ok) askPin(); loadPins(); });

  // PINs to hand out (judges, camera phones) — the server only gives them with the main PIN
  let pins = null;
  async function loadPins() {
    const r = await fetch('/api/pins', { headers: { 'X-Pin': pin } }).catch(() => null);
    pins = r && r.ok ? await r.json() : null;
    if (state) render();
  }
  function pinLine(label, value) {
    if (!pins) return h('div', { class: 'muted' }, `${label}: въведи главния PIN, за да се покаже`);
    if (!pins.protected) return h('div', { class: 'muted' }, `${label}: няма (сървърът е пуснат без PIN — всеки в мрежата има достъп)`);
    return h('div', { class: 'pin-line' }, `${label}: `, h('b', { class: 'pin' }, value),
      h('button', { class: 'sm', onclick: () => navigator.clipboard?.writeText(value).then(() => toastMsg('PIN-ът е копиран')) }, '📋'));
  }
  function linkLine(path) {
    const url = location.origin + path;
    return h('div', { class: 'pin-line' }, 'Линк: ', h('a', { class: 'link', href: path, target: '_blank' }, url),
      h('button', { class: 'sm', onclick: () => navigator.clipboard?.writeText(url).then(() => toastMsg('Линкът е копиран')) }, '📋'));
  }
  function toastMsg(text) {
    let t = document.getElementById('toast');
    if (!t) { t = h('div', { id: 'toast', class: 'toast' }); document.body.append(t); }
    t.textContent = text; t.classList.add('on');
    clearTimeout(toastMsg.timer); toastMsg.timer = setTimeout(() => t.classList.remove('on'), 1500);
  }

  async function loadMedia() {
    media = await fetch('/api/media').then((r) => r.json()).catch(() => []);
    renderMedia(); renderAddForm();
  }

  const es = new EventSource('/events');
  es.onmessage = (e) => {
    const first = !state;
    state = project(JSON.parse(e.data));
    clockOffset = state.serverTime - Date.now();
    if (state.mediaVersion !== mediaVersion) { mediaVersion = state.mediaVersion; loadMedia(); }
    else if (first) renderAddForm();
    render();
  };
  es.onerror = () => { const s = $('#status'); s.textContent = 'няма връзка със сървъра'; s.className = 'pill bad'; };

  // Each screen has its own playback (or mirrors another one). The panel shows the chosen screen's
  // playback at the top level (current / upNext / queue / auto / blackout) so the rest of the code stays the same.
  const screenById = (id) => state.screens.find((x) => x.id === id);
  const leadOf = (sc) => (sc.link && screenById(sc.link)) || sc;
  function project(st) {
    const sc = st.screens.find((x) => x.id === selScreen) || st.screens[0];
    selScreen = sc.id;
    const lead = (sc.link && st.screens.find((x) => x.id === sc.link)) || sc;
    return { ...st, current: lead.current, upNext: lead.upNext, queue: lead.queue, autoAdvance: lead.autoAdvance, blackout: lead.blackout };
  }
  function chooseScreen(id) {
    selScreen = id; localStorage.setItem('selScreen', id);
    state = project(state);
    render();
  }

  // Don't rebuild a section while someone is typing in it; rebuild when they leave the field.
  // ---------- cards: minimise button + layout ----------
  // Which cards are minimised is remembered on this device only.
  const mainEl = $('main');
  const cards = [...mainEl.children];
  let minimised = [];
  try { minimised = JSON.parse(localStorage.getItem('minCards')) || []; } catch {}
  // With 2–3 columns every card keeps its column and moves up under the one above it, so a minimised
  // card leaves no hole next to a tall one. (Rows are 4px high; a card spans as many as it needs.)
  function layoutCards() {
    mainEl.classList.remove('packed');
    cards.forEach((c) => { c.style.gridColumn = ''; c.style.gridRowEnd = ''; });
    const cols = getComputedStyle(mainEl).gridTemplateColumns.split(' ').length;
    if (cols < 2) return;
    const list = cards.map((el) => ({ el, cs: getComputedStyle(el) })).filter((x) => x.cs.display !== 'none')
      .map(({ el, cs }) => ({ el, order: +cs.order, wide: cs.gridColumnEnd === '-1' })).sort((a, b) => a.order - b.order);
    mainEl.classList.add('packed');
    let i = 0;
    for (const x of list) if (!x.wide) x.el.style.gridColumn = String((i++ % cols) + 1);
    for (const x of list) x.height = x.el.offsetHeight;
    for (const x of list) x.el.style.gridRowEnd = `span ${Math.ceil((x.height + 16) / 4)}`;
  }
  let layoutTimer = 0;
  const layoutSoon = () => { layoutTimer ||= requestAnimationFrame(() => { layoutTimer = 0; layoutCards(); }); };
  for (const card of cards) {
    const btn = h('button', { class: 'min-btn', type: 'button' });
    const show = () => {
      const min = minimised.includes(card.id);
      card.classList.toggle('min', min);
      btn.textContent = min ? '+' : '–';
      btn.title = min ? 'Отвори' : 'Минимизирай';
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-expanded', String(!min));
    };
    btn.addEventListener('click', () => {
      minimised = minimised.includes(card.id) ? minimised.filter((x) => x !== card.id) : [...minimised, card.id];
      try { localStorage.setItem('minCards', JSON.stringify(minimised)); } catch {}
      show();
      layoutCards();
    });
    show();
    card.prepend(btn);
  }
  const cardSizes = new ResizeObserver(layoutSoon);
  cards.forEach((c) => cardSizes.observe(c));
  addEventListener('resize', layoutSoon);

  function section(id, fn) {
    const root = document.getElementById(id);
    const a = document.activeElement;
    if (a && root.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'checkbox') return;
    fn(root);
  }
  document.addEventListener('focusout', () => setTimeout(() => state && render(), 0));
  // A dropdown is finished once a choice is made: let go of it so its card refreshes right away
  // (otherwise e.g. the live match kept the old teams until you clicked somewhere else).
  document.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT') e.target.blur(); });

  function render() {
    const s = $('#status');
    s.textContent = state.displays ? `✓ дисплей свързан${state.displays > 1 ? ` (${state.displays})` : ''}` : '⚠ няма отворен дисплей';
    s.className = 'pill ' + (state.displays ? 'ok' : 'bad');
    section('screens', renderScreens);
    section('now', renderNow);
    section('playlist', renderPlaylist);
    section('queue', renderQueue);
    section('cameras', renderCameras);
    section('judges', renderJudges);
    section('match', renderMatch);
    renderRequests();
    section('announce', renderAnnounce);
    section('countdown', renderCountdown);
    section('driveCtl', renderDrive);
    section('raffle', renderRaffle);
    section('categories', renderCategories);
    section('teams', renderTeams);
    section('plan', renderPlan);
    section('schedule', renderSchedule);
    section('ticker', renderTicker);
    section('settings', renderSettings);
    renderMedia();
  }

  // Play a board right now: reuse a playlist item for it, or create a hidden one (not in rotation).
  async function showNow(type, key, value, title) {
    let it = state.playlist.find((i) => i.type === type && i[key] === value);
    if (!it) {
      const { id } = await api('addItem', { item: { type, [key]: value, title, duration: 20, enabled: false } });
      return api('play', { id });
    }
    return api('play', { id: it.id });
  }

  // ---------- screens (named displays): pick one to control, or sync several ----------
  const dispCount = (n) => (n ? `● ${n} ${n === 1 ? 'дисплей' : 'дисплея'}` : 'няма отворен дисплей');
  function renderScreens(root) {
    const sel = screenById(selScreen), lead = leadOf(sel);
    const others = state.screens.filter((x) => x !== sel);
    const anyLinked = state.screens.some((x) => x.link);
    const chips = h('div', { class: 'scr-chips' }, state.screens.map((sc) => {
      const l = leadOf(sc);
      return h('button', { class: 'scr' + (sc === sel ? ' sel' : '') + (sc.displays ? ' live' : ''), onclick: () => chooseScreen(sc.id) },
        h('b', null, '🖥 ' + sc.name),
        h('small', null, dispCount(sc.displays)),
        l !== sc ? h('small', { class: 'scr-link' }, '🔗 = ' + l.name) : state.screens.some((x) => x.link === sc.id) ? h('small', { class: 'scr-link' }, '🔗 водещ') : '');
    }));
    const sync = sel.link
      ? h('div', { class: 'scr-sync' },
        h('span', { class: 'pill ok' }, `🔗 Показва същото като „${lead.name}“ — бутоните отдолу управляват и двата`),
        h('button', { class: 'sm', onclick: () => api('screenLink', { id: sel.id, to: null }) }, '✂ Раздели'))
      : others.length
        ? h('div', { class: 'scr-sync' },
          h('span', { class: 'muted' }, `Да показват същото като „${sel.name}“:`),
          others.map((o) => h('label', { class: 'chk' },
            h('input', { type: 'checkbox', checked: leadOf(o) === sel, onchange: (e) => api('screenLink', { id: o.id, to: e.target.checked ? sel.id : null }) }),
            ' ' + o.name)))
        : h('div', { class: 'muted' }, 'Отвори /display на друг компютър и му дай име — ще се появи тук и ще можеш да го управляваш отделно.');
    root.replaceChildren(
      chips,
      h('div', { class: 'scr-tools' },
        h('input', { value: sel.name, title: 'Име на екрана', onchange: (e) => api('screenRename', { id: sel.id, name: e.target.value }).catch(() => render()) }),
        sync),
      h('div', { class: 'btns' },
        others.length ? h('button', { onclick: () => api('screenSyncAll', { to: sel.id }) }, `🔗 Всички показват „${lead.name}“`) : '',
        anyLinked ? h('button', { onclick: () => api('screenUnsyncAll') }, '✂ Всички поотделно') : '',
        h('button', { onclick: async () => { const n = prompt('Име на новия екран:'); if (n?.trim()) chooseScreen((await api('screenAdd', { name: n.trim() })).id); } }, '➕ Нов екран'),
        others.length ? h('button', { class: 'danger', onclick: () => confirm(`Премахни екран „${sel.name}“? Отворените на него дисплеи минават към друг екран.`) && api('screenRemove', { id: sel.id }) }, '✕ Премахни екрана') : ''));
  }
  // small "which screen" selector on top of the playlist
  function screenPicker() {
    if (state.screens.length < 2) return '';
    return h('div', { class: 'inline scr-pick' }, h('span', { class: 'muted' }, 'Управляваш:'),
      select(state.screens.map((sc) => [sc.id, '🖥 ' + sc.name + (sc.link ? ` (= ${leadOf(sc).name})` : '')]), selScreen, (e) => chooseScreen(e.target.value)));
  }

  // ---------- now playing ----------
  // Live thumbnail: a silent, scaled-down copy of the display (doesn't count as a display, changes nothing).
  function thumb(which) {
    return h('div', { class: 'thumb', title: 'Преглед на дисплея' },
      h('iframe', { src: previewUrl(which), 'data-which': which, tabindex: '-1', loading: 'lazy', 'aria-hidden': 'true' }));
  }
  const previewUrl = (which) => `/display?preview=${which}&screen=${encodeURIComponent(selScreen)}`;
  function renderNow(root) {
    const cur = state.current && byId(state.current.id);
    const nxt = state.upNext && byId(state.upNext);
    // Built once so the thumbnails don't reload on every change; afterwards only texts/buttons update.
    if (!root.querySelector('.now-grid')) {
      root.replaceChildren(
        h('div', { class: 'now-grid' },
          h('div', { class: 'now-box live' },
            h('div', { class: 'now-info' },
              h('div', { class: 'label', id: 'curLabel' }, '● НА ЕКРАНА'),
              h('div', { class: 'big', id: 'curTitle' }),
              h('div', { class: 'muted', id: 'elapsed' }, ''),
              h('div', { class: 'bar' }, h('div', { id: 'progress' }))),
            thumb('current')),
          h('div', { class: 'now-box' },
            h('div', { class: 'now-info' },
              h('div', { class: 'label', id: 'nextLabel' }, 'СЛЕДВА'),
              h('div', { class: 'big', id: 'nextTitle' }),
              h('div', { class: 'muted', id: 'nextFrom' })),
            thumb('next'))),
        h('div', { class: 'btns', id: 'nowBtns' }));
    }
    // switched screen → point the thumbnails at it
    root.querySelectorAll('iframe[data-which]').forEach((f) => { const u = previewUrl(f.dataset.which); if (f.getAttribute('src') !== u) f.src = u; });
    const scName = state.screens.length > 1 ? ' — ' + screenById(selScreen).name.toUpperCase() : '';
    $('#curLabel').textContent = '● НА ЕКРАНА' + scName;
    $('#nextLabel').textContent = 'СЛЕДВА' + scName;
    $('#curTitle').textContent = cur ? label(cur) : '—';
    $('#nextTitle').textContent = nxt ? label(nxt) : '—';
    $('#nextFrom').textContent = state.queue.length ? 'от опашката' : 'от плейлиста';
    $('#nowBtns').replaceChildren(
        h('button', { class: 'primary', onclick: () => api('next') }, '⏭ Следващо сега'),
        h('button', { class: state.autoAdvance ? 'on' : 'warn', onclick: () => api('setAuto', { value: !state.autoAdvance }) },
          state.autoAdvance ? '▶ Автоматично: ВКЛ' : '⏸ Задържане: текущото се повтаря'),
        h('button', { class: 'danger' + (state.blackout ? ' on' : ''), onclick: () => api('blackout', { value: !state.blackout }) },
          state.blackout ? '⬛ Черен екран: ВКЛ — махни' : '⬛ Черен екран'),
        h('a', { class: 'btn', href: '/display', target: '_blank' }, '🖥 Отвори дисплея'),
        h('a', { class: 'btn', href: previewUrl('current'), onclick: (e) => { e.preventDefault(); window.open(previewUrl('current'), 'preview', 'width=960,height=540'); } }, '👁 Голям преглед'));
    tickProgress();
  }
  function tickProgress() {
    const el = $('#elapsed'), bar = $('#progress');
    if (!el || !state?.current) { if (el) el.textContent = ''; return; }
    const item = byId(state.current.id); if (!item) return;
    const elapsed = (Date.now() + clockOffset - state.current.startedAt) / 1000;
    let total = item.type === 'video' ? (item.duration > 0 ? item.duration : state.current.mediaDuration)
      : item.type === 'camera' ? item.duration : (item.duration || 10);
    if (item.type === 'leaderboard' && item.categoryId === 'all') total *= Math.max(1, state.categories.filter((c) => c.rows.length).length);
    if (total) {
      el.textContent = `${fmtTime(Math.min(elapsed, total))} / ${fmtTime(total)}` + (elapsed > total && !state.autoAdvance ? ' · задържано' : '');
      bar.style.width = Math.min(100, (elapsed / total) * 100) + '%';
    } else { el.textContent = fmtTime(elapsed); bar.style.width = '0'; }
  }
  setInterval(tickProgress, 1000);

  // ---------- playlist ----------
  const catOptions = () => [['all', 'Всички категории (една след друга)'], ...state.categories.map((c) => [c.id, catLabel(c)])];
  const planOptions = () => state.categories.map((c) => [c.id, catLabel(c)]);
  const dayOptions = () => [['auto', 'Днешният ден (по дата)'], ...state.schedule.map((d) => [d.id, d.title])];

  function renderPlaylist(root) {
    if (!state.playlist.length) { root.replaceChildren(screenPicker(), h('div', { class: 'empty' }, 'Плейлистът е празен. Добави елемент отдолу.')); return; }
    const upd = (it, patch) => api('updateItem', { id: it.id, patch });
    root.replaceChildren(screenPicker(), h('div', { class: 'list' }, state.playlist.map((it, i) => {
      const isCur = state.current?.id === it.id, isNext = state.upNext === it.id;
      let extra = null;
      if (it.type === 'text') extra = h('input', { class: 'grow', value: it.body || '', placeholder: 'текст', onchange: (e) => upd(it, { body: e.target.value }) });
      if (it.type === 'banner') extra = h('input', { class: 'grow', value: it.body || '', placeholder: 'надпис под логото', onchange: (e) => upd(it, { body: e.target.value }) });
      if (it.type === 'qr') extra = h('input', { class: 'grow', value: it.body || '', placeholder: 'линк в QR кода', onchange: (e) => upd(it, { body: e.target.value }) });
      if (it.type === 'leaderboard') extra = select(catOptions(), it.categoryId || 'all', (e) => upd(it, { categoryId: e.target.value }));
      if (it.type === 'plan') extra = select(planOptions(), it.categoryId || '', (e) => upd(it, { categoryId: e.target.value }));
      if (it.type === 'schedule') extra = select(dayOptions(), it.dayId || 'auto', (e) => upd(it, { dayId: e.target.value }));
      if (it.type === 'camera') extra = select(camOptions(it.camera || ''), it.camera || '', (e) => upd(it, { camera: e.target.value }));
      if (extra) extra.classList.add('pl-extra');
      // Row wraps: title + setting stay readable, the buttons drop to a second line when the column is narrow.
      return h('div', { class: 'row pl' + (isCur ? ' current' : '') + (isNext && !isCur ? ' next' : '') + (it.enabled ? '' : ' disabled') },
        h('input', { type: 'checkbox', checked: it.enabled, title: 'Включено в цикъла', onchange: (e) => upd(it, { enabled: e.target.checked }) }),
        h('span', { class: 'badge ' + it.type }, TYPE_LABEL[it.type]),
        h('div', { class: 'pl-title' },
          h('input', { class: 'title', value: it.title || '', placeholder: label(it), onchange: (e) => upd(it, { title: e.target.value }) }),
          (it.src || isCur || isNext) && h('div', { class: 'sub' }, isCur ? h('span', { class: 'tag' }, '● НА ЕКРАНА  ') : isNext ? h('span', { class: 'tag' }, 'СЛЕДВА  ') : '', it.src || '')),
        extra,
        h('div', { class: 'pl-actions' },
        h('input', {
          class: 'num', type: 'number', min: 0, value: it.duration || '',
          title: it.type === 'leaderboard' && it.categoryId === 'all' ? 'Секунди за всяка категория' : 'Секунди',
          placeholder: it.type === 'video' ? 'цяло' : 'сек', onchange: (e) => upd(it, { duration: e.target.value }),
        }),
        (it.type === 'video' || it.type === 'camera') && h('button', { class: 'icon sm', title: it.muted ? 'Без звук' : 'Със звук', onclick: () => upd(it, { muted: !it.muted }) }, it.muted ? '🔇' : '🔊'),
        h('button', { class: 'sm', title: 'Пусни веднага (плавно)', onclick: () => api('play', { id: it.id }) }, '▶ Сега'),
        h('button', { class: 'sm', title: 'Сложи като следващо', onclick: () => api('queueFirst', { id: it.id }) }, '⤴ Следващо'),
        h('button', { class: 'icon sm', disabled: i === 0, onclick: () => api('moveItem', { id: it.id, dir: -1 }) }, '↑'),
        h('button', { class: 'icon sm', disabled: i === state.playlist.length - 1, onclick: () => api('moveItem', { id: it.id, dir: 1 }) }, '↓'),
        h('button', { class: 'icon sm', title: 'Премахни', onclick: () => confirm(`Премахни „${label(it)}“ от плейлиста?`) && api('removeItem', { id: it.id }) }, '✕')));
    })));
  }

  function renderAddForm() {
    const root = $('#addForm');
    if (!state) return;
    const type = select(Object.entries(TYPE_LABEL), root.dataset.type || 'video');
    const src = h('select', {});
    const cat = select(catOptions(), 'all');
    const day = select(dayOptions(), 'auto');
    const camSel = select(camOptions(''), '');
    const title = h('input', { placeholder: 'по желание' });
    const body = h('textarea', { rows: 2, placeholder: 'Текст' });
    const duration = h('input', { type: 'number', min: 0, placeholder: 'секунди (видео: празно = цялото)' });
    const pair = (lbl, el) => [h('span', {}, lbl), el];
    const pairs = { src: pair('Файл', src), cat: pair('Категория', cat), day: pair('Ден', day), cam: pair('Камера', camSel), body: pair('Текст', body) };
    const fill = () => {
      root.dataset.type = type.value;
      const k = type.value;
      cat.replaceChildren(...(k === 'plan' ? planOptions() : catOptions()).map(([v, l]) => h('option', { value: v }, l)));
      const files = media.filter((m) => m.kind === k);
      src.replaceChildren(...(files.length ? files.map((m) => h('option', { value: m.name }, m.name)) : [h('option', { value: '' }, '— първо качи файл —')]));
      const show = { src: k === 'video' || k === 'image', cat: k === 'leaderboard' || k === 'plan', day: k === 'schedule', cam: k === 'camera', body: k === 'text' || k === 'banner' || k === 'qr' };
      duration.placeholder = k === 'camera' ? 'секунди (празно = до „Следващо“)' : 'секунди (видео: празно = цялото)';
      for (const [name, els] of Object.entries(pairs)) els.forEach((e) => { e.style.display = show[name] ? '' : 'none'; });
      body.placeholder = k === 'banner' ? 'Надпис под логото (по желание)' : k === 'qr' ? 'Линк, напр. https://robodays.roboclub.bg' : 'Текст под заглавието';
      title.placeholder = k === 'qr' ? 'напр. Сканирай за резултатите' : 'по желание';
    };
    type.addEventListener('change', fill);
    const add = h('button', {
      class: 'primary', onclick: async () => {
        const item = { type: type.value, title: title.value, body: body.value };
        if (duration.value !== '') item.duration = duration.value;
        if (item.type === 'video' || item.type === 'image') { if (!src.value) return alert('Първо качи файл.'); item.src = src.value; }
        if (item.type === 'leaderboard' || item.type === 'plan') item.categoryId = cat.value;
        if (item.type === 'schedule') item.dayId = day.value;
        if (item.type === 'camera') item.camera = camSel.value;
        await api('addItem', { item });
        title.value = ''; body.value = ''; duration.value = '';
      },
    }, 'Добави в плейлиста');
    root.replaceChildren(h('div', { class: 'form' },
      pair('Тип', type), pairs.src, pairs.cat, pairs.day, pairs.cam, pair('Заглавие', title), pairs.body, pair('Продължителност', duration),
      h('div', { class: 'full' }, add)));
    fill();
  }

  // ---------- live match (formats follow the RoboDays '27 regulations) ----------
  const FMT = {
    sumo: { label: 'Сумо — битка до 2 спечелени рунда, рунд 3:00', stages: ['Групова фаза', '1/8 финал', '1/4 финал', 'Полуфинал', 'Малък финал', 'Финал'], timers: [[180, '3:00']], unit: 'рунда' },
    football: { label: 'Футбол — голове, 3:00 игрово време (спирай при гол)', stages: ['Групова фаза', '1/8 финал', '1/4 финал', 'Полуфинал', 'Малък финал', 'Финал'], timers: [[180, '3:00'], [120, '2:00']], unit: 'гола' },
    timed: { label: 'На време — 3 опита, брои се най-доброто', stages: ['Квалификации', 'Финал'], timers: [[0, '⏱ Хронометър']] },
    rally: { label: 'Рали — до 4 робота, 3:00, точки за обиколки', stages: ['Рунд 1', 'Рунд 2', 'Рунд 3', 'Полуфинал', 'Финал'], timers: [[180, '3:00'], [60, '1:00']] },
    jury: { label: 'Жури — презентация на проекта', stages: ['Хардуерни проекти', 'Софтуерни проекти'], timers: [[0, '⏱ Хронометър'], [300, '5:00'], [600, '10:00']] },
  };
  const pad2 = (n) => String(n).padStart(2, '0');
  const pts = (n) => String(n).replace('.', ',');
  function timerText() {
    const t = state.match.timer;
    const e = Math.max(0, t.elapsed + (t.running ? Date.now() + clockOffset - t.startedAt : 0));
    if (!t.duration) {
      const lim = (state.categories.find((c) => c.id === state.match.categoryId)?.limit || 0) * 1000;
      const cls = state.match.format === 'timed' && lim && e >= lim ? 'over' : '';
      return { text: `${Math.floor(e / 60000)}:${pad2(Math.floor(e / 1000) % 60)}.${Math.floor(e / 100) % 10}`, cls };
    }
    const left = Math.max(0, t.duration * 1000 - e), s = Math.ceil(left / 1000);
    return { text: `${Math.floor(s / 60)}:${pad2(s % 60)}`, cls: left === 0 ? 'over' : left <= 10000 ? 'warn' : '' };
  }
  async function showMatchNow() {
    const it = state.playlist.find((i) => i.type === 'match');
    const id = it ? it.id : (await api('addItem', { item: { type: 'match', title: 'Мач на живо', enabled: false } })).id;
    api('play', { id });
  }
  function callToRing() {
    const m = state.match;
    const cat = state.categories.find((c) => c.id === m.categoryId);
    const who = m.players.map((p) => p.name.trim()).filter(Boolean);
    if (!who.length) return alert('Първо въведи участниците.');
    const head = [cat?.name, m.stage].filter(Boolean).join(' · ');
    const list = who.length > 1 ? who.slice(0, -1).join(', ') + ' и ' + who[who.length - 1] : who[0];
    const where = m.format === 'timed' || m.format === 'rally' ? 'на старта' : m.format === 'jury' ? 'при журито' : 'на ринга';
    api('announce', { text: (head ? head + '\n' : '') + list + ` — явете се ${where}!`, seconds: 30 });
  }
  async function recordResult() {
    const r = await api('matchRecord');
    alert('Записано в класирането: ' + r.note);
  }

  // ---------- teams registry ----------
  // dropdown of team names; keeps an off-list current value; "✎ Друг…" asks for a name
  function teamSelect(value, names, placeholder, onpick) {
    const opts = [['', `— ${placeholder} —`], ...names.map((n) => [n, n])];
    if (value && !names.includes(value)) opts.push([value, value + ' (не е в категорията)']);
    opts.push(['__other', '✎ Друг отбор…']);
    return select(opts, value || '', (e) => {
      let v = e.target.value;
      if (v === '__other') { v = prompt('Име на отбора:', ''); if (v == null) { e.target.value = value || ''; return; } }
      onpick(v.trim());
    });
  }
  const teamDraft = { name: '', note: '', mentor: '', members: '', cats: new Set(), q: '' };
  const openTeams = new Set(); // team cards the operator has expanded (kept across updates)
  const shortCat = (c) => c.name + (c.group ? ` (${c.group.replace(' група', '').slice(0, 1)})` : '');
  function renderTeams(root) {
    const teams = [...(state.teams || [])].sort((x, y) => x.name.localeCompare(y.name, 'bg'));
    const inCats = (t) => state.categories.filter((c) => c.rows.some((r) => r.teamId === t.id));
    const field = (key, ph, extra = {}) => {
      const el = h(extra.tag || 'input', { placeholder: ph, rows: extra.rows, class: extra.cls || '' });
      el.value = teamDraft[key];
      el.addEventListener('input', () => { teamDraft[key] = el.value; });
      return el;
    };
    const name = field('name', 'Име на отбора', { cls: 'grow' });
    const add = async () => {
      if (!teamDraft.name.trim()) return name.focus();
      await api('teamAdd', { name: teamDraft.name.trim(), note: teamDraft.note.trim(), mentor: teamDraft.mentor.trim(), members: teamDraft.members, categories: [...teamDraft.cats] });
      Object.assign(teamDraft, { name: '', note: '', mentor: '', members: '' }); teamDraft.cats.clear();
      toastMsg('Отборът е добавен'); render();
    };
    name.addEventListener('keydown', (e) => e.key === 'Enter' && add());
    const catChips = h('div', { class: 'chips' }, state.categories.map((c) => h('button', {
      class: 'tab' + (teamDraft.cats.has(c.id) ? ' active' : ''),
      onclick: (e) => { teamDraft.cats.has(c.id) ? teamDraft.cats.delete(c.id) : teamDraft.cats.add(c.id); e.target.classList.toggle('active'); },
    }, shortCat(c))));

    // one collapsed line per team; click to expand and edit
    const list = h('div', { class: 'list' });
    const teamCard = (t) => {
      const mine = new Set(inCats(t).map((c) => c.id));
      const upd = (patch) => api('teamUpdate', { id: t.id, ...patch });
      const members = h('textarea', { rows: 3, placeholder: 'Участници — по един на ред' });
      members.value = (t.members || []).join('\n');
      members.addEventListener('change', () => upd({ members: members.value }));
      const summary = h('summary', { class: 'team-sum' },
        h('span', { class: 'team-name' }, t.name),
        h('span', { class: 'team-cats' }, inCats(t).map((c) => c.name).join(' · ') || 'без категория'),
        h('span', { class: 'muted' }, [t.mentor && '👤 ' + t.mentor, (t.members || []).length && `👥 ${t.members.length}`].filter(Boolean).join('  ')));
      return h('details', { class: 'team-card', open: openTeams.has(t.id), ontoggle: (e) => { e.target.open ? openTeams.add(t.id) : openTeams.delete(t.id); } },
        summary,
        h('div', { class: 'team-body' },
          h('div', { class: 'form' },
            h('span', {}, 'Име'), h('input', { value: t.name, title: 'Преименувай (сменя се навсякъде)', onchange: (e) => upd({ name: e.target.value }) }),
            h('span', {}, 'Училище / град'), h('input', { value: t.note || '', onchange: (e) => upd({ note: e.target.value }) }),
            h('span', {}, 'Ментор'), h('input', { value: t.mentor || '', placeholder: 'Име на ментора', onchange: (e) => upd({ mentor: e.target.value }) }),
            h('span', {}, 'Участници'), members),
          h('div', { class: 'muted', style: 'margin:10px 0 6px' }, 'Категории:'),
          h('div', { class: 'chips' }, state.categories.map((c) => h('button', {
            class: 'tab sm' + (mine.has(c.id) ? ' active' : ''), title: mine.has(c.id) ? 'Махни от категорията' : 'Добави в категорията',
            onclick: () => {
              if (!mine.has(c.id)) return api('teamJoin', { teamId: t.id, catId: c.id });
              const r = c.rows.find((x) => x.teamId === t.id);
              const hasResult = r && (c.mode === 'time' ? r.score > 0 : Number(r.score) !== 0);
              if (!hasResult || confirm(`„${t.name}“ има резултат в ${c.name} (${r.score}). Да го махна от категорията?`)) api('teamLeave', { teamId: t.id, catId: c.id });
            },
          }, shortCat(c)))),
          h('div', { class: 'btns' },
            h('button', { class: 'sm', onclick: () => confirm(`Изтрий отбор „${t.name}“ от всички категории?`) && api('teamRemove', { id: t.id }) }, '🗑 Изтрий отбора'))));
    };
    const fill = () => {
      const q = teamDraft.q.trim().toLowerCase();
      const hay = (t) => [t.name, t.note, t.mentor, ...(t.members || [])].join(' ').toLowerCase();
      const shown = teams.filter((t) => !q || hay(t).includes(q));
      list.replaceChildren(...(shown.length ? shown.map(teamCard) : [h('div', { class: 'empty' }, teams.length ? 'Няма такъв отбор.' : 'Още няма отбори — добави първия горе.')]));
    };
    const search = h('input', { class: 'grow', placeholder: `🔍 Търси сред ${teams.length} отбора (име, ментор, участник)`, value: teamDraft.q });
    search.addEventListener('input', () => { teamDraft.q = search.value; fill(); });
    fill();
    root.replaceChildren(
      h('details', { class: 'access team-add', open: !teams.length || !!teamDraft.name },
        h('summary', {}, h('b', {}, '➕ Нов отбор')),
        h('div', { class: 'form', style: 'margin-top:8px' },
          h('span', {}, 'Име'), name,
          h('span', {}, 'Училище / град'), field('note', 'по желание'),
          h('span', {}, 'Ментор'), field('mentor', 'Име на ментора'),
          h('span', {}, 'Участници'), field('members', 'По един на ред', { tag: 'textarea', rows: 3 })),
        h('div', { class: 'muted', style: 'margin:8px 0 4px' }, 'Участва в:'),
        catChips,
        h('div', { style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: add }, '➕ Добави отбор'))),
      h('div', { class: 'inline' }, search),
      list);
  }

  // ---------- judges' match requests ----------
  let seenRequests = new Set();
  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; g.gain.value = 0.08; o.connect(g); g.connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + 0.18);
    } catch {}
  }
  function renderRequests() {
    const box = document.getElementById('c-requests');
    const pending = (state.matchRequests || []).filter((r) => r.status === 'pending');
    box.hidden = !pending.length;
    $('#reqCount').textContent = pending.length || ''; // also seen while the card is minimised
    if (pending.some((r) => !seenRequests.has(r.id))) beep(); // new request → short beep
    seenRequests = new Set(pending.map((r) => r.id));
    document.title = pending.length ? `(${pending.length}) 📨 Управление на екраните` : 'Управление на екраните';
    $('#requests').replaceChildren(h('div', { class: 'list' }, pending.map((r) => {
      const c = state.categories.find((x) => x.id === r.categoryId);
      return h('div', { class: 'row req' },
        h('span', { class: 'badge camera' }, '⚖️ ' + r.judge),
        h('div', { class: 'grow' },
          h('div', { class: 'name' }, [c?.name, r.stage].filter(Boolean).join(' · ')),
          h('div', { class: 'sub' }, r.names.filter(Boolean).join(' vs ') + ' · ' + new Date(r.at).toLocaleTimeString('bg', { hour: '2-digit', minute: '2-digit' }))),
        h('button', {
          class: 'primary', onclick: () => {
            if (state.matchControl && !confirm(`Съдия ${state.matchControl.judge} в момента води мач. Да го дам на ${r.judge}?`)) return;
            api('matchApprove', { id: r.id });
          },
        }, '✓ Одобри и пусни'),
        h('button', { onclick: () => api('matchReject', { id: r.id }) }, '✕ Откажи'));
    })));
  }

  function renderMatch(root) {
    const m = state.match;
    const fmt = FMT[m.format] ? m.format : 'sumo';
    const F = FMT[fmt];
    const cat = state.categories.find((c) => c.id === m.categoryId);
    const names = cat ? cat.rows.map((r) => r.name) : [];
    const set = (patch) => api('matchSet', { patch });
    // competitor = dropdown of this category's teams (+ "other…" for an unregistered name)
    const nameInput = (i, ph) => {
      const s = teamSelect(m.players[i]?.name || '', cat ? names : (state.teams || []).map((t) => t.name), ph, (v) => api('matchName', { i, name: v }));
      s.classList.add('grow');
      return s;
    };
    const winBtn = (i) => h('button', { class: 'sm' + (m.winner === i ? ' on' : ''), title: 'Отбележи победител', onclick: () => api('matchWinner', { i: m.winner === i ? -1 : i }) }, '🏆');
    const t = m.timer;

    // competitors, by format
    let players;
    if (fmt === 'sumo' || fmt === 'football') {
      const side = (i, ph) => {
        const p = m.players[i] || {};
        return h('div', { class: 'mt-side' + (m.winner === i ? ' win' : '') },
          nameInput(i, ph),
          h('div', { class: 'score' },
            h('button', { class: 'icon sm', onclick: () => api('matchScore', { i, delta: -1 }) }, '−'),
            h('b', {}, p.score ?? 0), h('span', { class: 'muted' }, F.unit),
            h('button', { class: 'icon sm', onclick: () => api('matchScore', { i, delta: 1 }) }, '+')),
          h('div', { class: 'inline', style: 'margin:0' },
            winBtn(i),
            fmt === 'football' && [
              h('button', { class: 'sm', title: 'Жълт картон (десен клик: махни)', onclick: () => api('matchCard', { i, color: 'yellow', delta: 1 }), oncontextmenu: (e) => { e.preventDefault(); api('matchCard', { i, color: 'yellow', delta: -1 }); } }, `🟨 ${p.yellow || 0}`),
              h('button', { class: 'sm', title: 'Червен картон (десен клик: махни)', onclick: () => api('matchCard', { i, color: 'red', delta: 1 }), oncontextmenu: (e) => { e.preventDefault(); api('matchCard', { i, color: 'red', delta: -1 }); } }, `🟥 ${p.red || 0}`),
            ]));
      };
      players = h('div', { class: 'mt-sides' }, side(0, 'Участник 1'), h('span', { class: 'vs' }, 'VS'), side(1, 'Участник 2'));
    } else if (fmt === 'rally') {
      players = h('div', { class: 'list', style: 'margin:6px 0 12px' }, m.players.map((p, i) => h('div', { class: 'row' + (m.winner === i ? ' current' : '') },
        h('span', { class: 'muted' }, i + 1 + '.'),
        nameInput(i, i ? `Робот ${i + 1} (по желание)` : 'Робот 1'),
        h('b', { class: 'rally-pts' }, pts(p.score)),
        h('button', { class: 'sm', title: 'Обиколка', onclick: () => api('matchScore', { i, delta: 1 }) }, '+1'),
        h('button', { class: 'sm', title: 'Стартова линия в обратна посока / намеса', onclick: () => api('matchScore', { i, delta: -1 }) }, '−1'),
        h('button', { class: 'sm', title: 'Съборено препятствие', onclick: () => api('matchScore', { i, delta: -0.5 }) }, '−0,5'),
        winBtn(i))));
    } else {
      const p = m.players[0] || { attempts: [] };
      players = h('div', { style: 'margin:6px 0 12px' },
        h('div', { class: 'inline' }, nameInput(0, fmt === 'jury' ? 'Проект / участник' : 'Робот на старт')),
        fmt === 'timed' ? h('div', { class: 'list' },
          (p.attempts || []).map((x, k) => h('div', { class: 'row' },
            h('span', { class: 'badge' }, `Опит ${k + 1}`),
            h('div', { class: 'grow' }, x.dnf ? 'Не финишира' : `${(x.ms / 1000).toFixed(2)} s` + (x.pen ? ` (вкл. +${x.pen} s)` : '')),
            h('button', { class: 'icon sm', onclick: () => api('attemptRemove', { index: k }) }, '✕'))),
          !(p.attempts || []).length ? h('div', { class: 'muted' }, 'Още няма опити.') : '') : '');
    }

    // format-specific round controls
    let roundRow = '';
    if (fmt === 'sumo') {
      roundRow = h('div', { class: 'inline' },
        h('b', {}, `Рунд ${m.round}`),
        h('button', { class: 'sm', onclick: () => api('matchRound', { delta: 1 }) }, '⏭ Следващ рунд (нов таймер 3:00)'),
        h('span', { class: 'muted' }, 'Роботите тръгват 5 сек след „Старт“ — на екрана се отброява.'));
    } else if (fmt === 'football') {
      roundRow = h('div', { class: 'inline' },
        select([['', 'Редовно време 3:00'], ['overtime', 'Продължение 2:00 — златен гол'], ['penalties', 'Дузпи']], m.phase, (e) => api('matchPhase', { phase: e.target.value })),
        h('span', { class: 'muted' }, 'При гол натисни ⏸ — времето е чисто игрово.'));
    } else if (fmt === 'rally') {
      roundRow = h('div', { class: 'inline' },
        h('button', { class: 'sm' + (m.phase === 'replay' ? ' on' : ''), onclick: () => api('matchPhase', { phase: m.phase === 'replay' ? '' : 'replay' }) }, m.phase === 'replay' ? 'Преиграване 1:00 ✓' : '↻ Преиграване 1:00 (при равенство)'));
    } else if (fmt === 'timed') {
      roundRow = h('div', { class: 'inline' },
        h('b', {}, `Опит ${m.round} / 3`),
        h('button', { class: 'sm primary', onclick: () => api('attemptFinish', { dnf: false }) }, '🏁 Финиш — запиши времето'),
        h('button', { class: 'sm', onclick: () => api('attemptFinish', { dnf: true }) }, '✕ Не финишира'),
        cat?.penalty ? h('button', { class: 'sm', onclick: () => api('attemptPenalty', { delta: 1 }) }, `+${cat.penalty} s намеса` + (m.pen ? ` (${m.pen})` : '')) : '',
        h('button', { class: 'sm', onclick: () => api('matchRound', { delta: 1 }) }, '⏭ Следващ опит'),
        cat?.limit ? h('span', { class: 'muted' }, `Лимит ${Math.round(cat.limit / 60)} мин`) : '');
    }

    const custom = h('input', { type: 'number', min: 0, class: 'num', placeholder: 'сек', title: 'Собствено време в секунди' });
    custom.addEventListener('change', () => custom.value !== '' && api('timerSet', { duration: custom.value }));

    root.replaceChildren(
      state.matchControl ? h('div', { class: 'row current', style: 'margin-bottom:10px' },
        h('span', { class: 'badge camera' }, '🎮 води'),
        h('div', { class: 'grow' }, `Съдия ⚖️ ${state.matchControl.judge} води мача от телефона си`),
        h('button', { class: 'sm', onclick: () => confirm('Да вземеш контрола обратно от съдията?') && api('matchRevoke') }, '↩ Вземи контрола')) : '',
      h('datalist', { id: 'mtNames' }, names.map((n) => h('option', { value: n }))),
      h('datalist', { id: 'mtStages' }, F.stages.map((r) => h('option', { value: r }))),
      h('div', { class: 'inline' },
        select([['', '— категория —'], ...state.categories.map((c) => [c.id, catLabel(c)])], m.categoryId, (e) => set({ categoryId: e.target.value })),
        h('input', { class: 'grow', value: m.stage, list: 'mtStages', placeholder: 'Етап (напр. Финал)', onchange: (e) => set({ stage: e.target.value }) })),
      h('div', { class: 'muted', style: 'margin:-4px 0 8px' }, '📘 ' + F.label),
      h('div', { class: 'chips' }, F.stages.map((r) => h('button', { class: 'tab' + (m.stage === r ? ' active' : ''), onclick: () => set({ stage: r }) }, r))),
      cat && !names.length ? h('div', { class: 'muted' }, 'В тази категория още няма участници — пиши имената ръчно или ги добави в „Класиране“.') : '',
      players,
      roundRow,
      h('div', { class: 'mt-timer-row', style: 'margin-top:10px' },
        h('span', { class: 'ctl-timer', id: 'ctlTimer' }, timerText().text),
        h('button', { class: t.running ? 'warn' : 'primary', onclick: () => api(t.running ? 'timerPause' : 'timerStart') }, t.running ? '⏸ Пауза' : '▶ Старт'),
        h('button', { onclick: () => api('timerReset') }, '↺ Нулирай'),
        F.timers.map(([d, l]) => h('button', { class: 'sm' + (t.duration === d ? ' on' : ''), onclick: () => api('timerSet', { duration: d }) }, l)),
        custom),
      h('div', { class: 'inline', style: 'margin-top:10px' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: m.showScore, onchange: (e) => set({ showScore: e.target.checked }) }), 'Покажи резултат'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: m.overlay, onchange: (e) => set({ overlay: e.target.checked }) }), 'Надпис върху камерата на живо')),
      h('div', { class: 'btns' },
        h('button', { class: 'primary', onclick: showMatchNow }, '▶ Покажи мача на екрана'),
        h('button', { onclick: callToRing }, '📣 Извикай ги'),
        cat && fmt !== 'jury' ? h('button', {
          title: { football: 'Групова фаза: победа +3, равенство +1', sumo: 'Победителят получава +1 победа', rally: 'Точките от рунда се добавят', timed: 'Най-доброто време се записва, ако е по-добро' }[fmt],
          onclick: recordResult,
        }, '📝 Запиши в класирането') : '',
        h('button', { onclick: () => api('matchNext') }, '⏭ Следващ мач (изчисти)')));
  }

  // ---------- raffle ----------
  // Same parsing as the server: one per line, commas, "1-200" ranges.
  function raffleCount(text) {
    const out = new Set();
    for (const part of String(text || '').split(/[\n,;]+/)) {
      const s = part.trim(); if (!s) continue;
      const m = s.match(/^(\d+)\s*[-–]\s*(\d+)$/);
      if (m && +m[2] >= +m[1] && +m[2] - +m[1] <= 5000) for (let n = +m[1]; n <= +m[2]; n++) out.add(String(n));
      else out.add(s);
    }
    return out.size;
  }
  async function showOnScreen(type, title) {
    const cur = state.current && byId(state.current.id);
    if (cur?.type === type) return;
    const it = state.playlist.find((i) => i.type === type);
    const id = it ? it.id : (await api('addItem', { item: { type, title, enabled: false } })).id;
    await api('play', { id });
  }
  function renderRaffle(root) {
    const R = state.raffle;
    const total = raffleCount(R.entries);
    const left = total - R.drawn.length;
    const entries = h('textarea', { rows: 4, placeholder: 'По един на ред (имена или номера).\nДиапазон: 1-200', onchange: (e) => api('raffleSet', { entries: e.target.value }) });
    entries.value = R.entries;
    root.replaceChildren(
      h('div', { class: 'inline' },
        h('input', { class: 'grow', value: R.title, placeholder: 'Заглавие', onchange: (e) => api('raffleSet', { title: e.target.value }) })),
      entries,
      h('div', { class: 'muted', style: 'margin:6px 0' }, `${total} участници · ${R.drawn.length} изтеглени · ${Math.max(0, left)} остават`),
      h('div', { class: 'btns' },
        h('button', { class: 'primary', disabled: left <= 0, onclick: async () => { await showOnScreen('raffle', 'Томбола'); await api('raffleDraw'); } }, '🎲 Тегли на екрана'),
        h('button', { onclick: () => showOnScreen('raffle', 'Томбола') }, '▶ Покажи томболата'),
        h('button', { class: 'sm', disabled: !R.drawn.length, onclick: () => confirm('Да върна последното теглене?') && api('raffleUndo') }, '↶ Върни последното'),
        h('button', { class: 'sm', disabled: !R.drawn.length, onclick: () => confirm('Да изчистя всички изтеглени?') && api('raffleReset') }, 'Нулирай')),
      R.drawn.length ? h('div', { class: 'drawn' }, [...R.drawn].reverse().map((d) => h('span', {}, d.name))) : '');
  }

  // ---------- announcement ----------
  let annDraft = '';
  let annSecs = sessionStorage.getItem('annSecs') || '30';
  function renderAnnounce(root) {
    const an = state.announce;
    const text = h('textarea', { rows: 2, placeholder: 'Напр. Отбор Iron Kids да се яви на ринг 2' });
    text.value = annDraft;
    text.addEventListener('input', () => { annDraft = text.value; });
    // preset durations + own number of seconds (any value; 0 = until removed)
    const PRESETS = [['3', '3 сек'], ['5', '5 сек'], ['10', '10 сек'], ['15', '15 сек'], ['30', '30 сек'], ['60', '1 мин'], ['120', '2 мин'], ['0', 'Докато не го махна']];
    const isPreset = PRESETS.some(([v]) => v === annSecs);
    const dur = select([...PRESETS, ['custom', 'Други секунди…']], isPreset ? annSecs : 'custom', (e) => {
      if (e.target.value !== 'custom') { annSecs = e.target.value; sessionStorage.setItem('annSecs', annSecs); }
      own.style.display = e.target.value === 'custom' ? '' : 'none';
    });
    const own = h('input', { type: 'number', min: 1, class: 'num', placeholder: 'сек', value: isPreset ? '' : annSecs, style: isPreset ? 'display:none' : '' });
    own.addEventListener('input', () => { if (own.value) { annSecs = own.value; sessionStorage.setItem('annSecs', annSecs); } });
    const seconds = () => Number(dur.value === 'custom' ? own.value || 10 : dur.value);
    const tpl = (s) => h('button', { class: 'tab', onclick: () => { annDraft = s; text.value = s; text.focus(); } }, s.replace(/…/g, '…'));
    root.replaceChildren(
      an ? h('div', { class: 'row current', style: 'margin-bottom:10px' },
        h('span', { class: 'badge camera' }, '● на екрана'),
        h('div', { class: 'grow' }, an.text),
        h('button', { class: 'sm', onclick: () => api('announceClear') }, '✕ Махни')) : '',
      text,
      h('div', { class: 'chips', style: 'margin:8px 0' },
        tpl('Отбор … да се яви на ринга'), tpl('Обедна почивка до …'), tpl('Техническият преглед започва'), tpl('Наградите започват след малко')),
      h('div', { class: 'inline' },
        dur, own,
        h('button', { class: 'primary', onclick: async () => { if (!text.value.trim()) return text.focus(); await api('announce', { text: text.value, seconds: seconds() }); } }, '📣 Покажи')));
  }

  // ---------- countdown ----------
  let cdDraft = '';
  let cdSize = sessionStorage.getItem('cdSize') || 'm';
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
  const atToday = (hhmm) => { const [hh, mm] = hhmm.split(':').map(Number); const d = new Date(); d.setHours(hh, mm, 0, 0); return d.getTime(); };
  function fromSchedule() {
    const day = state.schedule.find((d) => d.date === todayStr()) || state.schedule[0];
    const nowMs = Date.now();
    for (const s of day?.items || []) {
      const m = String(s.time).match(/(\d{1,2})[:.](\d{2})/);
      if (!m) continue;
      const target = atToday(`${m[1]}:${m[2]}`);
      if (target > nowMs) return { label: s.text, target };
    }
    return null;
  }
  function renderCountdown(root) {
    const cd = state.countdown;
    const label = h('input', { class: 'grow', placeholder: 'Какво започва (напр. Финалът)' });
    label.value = cdDraft;
    label.addEventListener('input', () => { cdDraft = label.value; });
    const time = h('input', { type: 'time', title: 'Точен час' });
    // size on screen; changing it also resizes a countdown that's already showing
    const size = select([['s', 'Малко (в ъгъла)'], ['m', 'Средно (в ъгъла)'], ['l', 'Голямо (в ъгъла)'], ['full', 'На цял екран']], cd?.size || cdSize, (e) => {
      cdSize = e.target.value; sessionStorage.setItem('cdSize', cdSize);
      if (state.countdown) api('countdownSize', { size: cdSize });
    });
    const go = (target) => api('countdownSet', { label: label.value.trim() || 'Започва след', target, size: size.value });
    const next = fromSchedule();
    root.replaceChildren(
      cd ? h('div', { class: 'row current', style: 'margin-bottom:10px' },
        h('span', { class: 'badge camera' }, '● на екрана'),
        h('div', { class: 'grow' }, cd.label, ' — ', h('b', { id: 'ctlCd' }, '')),
        h('button', { class: 'sm', onclick: () => api('countdownClear') }, '✕ Махни')) : '',
      h('div', { class: 'inline' }, label, size),
      h('div', { class: 'inline' },
        [5, 10, 15, 30].map((min) => h('button', { class: 'sm', onclick: () => go(Date.now() + clockOffset + min * 60000) }, `${min} мин`)),
        time,
        h('button', { class: 'sm', onclick: () => { if (!time.value) return time.focus(); go(atToday(time.value) + clockOffset); } }, 'до този час')),
      h('button', {
        class: 'sm', disabled: !next, title: next ? `${next.label}` : 'Няма следващ час в програмата за днес',
        onclick: () => next && api('countdownSet', { label: next.label, target: next.target + clockOffset, size: size.value }),
      }, next ? `🗓 От програмата: ${next.label.slice(0, 40)}` : '🗓 От програмата (няма следващо)'));
    tickLive();
  }
  // control-side live numbers (match timer, countdown)
  function tickLive() {
    if (!state) return;
    const el = $('#ctlTimer');
    if (el) { const tv = timerText(); el.textContent = tv.text; el.dataset.state = tv.cls; }
    const cdEl = $('#ctlCd');
    if (cdEl && state.countdown) {
      const left = state.countdown.target - (Date.now() + clockOffset), s = Math.max(0, Math.ceil(left / 1000));
      cdEl.textContent = left > 0 ? `${Math.floor(s / 3600) ? Math.floor(s / 3600) + ':' : ''}${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}` : 'СЕГА';
    }
  }
  setInterval(tickLive, 200);

  // ---------- live cameras ----------
  // Names of connected cameras, plus the current choice even if that phone is offline right now.
  function camOptions(current) {
    const names = [...new Set((state.cameras || []).map((c) => c.name))];
    if (current && !names.includes(current)) names.push(current);
    return [['', 'Първата свързана камера'], ...names.map((n) => [n, n + ((state.cameras || []).some((c) => c.name === n) ? '' : ' (изключена)')])];
  }
  async function cameraItem(name) {
    const it = state.playlist.find((i) => i.type === 'camera' && (i.camera || '') === name);
    if (it) return it.id;
    const { id } = await api('addItem', { item: { type: 'camera', camera: name, title: 'Камера: ' + (name || 'първата свързана'), enabled: false } });
    return id;
  }
  function renderCameras(root) {
    const url = location.origin + '/camera';
    const cams = state.cameras || [];
    root.replaceChildren(
      h('div', { class: 'access' },
        linkLine('/camera'),
        pinLine('PIN за камерите', pins?.cameraPin),
        location.protocol === 'https:' || location.hostname === 'localhost' ? '' : h('div', { class: 'muted' }, 'Камерата иска https:// — отвори онлайн адреса (' + url + ' няма да даде камера).')),
      cams.length
        ? h('div', { class: 'list' }, cams.map((c) => {
          const onAir = state.screens.some((sc) => {
            const cur = !sc.link && sc.current && byId(sc.current.id);
            return cur?.type === 'camera' && (cur.camera ? cur.camera === c.name : cams[0].id === c.id);
          });
          return h('div', { class: 'row' + (onAir ? ' current' : '') },
            h('span', { class: 'badge camera' }, onAir ? '● на екрана' : 'свързана'),
            // does the picture actually reach a display? (reported by the phone)
            onAir ? h('span', { class: c.viewers ? 'pill ok' : 'pill bad', title: 'Дисплеи, които реално получават картината' },
              c.viewers ? `✓ картина към ${c.viewers} дисплей` : '⚠ картината не стига до дисплея — различни мрежи?') : '',
            h('div', { class: 'grow' }, c.name),
            h('button', { class: 'primary sm', onclick: async () => api('play', { id: await cameraItem(c.name) }) }, '▶ Покажи сега'),
            h('button', { class: 'sm', onclick: async () => api('queueFirst', { id: await cameraItem(c.name) }) }, '⤴ Следващо'),
            h('button', {
              class: 'icon sm', title: 'Премахни камерата от списъка (телефонът спира да излъчва)',
              onclick: () => confirm(`Премахни камера „${c.name}“? Ако телефонът още излъчва, ще спре.`) && api('kickCamera', { id: c.id }),
            }, '✕'));
        }))
        : h('div', { class: 'empty' }, 'Няма свързани камери.'),
      h('div', { class: 'muted', style: 'margin-top:10px' }, 'Телефонът и компютърът с дисплея трябва да са на една и съща мрежа.'));
  }

  // ---------- judges ----------
  function renderJudges(root) {
    // latest results entered from /judge (each row remembers who changed it)
    const recent = state.categories.flatMap((c) => c.rows.filter((r) => r.by).map((r) => ({ c, r })))
      .sort((a, b) => b.r.by.at - a.r.by.at).slice(0, 6);
    const fmt = (c, r) => (c.mode === 'time' ? (r.score > 0 ? r.score.toFixed(2) + ' s' : '—') : String(r.score ?? 0).replace('.', ','));
    root.replaceChildren(
      h('div', { class: 'access' },
        linkLine('/judge'),
        pinLine('PIN за съдии', pins?.judgePin),
        h('div', { class: 'muted' }, 'Съдията води мач на живо, след като одобриш заявката му. Класирането се променя само от записан мач или изпратена оценка на жури; записките му остават на неговия телефон.')),
      h('h2', { class: 'mt' }, 'Последни резултати от съдии'),
      recent.length
        ? h('div', { class: 'list' }, recent.map(({ c, r }) => h('div', { class: 'row' },
          h('span', { class: 'badge' }, c.name.slice(0, 14)),
          h('div', { class: 'grow' }, h('div', {}, r.name), h('div', { class: 'sub' }, `⚖️ ${r.by.name} · ${new Date(r.by.at).toLocaleTimeString('bg', { hour: '2-digit', minute: '2-digit' })}`)),
          h('b', {}, fmt(c, r)))))
        : h('div', { class: 'empty' }, 'Още няма резултат от съдия.'));
  }

  // ---------- queue ----------
  function renderQueue(root) {
    if (!state.queue.length) { root.replaceChildren(h('div', { class: 'empty' }, 'Празна — след текущото продължава плейлистът. Използвай „⤴ Следващо“.')); return; }
    root.replaceChildren(
      h('div', { class: 'list' }, state.queue.map((id, i) => {
        const it = byId(id); if (!it) return null;
        return h('div', { class: 'row' + (i === 0 ? ' next' : '') },
          h('span', { class: 'muted' }, i + 1 + '.'),
          h('span', { class: 'badge ' + it.type }, TYPE_LABEL[it.type]),
          h('div', { class: 'grow' }, label(it)),
          h('button', { class: 'icon sm', onclick: () => api('unqueue', { index: i }) }, '✕'));
      })),
      h('div', { class: 'btns' }, h('button', { class: 'sm', onclick: () => api('clearQueue') }, 'Изчисти опашката')));
  }

  // ---------- categories ----------
  function ranks(c) {
    const has = (r) => (c.mode === 'time' ? r.score > 0 : true);
    const val = (r) => Number(r.score) || 0;
    const sorted = c.rows.filter(has).sort((a, b) => (c.mode === 'time' ? val(a) - val(b) : val(b) - val(a)));
    const m = new Map(); let rank = 0, prev = null;
    sorted.forEach((r, i) => { if (val(r) !== prev) { rank = i + 1; prev = val(r); } m.set(r.id, rank); });
    return m;
  }

  function renderCategories(root) {
    if (!catById(selCat)) selCat = state.categories[0]?.id || '';
    const c = catById(selCat);
    const tabs = h('div', { class: 'tabs' },
      state.categories.map((x) => h('button', {
        class: 'tab' + (x.id === selCat ? ' active' : ''),
        onclick: () => { selCat = x.id; sessionStorage.setItem('selCat', selCat); render(); },
      }, x.name, x.group && h('small', {}, ' ' + x.group.replace(' група', '')), h('span', { class: 'count' }, x.rows.length))),
      h('button', {
        class: 'tab add', onclick: async () => {
          const name = prompt('Име на новата категория:'); if (!name) return;
          const { id } = await api('catAdd', { name }); selCat = id; sessionStorage.setItem('selCat', id);
        },
      }, '➕ Категория'));
    if (!c) { root.replaceChildren(tabs, h('div', { class: 'empty' }, 'Няма категории.')); return; }

    const rk = ranks(c);
    const isTime = c.mode === 'time';
    // add a participant: pick a registered team not yet in this category, or type a new one
    const inCat = new Set(c.rows.map((r) => r.teamId).filter(Boolean));
    const free = (state.teams || []).filter((t) => !inCat.has(t.id)).sort((x, y) => x.name.localeCompare(y.name, 'bg'));
    const newName = h('input', { placeholder: 'Име на новия отбор', class: 'grow', style: free.length ? 'display:none' : '' });
    const pick = select([['', free.length ? `— избери отбор (${free.length}) —` : '— няма свободни отбори —'], ...free.map((t) => [t.id, t.name]), ['__new', '➕ Нов отбор…']],
      free.length ? '' : '__new', (e) => { newName.style.display = e.target.value === '__new' ? '' : 'none'; if (e.target.value === '__new') newName.focus(); });
    pick.classList.add('grow');
    const newScore = h('input', { type: 'number', class: 'num', step: isTime ? '0.01' : '1', placeholder: isTime ? 'сек' : 'точки' });
    const addRow = () => {
      const t = (state.teams || []).find((x) => x.id === pick.value);
      const n = pick.value === '__new' || !free.length ? newName.value.trim() : t?.name;
      if (!n) return (pick.value === '__new' ? newName : pick).focus();
      api('rowAdd', { catId: c.id, name: n, score: newScore.value });
      newName.value = ''; newScore.value = '';
    };
    newName.addEventListener('keydown', (e) => e.key === 'Enter' && addRow());
    newScore.addEventListener('keydown', (e) => e.key === 'Enter' && addRow());
    const groupList = h('datalist', { id: 'groups' }, GROUPS.map((g) => h('option', { value: g })));
    const otherGroup = GROUPS.find((g) => g !== c.group) || GROUPS[0];

    root.replaceChildren(tabs,
      h('div', { class: 'inline' },
        h('input', { class: 'grow', value: c.name, placeholder: 'Име', onchange: (e) => api('catUpdate', { id: c.id, name: e.target.value }) }),
        h('input', { value: c.group, placeholder: 'възрастова група', list: 'groups', style: 'width:150px', onchange: (e) => api('catUpdate', { id: c.id, group: e.target.value }) }),
        groupList,
        select([['points', 'Точки (повече = по-добре)'], ['time', 'Време (по-малко = по-добре)']], c.mode, (e) => api('catUpdate', { id: c.id, mode: e.target.value })),
        select([['sumo', 'Мач: сумо'], ['football', 'Мач: футбол'], ['timed', 'Мач: на време'], ['rally', 'Мач: рали'], ['jury', 'Мач: жури']], c.format || 'sumo',
          (e) => api('catUpdate', { id: c.id, format: e.target.value })),
        h('button', { class: 'primary', onclick: () => showNow('leaderboard', 'categoryId', c.id, 'Класиране: ' + catLabel(c)) }, '📊 Покажи сега')),
      h('div', { class: 'list' }, c.rows.length ? c.rows.map((r) => h('div', { class: 'row lb-row' },
        h('span', { class: 'rank' }, rk.get(r.id) ?? '–'),
        h('input', { class: 'grow', value: r.name, onchange: (e) => api('rowUpdate', { catId: c.id, id: r.id, name: e.target.value }) }),
        r.by && h('span', { class: 'muted', title: `Последна промяна: ${r.by.name}, ${new Date(r.by.at).toLocaleTimeString('bg')}` }, '⚖️ ' + r.by.name.split(' ')[0]),
        h('input', {
          class: 'num', type: 'number', step: isTime ? '0.01' : '1', value: r.score ?? '', placeholder: isTime ? 'сек' : '0',
          onchange: (e) => api('rowUpdate', { catId: c.id, id: r.id, score: e.target.value }),
        }),
        !isTime && [-1, 1, 3, 5].map((d) => h('button', { class: 'sm', onclick: () => api('rowDelta', { catId: c.id, id: r.id, delta: d }) }, (d > 0 ? '+' : '') + d)),
        h('button', { class: 'icon sm', onclick: () => confirm(`Изтрий „${r.name}“?`) && api('rowRemove', { catId: c.id, id: r.id }) }, '✕')))
        : h('div', { class: 'empty' }, 'Няма участници в тази категория.')),
      h('div', { class: 'row', style: 'margin-top:8px' }, pick, newName, newScore, h('button', { onclick: addRow }, '➕ Добави')),
      isTime ? h('div', { class: 'muted', style: 'margin-top:6px' }, 'Време в секунди, напр. 12.85. Празно = още няма опит.') : '',
      h('div', { class: 'btns' },
        h('button', { class: 'sm', onclick: () => api('catMove', { id: c.id, dir: -1 }) }, '← Премести'),
        h('button', { class: 'sm', onclick: () => api('catMove', { id: c.id, dir: 1 }) }, 'Премести →'),
        h('button', {
          class: 'sm', title: 'Нова категория със същото име за другата възрастова група',
          onclick: async () => { const { id } = await api('catAdd', { name: c.name, mode: c.mode, group: otherGroup }); if (!c.group) api('catUpdate', { id: c.id, group: GROUPS.find((g) => g !== otherGroup) }); selCat = id; },
        }, `⧉ Копие за „${otherGroup}“`),
        h('button', { class: 'sm', onclick: () => confirm(`Нулирай резултатите в „${catLabel(c)}“?`) && api('catReset', { id: c.id }) }, 'Нулирай'),
        h('button', { class: 'sm', onclick: () => confirm(`Изтрий цялата категория „${catLabel(c)}“ с всички участници?`) && api('catRemove', { id: c.id }) }, '🗑 Изтрий категорията')));
  }

  // ---------- timetable of a category (who presents when) ----------
  // date/time fields fire "change" on every digit: save once, when leaving the field (or Enter)
  const onLeave = (value, save) => ({
    onblur: (e) => { if (e.target.value !== value) save(e.target.value); },
    onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
  });
  // how many compete at once and how long it takes, from the RoboDays '27 regulations
  const PLAN_RULES = {
    sumo: [2, 'По регламент: 2 робота на ринга, до 3 рунда по 3 мин.'],
    football: [2, 'По регламент: 2 робота на терена, мач 3 мин чисто време.'],
    rally: [4, 'По регламент: до 4 робота на пистата, рунд 3 мин.'],
    timed: [1, (c) => `По регламент: 1 робот, 3 опита до ${Math.round((c.limit || 300) / 60)} мин.`],
    jury: [1, 'Проектите се представят един по един пред журито.'],
  };
  let planHow = 'all';
  let selPlan = sessionStorage.getItem('selPlan') || '';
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
  function renderPlan(root) {
    if (!catById(selPlan)) selPlan = (state.categories.find((c) => c.plan?.rows.length) || state.categories.find((c) => c.format === 'jury') || state.categories[0])?.id || '';
    const c = catById(selPlan);
    if (!c) { root.replaceChildren(h('div', { class: 'empty' }, 'Няма категории.')); return; }
    const p = c.plan;
    const [rulePer, rule] = PLAN_RULES[c.format] || PLAN_RULES.jury;
    const per = p.per || rulePer;
    const set = (patch) => api('planSet', { catId: c.id, ...patch });
    const slots = planTimes(c);
    const manual = p.mode === 'manual';
    const free = c.rows.filter((r) => r.teamId && !p.rows.some((x) => x.teams?.includes(r.teamId)));
    const teamCount = c.rows.filter((r) => r.teamId).length;
    const teamOpts = (own) => [['', '— отбор —'], ...c.rows.filter((r) => r.teamId && (r.teamId === own.id || !own.others.includes(r.teamId))).map((r) => [r.teamId, r.name])];
    const end = Math.max(-1, ...slots.map((s) => s.to ?? -1));
    const make = (how) => {
      if (how !== 'each' && slots.length && !confirm('Графикът ще се направи наново. Да продължа ли?')) return;
      api('planMake', { catId: c.id, how });
    };
    const isToday = p.date === todayStr();
    const d = new Date(), mins = d.getHours() * 60 + d.getMinutes();
    const title = 'График: ' + catLabel(c);
    const inList = state.playlist.some((i) => i.type === 'plan' && i.categoryId === c.id && i.enabled);
    const addSel = select([['', free.length ? `— отбор (${free.length}) —` : '— всички са в графика —'], ...free.map((r) => [r.teamId, r.name])], '',
      (e) => e.target.value && api('planAdd', { catId: c.id, teams: [e.target.value] }));
    addSel.classList.add('grow');
    root.replaceChildren(
      h('div', { class: 'inline' },
        select(planOptions(), c.id, (e) => { selPlan = e.target.value; sessionStorage.setItem('selPlan', selPlan); render(); }),
        h('button', { class: 'primary', disabled: !slots.length, onclick: () => showNow('plan', 'categoryId', c.id, title) }, '🕒 Покажи сега'),
        h('button', { disabled: !slots.length || inList, onclick: async () => {
          const it = state.playlist.find((i) => i.type === 'plan' && i.categoryId === c.id);
          if (it) await api('updateItem', { id: it.id, patch: { enabled: true } });
          else await api('addItem', { item: { type: 'plan', categoryId: c.id, title, duration: 20 } });
        } }, inList ? '✓ В плейлиста' : '➕ В плейлиста')),
      h('div', { class: 'inline plan-set' },
        h('label', {}, 'Дата', h('input', { type: 'date', value: p.date, ...onLeave(p.date, (date) => set({ date })) })),
        h('label', {}, 'Часове', select([['auto', 'автоматично'], ['manual', 'ръчно за всеки']], manual ? 'manual' : 'auto', (e) => set({ mode: e.target.value }))),
        !manual && h('label', {}, 'Начало', h('input', { type: 'time', value: p.start, ...onLeave(p.start, (start) => set({ start })) })),
        h('label', {}, 'Наведнъж', select([1, 2, 3, 4].map((n) => [String(n), n === rulePer ? `${n} (регламент)` : String(n)]), String(per), (e) => set({ per: +e.target.value === rulePer ? 0 : +e.target.value }))),
        h('label', {}, 'Минути', h('input', { type: 'number', class: 'num', min: 1, max: 240, value: p.minutes, title: per > 1 ? 'За всеки мач/рунд' : 'За всеки отбор', onchange: (e) => set({ minutes: e.target.value }) })),
        !manual && h('label', {}, 'Пауза', h('input', { type: 'number', class: 'num', min: 0, max: 60, value: p.gap, title: 'Минути между представянията', onchange: (e) => set({ gap: e.target.value }) }))),
      h('div', { class: 'muted', style: 'margin-bottom:8px' }, (typeof rule === 'function' ? rule(c) : rule) + (slots.length && end >= 0 ? ` · ${slots.filter((s) => s.row.teams).length} ${per > 1 ? 'срещи' : 'представяния'}, край в ${hhmm(end)}` : '')),
      p.date ? '' : h('div', { class: 'muted', style: 'margin-bottom:8px' }, 'Сложи дата, за да се отбелязва на екрана кой е „СЕГА“ и кой „СЛЕДВА“.'),
      !slots.length
        ? h('div', { class: 'empty' }, c.rows.length ? 'Графикът е празен — направи го с бутоните отдолу.' : 'В тази категория още няма отбори. Добави ги в „Отбори“.')
        : h('div', { class: 'list' }, slots.map((s, i) => h('div', { class: 'row plan-row' + (s.row.teams ? '' : ' break') + (!isToday || s.from == null ? '' : mins >= s.to ? ' past' : mins >= s.from ? ' now' : '') },
          manual
            ? h('input', { type: 'time', class: 'plan-at', value: s.row.at || '', title: 'Начален час на този ред', ...onLeave(s.row.at || '', (at) => api('planRow', { catId: c.id, id: s.row.id, at })) })
            : h('span', { class: 'plan-time' }, slotText(s)),
          s.row.teams && s.row.name && h('span', { class: 'badge' }, s.row.name),
          s.row.teams && per === 1 && s.row.teams.length === 1 ? h('div', { class: 'grow name' }, s.name)
          : s.row.teams ? h('div', { class: 'grow plan-teams' }, Array.from({ length: Math.max(per, s.row.teams.length) }, (_, k) =>
            select(teamOpts({ id: s.row.teams[k], others: s.row.teams }), s.row.teams[k] || '', (e) => {
              const teams = [...s.row.teams]; teams[k] = e.target.value;
              api('planRow', { catId: c.id, id: s.row.id, teams: teams.filter(Boolean) });
            }))) : h('input', { class: 'grow', value: s.name, onchange: (e) => api('planRow', { catId: c.id, id: s.row.id, name: e.target.value }) }),
          h('input', { type: 'number', class: 'num', min: 0, max: 240, value: s.row.minutes || '', placeholder: p.minutes, title: 'Минути само за този ред (празно = обичайните).' + (manual ? '' : ' Следващите се преместват сами.'), onchange: (e) => api('planRow', { catId: c.id, id: s.row.id, minutes: e.target.value }) }),
          !manual && h('button', { class: 'icon sm', disabled: i === 0, onclick: () => api('planMove', { catId: c.id, id: s.row.id, dir: -1 }) }, '↑'),
          !manual && h('button', { class: 'icon sm', disabled: i === slots.length - 1, onclick: () => api('planMove', { catId: c.id, id: s.row.id, dir: 1 }) }, '↓'),
          h('button', { class: 'icon sm', title: 'Махни от графика', onclick: () => api('planRemove', { catId: c.id, id: s.row.id }) }, '✕')))),
      per !== 2 ? '' : h('div', { class: 'row', style: 'margin-top:8px' },
        select([['all', `Всеки срещу всеки (${(teamCount * (teamCount - 1)) / 2} мача)`], ['groups', 'По групи от около 4 отбора'], ['each', 'Всеки по един мач (двойки)']], planHow, (e) => { planHow = e.target.value; render(); }),
        h('button', { class: 'primary', disabled: planHow === 'each' ? !free.length : teamCount < 2, onclick: () => make(planHow) }, '⚙ Направи графика')),
      h('div', { class: 'row', style: 'margin-top:8px' },
        per === 1 && addSel,
        per !== 2 && h('button', { class: free.length ? 'primary' : '', disabled: !free.length, onclick: () => make('each') }, per > 1 ? '⚙ Раздели отборите по рундове' : '➕ Всички отбори'),
        per > 1 && h('button', { disabled: !teamCount, onclick: () => api('planAdd', { catId: c.id, teams: [] }) }, per === 2 ? '➕ Мач' : '➕ Рунд'),
        h('button', { onclick: () => api('planAdd', { catId: c.id, name: 'Почивка', minutes: 15 }) }, '☕ Почивка')),
      slots.length ? h('div', { class: 'btns' },
        h('button', { class: 'sm', title: 'Жребий: отборите си разменят местата, часовете и почивките остават', onclick: () => confirm('Да разбъркам отборите?') && api('planShuffle', { catId: c.id }) }, '🎲 Разбъркай'),
        h('button', { class: 'sm', onclick: () => confirm(`Изчисти графика на „${catLabel(c)}“?`) && api('planClear', { catId: c.id }) }, '🗑 Изчисти')) : '');
  }
  setInterval(() => state && section('plan', renderPlan), 30000); // keep the "now" row current

  // ---------- schedule ----------
  function renderSchedule(root) {
    if (!dayById(selDay)) selDay = state.schedule[0]?.id || '';
    const d = dayById(selDay);
    const tabs = h('div', { class: 'tabs' },
      state.schedule.map((x) => h('button', {
        class: 'tab' + (x.id === selDay ? ' active' : ''),
        onclick: () => { selDay = x.id; sessionStorage.setItem('selDay', selDay); render(); },
      }, x.title, x.date && h('small', {}, ' ' + x.date.split('-').reverse().slice(0, 2).join('.')))),
      h('button', { class: 'tab add', onclick: async () => { const { id } = await api('dayAdd', {}); selDay = id; } }, '➕ Ден'));
    if (!d) { root.replaceChildren(tabs, h('div', { class: 'empty' }, 'Няма дни.')); return; }

    const newTime = h('input', { placeholder: '13:00–14:00', style: 'width:130px' });
    const newText = h('input', { class: 'grow', placeholder: 'Какво става' });
    const add = () => {
      if (!newTime.value.trim() && !newText.value.trim()) return newTime.focus();
      api('slotAdd', { dayId: d.id, time: newTime.value.trim(), text: newText.value.trim() });
      newTime.value = ''; newText.value = ''; newTime.focus();
    };
    newText.addEventListener('keydown', (e) => e.key === 'Enter' && add());

    root.replaceChildren(tabs,
      h('div', { class: 'inline' },
        h('input', { class: 'grow', value: d.title, placeholder: 'Ден 1', onchange: (e) => api('dayUpdate', { id: d.id, title: e.target.value }) }),
        h('input', { type: 'date', value: d.date, title: 'Дата — нужна за „днешният ден“ и маркера СЕГА', onchange: (e) => api('dayUpdate', { id: d.id, date: e.target.value }) }),
        h('button', { class: 'primary', onclick: () => showNow('schedule', 'dayId', d.id, 'Програма: ' + d.title) }, '🗓 Покажи сега')),
      d.date ? '' : h('div', { class: 'muted', style: 'margin-bottom:8px' }, 'Сложи дата, за да се отбелязва кое е „СЕГА“ и да се показва автоматично в правилния ден.'),
      h('div', { class: 'list' }, d.items.map((s) => h('div', { class: 'row' },
        h('input', { value: s.time, style: 'width:130px', onchange: (e) => api('slotUpdate', { dayId: d.id, id: s.id, time: e.target.value }) }),
        h('input', { class: 'grow', value: s.text, onchange: (e) => api('slotUpdate', { dayId: d.id, id: s.id, text: e.target.value }) }),
        h('button', { class: 'icon sm', onclick: () => api('slotRemove', { dayId: d.id, id: s.id }) }, '✕')))),
      h('div', { class: 'row', style: 'margin-top:8px' }, newTime, newText, h('button', { onclick: add }, '➕ Добави')),
      h('div', { class: 'btns' },
        h('button', { class: 'sm', onclick: () => confirm(`Изтрий „${d.title}“ с цялата му програма?`) && api('dayRemove', { id: d.id }) }, '🗑 Изтрий деня')));
  }

  // ---------- media ----------
  // ---------- Google Drive folder ----------
  function renderDrive(root) {
    const D = state.driveStatus || {};
    // Files go into the Drive folder; uploading to the server itself is only for running without Drive.
    $('#drop').style.display = D.enabled ? 'none' : '';
    if (!D.enabled) { root.replaceChildren(h('div', { class: 'muted' }, '☁ Папката в Google Drive работи само на онлайн сайта.')); return; }
    const email = pins?.driveEmail;
    root.replaceChildren(h('div', { class: 'access' },
      D.folder
        ? h('div', { class: 'pill ' + (D.error ? 'bad' : 'ok'), style: 'border-radius:10px;padding:8px 12px' },
          D.error ? '⚠ ' + D.error : D.folderName ? `☁ Drive: „${D.folderName}“ — ${D.count} ${D.count === 1 ? 'файл' : 'файла'}` + (D.folders?.length ? `, ${D.folders.length} ${D.folders.length === 1 ? 'подпапка' : 'подпапки'}` : '') : '☁ Свързване с Drive…')
        : h('div', { class: 'muted' }, 'Свържи папка в Google Drive — файловете в нея се появяват тук и не се губят.'),
      h('div', { class: 'inline', style: 'margin:0' },
        h('input', { class: 'grow', value: D.folder ? 'https://drive.google.com/drive/folders/' + D.folder : '', placeholder: 'Линк към папката в Drive', onchange: (e) => api('driveSet', { folder: e.target.value }).catch(() => {}) }),
        D.folder ? h('a', { class: 'btn', href: 'https://drive.google.com/drive/folders/' + D.folder, target: '_blank' }, '📂 Качи файлове в Drive') : '',
        D.folder ? h('button', { title: 'Провери за нови файлове (иначе — всяка минута)', onclick: () => api('driveSync') }, '↻ Обнови') : ''),
      email && (D.error || !D.folder) ? h('div', { class: 'pin-line' }, 'Сподели папката (Viewer) с: ', h('b', {}, email),
        h('button', { class: 'sm', onclick: () => navigator.clipboard?.writeText(email).then(() => toastMsg('Адресът е копиран')) }, '📋')) : ''));
  }

  let selFolder = null; // Drive subfolder shown in the list; null = everything
  function renderMedia() {
    const root = $('#media');
    if (!state) return;
    if (!media.length && !state.driveStatus?.folders?.length) { root.replaceChildren(h('div', { class: 'empty' }, 'Няма качени файлове.')); return; }
    const titleOf = (m) => m.name.replace(/\.[^.]+$/, '');
    // one button per Drive subfolder (a folder also shows what is in the folders inside it)
    const folders = state.driveStatus?.folders || [];
    if (selFolder !== null && !folders.includes(selFolder)) selFolder = null;
    const inFolder = (f) => media.filter((m) => m.folder === f || m.folder?.startsWith(f + ' / '));
    const tab = (f, text, n) => h('button', { class: 'tab' + (selFolder === f ? ' active' : ''), onclick: () => { selFolder = f; renderMedia(); } }, text + ' ', h('span', { class: 'count' }, n));
    const shown = selFolder === null ? media : inFolder(selFolder);
    root.replaceChildren(
      folders.length ? h('div', { class: 'chips' }, tab(null, 'Всички', media.length), folders.map((f) => tab(f, '📁 ' + f, inFolder(f).length))) : '',
      !shown.length ? h('div', { class: 'empty' }, 'Папката е празна.') : h('div', { class: 'list' }, shown.map((m) => {
      const inPlaylist = state.playlist.some((i) => i.src === m.name);
      return h('div', { class: 'row' },
        h('span', { class: 'badge ' + m.kind }, TYPE_LABEL[m.kind]),
        h('div', { class: 'grow' }, h('div', { class: 'name' }, m.name), h('div', { class: 'sub' }, fmtSize(m.size) + (m.drive ? ' · ☁ Drive' + (m.folder ? ' / ' + m.folder : '') : ' · временно на сървъра') + (inPlaylist ? ' · в плейлиста' : ''))),
        h('button', { class: 'sm', onclick: () => api('addItem', { item: { type: m.kind, src: m.name, title: titleOf(m) } }) }, '➕ В плейлиста'),
        h('button', {
          class: 'sm', title: 'Пусни като следващо (без да влиза в цикъла)', onclick: async () => {
            const { id } = await api('addItem', { item: { type: m.kind, src: m.name, title: titleOf(m), enabled: false } });
            api('queueFirst', { id });
          },
        }, '⤴ Следващо'),
        !m.drive && h('button', { class: 'icon sm', title: 'Изтрий файла', onclick: () => confirm(`Изтрий файла „${m.name}“ от диска?`) && api('deleteMedia', { name: m.name }) }, '🗑'));
    })));
  }

  // upload
  const drop = $('#drop'), fileInput = $('#file'), upStatus = $('#uploadStatus');
  fileInput.addEventListener('change', () => { upload([...fileInput.files]); fileInput.value = ''; });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); upload([...e.dataTransfer.files]); });
  async function upload(files) {
    for (const [i, f] of files.entries()) {
      await new Promise((resolve) => {
        const x = new XMLHttpRequest();
        x.open('POST', '/api/upload');
        x.setRequestHeader('X-Filename', encodeURIComponent(f.name));
        x.setRequestHeader('X-Pin', pin);
        x.upload.onprogress = (e) => { upStatus.textContent = `Качване ${i + 1}/${files.length}: ${f.name} — ${Math.round((e.loaded / e.total) * 100)}%`; };
        x.onload = () => {
          if (x.status === 401) askPin();
          else if (x.status !== 200) { let msg = x.status; try { msg = JSON.parse(x.responseText).error; } catch {} alert(`${f.name}: ${msg}`); }
          resolve();
        };
        x.onerror = () => { alert(`${f.name}: качването се провали`); resolve(); };
        x.send(f);
      });
    }
    upStatus.textContent = files.length ? '✓ Готово' : '';
  }

  // ---------- ticker ----------
  function renderTicker(root) {
    const t = state.ticker;
    const enabled = h('input', { type: 'checkbox', checked: t.enabled });
    const withLb = h('input', { type: 'checkbox', checked: t.withLeaderboard });
    const text = h('textarea', { rows: 3, placeholder: 'Съобщения (по едно на ред)' });
    text.value = t.text;
    const send = () => api('setTicker', { ticker: { enabled: enabled.checked, withLeaderboard: withLb.checked, text: text.value } });
    enabled.addEventListener('change', send); withLb.addEventListener('change', send); text.addEventListener('change', send);
    root.replaceChildren(
      h('div', { class: 'inline' },
        h('label', { class: 'check' }, enabled, 'Покажи лентата'),
        h('label', { class: 'check' }, withLb, 'Включи топ 3 от всяка категория')),
      text,
      h('div', { class: 'muted' }, 'Промените се появяват, когато текущият текст изчезне от екрана — без прекъсване.'));
  }

  // ---------- settings ----------
  function renderSettings(root) {
    const s = state.settings;
    // where the data survives a restart
    const STORAGE = {
      firebase: ['ok', '💾 Данните се пазят във Firebase — оцеляват рестарт.'],
      'firebase-error': ['bad', '⚠ Firebase не работи: ' + (state.storageError || 'неизвестна грешка') + ' — данните са само на диска.'],
      disk: ['', '💾 Данните се пазят само на диска на сървъра (локално е ОК; в Render се губят при рестарт).'],
    };
    const [cls, text] = STORAGE[state.storage] || STORAGE.disk;
    root.replaceChildren(
      h('div', { class: 'pill ' + cls, style: 'display:block;margin-bottom:12px;border-radius:10px;padding:8px 12px' }, text),
      h('div', { class: 'form' },
      h('span', {}, 'Видео/снимки'),
      select([['contain', 'Цялото видео (с черни ленти)'], ['cover', 'Запълни екрана (изрязва краищата)']], s.fit, (e) => api('setSettings', { settings: { fit: e.target.value } })),
      h('span', {}, 'Преход (ms)'),
      h('input', { type: 'number', min: 0, max: 5000, step: 100, value: s.transitionMs, onchange: (e) => api('setSettings', { settings: { transitionMs: e.target.value } }) })));
  }
})();
