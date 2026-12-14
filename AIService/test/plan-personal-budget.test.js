import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localPlan } from '../src/features/planner.js';

test('personal budget: local plan splits 240 hours into tasks each assignable within a 60-hour limit', () => {
  for (const goal of ['Xây dựng chức năng đăng nhập', 'Làm website quản lý dự án', 'Tích hợp thanh toán VNPay']) {
    const items = localPlan({ goal, people: 4, hoursPerPerson: 60, maxHours: 240, members: [], deadline: null });
    assert.ok(items.length >= 5 && items.length <= 15);
    assert.ok(items.every((item) => item.estimateHours > 0 && item.estimateHours <= 60));
    assert.ok(items.reduce((sum, item) => sum + item.estimateHours, 0) <= 240 + 1e-9);
  }
});
