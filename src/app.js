import { parseSchedule, cleanOcrText, todayJst } from './parser/index.js';
import { addDays, addMinutes, weekday, WEEKDAYS } from './parser/dateutil.js';
import { buildIcs, icsFileName, outlookWebUrl } from './export.js';
import * as db from './db.js';

/* ---------------- 状態 ---------------- */
let events = [];
const state = {
  view: 'input',
  mode: 'quick',
  quick: [],
  paste: [],
  pasteSource: 'paste',
  selected: new Set(),
  editingId: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => todayJst();
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

function fmtDate(d) {
  const [, m, day] = d.split('-').map(Number);
  return `${m}/${day}(${WEEKDAYS[weekday(d)]})`;
}
function fmtWhen(e) {
  return e.allDay ? '終日' : `${e.start}〜${e.end || ''}`;
}
function sortKey(e) {
  return `${e.date} ${e.allDay ? '00:00' : e.start}`;
}

/* ---------------- 入力フォーム（候補カード） ---------------- */
function fieldsHtml(c) {
  return `
    <label class="field"><span>件名</span>
      <input type="text" data-f="title" value="${esc(c.title)}" placeholder="（件名なし）"></label>
    <div class="field-row">
      <label class="field"><span>日付</span><input type="date" data-f="date" value="${esc(c.date)}" required></label>
      <label class="field check"><input type="checkbox" data-f="allDay" ${c.allDay ? 'checked' : ''}><span>終日</span></label>
    </div>
    <div class="field-row">
      <label class="field"><span>開始</span><input type="time" data-f="start" value="${esc(c.start || '')}" ${c.allDay ? 'disabled' : ''}></label>
      <label class="field"><span>終了</span><input type="time" data-f="end" value="${esc(c.end || '')}" ${c.allDay ? 'disabled' : ''}></label>
    </div>
    <label class="field"><span>場所</span><input type="text" data-f="location" value="${esc(c.location)}" placeholder="（なし）"></label>
    <label class="field"><span>議題・メモ</span><textarea data-f="notes" rows="${c.notes ? 3 : 1}" placeholder="（なし）">${esc(c.notes)}</textarea></label>`;
}

function candidateHtml(c, i, withCheck) {
  const warn = c.warnings?.length ? `<div class="warn">⚠ ${c.warnings.map(esc).join('<br>')}</div>` : '';
  const ctx = c.context && withCheck ? `<div class="ctx">元の文：${esc(c.context)}</div>` : '';
  const check = withCheck
    ? `<label class="cand-check"><input type="checkbox" data-pick ${c.picked === false ? '' : 'checked'}> <b>${fmtDate(c.date)} ${esc(fmtWhen(c))}</b></label>`
    : '';
  return `<div class="cand" data-idx="${i}">${check}${warn}${ctx}<div class="cand-fields">${fieldsHtml(c)}</div></div>`;
}

function readFields(root) {
  const v = (f) => $(`[data-f="${f}"]`, root);
  const allDay = v('allDay').checked;
  return {
    title: v('title').value.trim(),
    date: v('date').value,
    allDay,
    start: allDay ? null : v('start').value || null,
    end: allDay ? null : v('end').value || null,
    location: v('location').value.trim(),
    notes: v('notes').value.trim(),
  };
}

function validate(f) {
  if (!f.date) return '日付を入れてください';
  if (!f.allDay && !f.start) return '開始時刻を入れるか、終日にしてください';
  if (!f.allDay && f.end && f.end <= f.start) return '終了は開始より後にしてください';
  return null;
}

function normalizeFields(f) {
  if (!f.allDay && f.start && !f.end) f.end = addMinutes(f.start, 60);
  return f;
}

// 候補カードの中の入力の連動（終日で時刻を無効化、開始を変えたら終了も合わせる）
function wireFields(root) {
  root.addEventListener('change', (ev) => {
    const card = ev.target.closest('.cand, #editFields');
    if (!card) return;
    const f = ev.target.dataset.f;
    if (f === 'allDay') {
      const on = ev.target.checked;
      $('[data-f="start"]', card).disabled = on;
      $('[data-f="end"]', card).disabled = on;
      if (!on && !$('[data-f="start"]', card).value) {
        $('[data-f="start"]', card).value = '09:00';
        $('[data-f="end"]', card).value = '10:00';
      }
    }
    if (f === 'start') {
      const s = ev.target.value;
      const endEl = $('[data-f="end"]', card);
      if (s && (!endEl.value || endEl.value <= s)) endEl.value = addMinutes(s, 60);
    }
  });
}

function makeEvent(f, source, sourceText) {
  const now = new Date().toISOString();
  return {
    id: newId(),
    ...normalizeFields(f),
    source,
    sourceText: sourceText || '',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    registeredAt: null,
  };
}

/* ---------------- 一言入力 ---------------- */
let quickTimer = null;
function updateQuick() {
  const text = $('#quickInput').value;
  state.quick = text.trim() ? parseSchedule(text, { today: today() }) : [];
  $('#quickPreview').innerHTML = state.quick.map((c, i) => candidateHtml(c, i, state.quick.length > 1)).join('');
  $('#quickSave').disabled = state.quick.length === 0;
  $('#quickSave').textContent = state.quick.length > 1 ? `${state.quick.length}件を仮置きする` : '仮置きする';
}

async function saveCandidates(container, source, sourceText) {
  const cards = $$('.cand', container);
  const toSave = [];
  for (const card of cards) {
    const pick = $('[data-pick]', card);
    if (pick && !pick.checked) continue;
    const f = readFields(card);
    const err = validate(f);
    if (err) {
      card.classList.add('invalid');
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast(err);
      return 0;
    }
    toSave.push(makeEvent(f, source, sourceText));
  }
  if (!toSave.length) { toast('仮置きする予定を選んでください'); return 0; }
  await db.putMany(toSave);
  events.push(...toSave);
  refreshCounts();
  return toSave.length;
}

/* ---------------- 貼り付け・OCR ---------------- */
function runPaste() {
  const text = $('#pasteInput').value;
  state.paste = text.trim() ? parseSchedule(text, { today: today() }) : [];
  // 過去日の候補（発信日や締切済みなど）は最初からチェックを外す
  for (const c of state.paste) c.picked = c.date >= today();
  if (state.paste.length && state.paste.every((c) => !c.picked)) state.paste.forEach((c) => { c.picked = true; });
  $('#pasteResult').innerHTML = state.paste.length
    ? `<p class="muted">${state.paste.length}件の候補が見つかりました。不要なものはチェックを外してください。</p>`
      + state.paste.map((c, i) => candidateHtml(c, i, true)).join('')
    : (text.trim() ? '<p class="muted">日程が見つかりませんでした。</p>' : '');
  $('#pasteSave').hidden = state.paste.length === 0;
  updatePasteSaveLabel();
}
function updatePasteSaveLabel() {
  const n = $$('#pasteResult [data-pick]:checked').length;
  $('#pasteSave').textContent = `選んだ${n}件を仮置きする`;
  $('#pasteSave').disabled = n === 0;
}

async function handleOcrFile(file) {
  if (!file) return;
  const box = $('#ocrProgress');
  box.hidden = false;
  const setP = ({ label, pct }) => {
    $('#ocrProgressLabel').textContent = `${label}${pct ? ` ${pct}%` : ''}`;
    $('#ocrProgressBar').style.width = `${pct || 0}%`;
  };
  try {
    const { fileToText } = await import('./ocr.js');
    const { text, method } = await fileToText(file, setP);
    const cleaned = method === 'ocr' ? cleanOcrText(text) : text;
    $('#pasteInput').value = cleaned.trim();
    state.pasteSource = 'ocr';
    setMode('paste');
    $('#pasteHint').textContent = method === 'ocr'
      ? '写真から読み取った文字です。間違いを直してから「読み取る」を押し直すと、結果が良くなります。'
      : 'PDFの文字をそのまま取り出しました。';
    runPaste();
  } catch (e) {
    toast(`読み取れませんでした：${e.message || e}`);
  } finally {
    box.hidden = true;
    $('#ocrCamera').value = '';
    $('#ocrFile').value = '';
  }
}

/* ---------------- 未登録リスト ---------------- */
function pending() {
  return events.filter((e) => e.status === 'pending').sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
}

function itemHtml(e, kind) {
  const t = today();
  const cls = e.date < t ? 'overdue' : e.date === t ? 'today' : e.date === addDays(t, 1) ? 'tomorrow' : '';
  const badge = cls === 'overdue' ? '<span class="badge overdue">期限切れ</span>'
    : cls === 'today' ? '<span class="badge today">今日</span>'
      : cls === 'tomorrow' ? '<span class="badge tomorrow">明日</span>' : '';
  const check = kind === 'pending'
    ? `<label class="item-check" aria-label="選択"><input type="checkbox" data-sel="${e.id}" ${state.selected.has(e.id) ? 'checked' : ''}></label>`
    : '';
  const actions = kind === 'pending'
    ? `<button type="button" class="btn small primary" data-act="outlook">Outlookで開く</button>
       <button type="button" class="btn small" data-act="ics">.ics</button>
       <button type="button" class="btn small" data-act="done">登録済み</button>`
    : `<button type="button" class="btn small" data-act="undone">未登録に戻す</button>
       <button type="button" class="btn small danger" data-act="delete">削除</button>`;
  return `<article class="item ${kind === 'pending' ? cls : 'registered'}" data-id="${e.id}">
    ${check}
    <button type="button" class="item-body" data-act="edit">
      <div class="item-when">${badge}<span>${fmtDate(e.date)} ${esc(fmtWhen(e))}</span></div>
      <div class="item-title">${esc(e.title || '（件名なし）')}</div>
      ${e.location ? `<div class="item-loc">📍 ${esc(e.location)}</div>` : ''}
      ${cls === 'overdue' && kind === 'pending' ? '<div class="item-warn">過ぎた予定です。Outlookに入れたか確認してください</div>' : ''}
    </button>
    <div class="item-actions">${actions}</div>
  </article>`;
}

function renderList() {
  const list = pending();
  const t = today();
  const tm = addDays(t, 1);
  for (const id of [...state.selected]) if (!list.some((e) => e.id === id)) state.selected.delete(id);
  if (!list.length) {
    $('#pendingList').innerHTML = '<div class="empty">未登録の予定はありません 🎉<br><span class="muted">思いついたら「入力」からすぐ仮置き</span></div>';
  } else {
    const groups = [
      ['期限切れ（日付が過ぎています）', list.filter((e) => e.date < t), 'overdue'],
      [`今日 ${fmtDate(t)}`, list.filter((e) => e.date === t), 'today'],
      [`明日 ${fmtDate(tm)}`, list.filter((e) => e.date === tm), 'tomorrow'],
      ['これから', list.filter((e) => e.date > tm), ''],
    ];
    $('#pendingList').innerHTML = groups.filter(([, items]) => items.length).map(([label, items, cls]) => `
      <h3 class="group ${cls}">${label} <span class="muted">${items.length}件</span></h3>
      ${items.map((e) => itemHtml(e, 'pending')).join('')}`).join('');
  }
  $('#selectAll').checked = list.length > 0 && state.selected.size === list.length;
  $('#selectAll').disabled = list.length === 0;
  updateBulk();
}

function updateBulk() {
  const n = state.selected.size;
  $('#bulkBar').hidden = n === 0;
  $('#selectedInfo').textContent = n ? `${n}件を選択中` : '';
  $('#bulkIcs').textContent = `.icsで書き出し（${n}件）`;
  $('#bulkDone').textContent = `登録済みにする（${n}件）`;
}

function renderDone() {
  const list = events.filter((e) => e.status === 'registered')
    .sort((a, b) => (b.registeredAt || '').localeCompare(a.registeredAt || ''));
  $('#doneList').innerHTML = list.length
    ? `<p class="muted">登録済みにした予定（新しい順）</p>${list.map((e) => itemHtml(e, 'done')).join('')}`
    : '<div class="empty">まだありません</div>';
}

function refreshCounts() {
  const list = pending();
  const overdue = list.filter((e) => e.date < today()).length;
  $('#pendingNum').textContent = list.length;
  $('#overdueNum').textContent = overdue;
  $('#overdueBadge').hidden = overdue === 0;
  $('#pendingCount').classList.toggle('has-overdue', overdue > 0);
  $('#pendingCount').classList.toggle('zero', list.length === 0);
  const tb = $('#tabBadge');
  tb.hidden = list.length === 0;
  tb.textContent = list.length;
  tb.classList.toggle('overdue', overdue > 0);
  document.title = list.length ? `(${list.length}) 予定の仮置き` : '予定の仮置き';
  if (state.view === 'list') renderList();
  if (state.view === 'done') renderDone();
}

/* ---------------- 登録まわり ---------------- */
function download(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function exportIcs(ids) {
  const list = events.filter((e) => ids.includes(e.id)).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  if (!list.length) return;
  download(buildIcs(list), icsFileName(list), 'text/calendar;charset=utf-8');
  toast(`${list.length}件を.icsに書き出しました。Outlookに取り込んだら「登録済み」に。`, {
    action: '登録済みにする', onAction: () => markRegistered(ids),
  });
}

async function markRegistered(ids, registered = true) {
  const now = new Date().toISOString();
  const changed = [];
  for (const e of events) {
    if (!ids.includes(e.id)) continue;
    e.status = registered ? 'registered' : 'pending';
    e.registeredAt = registered ? now : null;
    e.updatedAt = now;
    changed.push(e);
    state.selected.delete(e.id);
  }
  await db.putMany(changed);
  refreshCounts();
  toast(registered ? `${changed.length}件を登録済みにしました` : '未登録に戻しました', registered ? {
    action: '元に戻す', onAction: () => markRegistered(ids, false),
  } : undefined);
}

async function deleteEvents(ids) {
  const removed = events.filter((e) => ids.includes(e.id));
  events = events.filter((e) => !ids.includes(e.id));
  await db.remove(ids);
  ids.forEach((id) => state.selected.delete(id));
  refreshCounts();
  toast(`${removed.length}件を削除しました`, {
    action: '元に戻す',
    onAction: async () => { events.push(...removed); await db.putMany(removed); refreshCounts(); },
  });
}

/* ---------------- 編集ダイアログ ---------------- */
function openEdit(id) {
  const e = events.find((x) => x.id === id);
  if (!e) return;
  state.editingId = id;
  $('#editFields').innerHTML = fieldsHtml(e) + (e.sourceText
    ? `<details class="ctx"><summary>元の文</summary><pre>${esc(e.sourceText)}</pre></details>` : '');
  $('#editTitle').textContent = e.status === 'registered' ? '予定の編集（登録済み）' : '予定の編集';
  $('#editDialog').showModal();
}

async function saveEdit() {
  const e = events.find((x) => x.id === state.editingId);
  if (!e) return true;
  const f = readFields($('#editFields'));
  const err = validate(f);
  if (err) { toast(err); return false; }
  Object.assign(e, normalizeFields(f), { updatedAt: new Date().toISOString() });
  await db.put(e);
  refreshCounts();
  toast('保存しました');
  return true;
}

async function duplicateEditing() {
  const e = events.find((x) => x.id === state.editingId);
  if (!e) return;
  const f = readFields($('#editFields'));
  const copy = makeEvent(normalizeFields(f), e.source, e.sourceText);
  events.push(copy);
  await db.put(copy);
  refreshCounts();
  $('#editDialog').close();
  openEdit(copy.id);
  toast('複製しました。日付などを直して保存してください');
}

/* ---------------- バックアップ ---------------- */
function exportBackup() {
  const data = { app: 'yotei-kanri', version: 1, exportedAt: new Date().toISOString(), events };
  download(JSON.stringify(data, null, 2), `yotei-kanri-backup-${today()}.json`, 'application/json');
  toast(`${events.length}件を書き出しました`);
}

async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : data.events;
    if (!Array.isArray(list)) throw new Error('形式が違います');
    const valid = list.filter((e) => e && typeof e.id === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date || ''));
    const byId = new Map(events.map((e) => [e.id, e]));
    const toPut = [];
    for (const e of valid) {
      const cur = byId.get(e.id);
      if (cur && (cur.updatedAt || '') >= (e.updatedAt || '')) continue;
      const merged = {
        status: 'pending', allDay: !e.start, title: '', location: '', notes: '', source: 'import', ...e,
      };
      byId.set(e.id, merged);
      toPut.push(merged);
    }
    await db.putMany(toPut);
    events = [...byId.values()];
    refreshCounts();
    toast(`${toPut.length}件を読み込みました（同じ予定は新しい方を残しました）`);
  } catch (e) {
    toast(`読み込めませんでした：${e.message}`);
  }
}

/* ---------------- 画面切り替え・トースト ---------------- */
function go(view) {
  state.view = view;
  for (const v of $$('.view')) v.hidden = v.dataset.view !== view;
  for (const b of $$('.tabbar [data-go]')) {
    if (b.dataset.go === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  if (view === 'list') renderList();
  if (view === 'done') renderDone();
  window.scrollTo(0, 0);
  if (view === 'input' && state.mode === 'quick') setTimeout(() => $('#quickInput').focus(), 50);
}

function setMode(mode) {
  state.mode = mode;
  for (const b of $$('.seg [data-mode]')) b.setAttribute('aria-selected', String(b.dataset.mode === mode));
  for (const p of $$('[data-mode-panel]')) p.hidden = p.dataset.modePanel !== mode;
  if (mode === 'quick') $('#quickInput').focus();
}

let toastTimer = null;
function toast(msg, opts = {}) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${opts.action ? `<button type="button" class="toast-btn">${esc(opts.action)}</button>` : ''}`;
  el.hidden = false;
  if (opts.action) {
    $('.toast-btn', el).addEventListener('click', () => { el.hidden = true; opts.onAction(); }, { once: true });
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, opts.action ? 8000 : 3000);
}

/* ---------------- イベント設定 ---------------- */
function bind() {
  $$('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));
  $$('.seg [data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  wireFields(document.body);

  $('#quickInput').addEventListener('input', () => {
    clearTimeout(quickTimer);
    quickTimer = setTimeout(updateQuick, 150);
  });
  $('#quickInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.isComposing) {
      ev.preventDefault();
      clearTimeout(quickTimer);
      updateQuick();
      if (state.quick.length) $('#quickSave').click();
    }
  });
  $('#quickSave').addEventListener('click', async () => {
    const text = $('#quickInput').value;
    const n = await saveCandidates($('#quickPreview'), 'quick', text);
    if (!n) return;
    $('#quickInput').value = '';
    updateQuick();
    toast(`仮置きしました（未登録 ${pending().length}件）`, { action: 'リストを見る', onAction: () => go('list') });
    $('#quickInput').focus();
  });

  $('#pasteParse').addEventListener('click', runPaste);
  $('#pasteResult').addEventListener('change', (ev) => {
    const card = ev.target.closest('.cand');
    if (card && ev.target.dataset.f) {
      // 日時を直したら見出しの表示も合わせる
      const f = readFields(card);
      const head = $('.cand-check b', card);
      if (head && f.date) head.textContent = `${fmtDate(f.date)} ${fmtWhen(normalizeFields(f))}`;
    }
    if (ev.target.matches('[data-pick]')) {
      ev.target.closest('.cand').classList.toggle('unpicked', !ev.target.checked);
      updatePasteSaveLabel();
    }
  });
  $('#pasteSave').addEventListener('click', async () => {
    const text = $('#pasteInput').value;
    const n = await saveCandidates($('#pasteResult'), state.pasteSource, text);
    if (!n) return;
    $('#pasteInput').value = '';
    $('#pasteResult').innerHTML = '';
    $('#pasteSave').hidden = true;
    $('#pasteHint').textContent = '日程が複数あれば、すべて候補として出します。';
    state.pasteSource = 'paste';
    toast(`${n}件を仮置きしました（未登録 ${pending().length}件）`, { action: 'リストを見る', onAction: () => go('list') });
  });

  $('#ocrCamera').addEventListener('change', (ev) => handleOcrFile(ev.target.files[0]));
  $('#ocrFile').addEventListener('change', (ev) => handleOcrFile(ev.target.files[0]));

  // リスト内の操作
  const onListClick = async (ev) => {
    const item = ev.target.closest('.item');
    if (!item) return;
    const id = item.dataset.id;
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const e = events.find((x) => x.id === id);
    if (act === 'edit') openEdit(id);
    if (act === 'ics') exportIcs([id]);
    if (act === 'done') markRegistered([id]);
    if (act === 'undone') markRegistered([id], false);
    if (act === 'delete') deleteEvents([id]);
    if (act === 'outlook' && e) {
      window.open(outlookWebUrl(e), '_blank', 'noopener');
      toast('Outlookで保存できたら「登録済み」に。', { action: '登録済みにする', onAction: () => markRegistered([id]) });
    }
  };
  $('#pendingList').addEventListener('click', onListClick);
  $('#doneList').addEventListener('click', onListClick);
  $('#pendingList').addEventListener('change', (ev) => {
    const id = ev.target.dataset.sel;
    if (!id) return;
    if (ev.target.checked) state.selected.add(id); else state.selected.delete(id);
    $('#selectAll').checked = state.selected.size === pending().length;
    updateBulk();
  });
  $('#selectAll').addEventListener('change', (ev) => {
    state.selected = new Set(ev.target.checked ? pending().map((e) => e.id) : []);
    renderList();
  });
  $('#bulkIcs').addEventListener('click', () => exportIcs([...state.selected]));
  $('#bulkDone').addEventListener('click', () => markRegistered([...state.selected]));

  // 編集ダイアログ
  $('#editForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (await saveEdit()) $('#editDialog').close();
  });
  $('#editCancel').addEventListener('click', () => $('#editDialog').close());
  $('#editDuplicate').addEventListener('click', duplicateEditing);
  $('#editDelete').addEventListener('click', () => {
    const id = state.editingId;
    $('#editDialog').close();
    deleteEvents([id]);
  });

  // 設定
  $('#backupExport').addEventListener('click', exportBackup);
  $('#backupImport').addEventListener('change', (ev) => {
    if (ev.target.files[0]) importBackup(ev.target.files[0]);
    ev.target.value = '';
  });
  $('#clearDone').addEventListener('click', () => {
    const ids = events.filter((e) => e.status === 'registered').map((e) => e.id);
    if (!ids.length) { toast('登録済みの予定はありません'); return; }
    deleteEvents(ids);
  });

  // 日付が変わったら表示を更新
  let lastDay = today();
  const tick = () => { if (today() !== lastDay) { lastDay = today(); refreshCounts(); } };
  setInterval(tick, 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
}

async function init() {
  bind();
  events = await db.getAll();
  refreshCounts();
  if (!db.isPersistent()) {
    $('#storageNote').textContent = 'この環境ではブラウザに保存できないため、ページを閉じると予定が消えます。';
  }
  const start = new URLSearchParams(location.search).get('view');
  go(['input', 'list', 'done', 'settings'].includes(start) ? start : (pending().some((e) => e.date < today()) ? 'list' : 'input'));
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init();
