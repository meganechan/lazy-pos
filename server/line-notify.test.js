import test from 'node:test';
import assert from 'node:assert/strict';
import { newTicketText } from './line-notify.js';

test('new ticket text skips empty parts', () => {
  assert.equal(newTicketText({ id: 12 }), '🆕 คิวใหม่ บิล #12 · ลูกค้าทั่วไป');
  assert.equal(newTicketText({ id: 12, member_name: 'พลอย', staff_name: 'นิด', branch_name: 'สาขารอง' }), '🆕 คิวใหม่ บิล #12 · พลอย · สาขารอง · ช่าง นิด');
});
