// Regression checks for imported-deck startup, portable backups and interrupted analytics writes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createSample } from '../runtime/ai.js';
import { createStore } from '../runtime/supabase.js';
import { fakeClient } from './fake_supabase.mjs';

const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const TEST_USER = '00000000-0000-4000-8000-000000000001';
const progressSrc = readFileSync(new URL('../progress.js', import.meta.url), 'utf8');
const chatSrc = readFileSync(new URL('../chat.js', import.meta.url), 'utf8');
const practiceSrc = readFileSync(new URL('../practice.js', import.meta.url), 'utf8');
const sourceSection = (source, from, to) => {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
};
const section = (from, to) => sourceSection(src, from, to);
const chatSection = (from, to) => sourceSection(chatSrc, from, to);

// Deferred scripts execute while readyState is interactive. A cached deck resolves immediately,
// so boot must wait for practice.js rather than relying on a network fetch to yield long enough.
for (const readyState of ['loading', 'interactive', 'complete']) {
  let booted = 0, practiceReady = readyState === 'complete';
  const events = new Map();
  vm.runInNewContext(src.slice(src.indexOf("if (document.readyState")), {
    document: { readyState, addEventListener: (name, fn) => events.set(name, fn) },
    boot() { assert.ok(practiceReady, 'practice definitions must exist before boot'); booted++; },
  });
  if (readyState !== 'complete') {
    assert.equal(booted, 0);
    practiceReady = true;
    events.get('DOMContentLoaded')();
  }
  assert.equal(booted, 1);
}

// Private word records are available only for selected links and exact words in the current request.
{
  const words = [
    { id: 'linked', w: 'linked' }, { id: 'quokka', w: 'quokka' },
    { id: 'private', w: 'sere' }, { id: 'cat', w: 'cat' },
    ...Array.from({ length: 16 }, (_, i) => ({ id: `term${i}`, w: `term${i}` })),
  ];
  const lookedUp = [];
  const c = {
    S: { words, byId: new Map(words.map((w) => [w.id, w])) },
    ensureMw: async (id) => { lookedUp.push(id); }, sleepMs: async () => {},
    wordContext: (id) => `private context for ${id}`,
  };
  vm.createContext(c);
  vm.runInContext([
    chatSrc.match(/^const CHAT_MAX_WORD_RECORDS = .*$/m)[0],
    chatSection('const normalizeWord', '// ---------- context and tools ----------'),
    chatSection('function wordBankTool', 'function chatTools'),
  ].join('\n'), c);
  const request = 'Compare QUOKKA with concatenate and 𐐀cat𐐀. ' + Array.from({ length: 16 }, (_, i) => `term${i}`).join(' ');
  const access = vm.runInContext('chatWordAccess', c)({ links: [{ id: 'linked' }] }, request);
  assert.equal(access.get('linked'), 'linked', 'selected links remain available');
  assert.equal(access.get('quokka'), 'quokka', 'exact current-request words remain available');
  assert.equal(access.has('sere'), false, 'unmentioned records are excluded');
  assert.equal(access.has('cat'), false, 'ASCII and Unicode word substrings are excluded');
  assert.equal(access.size, 12, 'private records are capped per request');
  const found = new Set(), tool = vm.runInContext('wordBankTool', c)(found, access);
  const denied = 'word is not authorized for this request';
  assert.equal(await tool.execute({ word: 'sere' }), denied);
  assert.equal(await tool.execute({ word: 'missing' }), denied, 'unknown and unauthorized words disclose the same result');
  assert.deepEqual(lookedUp, [], 'denied words never reach private context lookup');
  assert.equal(await tool.execute({ word: ' QUOKKA ' }), 'private context for quokka');
  assert.equal(await tool.execute({ word: 'linked' }), 'private context for linked');
  assert.deepEqual(lookedUp, ['quokka', 'linked'], 'authorized records retain normal lookup behavior');
}

// Provider-directed calls have a request-wide cap while ordinary tool continuation remains available.
{
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const response = (events) => ({ ok: true, body: new ReadableStream({ start(controller) {
    for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    controller.enqueue(encoder.encode('data: [DONE]\n\n')); controller.close();
  } }) });
  try {
    let executed = 0;
    const oneCall = { choices: [{ finish_reason: 'tool_calls', delta: { tool_calls: [
      { index: 0, id: 'call0', function: { name: 'word_bank', arguments: '{}' } },
    ] } }] };
    const answer = { choices: [{ finish_reason: 'stop', delta: { content: 'ok' } }] };
    const ordinaryResponses = [response([oneCall]), response([answer])];
    globalThis.fetch = async () => ordinaryResponses.shift();
    const ordinary = createSample({ base: 'https://ai.invalid', model: 'test', key: 'test' });
    const result = await ordinary('hello', { tools: [{ name: 'word_bank', execute: async () => { executed++; return 'allowed'; } }] });
    assert.equal(result.text, 'ok');
    assert.equal(executed, 1, 'ordinary tool continuation still executes');

    let cumulativeExecuted = 0;
    const calls = (count, prefix) => ({ choices: [{ finish_reason: 'tool_calls', delta: {
      tool_calls: Array.from({ length: count }, (_, index) => ({ index, id: `${prefix}${index}`, function: { name: 'word_bank', arguments: '{}' } })),
    } }] });
    const cumulativeResponses = [response([calls(7, 'first')]), response([calls(6, 'second')])];
    globalThis.fetch = async () => cumulativeResponses.shift();
    const cumulative = createSample({ base: 'https://ai.invalid', model: 'test', key: 'test' });
    await assert.rejects(cumulative('hello', { tools: [{ name: 'word_bank', execute: async () => { cumulativeExecuted++; return 'allowed'; } }] }), /Too many tool calls/);
    assert.equal(cumulativeExecuted, 7, 'later rounds cannot exceed the request-wide call cap');

    const excessiveCalls = Array.from({ length: 13 }, (_, index) => ({
      index, id: `call${index}`, function: { name: 'word_bank', arguments: '{}' },
    }));
    globalThis.fetch = async () => response([{ choices: [{ finish_reason: 'tool_calls', delta: { tool_calls: excessiveCalls } }] }]);
    const excessive = createSample({ base: 'https://ai.invalid', model: 'test', key: 'test' });
    await assert.rejects(excessive('hello', { tools: [{ name: 'word_bank', execute: async () => { executed++; } }] }), /Too many tool calls/);
    assert.equal(executed, 1, 'an oversized call batch executes no tools');
  } finally { globalThis.fetch = originalFetch; }
}

// Local, cross-tab, cloud and backup merges share the same daily limit contract.
{
  const prefs = vm.runInNewContext(section('function restoredPrefs(', 'function freshLocal(') + '\nrestoredPrefs', {
    DEFAULT_PREFS: { dailyNew: 50 },
  });
  for (const dailyNew of [0, 75, 300]) assert.equal(prefs({ dailyNew }).dailyNew, dailyNew);
  for (const dailyNew of ['75', -1, 1.5, 301, null]) {
    const restored = prefs({ dailyNew, autoNew: false });
    assert.equal(restored.dailyNew, 50);
    assert.equal(restored.autoNew, false);
  }
}

// A backup must carry imported study material, not just card ids pointing into another device's list.
{
  const values = new Map(); let failValue;
  const localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { if (value === failValue) throw new Error('quota'); values.set(key, value); },
    removeItem: key => values.delete(key),
  };
  const deck = { name: 'Imported animals', words: [{ id: 'quokka', w: 'quokka', senses: [{ en: 'a small marsupial', zh: '短尾矮袋鼠' }] }] };
  const questionSet = { items: [{ id: 'q1', sec: 1, n: 1, type: 'tc1', text: 'A ____ rests.', blanks: [{ options: ['quokka', 'wombat', 'koala', 'wallaby', 'bilby'], answer: 0 }] }] };
  values.set('deck', JSON.stringify(deck)); values.set('questions', JSON.stringify(questionSet));
  const c = { APP_ID: 'retentide', DECK_KEY: 'deck', DRILLS_KEY: 'questions', localStorage,
    S: { data: deck, db: null, L: { cards: { quokka: { s: 3, u: 10 } }, sessions: {}, chats: {} } } };
  vm.createContext(c);
  vm.runInContext([
    progressSrc,
    sourceSection(practiceSrc, 'const DRILL_LIMITS', 'const hasDrills'),
    src.match(/^const MAX_WORD_LIST = .*$/m)[0],
    src.match(/^const slugId = .*$/m)[0],
    section('function normalizeDeck(', 'const slugId ='),
    section('async function backupData(', 'async function exportProgress('),
    section('function restoreBackupMaterials(', '// Each archived part'),
  ].join('\n'), c);
  const backup = JSON.parse(JSON.stringify(await c.backupData()));
  assert.equal(backup.v, 3);
  assert.deepEqual(backup.deck, deck);
  assert.deepEqual(backup.questionSet, questionSet);
  values.clear(); c.S.data = { words: [] }; c.S.drills = { stale: true };
  c.restoreBackupMaterials(backup);
  assert.equal(c.S.data.words[0].id, 'quokka');
  assert.equal(JSON.parse(values.get('questions')).items[0].id, 'q1');
  assert.equal(c.S.drills, null, 'loaded question cache must be invalidated');
  const oldSet = { items: [{ id: 'q1', type: 'tc1', text: 'A ____ rests.', blanks: [{ options: ['quokka'], answer: 0 }] }] };
  assert.throws(() => c.normalizeDrillSet(oldSet), /invalid_questions/);
  c.restoreBackupMaterials({ questionSet: oldSet });
  const recovered = JSON.parse(values.get('questions')).items[0];
  assert.deepEqual([recovered.sec, recovered.n, recovered.blanks], [1, 1, oldSet.items[0].blanks]);
  const snapshot = JSON.stringify([...values]);
  c.restoreBackupMaterials({ v: 2, cards: {} });
  assert.equal(JSON.stringify([...values]), snapshot, 'legacy backups preserve active material');
  assert.throws(() => c.restoreBackupMaterials({ deck: { words: [] } }));
  assert.equal(JSON.stringify([...values]), snapshot);
  assert.throws(() => c.restoreBackupMaterials({ questionSet: { items: [{ ...questionSet.items[0], sec: '1' }] } }), /invalid_questions/);
  assert.equal(JSON.stringify([...values]), snapshot);
  const newQuestions = { items: [{ ...questionSet.items[0], id: 'q2', n: 2, text: 'Another ____.' }] };
  failValue = JSON.stringify(c.normalizeDrillSet(newQuestions));
  assert.throws(() => c.restoreBackupMaterials({ deck: { ...deck, name: 'Replacement' }, questionSet: newQuestions }), /quota/);
  assert.equal(JSON.stringify([...values]), snapshot, 'failed restore rolls back material writes');
}

// Backup chat archives must be validated before merge work or local state changes.
{
  const local = { cards: {}, custom: {}, sessions: {}, prefs: { u: 0 }, notes: {}, lookups: {}, asked: {},
    chats: { old: { cid: 'old', updated: 5, parts: 0 } }, dirtyC: {}, partsQ: {}, diag: null, drill: {} };
  const c = { DAY: 864e5, S: { L: local }, DEFAULT_PREFS: {}, markDirty() {}, cstamp: () => 0, mergeLookups: () => false, mergeDrill: () => false };
  vm.createContext(c);
  vm.runInContext([
    progressSrc,
    src.match(/^const BACKUP_MAX_CHAT_PARTS = .*$/m)[0],
    section('function validateBackupChatParts(', '// Item-by-item merge'),
    section('function mergeIntoLocal(', 'function resetInOtherTab('),
  ].join('\n'), c);

  const valid = { cards: {}, chats: { c1: { cid: 'c1', created: 1, updated: 2, parts: 2 }, old: { cid: 'old', created: 1, updated: 2, parts: 1 } }, parts: {
    'c1/0': { cid: 'c1', n: 0, from: 1, to: 1, msgs: [{ r: 'u', at: 1, t: 'first' }] },
    'c1/1': { cid: 'c1', n: 1, from: 1, to: 1, msgs: [{ r: 'u', at: 1, t: 'second' }] },
    'old/0': { cid: 'old', n: 0, from: 1, to: 1, msgs: [{ r: 'u', at: 1, t: 'stale' }] },
  } };
  const merged = c.mergeIntoLocal(c.readBackupProgress(valid));
  assert.equal(merged.nc, 1);
  assert.deepEqual(Object.keys(local.partsQ).sort(), ['c1/0', 'c1/1'], 'valid archived chat parts remain importable');
  assert.equal(local.chats.old.updated, 5, 'older chat metadata and archive parts stay local');

  for (const parts of [-1, 1.5, Infinity, 1e100, 1001, '2']) {
    const before = JSON.stringify(local);
    assert.throws(() => c.readBackupProgress({ cards: {}, chats: { bad: { updated: 3, parts } }, parts: {} }), /invalid_chat_parts/);
    assert.equal(JSON.stringify(local), before, 'invalid part counts fail before mutating local progress');
  }
  assert.throws(() => c.readBackupProgress({ cards: {}, chats: { bad: { updated: 3, parts: 1 } }, parts: {
    'bad/1': { cid: 'bad', n: 1, msgs: [] },
  } }), /invalid_chat_part/, 'part indexes must stay within the declared archive');
}

// A failed reviews write must remain pending in the actual upload loop and retry without duplicate rows.
{
  const base = fakeClient(); let fail = true;
  const client = { from: table => table === 'reviews' && fail ? {
    upsert: async () => ({ error: { message: 'temporary analytics outage' } }),
  } : base.from(table) };
  const db = createStore(client, TEST_USER);
  const items = [1, 2].map(n => ({ e: 'event' + n, t: n, i: 'quokka', k: 'mc_en2zh', ok: 1, g: 3 }));
  await assert.rejects(db.doc('me/logs/s/s1').set({ items }), e => e.code === 'unavailable');
  assert.equal(base.tables.documents.get('me/logs/s/s1').data.items.length, 2);
  const timers = [], states = [];
  const c = { S: { db, readOnly: false, L: {
    dirty: {}, dirtyS: { s1: 1 }, sessions: { s1: { items: items.slice(0, 1) } }, dirtyP: false,
    dirtyC: {}, dirtyN: {}, dirtyU: {}, partsQ: {}, dirtyA: false, dirtyL: false, dirtyDr: false,
  } }, pushTimer: null, navigator: { onLine: true }, window: { vocabRuntime: {} },
  setSync: s => states.push(s), handleSyncError: () => states.push('offline'), saveLocal() {},
  clearTimeout() {}, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } };
  vm.createContext(c);
  vm.runInContext(section('let pushing = false', 'function handleSyncError('), c);
  await c.push();
  assert.equal(c.S.L.dirtyS.s1, 1, 'failed analysis upload stays queued');
  assert.equal(states.at(-1), 'offline');
  assert.equal(timers[0].ms, 1000);
  fail = false; await timers[0].fn();
  assert.equal(c.S.L.dirtyS.s1, undefined);
  assert.equal(states.at(-1), 'ok');
  assert.equal(base.tables.reviews.size, 2, 'retry projects the merged document, including the longer stored log');
  await db.doc('me/logs/s/s1').set({ items });
  assert.equal(base.tables.reviews.size, 2, 'retry never duplicates events');
}
// Backups and cloud records must agree with formats actually written by the app.
{
  const c = vm.createContext({ DAY: 864e5, DEFAULT_PREFS: { dailyNew: 50 }, BACKUP_MAX_CHAT_PARTS: 1000 });
  vm.runInContext([progressSrc, section('function restoredPrefs(', 'function freshLocal('),
    section('function validateBackupChatParts(', '// Item-by-item merge')].join('\n'), c);
  const card = { st: 2, s: 4, d: 3, reps: 1, last: 1, due: 2, u: 1 };
  const note = { items: [{ t: 'Study <tags> as text', sk: 'n.|' + 'x'.repeat(240), src: 'me', at: 2 }], u: 2 };
  const backup = { cards: { constructor: card, newWord: { st: 0, intro: 1, u: 1 } },
    drill: { 'practice/1': { p: [0, null], t: 1, ms: 100, ok: 0 } }, notes: { newWord: note } };
  const restored = c.readBackupProgress(backup);
  assert.deepEqual(JSON.parse(JSON.stringify(restored.cards)), backup.cards);
  assert.deepEqual(JSON.parse(JSON.stringify(restored.notes.newWord)), note);
  assert.deepEqual(Array.from(restored.drill['practice/1'].p), [0, null]);
  assert.equal(restored.drill['practice/1'].n, 1);
  assert.throws(() => c.readBackupProgress({ ...backup, cards: { wrong: { st: 2 } } }), /invalid_progress/);
  assert.throws(() => c.readBackupProgress({ ...backup, prefs: { boost: 'invalid list' } }), /invalid_progress/);
  const cached = c.checkedLocalState({ ...backup, cards: { ...backup.cards, broken: { st: 2, s: 'bad' } },
    dirty: { constructor: 1, broken: 1 } });
  assert.equal(cached.cards.constructor.s, 4);
  assert.equal(cached.dirty.broken, undefined);
  assert.equal(cached.dirty.constructor, 1);
  const bad = [];
  const bucket = c.checkedCloudProgress('me/cards/b/b01', { c: { good: card, bad: { st: 1 } } },
    (path, id) => bad.push([path, id]));
  assert.deepEqual(Object.keys(bucket.c), ['good']);
  assert.deepEqual(bad, [['me/cards/b/b01', 'bad']]);
  assert.throws(() => c.checkedCloudProgress('me/logs/s/one', { sid: 'two' }), /invalid_progress/);
}

// Older schemas still sync; destructive requests must identify the account and receive a reset marker.
{
  const calls = [];
  const client = {
    async rpc(name, args) {
      calls.push([name, args]);
      return name === 'progress_generation' ? { error: { code: 'PGRST202' } } : { data: 'fresh-marker' };
    },
  };
  const db = createStore(client, TEST_USER);
  assert.equal(await db.getGeneration(), undefined);
  assert.equal(await db.erase(), 'fresh-marker');
  assert.deepEqual(calls, [['progress_generation', { expected_user_id: TEST_USER }], ['erase_progress', { expected_user_id: TEST_USER }]]);
  client.rpc = async () => ({ error: { message: 'account_changed' } });
  await assert.rejects(() => db.erase(), /account_changed/);
}

// A signed-in account can be erased only after the server has acknowledged that account's reset.
{
  const state = { notes: { cat: { items: [] } } };
  const values = new Map([['progress', JSON.stringify(state)], ['deck', 'imported material']]);
  let reloaded = false;
  const c = vm.createContext({
    LS_KEY: 'progress', S: { L: state, db: null }, pushTimer: null, saveTimer: null, clearTimeout,
    window: { vocabRuntime: { account: { id: TEST_USER }, frozen: false } },
    location: { reload() { reloaded = true; } }, freshLocal: () => ({ notes: {} }),
    localStorage: { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) },
    saveLocal() {}, schedulePush() {}, toast() {}, L: (_zh, en) => en,
  });
  vm.runInContext(section('function resetInOtherTab(', '// ---------- deck'), c);
  await c.resetAll();
  assert.equal(c.S.L, state, 'unavailable cloud connection preserves local progress');
  c.S.db = { erase: async () => { throw new Error('account_changed'); } };
  await c.resetAll();
  assert.equal(c.S.L, state);
  assert.equal(reloaded, false);
  c.S.db.erase = async () => 'new-generation';
  await c.resetAll();
  assert.deepEqual(JSON.parse(values.get('progress')), { notes: {}, generation: 'new-generation' });
  assert.equal(values.get('deck'), 'imported material');
  assert.ok(reloaded && c.window.vocabRuntime.frozen);
}

console.log('release regression checks passed');
