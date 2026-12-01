// Judges page: each judge enters results for one category from their phone.
// With the judges PIN a judge can only change results — not the screens.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const CRITERIA = [ // Иновативни решения — 0..10 each (regulations)
    'Тип на разработката (нова / иновативна / подобрена)', 'Полезност', 'Функционалност',
    'Сложност', 'Интуитивна и лесна работа', 'Експлоатационна поддръжка',
  ];
  const NEW_BONUS = 15;

  let state = null;
  let pin = localStorage.getItem('judgePin') || '';
  let name = localStorage.getItem('judgeName') || '';
  let catId = localStorage.getItem('judgeCat') || '';
  let entered = false;
  const drafts = {}; // jury marks being typed, per project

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
    for (const kid of kids.flat()) if (kid != null && kid !== false && kid !== '') el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }
  function toast(text) {
    const t = $('toast'); t.textContent = text; t.classList.add('on');
    clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove('on'), 1600);
  }
  async function api(type, data = {}) {
    const r = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Judge-Pin': pin, 'X-Pin': pin },
      body: JSON.stringify({ type, judge: name, ...data }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { leave('Грешен PIN за съдии.'); throw new Error('PIN'); }
    if (!r.ok) { alert('Грешка: ' + (j.error || r.status)); throw new Error(j.error); }
    return j;
  }
  const cat = () => state?.categories.find((c) => c.id === catId);
  const fmtTime = (s) => (s == null || s <= 0 ? '—' : s < 60 ? s.toFixed(2) + ' s' : `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`);
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'току-що' : m < 60 ? `преди ${m} мин` : new Date(t).toLocaleTimeString('bg', { hour: '2-digit', minute: '2-digit' }); };

  // ---------- login ----------
  $('jName').value = name;
  fetch('/api/auth', { headers: { 'X-Judge-Pin': pin, 'X-Pin': pin } }).then((r) => r.json()).then((a) => {
    $('pinRow').hidden = !a.judgeRequired;
    if (a.judgeOk && name && catId) enter();
  });
  function fillCats() {
    const sel = $('jCat'); const keep = sel.value || catId;
    sel.replaceChildren(...state.categories.map((c) => h('option', { value: c.id }, c.name + (c.group ? ` (${c.group})` : ''))));
    if (state.categories.some((c) => c.id === keep)) sel.value = keep;
  }
  $('go').addEventListener('click', async () => {
    name = $('jName').value.trim();
    if (!name) { $('err').textContent = 'Напиши името си — така в класирането се вижда кой е въвел резултата.'; return; }
    if (!$('pinRow').hidden) pin = $('jPin').value.trim();
    const a = await fetch('/api/auth', { headers: { 'X-Judge-Pin': pin, 'X-Pin': pin } }).then((r) => r.json());
    if (!a.judgeOk) { $('err').textContent = 'Грешен PIN за съдии.'; return; }
    catId = $('jCat').value;
    localStorage.setItem('judgeName', name); localStorage.setItem('judgePin', pin); localStorage.setItem('judgeCat', catId);
    enter();
  });
  function enter() { entered = true; $('err').textContent = ''; render(); }
  function leave(msg) {
    entered = false;
    $('setup').hidden = false; $('work').hidden = true; $('switch').hidden = true;
    if (msg) $('err').textContent = msg;
    $('hdCat').textContent = 'Съдии'; $('hdName').textContent = '';
  }
  $('switch').addEventListener('click', () => leave());

  // ---------- live data ----------
  const es = new EventSource('/events?role=judge');
  es.onmessage = (e) => {
    state = JSON.parse(e.data);
    fillCats();
    // don't rebuild while the judge is typing
    const a = document.activeElement;
    if (a && $('list').contains(a) && /INPUT|SELECT/.test(a.tagName) && a.type !== 'checkbox') return;
    render();
  };
  $('search').addEventListener('input', render);

  function render() {
    if (!state || !entered) return;
    const c = cat();
    if (!c) { leave('Категорията вече не съществува — избери друга.'); return; }
    $('setup').hidden = true; $('work').hidden = false; $('switch').hidden = false;
    $('hdCat').textContent = c.name + (c.group ? ` (${c.group})` : '');
    $('hdName').textContent = '⚖️ ' + name;
    const q = $('search').value.trim().toLowerCase();
    const rows = c.rows.filter((r) => !q || r.name.toLowerCase().includes(q));
    const jury = c.format === 'jury';
    $('newName').placeholder = jury ? 'Нов проект' : 'Нов участник';
    const list = $('list');
    if (!rows.length) { list.replaceChildren(h('div', { class: 'card muted' }, q ? 'Няма такъв участник.' : 'Още няма участници — добави отдолу.')); return; }
    // rank by current result
    const val = (r) => (c.mode === 'time' ? (r.score > 0 ? r.score : Infinity) : Number(r.score) || 0);
    const order = [...c.rows].sort((a, b) => (c.mode === 'time' ? val(a) - val(b) : val(b) - val(a)));
    const rank = (r) => (c.mode === 'time' && !(r.score > 0) ? '–' : order.indexOf(r) + 1);
    list.replaceChildren(...rows.map((r) => (jury ? juryCard(c, r, rank(r)) : c.mode === 'time' ? timeCard(c, r, rank(r)) : pointsCard(c, r, rank(r)))));
  }
  const byLine = (r) => (r.by ? h('div', { class: 'by' }, `последно: ${r.by.name} · ${ago(r.by.at)}`) : '');
  const head = (r, rk, scoreText) => h('div', { class: 'row' }, h('span', { class: 'rank' }, rk), h('div', { class: 'grow p-name' }, r.name), h('div', { class: 'p-score' }, scoreText));

  // points: big +/− buttons, or type the exact number
  function pointsCard(c, r, rk) {
    const delta = (d) => api('rowDelta', { catId: c.id, id: r.id, delta: d }).then(() => toast(`${r.name}: ${d > 0 ? '+' : ''}${d}`));
    const half = c.format === 'rally';
    const steps = half ? [-1, -0.5, 1, 2, 3] : [-1, 1, 2, 3, 5];
    return h('div', { class: 'card' },
      head(r, rk, String(r.score ?? 0).replace('.', ',')),
      h('div', { class: 'btns' }, steps.map((d) => h('button', { class: d < 0 ? 'neg' : '', onclick: () => delta(d) }, (d > 0 ? '+' : '') + String(d).replace('.', ',')))),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('input', { type: 'number', step: half ? '0.5' : '1', inputmode: 'decimal', placeholder: 'точен брой точки', class: 'grow' }),
        h('button', { class: 'sm', onclick: (e) => { const v = e.target.previousSibling.value; if (v === '') return; api('rowUpdate', { catId: c.id, id: r.id, score: v }).then(() => toast('Записано')); } }, 'Запиши')),
      byLine(r));
  }

  // time: enter the attempt's seconds; keeps the best unless the judge confirms
  function timeCard(c, r, rk) {
    const inp = h('input', { type: 'number', step: '0.01', min: 0, inputmode: 'decimal', placeholder: 'време в секунди, напр. 12.85', class: 'grow' });
    const save = () => {
      const v = Number(String(inp.value).replace(',', '.'));
      if (!(v > 0)) return inp.focus();
      if (r.score > 0 && v >= r.score && !confirm(`${fmtTime(v)} е по-слабо от най-доброто (${fmtTime(r.score)}). Да го запиша ли все пак?`)) return;
      api('rowUpdate', { catId: c.id, id: r.id, score: v }).then(() => toast(`${r.name}: ${fmtTime(v)}`));
    };
    inp.addEventListener('keydown', (e) => e.key === 'Enter' && save());
    return h('div', { class: 'card' },
      head(r, rk, fmtTime(r.score)),
      h('div', { class: 'row', style: 'margin-top:10px' }, inp, h('button', { class: 'primary', onclick: save }, 'Запиши')),
      h('div', { class: 'muted', style: 'margin-top:6px' }, 'Записва се най-доброто време. Празно / „—“ = още няма финиширал опит.'),
      byLine(r));
  }

  // jury: 6 criteria × 0..10 (+15 for new projects); the project's result is the average of all judges
  function juryCard(c, r, rk) {
    const mine = r.sheets?.[name];
    const d = drafts[r.id] || (drafts[r.id] = { marks: mine ? [...mine.marks] : Array(CRITERIA.length).fill(''), isNew: mine ? mine.isNew : false });
    const total = () => d.marks.reduce((x, y) => x + (Number(y) || 0), 0) + (d.isNew ? NEW_BONUS : 0);
    const totalEl = h('b', {}, total());
    const judges = Object.keys(r.sheets || {});
    return h('details', { class: 'card', open: !!d.open, ontoggle: (e) => { d.open = e.target.open; } },
      h('summary', {}, head(r, rk, String(r.score ?? 0).replace('.', ',')),
        h('div', { class: 'by' }, judges.length ? `оценки: ${judges.join(', ')}` + (mine ? ' · ✓ ти си оценил' : '') : 'още няма оценки — натисни, за да оцениш')),
      CRITERIA.map((label, i) => {
        const inp = h('input', { type: 'number', min: 0, max: 10, step: 1, inputmode: 'numeric', value: d.marks[i], placeholder: '0–10' });
        inp.addEventListener('input', () => { d.marks[i] = inp.value === '' ? '' : Math.max(0, Math.min(10, Number(inp.value))); totalEl.textContent = total(); });
        return h('div', { class: 'crit' }, h('span', {}, label), inp);
      }),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: d.isNew, onchange: (e) => { d.isNew = e.target.checked; totalEl.textContent = total(); } }), `Нов проект — не е участвал досега (+${NEW_BONUS})`),
      h('div', { class: 'total' }, 'Твоята оценка: ', totalEl, ` / ${CRITERIA.length * 10 + NEW_BONUS}`),
      h('button', {
        class: 'primary big', onclick: async () => {
          if (d.marks.some((m) => m === '')) return alert('Попълни всички критерии (0–10).');
          await api('jurySheet', { catId: c.id, id: r.id, marks: d.marks, isNew: d.isNew });
          toast(`Оценката за ${r.name} е записана`);
        },
      }, mine ? 'Обнови оценката' : 'Запиши оценката'));
  }

  // add participant
  $('add').addEventListener('click', async () => {
    const n = $('newName').value.trim(); const c = cat();
    if (!n || !c) return $('newName').focus();
    if (c.rows.some((r) => r.name.toLowerCase() === n.toLowerCase())) return alert('Вече има такъв участник.');
    await api('rowAdd', { catId: c.id, name: n });
    $('newName').value = ''; toast('Добавен: ' + n);
  });
  $('newName').addEventListener('keydown', (e) => e.key === 'Enter' && $('add').click());
})();
