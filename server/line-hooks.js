// LINE event hooks called by the webhooks in index.js → CRM booking (crm.js).
// /line/webhook/:code (shop OA, customers) calls onCustomerEvent for every
// event; /line/staff/webhook (owo staff bot) calls onStaffGroupEvent for group
// events attendance did not consume. Interface agreed on work:lazy-pos-crm.
import { crm } from './crm.js';

// Customer 1:1 events on the shop OA (after signature verified).
// ctx = { storeId, q, audit, client, reply(msg), staffPush(storeId, locationId, messages, retryKeyName) }
export async function onCustomerEvent(ctx, ev) {
  return crm.handleCustomerEvent(ctx, ev);
}

// owo staff bot events in a bound staff group that attendance didn't consume.
// ctx = { storeId, locationId|null, groupId, staffUser:{id,name}|null, q, audit, reply(msg), staffPush }
// → true when handled ("ยืนยัน #123" / "ปฏิเสธ #123").
export async function onStaffGroupEvent(ctx, ev) {
  return crm.handleStaffGroupEvent(ctx, ev);
}
