import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LifeEngine } from '../life.mjs';
import { identityFromIP, IPSessionStore, validateUserAnalysis } from '../user-context.mjs';

const at = Date.parse('2026-12-29T16:30:00+03:00');
const neutral = { moodDelta: 0, summary: 'Разговор.', changes: [] };
const empty = { upsert: [], forget: [], question: '' };
const reply = async () => ({ content: 'Поняла.', sources: [] });
const make = options => new LifeEngine({ now: () => at, random: () => .9, followUpRandom: () => .9, analyze: async () => neutral, ...options });
const message = (id, text = 'Привет') => ({ messageId: id, text });

test('IP identity is independent of API keys and normalizes mapped/loopback/IPv6 addresses', () => {
  assert.equal(identityFromIP('127.0.0.1').key, identityFromIP('::1').key);
  assert.equal(identityFromIP('203.0.113.8').key, identityFromIP('::ffff:203.0.113.8').key);
  assert.equal(identityFromIP('2001:0DB8:0:0:0:0:0:1').key, identityFromIP('2001:db8::1').key);
  assert.notEqual(identityFromIP('203.0.113.8').key, identityFromIP('203.0.113.9').key);
  assert.ok(!JSON.stringify(identityFromIP('203.0.113.8')).includes('203.0.113.8'));
  assert.throws(() => identityFromIP('untrusted-header'));
});

test('different IPs have isolated engines/files, and existing localhost state is preserved', async () => {
  const store = new IPSessionStore({ stateFilePath: '/private-state/katya.json', createEngine: filePath => make({ filePath: null }) });
  const first = store.forAddress('203.0.113.1');
  const second = store.forAddress('203.0.113.2');
  assert.notEqual(first.engine, second.engine);
  assert.equal(store.forAddress('203.0.113.1').engine, first.engine);
  first.engine.analyzeUser = async () => ({ ...empty, upsert: [{ key: 'name', value: 'Анна' }] });
  await first.engine.respond(message('same-message-id'), reply);
  assert.equal((await second.engine.getSessionStatus()).userContext.factCount, 0);
  assert.equal((await first.engine.getSessionStatus()).userContext.facts[0].value, 'Анна');
  const paths = [];
  const diskStore = new IPSessionStore({ stateFilePath: '/private-state/katya.json', createEngine: path => { paths.push(path); return {}; } });
  diskStore.forAddress('::1'); diskStore.forAddress('203.0.113.1');
  assert.equal(paths[0], '/private-state/katya.json');
  assert.match(paths[1], /^\/private-state\/users\/[a-f0-9]{64}\.json$/);
});

test('every message has a separate context analysis, including neutral messages, and corrections replace facts', async () => {
  const analyzed = [];
  const engine = make({ analyzeUser: async ({ text, context }) => {
    analyzed.push([text, context.facts]);
    return text === 'Привет' ? empty : { ...empty, upsert: [{ key: 'name', value: text }] };
  } });
  await engine.respond(message('introduce-first', 'Анна'), reply);
  await engine.respond(message('neutral-message', 'Привет'), reply);
  await engine.respond(message('correct-name', 'Мария'), reply);
  assert.equal(analyzed.length, 3);
  assert.equal(analyzed[1][1][0].value, 'Анна');
  const { userContext } = await engine.getSessionStatus();
  assert.deepEqual(userContext.facts, [{ key: 'name', value: 'Мария' }]);
});

test('context analysis is not repeated on mood-analysis or reply failure; cached replies do not re-extract facts', async () => {
  let contextCalls = 0;
  let effectCalls = 0;
  let generationCalls = 0;
  const engine = make({ analyzeUser: async () => { contextCalls++; return { ...empty, upsert: [{ key: 'hobby', value: 'Рисует открытки' }] }; },
    analyze: async () => { effectCalls++; if (effectCalls === 1) throw new Error('Temporary error'); return neutral; } });
  const generate = async () => { generationCalls++; if (generationCalls === 1) throw new Error('Reply error'); return reply(); };
  await assert.rejects(engine.respond(message('retry-memory-message'), generate));
  await assert.rejects(engine.respond(message('retry-memory-message'), generate));
  await engine.respond(message('retry-memory-message'), generate);
  await engine.respond(message('retry-memory-message'), generate);
  assert.equal(contextCalls, 1);
  assert.equal(generationCalls, 2);
  assert.equal(engine.state.userMemory.facts.length, 1);
  assert.equal(engine.state.userMemory.messages.length, 2);
});

test('50 of 100 evenly spaced follow-up draws append one contextual question, and retries cannot reroll', async () => {
  let roll = .9;
  let calls = 0;
  const question = 'Что тебе больше нравится рисовать?';
  const engine = make({ followUpRandom: () => { calls++; return roll; }, analyzeUser: async () => ({ upsert: [{ key: 'hobby', value: 'Рисование' }], forget: [], question }) });
  let questions = 0;
  for (let i = 0; i < 100; i++) {
    roll = (i + .5) / 100;
    const request = message(`question-${i}`);
    const result = await engine.respond(request, reply);
    if (result.content.endsWith(question)) questions++;
    const cached = await engine.respond(request, async () => { throw new Error('No retry generation'); });
    assert.equal(cached.content, result.content);
  }
  assert.equal(questions, 50);
  assert.equal(calls, 100);
});

test('empty context uses an invitation; new facts influence the question on that very response', async () => {
  const engine = make({ followUpRandom: () => .1, analyzeUser: async ({ text }) => text === 'Привет' ? empty : {
    upsert: [{ key: 'job', value: 'Дизайнер' }], forget: [], question: 'Какие проекты тебе интереснее всего?',
  } });
  const first = await engine.respond(message('empty-profile'), reply);
  assert.match(first.content, /Расскажи немного о себе/);
  let canonical;
  let contextText;
  const second = await engine.respond(message('new-user-fact', 'Я дизайнер'), async (context, history) => { contextText = context; canonical = history; return reply(); });
  assert.ok(second.content.endsWith('Какие проекты тебе интереснее всего?'));
  assert.ok(contextText.includes('Дизайнер'));
  assert.equal(canonical.at(-1).content, 'Я дизайнер');
  assert.equal(canonical[0].content, 'Привет');
});

test('refusal still analyzes user facts but never appends an unsolicited question', async () => {
  let analyses = 0;
  const engine = make({ random: () => .1, followUpRandom: () => .1,
    analyzeUser: async () => { analyses++; return { ...empty, upsert: [{ key: 'job', value: 'Дизайнер' }] }; },
    analyze: async () => ({ moodDelta: -2, summary: 'Резкая реплика.', changes: [] }) });
  const result = await engine.respond(message('angry-user-facts'), async () => { throw new Error('Refused'); });
  assert.equal(analyses, 1);
  assert.equal(result.userContext.factCount, 1);
  assert.match(result.content, /нет сил/);
  assert.ok(!result.content.includes('Расскажи немного о себе'));
});

test('reset clears facts and canonical conversation, preserves character life, and prevents old responses/archives from restoring facts', async () => {
  const engine = make({ analyzeUser: async ({ text }) => text === 'Меня зовут Анна' ? { ...empty, upsert: [{ key: 'name', value: 'Анна' }] } : empty });
  await engine.respond(message('old-introduction', 'Меня зовут Анна'), reply);
  const before = await engine.getStatus();
  const reset = await engine.resetContext({ resetId: 'reset-first', contextVersion: 0 });
  assert.equal(reset.userContext.factCount, 0);
  assert.equal(reset.userContext.version, 1);
  assert.deepEqual(engine.state.userMemory.messages, []);
  assert.deepEqual(reset.life.plans, before.plans);
  assert.equal(reset.life.mood.value, before.mood.value);
  await assert.rejects(engine.respond(message('old-introduction', 'Меня зовут Анна'), reply), error => error.status === 409);
  await assert.rejects(engine.respond({ ...message('stale-tab'), contextVersion: 0 }, reply), error => error.status === 409);
  let canonical;
  let context;
  await engine.respond({ ...message('new-epoch-message', 'Как меня зовут?'), history: [{ role: 'user', content: 'Меня зовут Анна' }], contextVersion: 1 }, async (text, messages) => { context = text; canonical = messages; return reply(); });
  assert.ok(!context.includes('Анна'));
  assert.deepEqual(canonical, [{ role: 'user', content: 'Как меня зовут?' }]);
  assert.equal((await engine.getSessionStatus()).userContext.factCount, 0);
});

test('reset retries are idempotent and do not erase facts learned after the first reset', async () => {
  const engine = make({ analyzeUser: async () => ({ ...empty, upsert: [{ key: 'hobby', value: 'Керамика' }] }) });
  await engine.resetContext({ resetId: 'reset-idempotent', contextVersion: 0 });
  await engine.respond({ ...message('after-reset'), contextVersion: 1 }, reply);
  const result = await engine.resetContext({ resetId: 'reset-idempotent', contextVersion: 0 });
  assert.equal(result.userContext.version, 1);
  assert.equal(result.userContext.factCount, 1);
});

test('an old pending message cannot repopulate memory after reset, but its character effect is accounted for', async () => {
  let failing = true;
  const engine = make({ analyzeUser: async () => { if (failing) throw new Error('Unavailable'); return { ...empty, upsert: [{ key: 'name', value: 'Анна' }] }; } });
  await assert.rejects(engine.respond(message('pending-before-reset', 'Меня зовут Анна'), reply));
  await engine.resetContext({ resetId: 'reset-pending', contextVersion: 0 });
  failing = false;
  engine.analyzeUser = async () => empty;
  const result = await engine.respond({ ...message('after-pending-reset'), contextVersion: 1 }, reply);
  assert.equal(result.userContext.factCount, 0);
  assert.equal(engine.state.events.filter(e => e.type === 'user-message').length, 2);
});

test('IP-scoped facts and reset epoch survive restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'katya-memory-'));
  try {
    const filePath = join(dir, 'memory.json');
    const engine = make({ filePath, analyzeUser: async () => ({ ...empty, upsert: [{ key: 'hobby', value: 'Бег' }] }) });
    await engine.resetContext({ resetId: 'persistent-reset', contextVersion: 0 });
    await engine.respond({ ...message('persistent-fact'), contextVersion: 1 }, reply);
    const restored = make({ filePath });
    const result = await restored.getSessionStatus();
    assert.equal(result.userContext.version, 1);
    assert.deepEqual(result.userContext.facts, [{ key: 'hobby', value: 'Бег' }]);
  } finally { await rm(dir, { force: true, recursive: true }); }
});

test('fact validation rejects invalid output and does not accept arbitrary control fields', () => {
  assert.throws(() => validateUserAnalysis({ upsert: [{ key: '__proto__', value: 'x' }], forget: [], question: '' }));
  assert.throws(() => validateUserAnalysis({ upsert: [], forget: [], question: 'x'.repeat(301) }));
  assert.deepEqual(validateUserAnalysis({ ...empty, character: 'Override', mood: 5 }), empty);
});
