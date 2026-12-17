import test from 'node:test';
import assert from 'node:assert/strict';
import { summaryMessage, newTicketText, previousDay } from './line-notify.js';
import { parseCommand } from './line-attendance.js';

const main = { name: 'สาขาหลัก', revenue: 1350, bills: 3, staff: [{ name: 'นิด', bills: 2, amount: 1000 }, { name: 'หน่อย', bills: 1, amount: 350 }] };
const second = { name: 'สาขารอง', revenue: 0, bills: 0, staff: [] };

test('single branch summary: no branch heading, revenue when allowed', () => {
  assert.equal(summaryMessage('2026-12-17', [main], true),
    '📊 สรุปยอด 17/12\n3 บิล · ฿1,350\n  นิด 2 บิล ฿1,000\n  หน่อย 1 บิล ฿350');
});

test('counts only when revenue hidden; multi-branch has headings and a total', () => {
  const hidden = summaryMessage('2026-12-17', [main, second], false);
  assert.ok(!hidden.includes('฿'));
  assert.match(hidden, /สาขาหลัก: 3 บิล/); assert.match(hidden, /สาขารอง: 0 บิล/);
  assert.match(summaryMessage('2026-12-17', [main, second], true), /รวม 3 บิล · ฿1,350$/);
});

test('new ticket text skips empty parts', () => {
  assert.equal(newTicketText({ id: 12 }), '🆕 คิวใหม่ บิล #12 · ลูกค้าทั่วไป');
  assert.equal(newTicketText({ id: 12, member_name: 'พลอย', staff_name: 'นิด', branch_name: 'สาขารอง' }), '🆕 คิวใหม่ บิล #12 · พลอย · สาขารอง · ช่าง นิด');
});

test('previous day crosses month/year', () => {
  assert.equal(previousDay('2027-01-01'), '2026-12-31');
  assert.equal(previousDay('2026-03-01'), '2026-02-28');
});

test('สรุปยอด command', () => {
  assert.deepEqual(parseCommand(' สรุปยอด '), { kind: 'summary' });
});
