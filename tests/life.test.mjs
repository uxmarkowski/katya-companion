import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LifeEngine, dayKey, midnight, validateEffect } from '../life.mjs';
import { katya } from '../public/persona.js';

const HOUR = 3600000;
const TZ = 'Europe/Simferopol';
const start = Date.parse('2026-12-29T09:30:00+03:00');
const neutral = { moodDelta: 0, summary: 'Обычная реплика.', changes: [] };
const reply = async () => ({ content: 'Давай разберёмся.', sources: [] });
function engineAt(at = start, options = {}) {
  let time = at;
  const engine = new LifeEngine({ now: () => time, random: () => .1, followUpRandom: () => .9, timeZone: TZ, analyze: async () => neutral, ...options });
  return { engine, setTime: value => { time = value; } };
}
const message = (id, text = 'Привет') => ({ messageId: id, text });

test('hourly schedule covers today and tomorrow, immutable personality, public DTO hides scripts', async () => {
  const { engine } = engineAt();
  const status = await engine.getStatus();
  assert.equal(status.mood.value, 3);
  assert.equal(status.currentActivity.title, 'Прогулка перед работой');
  for (const day of Object.values(status.plans)) {
    assert.equal(day.items.length, 24);
    for (let i = 1; i < day.items.length; i++) assert.equal(day.items[i].startsAt, day.items[i - 1].endsAt);
    assert.ok(day.items.every(p => ['work', 'rest', 'chores'].includes(p.category)));
  }
  assert.ok(engine.state.plans.every(p => p.scenario.outcomes.length === 3));
  const serialized = JSON.stringify(status);
  for (const key of ['scenario', 'selected', 'outcomes', 'probability', 'story', 'refusalRoll', 'inbox', 'details']) assert.ok(!serialized.includes(`"${key}"`), key);
  assert.ok(Object.isFrozen(katya.character));
  assert.throws(() => { katya.character.summary = 'Другая личность'; }, TypeError);
});

test('scenario selection is precomputed at 50/25/25 boundaries and never rerolled by polling', async () => {
  for (const [roll, selected] of [[0, 0], [.4999, 0], [.5, 1], [.7499, 1], [.75, 2], [.9999, 2]]) {
    let calls = 0;
    const { engine, setTime } = engineAt(start, { random: () => { calls++; return roll; } });
    await engine.getStatus();
    const first = engine.state.plans.find(p => p.startsAt <= start && p.endsAt > start);
    assert.equal(first.scenario.selected, selected);
    const previousCalls = calls;
    await engine.getStatus(); await engine.getStatus();
    assert.equal(calls, previousCalls);
    setTime(first.endsAt);
    await engine.getStatus();
    const completed = engine.state.events.find(e => e.planId === first.id);
    assert.equal(completed.story, first.scenario.outcomes[selected].story);
  }
});

test('all three elapsed activities are applied before a later user message; cursors and future basis are current', async () => {
  let moodSeenByAnalyzer;
  const { engine, setTime } = engineAt(start, { analyze: async ({ status }) => { moodSeenByAnalyzer = status.mood.value; return { moodDelta: -1, summary: 'Резкая реплика.', changes: [] }; } });
  await engine.getStatus();
  const elapsed = engine.state.plans.filter(p => p.status === 'scheduled').sort((a, b) => a.endsAt - b.endsAt).slice(0, 3);
  elapsed[1].scenario.selected = 1;
  elapsed[2].scenario.selected = 2;
  setTime(start + 3 * HOUR);
  const result = await engine.respond(message('message-after-three'), reply);
  assert.deepEqual(engine.state.events.slice(0, 3).map(e => e.planId), elapsed.map(p => p.id));
  assert.equal(engine.state.events[3].type, 'user-message');
  assert.equal(moodSeenByAnalyzer, 3); // 3 -> 3 -> 2 -> 3 before user influence.
  assert.equal(result.life.mood.value, 2);
  assert.equal(result.life.synchronization.lastCompletedPlanId, elapsed[2].id);
  assert.equal(result.life.synchronization.lastUserMessageId, 'message-after-three');
  for (const p of engine.state.plans.filter(p => p.status === 'scheduled')) assert.equal(p.basis.eventSequence, 4);
});

test('failed message processing blocks chronology; retry processes every earlier message in order', async () => {
  let failing = true;
  const analyzed = [];
  const { engine, setTime } = engineAt(start, { analyze: async ({ text }) => {
    analyzed.push(text);
    if (failing) throw new Error('Temporary provider error');
    return { moodDelta: text === 'Первое' ? -1 : 1, summary: text, changes: [] };
  } });
  await assert.rejects(engine.respond(message('first-message', 'Первое'), reply));
  setTime(start + 3 * HOUR);
  const stale = await engine.getStatus();
  assert.equal(stale.synchronization.caughtUp, false);
  assert.equal(engine.state.events.length, 0);
  failing = false;
  const result = await engine.respond(message('second-message', 'Второе'), reply);
  assert.deepEqual(engine.state.events.map(e => e.type), ['user-message', 'plan-completed', 'plan-completed', 'plan-completed', 'user-message']);
  assert.deepEqual(analyzed, ['Первое', 'Первое', 'Второе']);
  assert.equal(result.life.mood.value, 3);
  assert.equal(result.life.synchronization.caughtUp, true);
});

test('cached replies, API failures and retries apply a message exactly once', async () => {
  let analyses = 0;
  let generations = 0;
  const { engine } = engineAt(start, { analyze: async () => { analyses++; return { moodDelta: -1, summary: 'Обида.', changes: [] }; } });
  const generate = async () => { generations++; if (generations === 1) throw new Error('Reply unavailable'); return reply(); };
  await assert.rejects(engine.respond(message('same-message'), generate));
  const second = await engine.respond(message('same-message'), generate);
  const third = await engine.respond(message('same-message'), generate);
  assert.equal(analyses, 1);
  assert.equal(generations, 2);
  assert.equal(second.life.mood.value, 2);
  assert.equal(third.content, second.content);
  assert.equal(engine.state.events.filter(e => e.type === 'user-message').length, 1);
  await assert.rejects(engine.respond(message('same-message', 'Другой текст'), reply), error => error.status === 409);
});

test('refusal is exactly 30% at mood 1; encouragement is applied BEFORE refusal sampling', async () => {
  let roll = .1;
  const { engine } = engineAt(start, { random: () => roll, analyze: async ({ text }) => ({ moodDelta: text === 'Обидеть' ? -2 : text === 'Поддержать' ? 2 : 0, summary: text, changes: [] }) });
  await engine.getStatus();
  await engine.respond(message('insult-message', 'Обидеть'), reply);
  let refused = 0;
  for (let i = 0; i < 100; i++) {
    roll = (i + .5) / 100;
    const result = await engine.respond(message(`neutral-${i}`), reply);
    if (result.content.includes('нет сил')) refused++;
  }
  assert.equal(refused, 30);
  roll = .01;
  const support = await engine.respond(message('support-message', 'Поддержать'), reply);
  assert.equal(support.life.mood.value, 3);
  assert.equal(support.content, 'Давай разберёмся.');
  const noRefusal = await engine.respond(message('after-support'), reply);
  assert.equal(noRefusal.content, 'Давай разберёмся.');
});

test('persuasion changes a current or future slot with a fresh hidden script; completed slots cannot change', async () => {
  let selectedId;
  const { engine } = engineAt(start, { analyze: async () => ({ moodDelta: 1, summary: 'Уговорил отдохнуть.', changes: [{ planId: selectedId, category: 'rest', title: 'Прогулка вместе', details: 'Катя отложила макеты, чтобы погулять и поговорить.' }] }) });
  const initial = await engine.getStatus();
  selectedId = initial.plans.today.items.find(p => p.category === 'work').id;
  const old = engine.state.plans.find(p => p.id === selectedId);
  const oldScript = cloneScript(old.scenario);
  const result = await engine.respond(message('persuade-message'), reply);
  assert.equal(old.status, 'cancelled');
  const replacement = engine.state.plans.find(p => p.replacesId === selectedId);
  assert.equal(replacement.title, 'Прогулка вместе');
  assert.ok(replacement.scenario.outcomes[0].story.includes('Катя отложила макеты'));
  assert.deepEqual(old.scenario, oldScript);
  assert.ok(result.life.plans.today.items.some(p => p.id === replacement.id));
  assert.ok(!result.life.plans.today.items.some(p => p.id === selectedId));
  assert.equal(replacement.basis.lastUserMessageId, 'persuade-message');
});
function cloneScript(value) { return structuredClone(value); }

test('hidden outcomes can change later plans and are disclosed to reply context only AFTER completion', async () => {
  const { engine, setTime } = engineAt(Date.parse('2026-12-29T10:30:00+03:00'));
  await engine.getStatus();
  const work = engine.state.plans.find(p => p.startsAt <= engine.state.cursorAt && p.endsAt > engine.state.cursorAt);
  work.scenario.selected = 1;
  const secret = work.scenario.outcomes[1].story;
  assert.ok(!engine.replyContext().includes(secret));
  setTime(work.endsAt);
  const status = await engine.getStatus();
  assert.equal(status.mood.value, 2);
  assert.ok(engine.replyContext().includes(secret));
  assert.ok(status.plans.today.items.some(p => p.title === 'Пауза после непростого разговора'));
  assert.ok(!JSON.stringify(status).includes(secret));
});

test('downtime across several midnights replays every hour, and generation validates event/message cursors', async () => {
  const { engine, setTime } = engineAt();
  await engine.getStatus();
  await engine.respond(message('before-downtime'), reply);
  const target = Date.parse('2027-01-01T10:30:00+03:00');
  setTime(target);
  const status = await engine.getStatus();
  const completed = engine.state.events.filter(e => e.type === 'plan-completed');
  assert.equal(completed.length, 73);
  assert.equal(new Set(completed.map(e => e.planId)).size, 73);
  assert.ok(completed.every((e, i) => i === 0 || e.at > completed[i - 1].at));
  assert.equal(status.plans.today.date, '2027-01-01');
  assert.equal(status.plans.tomorrow.date, '2027-01-02');
  assert.equal(status.plans.today.items.length, 24);
  assert.equal(status.synchronization.lastUserMessageId, 'before-downtime');
  for (const check of engine.state.planningChecks.filter(c => c.at > start)) {
    const preceding = engine.state.events.filter(e => e.sequence <= check.eventSequence);
    assert.equal(check.lastCompletedPlanId, preceding.filter(e => e.type === 'plan-completed').at(-1)?.planId || null);
    assert.equal(check.lastUserMessageId, preceding.filter(e => e.type === 'user-message').at(-1)?.messageId || null);
  }
  const count = engine.state.events.length;
  await engine.getStatus();
  assert.equal(engine.state.events.length, count);
});

test('server restart preserves selected scripts, message ids, mood, and cached replies', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'katya-life-'));
  const filePath = join(directory, 'state.json');
  try {
    const { engine } = engineAt(start, { filePath, analyze: async () => ({ moodDelta: 1, summary: 'Поддержка.', changes: [] }) });
    const first = await engine.respond(message('persistent-message'), reply);
    const bytes = await readFile(filePath, 'utf8');
    const second = engineAt(start, { filePath, random: () => { throw new Error('Must not reroll'); }, analyze: async () => { throw new Error('Must not reapply'); } }).engine;
    const repeated = await second.respond(message('persistent-message'), async () => { throw new Error('Must not regenerate'); });
    assert.equal(repeated.content, first.content);
    assert.equal(repeated.life.mood.value, 4);
    assert.equal(second.state.events.length, 1);
    assert.deepEqual(JSON.parse(bytes).plans, second.state.plans);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('concurrent messages serialize their effects in acceptance order', async () => {
  const effects = [];
  const { engine } = engineAt(start, { analyze: async ({ text, status }) => { await Promise.resolve(); effects.push([text, status.mood.value]); return { moodDelta: text === 'первое' ? -1 : 1, summary: text, changes: [] }; } });
  const [first, second] = await Promise.all([
    engine.respond(message('concurrent-first', 'первое'), reply), engine.respond(message('concurrent-second', 'второе'), reply),
  ]);
  assert.deepEqual(effects, [['первое', 3], ['второе', 2]]);
  assert.equal(first.life.mood.value, 2);
  assert.equal(second.life.mood.value, 3);
});

test('calendar uses local dates; effect validation prevents changing character or injecting arbitrary plan data', () => {
  const at = Date.parse('2026-12-29T22:30:00Z');
  assert.equal(dayKey(at, TZ), '2026-12-30');
  assert.equal(midnight('2026-12-30', TZ), Date.parse('2026-12-29T21:00:00Z'));
  assert.throws(() => validateEffect({ moodDelta: 5, summary: '', changes: [] }));
  assert.throws(() => validateEffect({ moodDelta: 0, summary: '', changes: [{ planId: 'x', category: 'other', title: 'x', details: '' }] }));
  const effect = validateEffect({ ...neutral, character: 'Override' });
  assert.ok(!('character' in effect));
});

test('message exactly at midnight follows the last completed hour and is included when building the new horizon', async () => {
  const { engine, setTime } = engineAt(Date.parse('2026-12-29T23:30:00+03:00'));
  await engine.getStatus();
  setTime(Date.parse('2026-12-30T00:00:00+03:00'));
  const result = await engine.respond(message('midnight-message'), reply);
  assert.deepEqual(engine.state.events.map(e => e.type), ['plan-completed', 'user-message']);
  assert.equal(result.life.plans.tomorrow.date, '2026-12-31');
  const generated = engine.state.planningChecks.find(c => c.date === '2026-12-31');
  assert.equal(generated.lastUserMessageId, 'midnight-message');
  assert.equal(generated.lastCompletedPlanId, engine.state.events[0].planId);
});

test('invalid attempts to change past slots do not partially change mood or mark the message as processed', async () => {
  let planId;
  const { engine } = engineAt(start, { analyze: async () => ({ moodDelta: 2, summary: 'Попытка изменить прошлое.', changes: [{ planId, category: 'rest', title: 'Отменить прошлое', details: 'Невозможное изменение.' }] }) });
  const initial = await engine.getStatus();
  planId = initial.plans.today.items[0].id;
  await assert.rejects(engine.respond(message('invalid-past-message'), reply));
  assert.equal(engine.state.mood, 3);
  assert.equal(engine.state.lastUserMessageId, null);
  assert.equal(engine.state.inbox[0].applied, false);
});

test('a current activity can be interrupted without executing its old hidden outcome', async () => {
  let planId;
  const { engine, setTime } = engineAt(start, { analyze: async () => ({ moodDelta: 0, summary: 'Перенесли прогулку домой.', changes: [{ planId, category: 'chores', title: 'Приготовить чай', details: 'Катя вернулась домой и ставит чайник.' }] }) });
  const initial = await engine.getStatus();
  planId = initial.currentActivity.id;
  const old = engine.state.plans.find(p => p.id === planId);
  old.scenario.selected = 1;
  const result = await engine.respond(message('interrupt-current-message'), reply);
  assert.equal(result.life.currentActivity.title, 'Приготовить чай');
  setTime(old.endsAt);
  await engine.getStatus();
  assert.ok(!engine.state.events.some(e => e.planId === old.id));
  assert.equal(engine.state.events.filter(e => e.type === 'plan-completed').length, 1);
});
