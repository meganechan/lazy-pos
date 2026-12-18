// LINE attendance via the owo staff bot, against a FAKE LINE API (no network).
// E2E_PG_URL=<disposable pg admin url> node --test e2e/line-attendance.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHmac, randomBytes } from 'node:crypto';
import { startServer } from './harness.mjs';
import { businessClock } from '../line-attendance.js';
import { retryKeyFor } from '../adapters/line.js';

const STAFF_SECRET = 'staff-bot-secret';
const SHOP_SECRET = 'shop-oa-secret-do-not-leak';
const G1 = 'C' + 'a'.repeat(32), G2 = 'C' + 'b'.repeat(32), G3 = 'C' + 'c'.repeat(32);
const U1 = 'U' + '1'.repeat(32), U2 = 'U' + '2'.repeat(32);

// ---- fake LINE API ----
const calls = [];
const acceptedRetryKeys = new Set();
const fake = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const call = { method: req.method, path: req.url, auth: req.headers.authorization, retryKey: req.headers['x-line-retry-key'], body: body ? JSON.parse(body) : null };
  calls.push(call);
  res.setHeader('content-type', 'application/json');
  if (req.url.endsWith('/members/count')) return res.end(JSON.stringify({ count: 3 }));
  if (req.url === '/v2/bot/message/push' && call.retryKey) {
    if (acceptedRetryKeys.has(call.retryKey)) { res.statusCode = 409; return res.end('{}'); }
    acceptedRetryKeys.add(call.retryKey);
  }
  res.end('{}');
});
const replies = () => calls.filter((c) => c.path === '/v2/bot/message/reply');
const pushes = () => calls.filter((c) => c.path === '/v2/bot/message/push');

let h, staffId, base, mainLoc, secondLoc;
const sign = (secret, raw) => createHmac('sha256', secret).update(raw).digest('base64');
async function webhook(path, events, secret = STAFF_SECRET) {
  const raw = JSON.stringify({ destination: 'x', events });
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': sign(secret, raw) }, body: raw });
  return r.status;
}
let seq = 0;
const text = (t, { group = G1, user = U1 } = {}) => ({
  type: 'message', webhookEventId: 'ev' + (seq + 1), replyToken: 'rt' + (++seq), timestamp: Date.now(), mode: 'active',
  source: group ? { type: 'group', groupId: group, ...(user ? { userId: user } : {}) } : { type: 'user', userId: user },
  message: { type: 'text', id: String(seq), text: t },
});
async function say(t, opts) {
  const n = replies().length;
  assert.equal(await webhook('/line/staff/webhook', [text(t, opts)]), 200);
  if (replies().length === n) return null;
  const msg = replies().at(-1).body.messages[0];
  return msg.type === 'text' && !msg.quickReply ? msg.text : msg;
}
const until = async (fn, ms = 5000) => { for (let i = 0; i < ms / 100; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

before(async () => {
  fake.listen(0, '127.0.0.1'); await once(fake, 'listening');
  h = await startServer({ env: {
    LINE_API_BASE: `http://127.0.0.1:${fake.address().port}`,
    LINE_STAFF_CHANNEL_SECRET: STAFF_SECRET, LINE_STAFF_CHANNEL_ACCESS_TOKEN: 'staff-bot-token',
    SETTINGS_ENC_KEY: randomBytes(32).toString('base64'),
    LINE_TICK_MS: '200', LINE_AUTO_CHECKOUT_AT: '00:00',
  } });
  base = h.base;
  staffId = (await h.db.query("SELECT id FROM app_user WHERE role='staff' AND store_id=1 LIMIT 1")).rows[0].id;
  // RM example: main branch open every day but Wednesday; second branch also
  // open today (opening a few minutes ago, so the morning post is due now).
  const c = businessClock();
  const [hh, mm] = c.hhmm.split(':').map(Number);
  const m = Math.max(0, hh * 60 + mm - 5);
  const openNow = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const hours = Object.fromEntries([0, 1, 2, 4, 5, 6].map((d) => [String(d), { open: '11:00', close: null }]));
  hours[String(c.weekday)] = { open: openNow, close: null };
  mainLoc = (await h.request('/api/locations')).body.find((l) => l.is_default);
  assert.equal((await h.request(`/api/locations/${mainLoc.id}`, { name: 'สาขาหลัก', hours }, 'PUT')).status, 200);
  const second = await h.request('/api/locations', { name: 'สาขารอง', hours: { [String(c.weekday)]: { open: openNow } }});
  assert.equal(second.status, 200); secondLoc = second.body;
});
after(async () => { await h?.close(); fake.close(); });

test('existing data lands in a default location; signature is enforced', async () => {
  assert.equal((await h.db.query('SELECT count(*)::int n FROM location WHERE store_id=1 AND is_default')).rows[0].n, 1);
  assert.equal(await webhook('/line/staff/webhook', [], 'wrong-secret'), 401);
  assert.equal(await webhook('/line/staff/webhook', []), 200); // LINE "verify"
  const t = (await h.request('/api/tickets', {})).body;
  assert.equal((await h.db.query('SELECT location_id FROM ticket WHERE id=$1', [t.id])).rows[0].location_id, mainLoc.id);
});

test('unbound group is ignored; a shop code cannot bind a group', async () => {
  assert.equal(await say('เข้างาน'), null);
  assert.equal(await say('ผูกกลุ่ม LAZY01'), null);
  assert.equal((await h.db.query('SELECT count(*)::int n FROM line_staff_group')).rows[0].n, 0);
});

test('group bind code: single use, expires', async () => {
  const expired = (await h.request('/api/platform/line/bind-code', { kind: 'group' })).body;
  await h.db.query("UPDATE line_bind_code SET expires_at = now() - interval '1 minute' WHERE code=$1", [expired.code]);
  assert.match(await say(expired.command), /หมดอายุ/);
  const code = (await h.request('/api/platform/line/bind-code', { kind: 'group' })).body;
  assert.match(code.command, /^ผูกกลุ่ม \d{4}$/);
  assert.match(await say(code.command), /ผูกกลุ่มนี้เป็นกลุ่มช่างแล้ว/);
  assert.match(await say(code.command, { group: G2 }), /หมดอายุ/); // reuse
  assert.deepEqual((await h.db.query('SELECT group_id, store_id FROM line_staff_group')).rows, [{ group_id: G1, store_id: 1 }]);
});

test('4-digit codes: 5 wrong tries in a group → that group and user are held off for 15 min', async () => {
  const G9 = 'C' + '9'.repeat(32); const U9 = 'U' + '9'.repeat(32);
  const live = new Set((await h.db.query('SELECT code FROM line_bind_code WHERE used_at IS NULL AND expires_at > now()')).rows.map((r) => r.code));
  const wrong = ['0001', '0002', '0003', '0004', '0005', '0006', '0007'].filter((c) => !live.has(c)).slice(0, 5);
  for (const c of wrong) assert.match(await say(`ผูกกลุ่ม ${c}`, { group: G9, user: U9 }), /ไม่ถูกต้อง/);
  const good = (await h.request('/api/platform/line/bind-code', { kind: 'group' })).body;
  assert.match(await say(good.command, { group: G9, user: U9 }), /ผิดหลายครั้ง/); // even a right code waits
  assert.equal((await h.db.query('SELECT count(*)::int n FROM line_staff_group WHERE group_id=$1', [G9])).rows[0].n, 0);
  assert.equal((await h.db.query('SELECT used_at FROM line_bind_code WHERE code=$1', [good.code])).rows[0].used_at, null); // not burned
  await h.db.query('UPDATE line_bind_code SET expires_at=now() WHERE code=$1', [good.code]);
});

test('feature off → attendance ignored', async () => {
  assert.equal(await say('เข้างาน'), null);
  assert.equal((await h.request('/api/platform/features', { features: { line_attendance: true, bogus: true } }, 'PUT')).status, 200);
  assert.deepEqual((await h.request('/api/platform')).body.features.line_attendance, true);
});

test('unlinked staff is told how to link; staff bind code links the sender', async () => {
  assert.match(await say('เข้างาน'), /ยังไม่ได้ผูก/);
  const code = (await h.request('/api/platform/line/bind-code', { kind: 'staff', user_id: staffId })).body;
  assert.match(await say(code.command, { group: null }), /ผูก LINE กับ/); // 1:1 chat with the bot works too
  assert.equal((await h.db.query('SELECT line_user_id FROM app_user WHERE id=$1', [staffId])).rows[0].line_user_id, U1);
  const again = (await h.request('/api/platform/line/bind-code', { kind: 'staff', user_id: staffId })).body;
  const other = (await h.db.query("INSERT INTO app_user (store_id,name,role,pin_hash) SELECT 1,'สอง','staff',pin_hash FROM app_user WHERE id=$1 RETURNING id", [staffId])).rows[0].id;
  const dup = (await h.request('/api/platform/line/bind-code', { kind: 'staff', user_id: other })).body;
  assert.match(await say(dup.command), /ผูกกับพนักงานอีกคน/); // U1 already linked in this store
  assert.equal((await h.db.query('SELECT used_at FROM line_bind_code WHERE code=$1', [dup.code])).rows[0].used_at, null); // not burned
  assert.match(await say(again.command), /ผูก LINE กับ/);
});

test('check in picks a branch, keeps first time, check out once; branch online follows staff', async () => {
  const ask = await say('เข้างาน');
  assert.deepEqual(ask.quickReply.items.map((i) => i.action.text), ['เข้างาน สาขาหลัก', 'เข้างาน สาขารอง']);
  assert.match(await say('เข้างาน ไม่มีสาขา'), /ไม่พบสาขา/);
  const r = await say('เข้างาน สาขารอง');
  assert.match(r, /เข้างาน สาขารอง/); assert.match(r, /สาขาหลัก: ปิด/);
  const row = (await h.db.query('SELECT * FROM attendance WHERE user_id=$1 AND day=CURRENT_DATE', [staffId])).rows[0];
  assert.equal(row.location_id, secondLoc.id);
  let locs = (await h.request('/api/locations')).body;
  assert.equal(locs.find((l) => l.id === secondLoc.id).online, true);
  assert.equal(locs.find((l) => l.id === mainLoc.id).online, false);
  assert.equal((await h.request(`/api/queue?location_id=${secondLoc.id}`)).body.technicians.length, 1);
  assert.equal((await h.request(`/api/queue?location_id=${mainLoc.id}`)).body.technicians.length, 0);
  await new Promise((r) => setTimeout(r, 20));
  await say('เข้างาน สาขารอง');
  const row2 = (await h.db.query('SELECT * FROM attendance WHERE user_id=$1 AND day=CURRENT_DATE', [staffId])).rows[0];
  assert.equal(row2.check_in_at.getTime(), row.check_in_at.getTime());
  assert.match(await say('ออกงาน'), /ออกงานแล้ว/);
  assert.match(await say('ออกงาน'), /ยังไม่ได้เข้างาน/);
  locs = (await h.request('/api/locations')).body;
  assert.equal(locs.every((l) => !l.online), true);
  assert.equal((await h.db.query("SELECT count(*)::int n FROM audit_log WHERE action LIKE 'attendance_%' AND detail->>'via'='line'")).rows[0].n, 3);
});

test('morning post: once per group per day, buttons per open branch, quota counted per member', async () => {
  assert.ok(await until(() => pushes().length >= 1), 'morning post pushed');
  await new Promise((r) => setTimeout(r, 800)); // several more ticks
  const p = pushes().filter((c) => c.body.to === G1);
  assert.equal(p.length, 1);
  assert.equal(p[0].auth, 'Bearer staff-bot-token');
  assert.ok(p[0].retryKey);
  assert.deepEqual(p[0].body.messages[0].template.actions.map((a) => a.text), ['เข้างาน สาขาหลัก', 'เข้างาน สาขารอง', 'ออกงาน']);
  const usage = (await h.request('/api/platform')).body.staff_bot.quota;
  assert.equal(usage.recipients, 3); assert.equal(usage.pushes, 1); assert.equal(usage.limit, 300);
});

test('quota exhausted → no push, claim kept (no minute-by-minute retries)', async () => {
  await h.db.query("UPDATE line_push_usage SET recipients = 299"); // +3 members would exceed 300
  const code = (await h.request('/api/platform/line/bind-code', { kind: 'group', location_id: secondLoc.id })).body;
  assert.match(await say(code.command, { group: G2 }), /สาขารอง/);
  await new Promise((r) => setTimeout(r, 800)); // several ticks while the month is full
  assert.equal(pushes().filter((c) => c.body.to === G2).length, 0);
  assert.equal((await h.db.query('SELECT count(*)::int n FROM line_daily_post WHERE group_id=$1', [G2])).rows[0].n, 1);
  await h.db.query("UPDATE line_push_usage SET recipients = 3");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(pushes().filter((c) => c.body.to === G2).length, 0); // claim kept → no retry today
  assert.equal((await h.request('/api/platform')).body.staff_bot.quota.recipients, 3); // nothing counted for the refusal
});

test('per-store cap refuses before the shared quota does', async () => {
  await h.db.query("UPDATE line_push_usage_store SET recipients = 149 WHERE store_id=1");
  const code = (await h.request('/api/platform/line/bind-code', { kind: 'group' })).body;
  assert.match(await say(code.command, { group: G3 }), /ผูกกลุ่มนี้/);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await h.db.query('SELECT count(*)::int n FROM line_daily_post WHERE group_id=$1', [G3])).rows[0].n, 1);
  assert.equal(pushes().filter((c) => c.body.to === G3).length, 0);
  const quota = (await h.request('/api/platform')).body.staff_bot.quota;
  assert.equal(quota.store_recipients, 149); assert.equal(quota.store_limit, 150);
  await h.request(`/api/platform/line/groups/${G3}`, undefined, 'DELETE');
});

test('409 (retry key already accepted) is counted, not refunded', async () => {
  await h.db.query('UPDATE line_push_usage_store SET recipients = 3 WHERE store_id=1');
  await h.db.query('UPDATE line_push_usage SET recipients = 3');
  const G4 = 'C' + 'd'.repeat(32);
  // as if an earlier try was delivered but timed out (and was refunded)
  acceptedRetryKeys.add(retryKeyFor(`attendance:${G4}:${businessClock().day}`));
  const code = (await h.request('/api/platform/line/bind-code', { kind: 'group' })).body;
  assert.match(await say(code.command, { group: G4 }), /ผูกกลุ่มนี้/);
  assert.ok(await until(() => calls.some((c) => c.path === '/v2/bot/message/push' && c.body.to === G4)));
  await new Promise((r) => setTimeout(r, 400));
  const quota = (await h.request('/api/platform')).body.staff_bot.quota;
  assert.equal(quota.recipients, 6); assert.equal(quota.store_recipients, 6);
  await h.request(`/api/platform/line/groups/${G4}`, undefined, 'DELETE');
});

test('two shops binding the same unbound group at once: exactly one wins', async () => {
  const thief = (await h.db.query("INSERT INTO store(name, code) VALUES ('racer','RACER1') RETURNING id")).rows[0].id;
  for (let i = 0; i < 6; i++) {
    const g = 'Crace' + i;
    const mine = (await h.request('/api/platform/line/bind-code', { kind: 'group' })).body.code;
    const theirs = 'RACE' + 'ABCDEFGH'[i] + 'AAA';
    await h.db.query("INSERT INTO line_bind_code (code, store_id, kind, expires_at) VALUES ($1,$2,'group', now() + interval '10 minutes')", [theirs, thief]);
    const n = replies().length;
    await Promise.all([webhook('/line/staff/webhook', [text('ผูกกลุ่ม ' + mine, { group: g })]), webhook('/line/staff/webhook', [text('ผูกกลุ่ม ' + theirs, { group: g })])]);
    const got = replies().slice(n).map((r) => r.body.messages[0].text);
    assert.equal(got.filter((t) => /ผูกกลุ่มนี้เป็นกลุ่มช่างแล้ว/.test(t)).length, 1, got.join(' | '));
    assert.equal(got.filter((t) => /ผูกกับร้านอื่น/.test(t)).length, 1, got.join(' | '));
    const owner = (await h.db.query('SELECT store_id FROM line_staff_group WHERE group_id=$1', [g])).rows;
    assert.equal(owner.length, 1);
    const loserCode = owner[0].store_id === 1 ? theirs : mine;
    assert.equal((await h.db.query('SELECT used_at FROM line_bind_code WHERE code=$1', [loserCode])).rows[0].used_at, null);
    await h.db.query('DELETE FROM line_staff_group WHERE group_id=$1', [g]);
  }
});

test('branch-bound group checks into its branch without asking', async () => {
  assert.match(await say('เข้างาน', { group: G2 }), /เข้างาน สาขารอง/);
  assert.equal((await h.db.query('SELECT location_id FROM attendance WHERE user_id=$1 AND day=CURRENT_DATE', [staffId])).rows[0].location_id, secondLoc.id);
});

test('auto check-out closes yesterday rows only, never older ones', async () => {
  const other = (await h.db.query("SELECT id FROM app_user WHERE name='สอง'")).rows[0].id;
  await h.db.query("INSERT INTO attendance (store_id,user_id,day,check_in_at,location_id) VALUES (1,$1,CURRENT_DATE-1, now()-interval '20 hours',$2)", [other, mainLoc.id]);
  await h.db.query("INSERT INTO attendance (store_id,user_id,day,check_in_at,location_id) VALUES (1,$1,CURRENT_DATE-3, now()-interval '3 days',$2)", [other, mainLoc.id]);
  assert.ok(await until(async () => (await h.db.query('SELECT check_out_at FROM attendance WHERE user_id=$1 AND day=CURRENT_DATE-1', [other])).rows[0].check_out_at));
  assert.equal((await h.db.query('SELECT check_out_at FROM attendance WHERE user_id=$1 AND day=CURRENT_DATE-3', [other])).rows[0].check_out_at, null);
  const today = (await h.db.query('SELECT check_out_at FROM attendance WHERE user_id=$1 AND day=CURRENT_DATE', [staffId])).rows[0];
  assert.equal(today.check_out_at, null);
});

test('redelivered event is handled once: a late เข้างาน cannot reopen a closed row', async () => {
  const checkIn = text('เข้างาน', { group: G2 });
  assert.equal(await webhook('/line/staff/webhook', [checkIn]), 200);
  assert.match(await say('ออกงาน', { group: G2 }), /ออกงานแล้ว/);
  const n = replies().length;
  assert.equal(await webhook('/line/staff/webhook', [{ ...checkIn, deliveryContext: { isRedelivery: true } }]), 200);
  assert.equal(replies().length, n);
  assert.ok((await h.db.query('SELECT check_out_at FROM attendance WHERE user_id=$1 AND day=CURRENT_DATE', [staffId])).rows[0].check_out_at);
});

test('a group bound to one store cannot be taken by another store', async () => {
  const other = (await h.db.query("INSERT INTO store(name, code) VALUES ('thief','THIEF1') RETURNING id")).rows[0].id;
  await h.db.query("INSERT INTO line_bind_code (code, store_id, kind, expires_at) VALUES ('THIEFAAA', $1, 'group', now() + interval '10 minutes')", [other]);
  assert.match(await say('ผูกกลุ่ม THIEFAAA'), /ผูกกับร้านอื่น/);
  assert.equal((await h.db.query('SELECT store_id FROM line_staff_group WHERE group_id=$1', [G1])).rows[0].store_id, 1);
  assert.equal((await h.db.query("SELECT used_at FROM line_bind_code WHERE code='THIEFAAA'")).rows[0].used_at, null);
});

test('iPad check-out without check-in lands in the default branch', async () => {
  const fresh = (await h.db.query("INSERT INTO app_user (store_id,name,role,pin_hash) SELECT 1,'สาม','staff',pin_hash FROM app_user WHERE id=$1 RETURNING id", [staffId])).rows[0].id;
  assert.equal((await h.request('/api/attendance/check-out', { user_id: fresh })).status, 200);
  assert.equal((await h.db.query('SELECT location_id FROM attendance WHERE user_id=$1', [fresh])).rows[0].location_id, mainLoc.id);
});

test('deactivating a branch unbinds its group; the group then goes quiet', async () => {
  assert.equal((await h.request(`/api/locations/${secondLoc.id}`, { active: false }, 'PUT')).status, 200);
  assert.equal((await h.db.query('SELECT count(*)::int n FROM line_staff_group WHERE group_id=$1', [G2])).rows[0].n, 0);
  assert.equal(await say('เข้างาน', { group: G2 }), null);
  assert.equal((await h.request(`/api/locations/${secondLoc.id}`, { active: true }, 'PUT')).status, 200);
});

test('customer OA secrets: sealed, never returned or audited; customer webhook verifies the shop secret', async () => {
  const put = await h.request('/api/platform/line', { channel_id: '2010402138', channel_secret: SHOP_SECRET, access_token: 'shop-token-do-not-leak' }, 'PUT');
  assert.equal(put.status, 200);
  const all = JSON.stringify([put.body, (await h.request('/api/platform')).body, (await h.request('/api/settings')).body,
    (await h.db.query('SELECT detail FROM audit_log')).rows]);
  assert.ok(!all.includes(SHOP_SECRET) && !all.includes('shop-token-do-not-leak'));
  const stored = (await h.db.query('SELECT channel_secret_enc FROM store_line WHERE store_id=1')).rows[0].channel_secret_enc;
  assert.ok(stored.startsWith('v1:') && !stored.includes(SHOP_SECRET));
  assert.equal((await h.request('/api/platform')).body.customer_line.has_secret, true);
  assert.equal(await webhook('/line/webhook/LAZY01', [], SHOP_SECRET), 200);
  assert.equal(await webhook('/line/webhook/LAZY01', [], STAFF_SECRET), 401);
  assert.equal(await webhook('/line/webhook/NOPE99', [], SHOP_SECRET), 404);
});

test('store scoping: foreign group / location / staff are 404', async () => {
  const other = (await h.db.query("INSERT INTO store(name, code) VALUES ('foreign','FRGN01') RETURNING id")).rows[0].id;
  const loc = (await h.db.query("INSERT INTO location(store_id,name,is_default) VALUES ($1,'x',true) RETURNING id", [other])).rows[0].id;
  await h.db.query("INSERT INTO line_staff_group (group_id, store_id) VALUES ('Cforeign', $1)", [other]);
  assert.equal((await h.request('/api/platform/line/groups/Cforeign', undefined, 'DELETE')).status, 404);
  assert.equal((await h.request(`/api/locations/${loc}`, { name: 'take' }, 'PUT')).status, 404);
  assert.equal((await h.request('/api/platform/line/bind-code', { kind: 'group', location_id: loc })).status, 404);
  assert.equal((await h.request('/api/tickets', { location_id: loc })).status, 404);
  const staff = (await h.db.query("INSERT INTO app_user (store_id,name,role,pin_hash) VALUES ($1,'f','staff','x') RETURNING id", [other])).rows[0].id;
  assert.equal((await h.request('/api/platform/line/bind-code', { kind: 'staff', user_id: staff })).status, 404);
});
