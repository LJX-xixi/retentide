'use strict';

// ---------- progress trust boundary ----------
// Backups, cloud documents and a pre-login pending merge all cross into the same live state. Rebuild
// every synchronized document from its schema before comparing attacker-controlled timestamps: fields
// that render as structure must remain numbers, booleans or enums, while user-authored text stays text.
function invalidProgress() { throw Object.assign(new Error('invalid_progress'), { code: 'invalid_progress' }); }
function progressObject(x) { if (!x || typeof x !== 'object' || Array.isArray(x)) invalidProgress(); return x; }
function progressString(x, max = 2000) { if (typeof x !== 'string' || x.length > max) invalidProgress(); return x; }
function progressKey(value) {
  const key = progressString(value, 200);
  if (!key || /[\0-\x1f\x7f]/.test(key) || key === '__proto__') invalidProgress();
  return key;
}
function progressId(value) {
  const id = progressKey(value);
  if (id.includes('/')) invalidProgress();
  return id;
}
function progressNumber(x, min = 0, max = Number.MAX_SAFE_INTEGER, integer = false) {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < min || x > max || (integer && !Number.isInteger(x))) invalidProgress();
  return x;
}
function progressBoolean(x) { if (typeof x !== 'boolean') invalidProgress(); return x; }
function progressFlag(x) { if (x !== 0 && x !== 1) invalidProgress(); return x; }
function progressTimestamp(x) { return progressNumber(x, 0, Date.now() + 10 * 365 * DAY, true); }
function progressArray(x, item, max = 1000) {
  if (!Array.isArray(x) || x.length > max) invalidProgress();
  return x.map(item);
}
function progressRecord(x, item, max = 100000, onInvalid, checkKey = progressKey) {
  const entries = Object.entries(progressObject(x));
  if (entries.length > max) invalidProgress();
  const out = Object.create(null);
  for (const [key, value] of entries) {
    try {
      if (checkKey) checkKey(key);
      out[key] = item(value, key);
    } catch (err) {
      if (!onInvalid) throw err;
      onInvalid(key);
    }
  }
  return out;
}
function progressPut(out, source, key, check) { if (Object.hasOwn(source, key)) out[key] = check(source[key]); }
function progressDay(value) {
  const s = progressString(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) invalidProgress();
  const date = new Date(s + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== s) invalidProgress();
  return s;
}
const progressIds = (x, max = 1000) => progressArray(x, progressId, max);

function validateProgressPrefs(value) {
  const p = progressObject(value), out = { ...DEFAULT_PREFS };
  out.dailyNew = restoredPrefs(p).dailyNew;
  progressPut(out, p, 'autoNew', progressBoolean);
  progressPut(out, p, 'examDate', (x) => x === '' ? '' : progressDay(x));
  progressPut(out, p, 'order', (x) => { if (!['book', 'trap', 'conf'].includes(x)) invalidProgress(); return x; });
  progressPut(out, p, 'typing', progressBoolean);
  progressPut(out, p, 'autoNext', progressBoolean);
  progressPut(out, p, 'screenSec', (x) => progressNumber(x, 2, 15));
  progressPut(out, p, 'u', progressTimestamp);
  progressPut(out, p, 'pv', (x) => progressNumber(x, 0, 100, true));
  progressPut(out, p, 'boost', (x) => progressIds(x, 100));
  progressPut(out, p, 'boostDay', (x) => {
    const v = progressObject(x);
    return { d: progressDay(v.d), ids: progressIds(v.ids ?? [], 100000) };
  });
  progressPut(out, p, 'extraDay', (x) => {
    const v = progressObject(x);
    return { d: progressDay(v.d), n: progressNumber(v.n, 0, 10000, true), pad: progressNumber(v.pad ?? 0, 0, 10000, true) };
  });
  progressPut(out, p, 'prSetup', (x) => {
    const v = progressObject(x), allowed = ['tc1', 'tc2', 'tc3', 'se'];
    const f = progressArray(v.f ?? allowed, (k) => { if (!allowed.includes(k)) invalidProgress(); return k; }, 4);
    const n = v.n ?? 6, src = v.src ?? 'rand';
    if (!f.length || new Set(f).size !== f.length || ![3, 6, 9, 12].includes(n) || !['rand', 'learned'].includes(src)) invalidProgress();
    return { f, n, src };
  });
  return out;
}

function validateProgressCard(value) {
  const c = progressObject(value), out = {};
  const numbers = { st: [0, 3, true], s: [0, 1e9], d: [0, 10], reps: [0, 1e9, true], lapses: [0, 1e9, true], scr: [0, 6, true] };
  for (const [key, [min, max, integer = false]] of Object.entries(numbers)) progressPut(out, c, key, (x) => progressNumber(x, min, max, integer));
  for (const key of ['due', 'last', 'u', 'intro', 'us', 'zh']) progressPut(out, c, key, progressTimestamp);
  progressPut(out, c, 'uq', progressFlag);
  if (out.st && !(out.s > 0 && out.d >= 1 && out.due !== undefined && out.last !== undefined && out.reps !== undefined)) invalidProgress();
  progressPut(out, c, 'day', progressDay);
  return out;
}

function validateProgressSessionItem(value) {
  const it = progressObject(value), out = {};
  const text = { e: 100, av: 100, c: 4000 };
  progressPut(out, it, 'i', progressKey);
  progressPut(out, it, 'ci', progressKey);
  for (const [key, max] of Object.entries(text)) progressPut(out, it, key, (x) => progressString(x, max));
  const enums = {
    k: ['mc_def2word', 'mc_en2zh', 'mc_zh2en', 'mc_syn', 'cloze_book', 'ai_cloze', 'type_meaning', 'zhan', 'unskip', 'pre', 'screen', 'learn', 'practice', 'drill'],
    pt: ['tc1', 'tc2', 'tc3', 'se'], o: ['skip', 'slow', 'known', 'learn'],
    from: ['mc_def2word', 'mc_en2zh', 'mc_zh2en', 'mc_syn', 'cloze_book', 'ai_cloze', 'type_meaning'],
  };
  for (const [key, allowed] of Object.entries(enums)) progressPut(out, it, key, (x) => { if (!allowed.includes(x)) invalidProgress(); return x; });
  progressPut(out, it, 't', progressTimestamp);
  progressPut(out, it, 'ms', (x) => progressNumber(x, 0, 30 * DAY));
  progressPut(out, it, 'g', (x) => progressNumber(x, 0, 4, true));
  progressPut(out, it, 's0', (x) => progressNumber(x, 0, 1e9));
  progressPut(out, it, 'd0', (x) => progressNumber(x, 0, 10));
  progressPut(out, it, 'r0', (x) => progressNumber(x, 0, 1));
  for (const key of ['ok', 'sch', 'cap', 'p', 'h', 'fl', 'us', 'hd', 'kn']) progressPut(out, it, key, progressFlag);
  if (out.k === undefined || out.t === undefined || out.i === undefined) invalidProgress();
  return out;
}
function validateProgressSession(value, sid = null) {
  const s = progressObject(value), id = progressId(s.sid ?? sid);
  if (sid != null && id !== sid) invalidProgress();
  const kinds = ['normal', 'quick', 'conf', 'trap', 'focus', 'screen', 'drill', 'practice'];
  if (!kinds.includes(s.kind)) invalidProgress();
  const out = { sid: id, date: progressDay(s.date), start: progressTimestamp(s.start), kind: s.kind, items: progressArray(s.items, validateProgressSessionItem, 20000) };
  progressPut(out, s, 'label', (x) => progressString(x, 200));
  return out;
}

function validateProgressSense(value) {
  const s = progressObject(value), out = { pos: progressString(s.pos ?? '', 80), zh: progressString(s.zh ?? '', 4000), en: progressString(s.en ?? '', 4000), ex: [] };
  if (Object.hasOwn(s, 'ex')) out.ex = progressArray(s.ex, (value) => {
    const e = progressObject(value), r = { en: progressString(e.en, 4000) };
    progressPut(r, e, 'zh', (x) => progressString(x, 4000));
    return r;
  }, 100);
  return out;
}
function validateProgressCustom(value, id = null) {
  const w = progressObject(value), wid = progressId(w.id ?? id);
  if (id != null && wid !== id) invalidProgress();
  const out = {
    id: wid, w: progressString(w.w, 120), tags: progressArray(w.tags, (x) => progressString(x, 40), 20),
    senses: progressArray(w.senses, validateProgressSense, 30), syn: progressArray(w.syn ?? [], (x) => progressString(x, 120), 100),
    ant: progressArray(w.ant ?? [], (x) => progressString(x, 120), 100), added: progressTimestamp(w.added),
  };
  if (!out.w || !out.senses.length || !out.tags.includes('custom')) invalidProgress();
  progressPut(out, w, 'u', progressTimestamp);
  return out;
}

function validateProgressNote(value) {
  const n = progressObject(value);
  return { items: progressArray(n.items, (value) => {
    const x = progressObject(value), out = { t: progressString(x.t, 600), src: x.src, at: progressTimestamp(x.at) };
    if (!['me', 'ai'].includes(out.src)) invalidProgress();
    progressPut(out, x, 'sk', (v) => progressString(v, 4081));
    progressPut(out, x, 'cid', progressId);
    return out;
  }, 1000), u: progressTimestamp(n.u) };
}

function validateProgressMessage(value) {
  const m = progressObject(value), out = { r: m.r, t: progressString(m.t, 200000), at: progressTimestamp(m.at) };
  if (!['u', 'a'].includes(m.r)) invalidProgress();
  progressPut(out, m, 'provider', (x) => progressString(x, 40));
  progressPut(out, m, 'img', (x) => progressNumber(x, 1, 20, true));
  progressPut(out, m, 'cut', progressFlag);
  progressPut(out, m, 'look', (x) => progressArray(x, (v) => progressString(v, 120), 100));
  return out;
}
function validateProgressChat(value, cid = null) {
  const c = progressObject(value), id = progressId(c.cid ?? cid);
  if (cid != null && id !== cid) invalidProgress();
  const out = {
    cid: id, title: progressString(c.title ?? '', 500), links: progressArray(c.links ?? [], (value) => {
      const l = progressObject(value);
      if (l.ext === true) return { w: progressString(l.w, 120), ext: true };
      const r = { id: progressId(l.id) }; progressPut(r, l, 'sk', (x) => progressString(x, 4081)); return r;
    }, 6), msgs: progressArray(c.msgs ?? [], validateProgressMessage, 2000), tier: c.tier ?? 'default',
    created: progressTimestamp(c.created), updated: progressTimestamp(c.updated),
  };
  if (!['quick', 'default', 'complex'].includes(out.tier)) invalidProgress();
  out.wids = [...new Set(out.links.filter((l) => l.id).map((l) => l.id))];
  progressPut(out, c, 'deleted', progressBoolean);
  progressPut(out, c, 'parts', (x) => progressNumber(x, 0, BACKUP_MAX_CHAT_PARTS, true));
  progressPut(out, c, 'archived', (x) => progressNumber(x, 0, 1e7, true));
  progressPut(out, c, 'summary', (x) => progressString(x, 10000));
  progressPut(out, c, 'sumTo', progressTimestamp);
  progressPut(out, c, 'item', (value) => {
    const x = progressObject(value), r = {};
    for (const key of ['stage', 'format', 'source', 'text', 'opts', 'key', 'clues', 'why', 'traps', 'picks']) progressPut(r, x, key, (v) => progressString(v, 30000));
    return r;
  });
  return out;
}
function validateProgressChatPart(value, cid = null, n = null) {
  const p = progressObject(value);
  const out = {
    cid: progressId(p.cid), n: progressNumber(p.n, 0, BACKUP_MAX_CHAT_PARTS - 1, true),
    msgs: progressArray(p.msgs, validateProgressMessage, 2000),
    from: progressTimestamp(p.from), to: progressTimestamp(p.to),
  };
  if ((cid != null && out.cid !== cid) || (n != null && out.n !== n)) invalidProgress();
  return out;
}

function validateProgressDiag(value) {
  if (value === null) return null;
  const d = progressObject(value), out = { summary: progressString(d.summary ?? '', 10000), patterns: progressArray(d.patterns ?? [], (value) => {
    const p = progressObject(value);
    return { title: progressString(p.title, 500), detail: progressString(p.detail, 5000), ids: progressIds(p.ids ?? [], 1000) };
  }, 100), focus: progressIds(d.focus ?? [], 1000), at: progressTimestamp(d.at) };
  return out;
}
function validateProgressDrillEntry(value) {
  const d = progressObject(value);
  const out = {
    ok: progressFlag(d.ok), t: progressTimestamp(d.t), ms: progressNumber(d.ms, 0, 30 * DAY),
    n: Object.hasOwn(d, 'n') ? progressNumber(d.n, 1, 1e7, true) : 1,
  };
  progressPut(out, d, 'p', (x) => x === null ? null : progressArray(x, (v) => v === null ? null : progressNumber(v, 0, 100, true), 10));
  progressPut(out, d, 'f', progressFlag);
  progressPut(out, d, 'fms', (x) => progressNumber(x, 0, 30 * DAY));
  progressPut(out, d, 'ft', progressTimestamp);
  return out;
}

const progressCollections = {
  cards: validateProgressCard, sessions: validateProgressSession, custom: validateProgressCustom,
  chats: validateProgressChat, notes: validateProgressNote, asked: progressTimestamp,
  lookups: times => progressArray(times, progressTimestamp, 6),
  drill: validateProgressDrillEntry,
  parts: (part, key) => {
    const cut = key.lastIndexOf('/');
    if (cut < 1 || !/^(0|[1-9]\d*)$/.test(key.slice(cut + 1))) invalidProgress();
    return validateProgressChatPart(part, key.slice(0, cut), Number(key.slice(cut + 1)));
  },
};

// File imports are atomic. For caches and cloud pulls, one damaged record must not hide its neighbors.
function validateProgressData(value, onInvalid) {
  const d = progressObject(value), out = {};
  for (const [key, validate] of Object.entries(progressCollections)) {
    if (key !== 'cards' && !Object.hasOwn(d, key)) continue;
    try { out[key] = progressRecord(d[key], validate, 100000, onInvalid, key === 'parts' ? null : key === 'notes' ? progressId : progressKey); }
    catch (err) { if (!onInvalid) throw err; onInvalid(key); out[key] = {}; }
  }
  for (const [key, validate] of [['prefs', validateProgressPrefs], ['diag', validateProgressDiag]]) {
    if (!Object.hasOwn(d, key)) continue;
    try { out[key] = validate(d[key]); }
    catch (err) { if (!onInvalid) throw err; onInvalid(key); }
  }
  return out;
}

function checkedLocalState(raw) {
  const clean = validateProgressData({ ...raw, cards: raw.cards || {}, parts: raw.partsQ || {} }, () => {});
  const { parts, ...progress } = clean;
  const out = { ...raw, ...progress, prefs: clean.prefs || { ...DEFAULT_PREFS }, diag: clean.diag ?? null, partsQ: parts };
  // Only requeue records that survived validation. Empty note lists remain valid deletion markers.
  for (const [flags, records] of [['dirty', 'cards'], ['dirtyS', 'sessions'], ['dirtyN', 'notes'], ['dirtyC', 'chats'], ['dirtyU', 'custom']]) {
    out[flags] = Object.create(null);
    for (const key of Object.keys(raw[flags] || {})) {
      if (Object.hasOwn(clean[records] || {}, key) && raw[flags][key]) out[flags][key] = 1;
    }
  }
  if (!clean.prefs) out.dirtyP = false;
  return out;
}

function checkedCloudProgress(path, data, onInvalid) {
  const parts = path.split('/'), id = parts.at(-1), collection = parts.slice(0, -1).join('/');
  switch (collection) {
    case 'me/cards/b': return { c: progressRecord(progressObject(data).c, validateProgressCard, 100000, onInvalid && (key => onInvalid(path, key))) };
    case 'me/logs/s': return validateProgressSession(data, id);
    case 'me/custom/w': return validateProgressCustom(data, id);
    case 'me/notes/w': progressId(id); return validateProgressNote(data);
    case 'me/chat/c': return validateProgressChat(data, id);
  }
  if (parts.length === 6 && parts.slice(0, 3).join('/') === 'me/chat/c' && parts[4] === 'p') {
    return progressCollections.parts(data, parts[3] + '/' + id);
  }
  switch (path) {
    case 'me/prefs': return validateProgressPrefs(data);
    case 'me/lookups': return { ids: progressRecord(progressObject(data).ids, progressCollections.lookups, 100000, onInvalid) };
    case 'me/chatwords': return { ids: progressRecord(progressObject(data).ids, progressTimestamp, 100000, onInvalid) };
    case 'me/drill': return { r: progressRecord(progressObject(data).r, progressCollections.drill, 100000, onInvalid) };
    default: return data;
  }
}
