import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupSleepPlans } from '../public/schedule.js';
const plan = (start, title = 'Сон', status = 'scheduled') => ({ id: String(start), startsAt: start, endsAt: start + 1, title, status, category: 'rest' });
test('sleep becomes one range, preserves current state and source hourly events', () => {
  const plans = [plan(0, 'Сон', 'completed'), plan(1, 'Сон', 'active'), plan(2), plan(3, 'Завтрак'), plan(4)];
  const before = structuredClone(plans);
  assert.deepEqual(groupSleepPlans(plans).map(p => [p.startsAt, p.endsAt, p.status]), [[0, 3, 'active'], [3, 4, 'scheduled'], [4, 5, 'scheduled']]);
  assert.deepEqual(plans, before);
});
test('sleep ranges with a gap stay separate; future sleep stays upcoming', () => {
  assert.equal(groupSleepPlans([plan(0), plan(2)]).length, 2);
  assert.equal(groupSleepPlans([plan(0), plan(1)])[0].status, 'scheduled');
  assert.equal(groupSleepPlans([plan(0,'Сон','before-start'),plan(1,'Сон','completed')])[0].status,'completed');
});
