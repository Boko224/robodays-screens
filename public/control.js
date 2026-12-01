// Control panel: everything here sends small actions to the server, which pushes the new
// state to the display(s) and to every open control panel.
(() => {
  'use strict';
  let state = null, media = [], mediaVersion = -1, clockOffset = 0;
  let pin = localStorage.getItem('pin') || '';
  let selCat = sessionStorage.getItem('selCat') || '';
  let selDay = sessionStorage.getItem('selDay') || '';

  const TYPE_LABEL = { banner: 'банер', video: 'видео', image: 'снимка', text: 'текст', leaderboard: 'класиране', schedule: 'програма', camera: 'камера' };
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
      body: JSON.stringify({ type, ...data }),
    });
    if (r.status === 401) { askPin(); throw new Error('PIN'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { alert('Грешка: ' + (j.error || r.status)); throw new Error(j.error); }
    return j;
  }
  function askPin() {
    const p = prompt('Въведи PIN за управление:');
    if (p !== null) { pin = p; localStorage.setItem('pin', p); }
  }
  fetch('/api/auth', { headers: { 'X-Pin': pin } }).then((r) => r.json()).then((a) => { if (a.required && !a.ok) askPin(); });

  async function loadMedia() {
    media = await fetch('/api/media').then((r) => r.json()).catch(() => []);
    renderMedia(); renderAddForm();
  }

  const es = new EventSource('/events');
  es.onmessage = (e) => {
    const first = !state;
    state = JSON.parse(e.data);
    clockOffset = state.serverTime - Date.now();
    if (state.mediaVersion !== mediaVersion) { mediaVersion = state.mediaVersion; loadMedia(); }
    else if (first) renderAddForm();
    render();
  };
  es.onerror = () => { const s = $('#status'); s.textContent = 'няма връзка със сървъра'; s.className = 'pill bad'; };

  // Don't rebuild a section while someone is typing in it; rebuild when they leave the field.
  function section(id, fn) {
    const root = document.getElementById(id);
    const a = document.activeElement;
    if (a && root.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'checkbox') return;
    fn(root);
  }
  document.addEventListener('focusout', () => setTimeout(() => state && render(), 0));

  function render() {
    const s = $('#status');
    s.textContent = state.displays ? `✓ дисплей свързан${state.displays > 1 ? ` (${state.displays})` : ''}` : '⚠ няма отворен дисплей';
    s.className = 'pill ' + (state.displays ? 'ok' : 'bad');
    section('now', renderNow);
    section('playlist', renderPlaylist);
    section('queue', renderQueue);
    section('cameras', renderCameras);
    section('categories', renderCategories);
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

  // ---------- now playing ----------
  // Live thumbnail: a silent, scaled-down copy of the display (doesn't count as a display, changes nothing).
  function thumb(which) {
    return h('div', { class: 'thumb', title: 'Преглед на дисплея' },
      h('iframe', { src: '/display?preview=' + which, tabindex: '-1', loading: 'lazy', 'aria-hidden': 'true' }));
  }
  function renderNow(root) {
    const cur = state.current && byId(state.current.id);
    const nxt = state.upNext && byId(state.upNext);
    // Built once so the thumbnails don't reload on every change; afterwards only texts/buttons update.
    if (!root.querySelector('.now-grid')) {
      root.replaceChildren(
        h('div', { class: 'now-grid' },
          h('div', { class: 'now-box live' },
            h('div', { class: 'now-info' },
              h('div', { class: 'label' }, '● НА ЕКРАНА'),
              h('div', { class: 'big', id: 'curTitle' }),
              h('div', { class: 'muted', id: 'elapsed' }, ''),
              h('div', { class: 'bar' }, h('div', { id: 'progress' }))),
            thumb('current')),
          h('div', { class: 'now-box' },
            h('div', { class: 'now-info' },
              h('div', { class: 'label' }, 'СЛЕДВА'),
              h('div', { class: 'big', id: 'nextTitle' }),
              h('div', { class: 'muted', id: 'nextFrom' })),
            thumb('next'))),
        h('div', { class: 'btns', id: 'nowBtns' }));
    }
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
        h('a', { class: 'btn', href: '/display?preview=current', onclick: (e) => { e.preventDefault(); window.open('/display?preview=current', 'preview', 'width=960,height=540'); } }, '👁 Голям преглед'));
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
  const dayOptions = () => [['auto', 'Днешният ден (по дата)'], ...state.schedule.map((d) => [d.id, d.title])];

  function renderPlaylist(root) {
    if (!state.playlist.length) { root.replaceChildren(h('div', { class: 'empty' }, 'Плейлистът е празен. Добави елемент отдолу.')); return; }
    const upd = (it, patch) => api('updateItem', { id: it.id, patch });
    root.replaceChildren(h('div', { class: 'list' }, state.playlist.map((it, i) => {
      const isCur = state.current?.id === it.id, isNext = state.upNext === it.id;
      let extra = null;
      if (it.type === 'text') extra = h('input', { class: 'grow', value: it.body || '', placeholder: 'текст', onchange: (e) => upd(it, { body: e.target.value }) });
      if (it.type === 'banner') extra = h('input', { class: 'grow', value: it.body || '', placeholder: 'надпис под логото', onchange: (e) => upd(it, { body: e.target.value }) });
      if (it.type === 'leaderboard') extra = select(catOptions(), it.categoryId || 'all', (e) => upd(it, { categoryId: e.target.value }));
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
      const files = media.filter((m) => m.kind === k);
      src.replaceChildren(...(files.length ? files.map((m) => h('option', { value: m.name }, m.name)) : [h('option', { value: '' }, '— първо качи файл —')]));
      const show = { src: k === 'video' || k === 'image', cat: k === 'leaderboard', day: k === 'schedule', cam: k === 'camera', body: k === 'text' || k === 'banner' };
      duration.placeholder = k === 'camera' ? 'секунди (празно = до „Следващо“)' : 'секунди (видео: празно = цялото)';
      for (const [name, els] of Object.entries(pairs)) els.forEach((e) => { e.style.display = show[name] ? '' : 'none'; });
      body.placeholder = k === 'banner' ? 'Надпис под логото (по желание)' : 'Текст под заглавието';
    };
    type.addEventListener('change', fill);
    const add = h('button', {
      class: 'primary', onclick: async () => {
        const item = { type: type.value, title: title.value, body: body.value };
        if (duration.value !== '') item.duration = duration.value;
        if (item.type === 'video' || item.type === 'image') { if (!src.value) return alert('Първо качи файл.'); item.src = src.value; }
        if (item.type === 'leaderboard') item.categoryId = cat.value;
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
      h('div', { class: 'muted', style: 'margin-bottom:10px' }, 'На телефона отвори ', h('a', { href: '/camera', target: '_blank', class: 'link' }, url),
        location.protocol === 'https:' || location.hostname === 'localhost' ? '' : ' — камерата иска https:// (онлайн адреса).'),
      cams.length
        ? h('div', { class: 'list' }, cams.map((c) => {
          const cur = state.current && byId(state.current.id);
          const onAir = cur?.type === 'camera' && (cur.camera ? cur.camera === c.name : cams[0].id === c.id);
          return h('div', { class: 'row' + (onAir ? ' current' : '') },
            h('span', { class: 'badge camera' }, onAir ? '● на екрана' : 'свързана'),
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
    const newName = h('input', { placeholder: 'Име на отбор/робот', class: 'grow' });
    const newScore = h('input', { type: 'number', class: 'num', step: isTime ? '0.01' : '1', placeholder: isTime ? 'сек' : 'точки' });
    const addRow = () => {
      if (!newName.value.trim()) return newName.focus();
      api('rowAdd', { catId: c.id, name: newName.value.trim(), score: newScore.value });
      newName.value = ''; newScore.value = ''; newName.focus();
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
        h('button', { class: 'primary', onclick: () => showNow('leaderboard', 'categoryId', c.id, 'Класиране: ' + catLabel(c)) }, '📊 Покажи сега')),
      h('div', { class: 'list' }, c.rows.length ? c.rows.map((r) => h('div', { class: 'row lb-row' },
        h('span', { class: 'rank' }, rk.get(r.id) ?? '–'),
        h('input', { class: 'grow', value: r.name, onchange: (e) => api('rowUpdate', { catId: c.id, id: r.id, name: e.target.value }) }),
        h('input', {
          class: 'num', type: 'number', step: isTime ? '0.01' : '1', value: r.score ?? '', placeholder: isTime ? 'сек' : '0',
          onchange: (e) => api('rowUpdate', { catId: c.id, id: r.id, score: e.target.value }),
        }),
        !isTime && [-1, 1, 3, 5].map((d) => h('button', { class: 'sm', onclick: () => api('rowDelta', { catId: c.id, id: r.id, delta: d }) }, (d > 0 ? '+' : '') + d)),
        h('button', { class: 'icon sm', onclick: () => confirm(`Изтрий „${r.name}“?`) && api('rowRemove', { catId: c.id, id: r.id }) }, '✕')))
        : h('div', { class: 'empty' }, 'Няма участници в тази категория.')),
      h('div', { class: 'row', style: 'margin-top:8px' }, newName, newScore, h('button', { onclick: addRow }, '➕ Добави')),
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
  function renderMedia() {
    const root = $('#media');
    if (!state) return;
    if (!media.length) { root.replaceChildren(h('div', { class: 'empty' }, 'Няма качени файлове.')); return; }
    const titleOf = (m) => m.name.replace(/\.[^.]+$/, '');
    root.replaceChildren(h('div', { class: 'list' }, media.map((m) => {
      const inPlaylist = state.playlist.some((i) => i.src === m.name);
      return h('div', { class: 'row' },
        h('span', { class: 'badge ' + m.kind }, TYPE_LABEL[m.kind]),
        h('div', { class: 'grow' }, h('div', { class: 'name' }, m.name), h('div', { class: 'sub' }, fmtSize(m.size) + (inPlaylist ? ' · в плейлиста' : ''))),
        h('button', { class: 'sm', onclick: () => api('addItem', { item: { type: m.kind, src: m.name, title: titleOf(m) } }) }, '➕ В плейлиста'),
        h('button', {
          class: 'sm', title: 'Пусни като следващо (без да влиза в цикъла)', onclick: async () => {
            const { id } = await api('addItem', { item: { type: m.kind, src: m.name, title: titleOf(m), enabled: false } });
            api('queueFirst', { id });
          },
        }, '⤴ Следващо'),
        h('button', { class: 'icon sm', title: 'Изтрий файла', onclick: () => confirm(`Изтрий файла „${m.name}“ от диска?`) && api('deleteMedia', { name: m.name }) }, '🗑'));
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
    root.replaceChildren(h('div', { class: 'form' },
      h('span', {}, 'Видео/снимки'),
      select([['contain', 'Цялото видео (с черни ленти)'], ['cover', 'Запълни екрана (изрязва краищата)']], s.fit, (e) => api('setSettings', { settings: { fit: e.target.value } })),
      h('span', {}, 'Преход (ms)'),
      h('input', { type: 'number', min: 0, max: 5000, step: 100, value: s.transitionMs, onchange: (e) => api('setSettings', { settings: { transitionMs: e.target.value } }) })));
  }
})();
