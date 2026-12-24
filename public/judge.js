// Judges page. Main thing: run a live match (request → the control panel approves → the judge runs it).
// "Моите записки" is the judge's own notebook: it stays on this phone and never touches the leaderboard.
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
  // the judge's own notes: { [row id]: { points | times[], text, marks[], isNew } }, kept on this phone only
  const notesKey = () => 'judgeNotes:' + name;
  function readNotes() { try { return JSON.parse(localStorage.getItem(notesKey())) || {}; } catch { return {}; } }
  const noteOf = (id) => readNotes()[id] || {};
  function writeNote(id, patch) {
    const all = readNotes();
    all[id] = { ...all[id], ...patch };
    try { localStorage.setItem(notesKey(), JSON.stringify(all)); } catch { alert('Телефонът не позволява запис — записките няма да се запазят.'); }
  }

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
    if (!name) { $('err').textContent = 'Напиши името си — така управлението вижда кой иска мач на живо.'; return; }
    if (!$('pinRow').hidden) pin = $('jPin').value.trim();
    const a = await fetch('/api/auth', { headers: { 'X-Judge-Pin': pin, 'X-Pin': pin } }).then((r) => r.json());
    if (!a.judgeOk) { $('err').textContent = 'Грешен PIN за съдии.'; return; }
    catId = $('jCat').value;
    localStorage.setItem('judgeName', name); localStorage.setItem('judgePin', pin); localStorage.setItem('judgeCat', catId);
    enter();
  });
  function enter() { entered = true; tab = 'match'; $('err').textContent = ''; render(); }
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
    if (a && $('work').contains(a) && a.tagName === 'INPUT' && a.type !== 'checkbox') return; // don't wipe what is being typed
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
    // two tabs: the live match (main) and the judge's own notes
    $('tabResults').classList.toggle('active', tab === 'results');
    $('tabMatch').classList.toggle('active', tab === 'match');
    $('tabMatch').textContent = state.matchControl?.judge === name ? '🔴 Мач на живо' : '🥊 Мач на живо';
    $('resultsView').hidden = tab !== 'results';
    $('matchView').hidden = tab !== 'match';
    if (tab === 'match') { renderMatchView(c); return; }
    const q = $('search').value.trim().toLowerCase();
    const rows = c.rows.filter((r) => !q || r.name.toLowerCase().includes(q));
    const jury = c.format === 'jury';
    $('notesInfo').textContent = jury
      ? 'Оценките се пазят само на този телефон, докато не натиснеш „Изпрати оценката“.'
      : 'Само за теб: пази се на този телефон и не променя класирането.';
    const list = $('list');
    $('clearNotes').hidden = !c.rows.some((r) => readNotes()[r.id]);
    if (!rows.length) { list.replaceChildren(h('div', { class: 'card muted' }, q ? 'Няма такъв участник.' : 'В категорията още няма участници.')); return; }
    list.replaceChildren(...rows.map((r) => (jury ? juryCard(c, r) : c.mode === 'time' ? timeCard(r) : pointsCard(c, r))));
  }
  const num1 = (n) => String(n).replace('.', ',');
  const head = (r, scoreText) => h('div', { class: 'row' }, h('div', { class: 'grow p-name' }, r.name), h('div', { class: 'p-score' }, scoreText));
  const remark = (r) => h('input', { value: noteOf(r.id).text || '', placeholder: 'бележка', maxlength: 300, style: 'margin-top:8px', oninput: (e) => writeNote(r.id, { text: e.target.value }) });

  // points: big +/− buttons, or type the exact number
  function pointsCard(c, r) {
    const now = Number(noteOf(r.id).points) || 0;
    const save = (points) => { writeNote(r.id, { points: Math.round(points * 100) / 100 }); render(); };
    const half = c.format === 'rally';
    const steps = half ? [-1, -0.5, 1, 2, 3] : [-1, 1, 2, 3, 5];
    return h('div', { class: 'card' },
      head(r, num1(now)),
      h('div', { class: 'btns' }, steps.map((d) => h('button', { class: d < 0 ? 'neg' : '', onclick: () => save(now + d) }, (d > 0 ? '+' : '') + num1(d)))),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('input', { type: 'number', step: half ? '0.5' : '1', inputmode: 'decimal', placeholder: 'точен брой точки', class: 'grow' }),
        h('button', { class: 'sm', onclick: (e) => { const v = e.target.previousSibling.value; if (v !== '') save(Number(v)); } }, 'Запиши')),
      remark(r));
  }

  // time: every attempt is kept, the best one is shown
  function timeCard(r) {
    const times = noteOf(r.id).times || [];
    const inp = h('input', { type: 'number', step: '0.01', min: 0, inputmode: 'decimal', placeholder: 'време в секунди, напр. 12.85', class: 'grow' });
    const save = () => {
      const v = Number(String(inp.value).replace(',', '.'));
      if (!(v > 0)) return inp.focus();
      writeNote(r.id, { times: [...times, v] }); render();
    };
    inp.addEventListener('keydown', (e) => e.key === 'Enter' && save());
    return h('div', { class: 'card' },
      head(r, fmtTime(times.length ? Math.min(...times) : null)),
      times.map((t, k) => h('div', { class: 'att' }, h('span', {}, `Опит ${k + 1}`), h('b', {}, fmtTime(t)),
        h('button', { class: 'sm', title: 'Изтрий опита', onclick: () => { writeNote(r.id, { times: times.filter((_, i) => i !== k) }); render(); } }, '✕'))),
      h('div', { class: 'row', style: 'margin-top:10px' }, inp, h('button', { class: 'primary', onclick: save }, 'Запиши')),
      remark(r));
  }

  // jury: 6 criteria × 0..10 (+15 for new projects). Kept on the phone until the judge sends the sheet;
  // the project's result is the average of the sheets sent by all judges.
  function juryCard(c, r) {
    const mine = r.sheets?.[name];
    const saved = noteOf(r.id).marks ? noteOf(r.id) : mine;
    const d = drafts[r.id] || (drafts[r.id] = { marks: saved ? [...saved.marks] : Array(CRITERIA.length).fill(''), isNew: !!saved?.isNew });
    const keep = () => writeNote(r.id, { marks: d.marks, isNew: d.isNew });
    const sent = mine && mine.isNew === d.isNew && mine.marks.every((m, i) => d.marks[i] !== '' && Number(d.marks[i]) === m);
    const total = () => d.marks.reduce((x, y) => x + (Number(y) || 0), 0) + (d.isNew ? NEW_BONUS : 0);
    const totalEl = h('b', {}, total());
    const judges = Object.keys(r.sheets || {});
    return h('details', { class: 'card', open: !!d.open, ontoggle: (e) => { d.open = e.target.open; } },
      h('summary', {}, head(r, d.marks.some((m) => m !== '') || d.isNew ? total() : '—'),
        h('div', { class: 'by' }, sent ? '✓ изпратена' : mine ? '✎ променена, не е изпратена' : d.marks.some((m) => m !== '') ? '✎ не е изпратена' : 'натисни, за да оцениш',
          judges.length ? ` · изпратили: ${judges.join(', ')}` : '')),
      CRITERIA.map((label, i) => {
        const inp = h('input', { type: 'number', min: 0, max: 10, step: 1, inputmode: 'numeric', value: d.marks[i], placeholder: '0–10' });
        inp.addEventListener('input', () => { d.marks[i] = inp.value === '' ? '' : Math.max(0, Math.min(10, Number(inp.value))); totalEl.textContent = total(); keep(); });
        return h('div', { class: 'crit' }, h('span', {}, label), inp);
      }),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: d.isNew, onchange: (e) => { d.isNew = e.target.checked; totalEl.textContent = total(); keep(); } }), `Нов проект — не е участвал досега (+${NEW_BONUS})`),
      h('div', { class: 'total' }, 'Твоята оценка: ', totalEl, ` / ${CRITERIA.length * 10 + NEW_BONUS}`),
      h('button', {
        class: 'primary big', onclick: async () => {
          if (d.marks.some((m) => m === '')) return alert('Попълни всички критерии (0–10).');
          if (!confirm(`Да изпратя ли оценката ${total()} т. за „${r.name}“ в класирането?`)) return;
          await api('jurySheet', { catId: c.id, id: r.id, marks: d.marks, isNew: d.isNew });
          toast(`Оценката за ${r.name} е изпратена`);
        },
      }, mine ? '📤 Изпрати променената оценка' : '📤 Изпрати оценката'));
  }

  // ---------- live match: request → control panel approves → this judge runs it ----------
  let tab = 'match'; // always opens on the live match
  const setTab = (t) => { tab = t; render(); };
  $('tabResults').addEventListener('click', () => setTab('results'));
  $('tabMatch').addEventListener('click', () => setTab('match'));

  const FMT = { // same formats as the control panel (regulations)
    sumo: { players: 2, stages: ['Групова фаза', '1/8 финал', '1/4 финал', 'Полуфинал', 'Малък финал', 'Финал'], timers: [[180, '3:00']], unit: 'рунда' },
    football: { players: 2, stages: ['Групова фаза', '1/8 финал', '1/4 финал', 'Полуфинал', 'Малък финал', 'Финал'], timers: [[180, '3:00'], [120, '2:00']], unit: 'гола' },
    timed: { players: 1, stages: ['Квалификации', 'Финал'], timers: [[0, '⏱']] },
    rally: { players: 4, stages: ['Рунд 1', 'Рунд 2', 'Рунд 3', 'Полуфинал', 'Финал'], timers: [[180, '3:00'], [60, '1:00']] },
    jury: { players: 1, stages: ['Хардуерни проекти', 'Софтуерни проекти'], timers: [[0, '⏱'], [300, '5:00'], [600, '10:00']] },
  };
  const req = { stage: '', names: ['', '', '', ''] }; // request form draft
  const pad2 = (n) => String(n).padStart(2, '0');
  let clockOffset = 0;
  es.addEventListener('message', () => { if (state) clockOffset = state.serverTime - Date.now(); });
  function timerView() {
    const m = state.match, t = m.timer;
    const e = Math.max(0, t.elapsed + (t.running ? Date.now() + clockOffset - t.startedAt : 0));
    if (!t.duration) {
      const lim = (cat()?.limit || 0) * 1000;
      return { text: `${Math.floor(e / 60000)}:${pad2(Math.floor(e / 1000) % 60)}.${Math.floor(e / 100) % 10}`, cls: m.format === 'timed' && lim && e >= lim ? 'over' : '' };
    }
    const left = Math.max(0, t.duration * 1000 - e), s = Math.ceil(left / 1000);
    return { text: `${Math.floor(s / 60)}:${pad2(s % 60)}`, cls: left === 0 ? 'over' : left <= 10000 ? 'warn' : '' };
  }
  setInterval(() => {
    const el = document.getElementById('jTimer');
    if (el && state) { const v = timerView(); el.textContent = v.text; el.className = 'timer ' + v.cls; }
  }, 200);

  function renderMatchView(c) {
    const view = $('matchView');
    const ctl = state.matchControl;
    const mine = ctl?.judge === name;
    if (mine) { view.replaceChildren(...liveControls()); return; }
    const myReq = state.matchRequests.find((r) => r.judge === name);
    const fmt = FMT[c.format] ? c.format : 'sumo';
    const F = FMT[fmt];
    const parts = [];
    if (ctl) parts.push(h('div', { class: 'card muted' }, `В момента мачът на живо се води от ⚖️ ${ctl.judge}. Можеш да изпратиш заявка — управлението ще реши.`));
    if (myReq?.status === 'pending') {
      parts.push(h('div', { class: 'card wait' },
        h('b', {}, '⏳ Чака одобрение от управлението…'),
        h('div', { class: 'muted' }, [c.name, myReq.stage].filter(Boolean).join(' · ') + ' — ' + myReq.names.filter(Boolean).join(' vs ')),
        h('button', { class: 'sm', style: 'margin-top:12px', onclick: () => api('matchCancelRequest') }, 'Откажи заявката')));
      view.replaceChildren(...parts);
      return;
    }
    if (myReq?.status === 'rejected') parts.push(h('div', { class: 'card', style: 'border-color:#ec011e' }, '✕ Управлението отказа заявката. Можеш да изпратиш нова.'));
    // request form
    const names = c.rows.map((r) => r.name);
    const count = F.players;
    parts.push(h('div', { class: 'card' },
      h('h1', {}, '📨 Заявка за мач на живо'),
      h('datalist', { id: 'jNames' }, names.map((n) => h('option', { value: n }))),
      h('label', {}, 'Етап'),
      h('div', { class: 'chips' }, F.stages.map((s) => h('button', { class: 'chip' + (req.stage === s ? ' active' : ''), onclick: () => { req.stage = s; render(); } }, s))),
      h('label', {}, fmt === 'timed' ? 'Робот на старт' : fmt === 'jury' ? 'Проект' : 'Участници'),
      ...Array.from({ length: count }, (_, i) => {
        const inp = teamSelect(req.names[i], names, count === 4 ? `Робот ${i + 1}${i ? ' (по желание)' : ''}` : `Участник ${i + 1}`, (v) => { req.names[i] = v; render(); });
        inp.style.marginTop = '6px';
        return inp;
      }),
      h('button', {
        class: 'primary big', onclick: async () => {
          const list = req.names.slice(0, count).map((n) => n.trim());
          if (!list.some(Boolean)) return alert('Въведи поне един участник.');
          await api('matchRequest', { categoryId: c.id, stage: req.stage, names: list });
          toast('Заявката е изпратена');
        },
      }, '📨 Поискай да пусна на живо'),
      h('div', { class: 'muted', style: 'margin-top:8px' }, 'Мачът излиза на екрана, след като управлението одобри. Тогава тук ще имаш таймера и точките.')));
    view.replaceChildren(...parts);
  }

  // what the judge sees while running the approved match
  function liveControls() {
    const m = state.match;
    const c = state.categories.find((x) => x.id === m.categoryId);
    const fmt = FMT[m.format] ? m.format : 'sumo';
    const F = FMT[fmt];
    const t = m.timer;
    const nameInput = (i, ph) => teamSelect(m.players[i]?.name || '', (c?.rows || []).map((r) => r.name), ph, (v) => api('matchName', { i, name: v }));
    const win = (i) => h('button', { class: 'sm' + (m.winner === i ? ' on' : ''), onclick: () => api('matchWinner', { i: m.winner === i ? -1 : i }) }, '🏆');
    const out = [
      h('div', { class: 'card' },
        h('div', { class: 'live-head' }, h('span', { class: 'live-dot' }, '● НА ЖИВО'), h('b', {}, [c?.name, m.stage].filter(Boolean).join(' · '))),
        h('div', { class: 'muted', style: 'margin-top:4px' }, 'Ти водиш мача — промените излизат веднага на екрана.'),
        h('datalist', { id: 'jNames2' }, (c?.rows || []).map((r) => h('option', { value: r.name }))),
        h('div', { id: 'jTimer', class: 'timer' }, timerView().text),
        h('div', { class: 'grid2' },
          h('button', { class: 'big-btn ' + (t.running ? '' : 'primary'), onclick: () => api(t.running ? 'timerPause' : 'timerStart') }, t.running ? '⏸ Пауза' : '▶ Старт'),
          h('button', { class: 'big-btn', onclick: () => api('timerReset') }, '↺ Нулирай')),
        F.timers.length > 1 ? h('div', { class: 'chips', style: 'margin-top:8px' }, F.timers.map(([d, l]) => h('button', { class: 'chip' + (t.duration === d ? ' active' : ''), onclick: () => api('timerSet', { duration: d }) }, l))) : ''),
    ];
    if (fmt === 'sumo' || fmt === 'football') {
      const side = (i, ph) => {
        const p = m.players[i] || {};
        return h('div', { class: 'side' + (m.winner === i ? ' win' : '') },
          nameInput(i, ph),
          h('div', { class: 'score' }, p.score ?? 0),
          h('div', { class: 'grid2' },
            h('button', { class: 'big-btn', onclick: () => api('matchScore', { i, delta: -1 }) }, '−'),
            h('button', { class: 'big-btn primary', onclick: () => api('matchScore', { i, delta: 1 }) }, '+')),
          h('div', { class: 'grid3' },
            win(i),
            fmt === 'football' ? h('button', { class: 'sm', onclick: () => api('matchCard', { i, color: 'yellow', delta: 1 }) }, `🟨${p.yellow || 0}`) : '',
            fmt === 'football' ? h('button', { class: 'sm', onclick: () => api('matchCard', { i, color: 'red', delta: 1 }) }, `🟥${p.red || 0}`) : ''));
      };
      out.push(h('div', { class: 'card' }, h('div', { class: 'grid2' }, side(0, 'Участник 1'), side(1, 'Участник 2')),
        fmt === 'sumo'
          ? h('div', { class: 'row', style: 'margin-top:10px' }, h('b', { class: 'grow' }, `Рунд ${m.round} · ${F.unit}: до 2`), h('button', { onclick: () => api('matchRound', { delta: 1 }) }, '⏭ Следващ рунд'))
          : h('div', { class: 'chips', style: 'margin-top:10px' }, [['', 'Редовно 3:00'], ['overtime', 'Продължение 2:00'], ['penalties', 'Дузпи']].map(([v, l]) =>
            h('button', { class: 'chip' + ((m.phase || '') === v ? ' active' : ''), onclick: () => api('matchPhase', { phase: v }) }, l)))));
    } else if (fmt === 'rally') {
      out.push(h('div', { class: 'card' }, m.players.map((p, i) => h('div', { class: 'side' + (m.winner === i ? ' win' : ''), style: 'margin-bottom:8px' },
        h('div', { class: 'row' }, h('div', { class: 'grow' }, nameInput(i, `Робот ${i + 1}`)), h('b', { style: 'font-size:28px;color:var(--green)' }, String(p.score).replace('.', ','))),
        h('div', { class: 'grid3' },
          h('button', { class: 'primary', onclick: () => api('matchScore', { i, delta: 1 }) }, '+1'),
          h('button', { onclick: () => api('matchScore', { i, delta: -1 }) }, '−1'),
          h('button', { onclick: () => api('matchScore', { i, delta: -0.5 }) }, '−0,5')),
        win(i)))));
    } else if (fmt === 'timed') {
      const p = m.players[0] || { attempts: [] };
      out.push(h('div', { class: 'card' },
        nameInput(0, 'Робот на старт'),
        h('div', { class: 'row', style: 'margin-top:10px' }, h('b', { class: 'grow' }, `Опит ${m.round} / 3`), m.pen ? h('span', { class: 'muted' }, `+${m.pen} s`) : ''),
        h('div', { class: 'grid2', style: 'margin-top:8px' },
          h('button', { class: 'big-btn primary', onclick: () => api('attemptFinish', { dnf: false }) }, '🏁 Финиш'),
          h('button', { class: 'big-btn', onclick: () => api('attemptFinish', { dnf: true }) }, '✕ Не финишира')),
        h('div', { class: 'grid2', style: 'margin-top:8px' },
          c?.penalty ? h('button', { onclick: () => api('attemptPenalty', { delta: 1 }) }, `+${c.penalty} s намеса`) : h('span'),
          h('button', { onclick: () => api('matchRound', { delta: 1 }) }, '⏭ Следващ опит')),
        (p.attempts || []).map((x, k) => h('div', { class: 'att' }, h('span', {}, `Опит ${k + 1}`), h('b', {}, x.dnf ? 'не финишира' : (x.ms / 1000).toFixed(2) + ' s')))));
    } else {
      out.push(h('div', { class: 'card' }, nameInput(0, 'Проект')));
    }
    out.push(h('div', { class: 'card' },
      fmt !== 'jury' ? h('button', { class: 'primary big', style: 'margin-top:0', onclick: async () => { const r = await api('matchRecord'); toast('Записано: ' + r.note); } }, '📝 Запиши в класирането') : '',
      h('button', { class: 'big', onclick: () => confirm('Изчисти участниците и резултата за следващ мач?') && api('matchNext') }, '⏭ Следващ мач (изчисти)'),
      h('button', { class: 'big', style: 'border-color:#ec011e', onclick: () => confirm('Да приключиш и да върнеш управлението?') && api('matchRelease') }, '🏁 Приключи и върни управлението')));
    return out;
  }

  // ---------- dropdowns of registered teams ----------
  function selectEl(opts, value, onchange) {
    const s = h('select', { onchange }, opts.map(([v, l]) => h('option', { value: v }, l)));
    s.value = value;
    return s;
  }
  // a competitor: the category's teams, plus "other…" for an unregistered name
  function teamSelect(value, names, placeholder, onpick) {
    const opts = [['', `— ${placeholder} —`], ...names.map((n) => [n, n])];
    if (value && !names.includes(value)) opts.push([value, value]);
    opts.push(['__other', '✎ Друг отбор…']);
    return selectEl(opts, value || '', (e) => {
      let v = e.target.value;
      if (v === '__other') { v = prompt('Име на отбора:', ''); if (v == null) { e.target.value = value || ''; return; } }
      onpick(v.trim());
    });
  }
  $('clearNotes').addEventListener('click', () => {
    const c = cat(); if (!c || !confirm(`Да изтрия ли записките ти за „${c.name}“ от този телефон?`)) return;
    const all = readNotes();
    c.rows.forEach((r) => { delete all[r.id]; delete drafts[r.id]; });
    localStorage.setItem(notesKey(), JSON.stringify(all));
    render();
  });
})();
