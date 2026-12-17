// Staff group notifications (day summary, new-bill notice) against a FAKE LINE API.
// E2E_PG_URL=<disposable pg admin url> node --test e2e/line-notify.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startServer } from './harness.mjs';
import { startFakeLine, lineChat } from './fake-line.mjs';
import { businessClock } from '../line-attendance.js';
import { previousDay } from '../line-notify.js';

const SECRET = 'staff-bot-secret';
const G1 = 'C' + 'a'.repeat(32), U1 = 'U' + '1'.repeat(32);
let h, fake, say, staffId, staffName;
const until = async (fn, ms = 5000) => { for (let i = 0; i < ms / 100; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
async function paidBill(amount) {
  const t = (await h.request('/api/tickets', { assigned_user_id: staffId })).body;
  await h.request(`/api/tickets/${t.id}/custom-item`, { name: 'fixture', quoted_price: amount, minutes: 30 });
  assert.equal((await h.request(`/api/tickets/${t.id}/payments`, { method: 'cash', amount })).body.status, 'closed');
  return t.id;
}
const dm = (day) => { const [, m, d] = day.split('-'); return `${Number(d)}/${Number(m)}`; };

before(async () => {
  fake = await startFakeLine({ memberCount: 4 });
  h = await startServer({ env: {
    LINE_API_BASE: fake.base, LINE_STAFF_CHANNEL_SECRET: SECRET, LINE_STAFF_CHANNEL_ACCESS_TOKEN: 'staff-bot-token',
    SETTINGS_ENC_KEY: randomBytes(32).toString('base64'), LINE_TICK_MS: '200', LINE_AUTO_CHECKOUT_AT: '00:00',
  } });
  ({ say } = lineChat({ base: h.base, fake, secret: SECRET }));
  ({ id: staffId, name: staffName } = (await h.db.query("SELECT id, name FROM app_user WHERE role='staff' AND store_id=1 LIMIT 1")).rows[0]);
  await h.request('/api/attendance/check-in', { user_id: staffId });
  // Yesterday's sale exists BEFORE notifications are switched on, so the 02:00
  // fallback has something to send for yesterday.
  const y = await paidBill(500);
  await h.db.query("UPDATE payment SET created_at = created_at - interval '1 day' WHERE ticket_id=$1", [y]);
  const gcode = (await h.request('/api/platform/line/bind-code', { kind: 'group' })).body;
  assert.match(await say(gcode.command, { group: G1, user: U1 }), /ผูกกลุ่ม/);
  const scode = (await h.request('/api/platform/line/bind-code', { kind: 'staff', user_id: staffId })).body;
  assert.match(await say(scode.command, { group: G1, user: U1 }), /ผูก LINE/);
});
after(async () => { await h?.close(); await fake?.close(); });

test('notifications off: สรุปยอด ignored, no pushes', async () => {
  assert.equal(await say('สรุปยอด', { group: G1, user: U1 }), null);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fake.pushes().length, 0);
});

test('02:00 fallback pushes the yesterday summary once, silently, counted per member', async () => {
  assert.equal((await h.request('/api/platform/features', { features: { line_attendance: true, line_notify: true } }, 'PUT')).status, 200);
  assert.ok(await until(() => fake.pushes().length >= 1));
  await new Promise((r) => setTimeout(r, 800));
  const p = fake.pushes();
  assert.equal(p.length, 1);
  assert.equal(p[0].body.to, G1);
  assert.equal(p[0].body.notificationDisabled, true);
  assert.ok(p[0].retryKey);
  const yesterday = previousDay(businessClock().day);
  assert.equal(p[0].body.messages[0].text, `📊 สรุปยอด ${dm(yesterday)}\n1 บิล · ฿500\n  ${staffName} 1 บิล ฿500`);
  assert.equal((await h.request('/api/platform')).body.staff_bot.quota.recipients, 4); // per member
});

test('สรุปยอด replies today, revenue hidden when the owner turns it off', async () => {
  await paidBill(100); await paidBill(250);
  const today = businessClock().day;
  assert.equal(await say('สรุปยอด', { group: G1, user: U1 }), `📊 สรุปยอด ${dm(today)}\n2 บิล · ฿350\n  ${staffName} 2 บิล ฿350`);
  assert.equal((await h.request('/api/platform/notify', { summary_revenue: false }, 'PUT')).status, 200);
  const hidden = await say('สรุปยอด', { group: G1, user: U1 });
  assert.ok(!hidden.includes('฿')); assert.match(hidden, /2 บิล/);
  await h.request('/api/platform/notify', { summary_revenue: true }, 'PUT');
});

test('new-bill notice is opt-in, pushed to the group with a retry key, never blocks the bill', async () => {
  const before = fake.pushes().length;
  const quiet = (await h.request('/api/tickets', {})).body;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fake.pushes().length, before);
  assert.equal((await h.request('/api/platform/notify', { new_ticket: true }, 'PUT')).status, 200);
  assert.equal((await h.request('/api/platform')).body.notify.new_ticket, true);
  const member = (await h.request('/api/members', { name: 'พลอย' })).body.id;
  const t = (await h.request('/api/tickets', { member_id: member, assigned_user_id: staffId })).body;
  assert.ok(await until(() => fake.pushes().length > before));
  const p = fake.pushes().at(-1);
  assert.equal(p.body.to, G1);
  assert.equal(p.body.messages[0].text, `🆕 คิวใหม่ บิล #${t.id} · พลอย · ช่าง ${staffName}`);
  assert.ok(p.retryKey);
  assert.ok(quiet.id < t.id);
  await h.request('/api/platform/notify', { new_ticket: false }, 'PUT');
});

test('last check-out gets the day summary in the same reply, once per day', async () => {
  assert.match(await say('เข้างาน', { group: G1, user: U1 }), /เข้างาน/);
  const out = await say('ออกงาน', { group: G1, user: U1 });
  assert.ok(Array.isArray(out) && out.length === 2, JSON.stringify(out));
  assert.match(out[0], /ออกงานแล้ว/);
  assert.match(out[1], /^📊 สรุปยอด .*\n2 บิล · ฿350/);
  await say('เข้างาน', { group: G1, user: U1 });
  const again = await say('ออกงาน', { group: G1, user: U1 });
  assert.equal(typeof again, 'string'); // summary already sent today
  assert.match(again, /ออกงานแล้ว/);
});

test('summary only counts this store and skips voided bills', async () => {
  const other = (await h.db.query("INSERT INTO store(name) VALUES ('foreign') RETURNING id")).rows[0].id;
  const loc = (await h.db.query("INSERT INTO location(store_id,name,is_default) VALUES ($1,'x',true) RETURNING id", [other])).rows[0].id;
  const ft = (await h.db.query("INSERT INTO ticket(store_id,status,location_id) VALUES ($1,'closed',$2) RETURNING id", [other, loc])).rows[0].id;
  await h.db.query("INSERT INTO payment(ticket_id,payment_seq,method,amount,status) VALUES ($1,1,'cash',9999,'success')", [ft]);
  const v = await paidBill(1000);
  await h.db.query('UPDATE ticket SET voided_at=now() WHERE id=$1', [v]);
  assert.match(await say('สรุปยอด', { group: G1, user: U1 }), /\n2 บิล · ฿350\n/);
});
