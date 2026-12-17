// New-bill notice to the staff group, against a FAKE LINE API.
// E2E_PG_URL=<disposable pg admin url> node --test e2e/line-notify.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startServer } from './harness.mjs';
import { startFakeLine, lineChat } from './fake-line.mjs';

const SECRET = 'staff-bot-secret';
const G1 = 'C' + 'a'.repeat(32), U1 = 'U' + '1'.repeat(32);
let h, fake, say, staffId, staffName;
const until = async (fn, ms = 5000) => { for (let i = 0; i < ms / 100; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const settle = () => new Promise((r) => setTimeout(r, 400));

before(async () => {
  fake = await startFakeLine({ memberCount: 4 });
  h = await startServer({ env: {
    LINE_API_BASE: fake.base, LINE_STAFF_CHANNEL_SECRET: SECRET, LINE_STAFF_CHANNEL_ACCESS_TOKEN: 'staff-bot-token',
    SETTINGS_ENC_KEY: randomBytes(32).toString('base64'), LINE_TICK_MS: '200',
  } });
  ({ say } = lineChat({ base: h.base, fake, secret: SECRET }));
  ({ id: staffId, name: staffName } = (await h.db.query("SELECT id, name FROM app_user WHERE role='staff' AND store_id=1 LIMIT 1")).rows[0]);
  await h.request('/api/attendance/check-in', { user_id: staffId });
  const gcode = (await h.request('/api/platform/line/bind-code', { kind: 'group' })).body;
  assert.match(await say(gcode.command, { group: G1, user: U1 }), /ผูกกลุ่ม/);
});
after(async () => { await h?.close(); await fake?.close(); });

test('new-bill notice is off by default, even with LINE notifications on', async () => {
  assert.equal((await h.request('/api/platform')).body.notify.new_ticket, false);
  await h.request('/api/tickets', {}); await settle();
  assert.equal(fake.pushes().length, 0);
  assert.equal((await h.request('/api/platform/features', { features: { line_notify: true } }, 'PUT')).status, 200);
  await h.request('/api/tickets', {}); await settle();
  assert.equal(fake.pushes().length, 0);
});

test('opted in: one push per bill to the group, retry key, counted per member', async () => {
  assert.equal((await h.request('/api/platform/notify', { new_ticket: true }, 'PUT')).status, 200);
  assert.equal((await h.request('/api/platform')).body.notify.new_ticket, true);
  const member = (await h.request('/api/members', { name: 'พลอย' })).body.id;
  const t = (await h.request('/api/tickets', { member_id: member, assigned_user_id: staffId })).body;
  assert.ok(await until(() => fake.pushes().length === 1));
  const p = fake.pushes()[0];
  assert.equal(p.body.to, G1);
  assert.equal(p.body.messages[0].text, `🆕 คิวใหม่ บิล #${t.id} · พลอย · ช่าง ${staffName}`);
  assert.ok(p.retryKey);
  const quota = (await h.request('/api/platform')).body.staff_bot.quota;
  assert.equal(quota.recipients, 4); assert.equal(quota.store_recipients, 4);
});

test('store cap reached: bill still created, no push, nothing counted', async () => {
  await h.db.query('UPDATE line_push_usage_store SET recipients = 148 WHERE store_id=1'); // +4 > 150
  const before = fake.pushes().length;
  const r = await h.request('/api/tickets', {});
  assert.equal(r.status, 200); assert.ok(r.body.id);
  await settle();
  assert.equal(fake.pushes().length, before);
  assert.equal((await h.request('/api/platform')).body.staff_bot.quota.store_recipients, 148);
});

test('turning it off stops the notice', async () => {
  await h.db.query('UPDATE line_push_usage_store SET recipients = 4 WHERE store_id=1');
  await h.request('/api/platform/notify', { new_ticket: false }, 'PUT');
  const before = fake.pushes().length;
  await h.request('/api/tickets', {}); await settle();
  assert.equal(fake.pushes().length, before);
});
