import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePlanBudget, assertPersonalPlanBudget } from '../src/services/ai/plan-budget.js';
import { validateAgentPlan } from '../src/services/ai/contracts.js';

test('plan budget: four people at sixty hours each means 240 total; stored legacy totals retain their meaning', () => {
  assert.deepEqual(normalizePlanBudget({ people: 4, hoursPerPerson: 60, maxHours: 1 }), { people: 4, hoursPerPerson: 60, maxHours: 240, budgetBasis: 'per-person' });
  const legacy = { people: 4, maxHours: 60 };
  assert.equal(normalizePlanBudget(legacy), legacy);
  for (const input of [{ hoursPerPerson: 60 }, { people: 0, hoursPerPerson: 60 }, { people: 4, hoursPerPerson: Infinity }, { people: 50, hoursPerPerson: 101 }]) assert.throws(() => normalizePlanBudget(input));
});

test('plan budget: reject one overloaded person even when the entire team remains below its total budget', () => {
  const input = normalizePlanBudget({ people: 4, hoursPerPerson: 60 });
  const eligible = new Set(['a', 'b', 'c', 'd']);
  assert.throws(() => assertPersonalPlanBudget(input, [{ assignee: 'a', estimateHours: 40 }, { assignee: 'a', estimateHours: 30 }], eligible), /vượt giới hạn 60/);
  assert.doesNotThrow(() => assertPersonalPlanBudget(input, [{ assignee: 'a', estimateHours: 40 }, { assignee: 'b', estimateHours: 30 }], eligible));
  assert.throws(() => assertPersonalPlanBudget(input, [{ assignee: null, estimateHours: 20 }], eligible), /người nhận hợp lệ/);
  assert.throws(() => assertPersonalPlanBudget(input, [{ assignee: 'outsider', estimateHours: 20 }], eligible), /người nhận hợp lệ/);
  assert.doesNotThrow(() => assertPersonalPlanBudget({ maxHours: 60 }, [{ assignee: null, estimateHours: 20 }], eligible));
});

test('plan budget: agent submissions use the same derived team budget', () => {
  const body = { goal: 'Làm giao diện đăng nhập', people: 4, hoursPerPerson: 60, items: [{ title: 'Thiết kế form', description: 'Form đăng nhập', acceptanceCriteria: ['Nhập và kiểm tra email'], estimateHours: 50 }] };
  const plan = validateAgentPlan(body, 'Asia/Ho_Chi_Minh');
  assert.equal(plan.maxHours, 240);
  assert.equal(plan.hoursPerPerson, 60);
});
