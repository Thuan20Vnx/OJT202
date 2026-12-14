import { badRequest } from '../../utils/http.js';

// Older drafts retain their explicit total budget. New forms send hoursPerPerson.
export function normalizePlanBudget(input) {
  if (input.hoursPerPerson == null) return input;
  if (!Number.isInteger(input.people) || input.people < 1 || input.people > 50) throw badRequest('Nhập số người từ 1 đến 50 để tính giờ mỗi người');
  if (!Number.isFinite(input.hoursPerPerson) || input.hoursPerPerson < 1 || input.hoursPerPerson > 5000) throw badRequest('Giờ mỗi người phải từ 1 đến 5000');
  const maxHours = Math.round(input.people * input.hoursPerPerson * 100) / 100;
  if (maxHours > 5000) throw badRequest('Tổng ngân sách kế hoạch không được vượt 5000 giờ');
  return { ...input, maxHours, budgetBasis: 'per-person' };
}

export function assertPersonalPlanBudget(input, items, eligible) {
  if (input?.hoursPerPerson == null) return;
  const byPerson = new Map();
  for (const item of items) {
    if (!eligible.has(item.assignee)) throw badRequest('Chọn người nhận hợp lệ cho từng việc để kiểm tra giới hạn giờ mỗi người');
    byPerson.set(item.assignee, (byPerson.get(item.assignee) || 0) + (item.estimateHours ?? 0));
  }
  for (const hours of byPerson.values()) {
    if (hours > input.hoursPerPerson + 1e-9) throw badRequest(`Có người được giao ${Number(hours.toFixed(2))} giờ, vượt giới hạn ${input.hoursPerPerson} giờ/người. Hãy phân công lại trước khi duyệt.`);
  }
}
