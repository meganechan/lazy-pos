// §CRM-1 customer LINE booking + CRM, end to end against a real disposable
// PostgreSQL (E2E_PG_URL) and a fake LINE API (LINE_API_BASE). Nothing real
// is contacted. Run: E2E_PG_URL=postgres://... node e2e/line-crm.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHmac, randomBytes } from 'node:crypto';
import { startServer } from './harness.mjs';

// ---- fake LINE Messaging API: records every call ----
const calls = [];
// failOnce: 'push:<to>' or 'multicast' → the next such call fails once
// (500, or the status given with failOnce.set(key, status)).
const failOnce = new Map();
failOnce.add = (k) => failOnce.set(k, 500);
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const b = body ? JSON.parse(body) : null;
    const k = req.url === '/v2/bot/message/push' ? `push:${b.to}` : req.url === '/v2/bot/message/multicast' ? 'multicast' : null;
    const fail = k && failOnce.get(k);
    if (fail) failOnce.delete(k);
    calls.push({ path: req.url, auth: req.headers.authorization, body: b, failed: !!fail, retryKey: req.headers['x-line-retry-key'] });
    res.statusCode = fail || 200;
    res.setHeader('content-type', 'application/json');
    const img = req.url.match(/^\/v2\/bot\/message\/([^/]+)\/content$/);
    if (img) {
      res.setHeader('content-type', 'image/jpeg');
      if (img[1].startsWith('big')) return res.end(Buffer.alloc(6 * 1024 * 1024)); // over 5 MB, streamed
      if (img[1].startsWith('slow')) return setTimeout(() => res.end('JPEGDATA'), 400);
      return res.end('JPEGDATA');
    }
    res.end(req.url.startsWith('/v2/bot/profile/') ? JSON.stringify({ displayName: 'ชื่อไลน์ ' + req.url.slice(-2) }) : '{}');
  });
});
fake.listen(0, '127.0.0.1'); await once(fake, 'listening');

const SECRET = 'shop-secret-' + randomBytes(4).toString('hex');
const TOKEN = 'shop-token-' + randomBytes(4).toString('hex');
const h = await startServer({ env: {
  LINE_API_BASE: `http://127.0.0.1:${fake.address().port}`,
  SETTINGS_ENC_KEY: randomBytes(32).toString('base64'),
  LINE_TICK_MS: '200',
  CRM_TICK_MS: '200',
  PUBLIC_BASE_URL: 'https://pos.test',
  LINE_STAFF_CHANNEL_ACCESS_TOKEN: 'owo-staff-token',
  LINE_STAFF_CHANNEL_SECRET: 'owo-staff-secret',
} });
const { request, db, base } = h;
const put = (path, body) => request(path, body, 'PUT');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bkkDay = (offset) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date(Date.now() + offset * 864e5));
const allWeek = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), { open: '10:00', close: '20:00' }]));
const DAY = bkkDay(2);

// ---- setup: LINE creds, feature on, hours, 2nd location (approval), 2nd staff ----
assert.equal((await put('/api/platform/line', { channel_id: '2010000000', channel_secret: SECRET, access_token: TOKEN })).status, 200);
assert.equal((await put('/api/platform/features', { features: { line_booking: true } })).status, 200);
const locs = (await request('/api/locations')).body;
const mainLoc = locs.find((l) => l.is_default);
assert.equal((await put(`/api/locations/${mainLoc.id}`, { hours: allWeek })).status, 200);
const second = (await request('/api/locations', { name: 'สาขารอง', hours: allWeek })).body;
assert.equal((await put('/api/booking/settings', { baht_per_point: 50, locations: [{ location_id: second.id, mode: 'approval', approval_minutes: 30 }] })).status, 200);
await request('/api/users', { name: 'ช่างบี', role: 'staff', pin: '4321' });
// Staff group of the approval branch on the owo bot (bound by the lazy-pos-line flow in real use).
await db.query('INSERT INTO line_staff_group (group_id, store_id, location_id) VALUES ($1,1,$2)', ['Cstaff2', second.id]);
await db.query("INSERT INTO line_staff_group (group_id, store_id) VALUES ('Cstaff1',1)"); // store-wide → main branch
const groupPush = (g, re) => calls.filter((c) => c.path === '/v2/bot/message/push' && c.body.to === g && re.test(c.body.messages[0].text || c.body.messages[0].template?.text || ''));
const staff = (await db.query("SELECT id, name FROM app_user WHERE role='staff' ORDER BY id")).rows;
assert.ok(staff.length >= 2);
const svc = (await db.query("SELECT id, duration_min FROM service WHERE store_id=1 AND active AND NOT COALESCE(is_addon,false) ORDER BY id LIMIT 1")).rows[0];

// ---- webhook helpers ----
const user = (n) => 'U' + String(n).padStart(32, '0');
let tokenSeq = 0;
async function hook(events, { secret = SECRET, code = 'LAZY01' } = {}) {
  const body = JSON.stringify({ destination: 'x', events });
  const sig = createHmac('sha256', secret).update(body).digest('base64');
  return (await fetch(`${base}/line/webhook/${code}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': sig }, body })).status;
}
const ev = (uid, extra) => ({ source: { type: 'user', userId: uid }, replyToken: 'rt' + ++tokenSeq, timestamp: Date.now(), mode: 'active', ...extra });
const postback = (uid, data, params) => ev(uid, { type: 'postback', postback: { data, ...(params ? { params } : {}) } });
const text = (uid, t) => ev(uid, { type: 'message', message: { type: 'text', id: String(tokenSeq), text: t } });
// Send one event, return the reply message LINE got for its reply token.
async function say(e) {
  const before = calls.length;
  assert.equal(await hook([e]), 200);
  const r = calls.slice(before).find((c) => c.path === '/v2/bot/message/reply' && c.body.replyToken === e.replyToken);
  assert.ok(r, 'no reply for ' + JSON.stringify(e));
  assert.equal(r.auth, `Bearer ${TOKEN}`);
  return r.body.messages[0];
}
const qrData = (m) => (m.quickReply?.items || []).map((i) => i.action.data);
const pushesTo = (uid) => calls.filter((c) => c.path === '/v2/bot/message/push' && c.body.to === uid && !c.failed);

const cardTimes = (m) => [...JSON.stringify(m).matchAll(/a=time&t=(\d\d:\d\d)/g)].map((x) => x[1]);
const cardActions = (m) => [...JSON.stringify(m).matchAll(/"data":"(a=[^"]+)"/g)].map((x) => x[1]);

// "สมัครสะสมแต้ม" without booking: name → phone → done (+ opt-in consent).
async function register(uid, name, consent = '1') {
  let m = await say(postback(uid, 'a=register'));
  assert.match(m.text, /ขอชื่อ/);
  assert.match(m.text, /เก็บชื่อ\/เบอร์\/LINE ID/); // PDPA shown before anything is saved
  m = await say(text(uid, name));
  assert.match(m.text, /เบอร์/);
  m = await say(text(uid, '081-234-5678'));
  assert.match(m.text, /สมัครสะสมแต้มแล้ว/);
  assert.match(m.text, /เก็บชื่อ\/เบอร์\/LINE ID/); // short PDPA line
  assert.ok(qrData(m).includes('a=consent&v=1'));
  return consent === '1' ? say(postback(uid, 'a=consent&v=1')) : m;
}
// book → (branch) → day → time card
async function toTime(uid, locId) {
  const first = await say(postback(uid, 'a=book'));
  assert.deepEqual(qrData(first), [`a=loc&id=${mainLoc.id}`, `a=loc&id=${second.id}`]);
  const days = await say(postback(uid, `a=loc&id=${locId}`));
  assert.ok(qrData(days).includes('a=ask'));
  assert.ok(qrData(days).includes(`a=date&d=${DAY}`), JSON.stringify(qrData(days)));
  const card = await say(postback(uid, `a=date&d=${DAY}`));
  assert.equal(card.type, 'flex');
  return card;
}
// … → time → job guide (toggle) [+ note text] → เสร็จแล้ว → summary (member) / name (first time)
async function pickJobs(uid, jobs = ['hand'], note = null) {
  let m;
  for (const k of jobs) m = await say(postback(uid, `a=job&k=${k}`));
  if (note) m = await say(text(uid, note));
  return say(postback(uid, 'a=jobsdone'));
}
async function toConfirm(uid, locId, _unused, time, jobs = ['hand'], note = null) {
  const card = await toTime(uid, locId);
  assert.ok(cardTimes(card).includes(time), JSON.stringify(cardTimes(card)));
  const guide = await say(postback(uid, `a=time&t=${time}`));
  assert.equal(qrData(guide).at(-1), 'a=jobsdone');
  const sum = await pickJobs(uid, jobs, note);
  assert.deepEqual(qrData(sum), ['a=confirm', 'a=stop']);
  return sum;
}
// Only these technicians take bookings at a branch for a while (none = everyone).
const onlyTechs = (locId, ids) => put('/api/booking/settings', { locations: [{ location_id: locId, staff_ids: ids }] });

try {
  test('webhook identity: bad signature, other store secret, unknown shop', async () => {
    assert.equal(await hook([postback(user(1), 'a=book')], { secret: 'wrong' }), 401);
    assert.equal(await hook([postback(user(1), 'a=book')], { code: 'NOPE99' }), 404);
    const su = await fetch(`${base}/api/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ shop_name: 'อีกร้าน', owner_name: 'o', owner_pin: '1111' }) });
    assert.equal(su.status, 200);
    const code = (await db.query('SELECT code FROM store WHERE id<>1 ORDER BY id DESC LIMIT 1')).rows[0].code;
    assert.equal(await hook([postback(user(1), 'a=book')], { code }), 401); // store A's secret on store B
    assert.equal((await db.query('SELECT count(*)::int n FROM customer_line')).rows[0].n, 0);
  });

  test('first booking: pick the time first, name asked only at the end (LINE name offered), consent opt-in after', async () => {
    // Not a member yet: "นัดของฉัน" / "แต้มของฉัน" answer without forcing registration.
    assert.match((await say(postback(user(1), 'a=mine'))).text, /ยังไม่มีนัด/);
    const pts = await say(postback(user(1), 'a=points'));
    assert.match(pts.text, /ยังไม่ได้เป็นสมาชิก/); assert.ok(qrData(pts).includes('a=register'));
    const card = await toTime(user(1), mainLoc.id);
    const guide = await say(postback(user(1), `a=time&t=${cardTimes(card)[0]}`));
    assert.match(guide.text, /ทำอะไรบ้าง/); // no service menu: a job guide
    const ask = await pickJobs(user(1), ['hand']);
    assert.match(ask.text, /ขอชื่อ/);
    assert.deepEqual(qrData(ask), ['a=lname']); // "ใช้ชื่อ <LINE name>"
    const phone = await say(postback(user(1), 'a=lname'));
    assert.match(phone.text, /คุณชื่อไลน์ 01/);
    const sum = await say(text(user(1), '081-234-5678'));
    assert.match(sum.text, /สรุปนัด/); assert.match(sum.text, /เก็บชื่อ\/เบอร์\/LINE ID/);
    assert.equal((await db.query('SELECT member_id FROM customer_line WHERE line_user_id=$1', [user(1)])).rows[0].member_id, null); // not yet
    await say(postback(user(1), 'a=stop')); // changed their mind: still nobody registered
    assert.equal((await db.query('SELECT member_id FROM customer_line WHERE line_user_id=$1', [user(1)])).rows[0].member_id, null);
    // Register via "สมัครสะสมแต้ม" instead; consent is a separate opt-in.
    await register(user(1), 'แอน');
    const row = (await db.query('SELECT cl.member_id, cl.pdpa_ack_at, m.name, m.phone FROM customer_line cl JOIN member m ON m.id=cl.member_id WHERE cl.line_user_id=$1', [user(1)])).rows[0];
    assert.equal(row.name, 'แอน'); assert.equal(row.phone, '0812345678'); assert.ok(row.pdpa_ack_at);
    const c = (await db.query('SELECT granted, source FROM marketing_consent WHERE member_id=$1', [row.member_id])).rows;
    assert.deepEqual(c, [{ granted: true, source: 'line_chat' }]);
  });

  test('time card: every free time in one card, morning/afternoon/evening, no paging', async () => {
    const card = await toTime(user(1), mainLoc.id);
    const times = cardTimes(card);
    assert.equal(times[0], '10:00'); assert.ok(times.includes('19:00')); // 10:00–20:00 grid, 60 min fits
    assert.ok(!times.includes('19:15')); // 60 min must end by 20:00
    assert.ok(JSON.stringify(card).length < 30000);
    assert.ok(!cardActions(card).includes('a=pickstaff')); // no technician picker
    assert.ok(cardActions(card).includes('a=ask') && cardActions(card).includes('a=days'));
    await say(postback(user(1), 'a=stop'));
  });

  test('no auto-confirm: booking waits; owner cannot confirm; a technician confirms; slot held meanwhile', async () => {
    await toConfirm(user(1), mainLoc.id, staff[0].id, '11:00');
    const m = await say(postback(user(1), 'a=confirm'));
    assert.match(m.text, /กำลังคอนเฟิร์มกับช่าง/); assert.match(m.text, /ภายใน 30 นาที/);
    const a = (await db.query("SELECT id, status, staff_user_id FROM appointment WHERE location_id=$1", [mainLoc.id])).rows;
    assert.deepEqual(a.map((x) => [x.status, x.staff_user_id]), [['pending', staff[0].id]]);
    // Request card to the staff group (main branch → store-wide group).
    const card = groupPush('Cstaff1', /คำขอจอง/);
    assert.equal(card.length, 1); assert.equal(card[0].auth, 'Bearer owo-staff-token');
    assert.match(card[0].body.messages[0].template.text, /ชื่อไลน์ 01|แอน/);
    // Owner (not a technician) cannot confirm; the technician does.
    const own = await request(`/api/appointments/${a[0].id}/confirm`, {});
    assert.equal(own.status, 409); assert.equal(own.body.error, 'not_technician');
    assert.equal((await request(`/api/appointments/${a[0].id}/confirm`, { staff_user_id: staff[0].id })).status, 200);
    const told = pushesTo(user(1)).filter((c) => /คอนเฟิร์มนัดแล้ว/.test(c.body.messages[0].text));
    assert.equal(told.length, 1); assert.ok(told[0].body.messages[0].text.includes(staff[0].name));
    await register(user(2), 'บี');
  });

  test('two customers confirming the same staff + time at once: exactly one booking', async () => {
    await register(user(3), 'ซี');
    await onlyTechs(mainLoc.id, [staff[1].id]); // one technician → both want the same slot
    await toConfirm(user(2), mainLoc.id, 0, '14:00');
    await toConfirm(user(3), mainLoc.id, 0, '14:00');
    const e2 = postback(user(2), 'a=confirm'); const e3 = postback(user(3), 'a=confirm');
    const before = calls.length;
    await Promise.all([hook([e2]), hook([e3])]);
    const raw = calls.slice(before).filter((c) => c.path === '/v2/bot/message/reply');
    const replies = raw.map((c) => c.body.messages[0].text);
    assert.equal(replies.filter((t) => /กำลังคอนเฟิร์มกับช่าง/.test(t)).length, 1, replies.join(' | '));
    // The loser: one reply (one reply token) carrying "just taken" + a fresh time card.
    const lost = raw.find((c) => /เพิ่งมีคนจอง/.test(c.body.messages[0].text || ''));
    assert.ok(lost, replies.join(' | '));
    assert.equal(lost.body.messages.length, 2); assert.equal(lost.body.messages[1].type, 'flex');
    assert.equal(raw.length, 2);
    const won = (await db.query("SELECT id FROM appointment WHERE staff_user_id=$1 AND status='pending'", [staff[1].id])).rows;
    assert.equal(won.length, 1);
    assert.equal((await request(`/api/appointments/${won[0].id}/confirm`, { staff_user_id: staff[1].id })).status, 200);
    await onlyTechs(mainLoc.id, []);
  });

  test('approval location: pending, concurrent confirm/reject has one winner, customer pushed once', async () => {
    await register(user(4), 'ดี');
    await toConfirm(user(4), second.id, 0, '15:00');
    const m = await say(postback(user(4), 'a=confirm'));
    assert.match(m.text, /ภายใน 30 นาที/);
    const a = (await db.query("SELECT id, status, expires_at FROM appointment WHERE location_id=$1", [second.id])).rows[0];
    assert.equal(a.status, 'pending'); assert.ok(a.expires_at > new Date());
    // Request card went to that branch's staff group through the owo bot, with message actions.
    const card = calls.filter((c) => c.path === '/v2/bot/message/push' && c.body.to === 'Cstaff2');
    assert.equal(card.length, 1);
    assert.equal(card[0].auth, 'Bearer owo-staff-token');
    assert.deepEqual(card[0].body.messages[0].template.actions.map((x) => x.text), [`ยืนยัน #${a.id}`, `ปฏิเสธ #${a.id}`]);
    const tech = { staff_user_id: staff[0].id };
    const [c, r] = await Promise.all([request(`/api/appointments/${a.id}/confirm`, tech), request(`/api/appointments/${a.id}/reject`, {})]);
    assert.deepEqual([c.status, r.status].sort(), [200, 409]);
    assert.equal((await request(`/api/appointments/${a.id}/confirm`, tech)).status, 409); // late double click
    const p = pushesTo(user(4));
    assert.equal(p.length, 1);
    assert.match(p[0].body.messages[0].text, c.status === 200 ? /คอนเฟิร์มนัดแล้ว/ : /ไม่สะดวก/);
  });

  test('expiry: tick marks expired once, tells the customer, late confirm refused', async () => {
    await register(user(5), 'อี');
    await toConfirm(user(5), second.id, 0, '16:00');
    await say(postback(user(5), 'a=confirm'));
    const id = (await db.query("SELECT id FROM appointment WHERE status='pending' ORDER BY id DESC LIMIT 1")).rows[0].id;
    failOnce.add(`push:${user(5)}`); // first "not confirmed" push fails → must be retried
    await db.query("UPDATE appointment SET expires_at=now() - interval '1 second' WHERE id=$1", [id]);
    // Guard is the UPDATE itself, not the tick: refused even before the tick runs.
    const late = await request(`/api/appointments/${id}/confirm`, {});
    assert.equal(late.status, 409); assert.equal(late.body.error, 'expired');
    for (let i = 0; i < 30 && !calls.some((c) => c.failed && c.body?.to === user(5)); i++) await sleep(100);
    // Failed once → backoff 1 min: the next ticks must not retry yet.
    await sleep(600);
    const after1 = (await db.query('SELECT status, notified_status, notify_attempts, notify_next_at > now() + interval \'50 seconds\' AS later FROM appointment WHERE id=$1', [id])).rows[0];
    assert.deepEqual(after1, { status: 'expired', notified_status: null, notify_attempts: 1, later: true });
    assert.equal(pushesTo(user(5)).length, 0);
    await db.query('UPDATE appointment SET notify_next_at=now() WHERE id=$1', [id]); // backoff elapsed
    for (let i = 0; i < 30 && !pushesTo(user(5)).length; i++) await sleep(100);
    await sleep(500);
    const p = pushesTo(user(5));
    assert.equal(p.length, 1);
    assert.match(p[0].body.messages[0].text, /ยังไม่ยืนยัน/);
    assert.equal(calls.filter((c) => c.failed && c.body?.to === user(5)).length, 1); // failed once, then delivered
    assert.equal((await db.query('SELECT notified_status FROM appointment WHERE id=$1', [id])).rows[0].notified_status, 'expired');
  });

  test('my appointments + customer cancel; reminder pushed once', async () => {
    const mine = await say(postback(user(1), 'a=mine'));
    assert.match(mine.text, /ยืนยันแล้ว/);
    const id = Number(qrData(mine).find((d) => d.startsWith('a=cancel'))?.split('id=')[1]);
    assert.ok(id);
    assert.match((await say(postback(user(1), `a=cancel&id=${id}`))).text, /ยกเลิกนัด/);
    assert.equal((await db.query('SELECT status FROM appointment WHERE id=$1', [id])).rows[0].status, 'cancelled');
    assert.equal(groupPush('Cstaff1', new RegExp(`ยกเลิกนัด\n#${id} `)).length, 1);
    // Someone else's appointment id cannot be cancelled.
    const other = (await db.query("SELECT id FROM appointment WHERE status='confirmed' LIMIT 1")).rows[0].id;
    assert.match((await say(postback(user(1), `a=cancel&id=${other}`))).text, /ยกเลิกไม่ได้/);
    // Reminder: move user 2's appointment to start in 1 h, booked long ago.
    await db.query("UPDATE appointment SET starts_at=now()+interval '1 hour', ends_at=now()+interval '2 hours', created_at=now()-interval '1 day' WHERE id=$1", [other]);
    const owner = (await db.query('SELECT cl.line_user_id FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE a.id=$1', [other])).rows[0].line_user_id;
    for (let i = 0; i < 30 && !pushesTo(owner).some((c) => /เตือนนัด/.test(c.body.messages[0].text)); i++) await sleep(100);
    await sleep(500);
    assert.equal(pushesTo(owner).filter((c) => /เตือนนัด/.test(c.body.messages[0].text)).length, 1);
  });

  test('points from paid closed bills; consent change is appended; promo only to consented', async () => {
    const memberId = (await db.query('SELECT member_id FROM customer_line WHERE line_user_id=$1', [user(1)])).rows[0].member_id;
    const t = (await request('/api/tickets', { member_id: memberId })).body;
    assert.equal((await request(`/api/tickets/${t.id}/items`, { service_id: svc.id, quoted_price: 650 })).status, 200);
    const total = (await request(`/api/tickets/${t.id}`)).body.total;
    const pay = await request(`/api/tickets/${t.id}/payments`, { method: "cash", amount: Number(total) });
    assert.equal(pay.status, 200, JSON.stringify({ total, pay: pay.body }));
    const crm = (await request(`/api/crm/members/${memberId}`)).body;
    assert.equal(crm.points, Math.floor(Number(total) / 50));
    assert.match((await say(postback(user(1), 'a=points'))).text, new RegExp(`แต้มสะสม ${crm.points} แต้ม`));
    await say(postback(user(1), 'a=consent&v=0'));
    const hist = (await request(`/api/crm/members/${memberId}`)).body.consent_history;
    assert.deepEqual(hist.map((x) => x.granted), [false, true]);
    // Consented now: users 2,3,4,5 (registered with v=1); user 1 withdrew. (users 6,7 register later)
    const dry = await request('/api/crm/push', { text: 'โปร', dry_run: true });
    assert.equal(dry.body.recipients, 4);
    assert.equal((await request('/api/crm/push', { text: 'x' })).status, 400); // key required for a real send
    const sent = await request('/api/crm/push', { text: 'โปรเดือนนี้', member_ids: [memberId], idempotency_key: 'promo-0001' });
    assert.equal(sent.body.recipients, 0); // withdrawn → not reachable for promos
    // First try: LINE fails → 502, nothing recorded as sent; retry with the same key sends once.
    failOnce.add('multicast');
    const fail = await request('/api/crm/push', { text: 'โปรเดือนนี้', idempotency_key: 'promo-0002' });
    assert.equal(fail.status, 502); assert.equal(fail.body.sent, 0);
    const failedKey = calls.filter((c) => c.path === '/v2/bot/message/multicast' && c.failed).at(-1).retryKey;
    const before = calls.length;
    assert.equal((await request('/api/crm/push', { text: 'โปรเดือนนี้', idempotency_key: 'promo-0002' })).body.sent, 4);
    // The failed batch is re-sent as the same batch: same LINE retry key.
    assert.equal(calls.slice(before).find((c) => c.path === '/v2/bot/message/multicast').retryKey, failedKey);
    // Double click / client retry with the same key: nobody gets it twice, even concurrently.
    const again = await Promise.all([1, 2].map(() => request('/api/crm/push', { text: 'โปรเดือนนี้', idempotency_key: 'promo-0002' })));
    assert.deepEqual(again.map((r) => r.body.sent), [0, 0]);
    const mc = calls.slice(before).filter((c) => c.path === '/v2/bot/message/multicast' && !c.failed);
    assert.equal(mc.length, 1);
    assert.equal(mc[0].body.to.length, 4);
    assert.ok(!mc[0].body.to.includes(user(1)));
    // Concurrent first sends with one fresh key: exactly 4 recipients in total.
    const b2 = calls.length;
    const dup = await Promise.all([1, 2].map(() => request('/api/crm/push', { text: 'โปร 2', idempotency_key: 'promo-0003' })));
    assert.equal(dup.reduce((n, r) => n + r.body.sent, 0), 4);
    assert.equal(calls.slice(b2).filter((c) => c.path === '/v2/bot/message/multicast').reduce((n, c) => n + c.body.to.length, 0), 4);
    // Consent history cannot be rewritten in the database either.
    await assert.rejects(db.query('UPDATE marketing_consent SET granted=true WHERE member_id=$1', [memberId]), /append-only/);
    await assert.rejects(db.query('DELETE FROM marketing_consent WHERE member_id=$1', [memberId]), /append-only/);
  });

  test('staff group (owo bot) decision: unlinked asked to link, linked confirms once, second press told', async () => {
    process.env.LINE_API_BASE = `http://127.0.0.1:${fake.address().port}`;
    const { crm } = await import('../crm.js'); // in-process, same test DB
    crm.init({ pool: db, q: (t, p) => db.query(t, p), audit: async () => {}, lineConfig: async () => ({ token: TOKEN }), storeFeatures: async () => ({ line_booking: true }) });
    await toConfirm(user(3), second.id, 0, '17:00');
    await say(postback(user(3), 'a=confirm'));
    const id = (await db.query("SELECT id FROM appointment WHERE status='pending' ORDER BY id DESC LIMIT 1")).rows[0].id;
    const replies = [];
    const msg = (t) => ({ type: 'message', message: { type: 'text', text: t }, source: { type: 'group', groupId: 'G1', userId: 'Uowo' } });
    const ctx = (staffUser) => ({ storeId: 1, staffUser, reply: async (m) => replies.push(m.text) });
    assert.equal(await crm.handleStaffGroupEvent(ctx(null), msg(`ยืนยัน #${id}`)), true);
    assert.match(replies.at(-1), /ผูก LINE/);
    assert.equal(await crm.handleStaffGroupEvent(ctx(null), msg('เข้างาน')), false); // not ours
    // A group bound to the main branch cannot decide a second-branch request.
    await crm.handleStaffGroupEvent({ ...ctx(staff[0]), locationId: mainLoc.id }, msg(`ยืนยัน #${id}`));
    assert.match(replies.at(-1), /ไม่พบคำขอ/);
    assert.equal((await db.query('SELECT status FROM appointment WHERE id=$1', [id])).rows[0].status, 'pending');
    await Promise.all([crm.handleStaffGroupEvent(ctx(staff[0]), msg(`ยืนยัน #${id}`)), crm.handleStaffGroupEvent(ctx(staff[1]), msg(`ปฏิเสธ #${id}`))]);
    assert.equal(replies.slice(-2).filter((t) => /แจ้งลูกค้าแล้ว/.test(t)).length, 1, replies.join(' | '));
    assert.equal(replies.slice(-2).filter((t) => /ตอบไปแล้ว/.test(t)).length, 1);
    assert.equal(pushesTo(user(3)).filter((c) => /คอนเฟิร์มนัดแล้ว|ไม่สะดวก/.test(c.body.messages[0].text) && c.body.messages[0].text.includes(`#${id} `)).length, 1);
  });

  test('customer cancelling a pending request tells the group', async () => {
    await register(user(7), 'จี');
    await toConfirm(user(7), second.id, 0, '12:00');
    await say(postback(user(7), 'a=confirm'));
    const id = (await db.query("SELECT a.id FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1", [user(7)])).rows[0].id;
    assert.match((await say(postback(user(7), `a=cancel&id=${id}`))).text, /ยกเลิกนัด/);
    assert.equal(groupPush('Cstaff2', new RegExp(`ยกเลิกนัด\n#${id} `)).length, 1);
  });

  test('one customer holds at most 2 open bookings', async () => {
    await register(user(6), 'เอฟ');
    for (const t of ['10:00', '10:30']) {
      await toConfirm(user(6), second.id, 0, t);
      assert.match((await say(postback(user(6), 'a=confirm'))).text, /กำลังคอนเฟิร์มกับช่าง/);
    }
    await toConfirm(user(6), second.id, 0, '11:30');
    assert.match((await say(postback(user(6), 'a=confirm'))).text, /ครบ 2 นัด/);
    const n = (await db.query("SELECT count(*)::int n FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1", [user(6)])).rows[0].n;
    assert.equal(n, 2);
  });

  test('technicians picked per branch: bookings there go to them', async () => {
    assert.equal((await put('/api/booking/settings', { locations: [{ location_id: mainLoc.id, staff_ids: [staff[1].id] }] })).status, 200);
    assert.equal((await put('/api/booking/settings', { locations: [{ location_id: mainLoc.id, staff_ids: [999999] }] })).status, 400);
    assert.deepEqual((await request('/api/booking/settings')).body.locations.find((l) => l.location_id === mainLoc.id).staff_ids, [staff[1].id]);
    await toConfirm(user(7), mainLoc.id, 0, '19:00');
    await say(postback(user(7), 'a=confirm'));
    const a = (await db.query("SELECT a.staff_user_id FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1 AND a.status='pending'", [user(7)])).rows[0];
    assert.equal(a.staff_user_id, staff[1].id);
    await put('/api/booking/settings', { locations: [{ location_id: mainLoc.id, staff_ids: [] }] });
  });

  test('anyone = least-booked technician; walk-in work today blocks that technician', async () => {
    // staff[0] has more held bookings today+2 than staff[1]? Book "anyone" at a time both are free.
    const load = async (id) => (await db.query("SELECT count(*)::int n FROM appointment WHERE staff_user_id=$1 AND starts_at::date=$2::date AND status IN ('pending','confirmed')", [id, DAY])).rows[0].n;
    const [l0, l1] = [await load(staff[0].id), await load(staff[1].id)];
    await register(user(9), 'ไอ');
    // A time both technicians are free (no held booking overlapping 60 min), so only the load decides.
    const card = await toTime(user(9), mainLoc.id);
    const freeBoth = async (t) => (await db.query(
      `SELECT count(DISTINCT staff_user_id)::int n FROM appointment WHERE staff_user_id = ANY($1::int[]) AND status IN ('pending','confirmed')
         AND starts_at < (($2::date + $3::time) AT TIME ZONE 'Asia/Bangkok') + interval '60 minutes' AND ends_at > (($2::date + $3::time) AT TIME ZONE 'Asia/Bangkok')`,
      [[staff[0].id, staff[1].id], DAY, t])).rows[0].n === 0;
    let both = null;
    for (const t of cardTimes(card)) if (await freeBoth(t)) { both = t; break; }
    assert.ok(both);
    await say(postback(user(9), `a=time&t=${both}`));
    await pickJobs(user(9), ['hand']);
    await say(postback(user(9), 'a=confirm'));
    const got = (await db.query("SELECT a.staff_user_id FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1 ORDER BY a.id DESC LIMIT 1", [user(9)])).rows[0].staff_user_id;
    assert.equal(got, l0 <= l1 ? staff[0].id : staff[1].id);
    // Today: a bill in progress on staff[1] for 4 h → staff[1] offers no time in that window.
    await put('/api/booking/settings', { locations: [{ location_id: mainLoc.id, staff_ids: [staff[1].id] }] });
    await db.query("INSERT INTO ticket (store_id, assigned_user_id, status, started_at, est_minutes, location_id) VALUES (1,$1,'in_progress',now(),240,$2)", [staff[1].id, mainLoc.id]);
    const { rows: [{ hhmm }] } = await db.query("SELECT to_char(now() AT TIME ZONE 'Asia/Bangkok' + interval '1 hour', 'HH24:MI') hhmm");
    await say(postback(user(9), 'a=book'));
    await say(postback(user(9), `a=loc&id=${mainLoc.id}`));
    const todayCard = await say(postback(user(9), `a=date&d=${bkkDay(0)}`));
    const blocked = cardTimes(todayCard).filter((t) => t > hhmm && t < hhmm.replace(/^\d\d/, (h) => String(Math.min(23, Number(h) + 2)).padStart(2, '0')));
    assert.deepEqual(blocked, [], JSON.stringify(cardTimes(todayCard)));
    await say(postback(user(9), 'a=stop'));
    await db.query("UPDATE ticket SET status='closed', closed_at=now() WHERE assigned_user_id=$1 AND status='in_progress'", [staff[1].id]);
    await put('/api/booking/settings', { locations: [{ location_id: mainLoc.id, staff_ids: [] }] });
  });

  test('no free time in the system → ask the shop: request to the staff group, confirmer takes it', async () => {
    // A branch with no opening hours set (like RM before setup): no days → "ask the shop", not "no slots".
    const bare = (await request('/api/locations', { name: 'สาขายังไม่ตั้งเวลา', hours: {} })).body;
    await db.query('INSERT INTO line_staff_group (group_id, store_id, location_id) VALUES ($1,1,$2)', ['Cstaff3', bare.id]);
    await register(user(10), 'เจ');
    await say(postback(user(10), 'a=book'));
    const none = await say(postback(user(10), `a=loc&id=${bare.id}`));
    assert.doesNotMatch(none.text, /ไม่มีช่องว่าง/);
    assert.match(none.text, /ส่งคำขอให้ร้าน/); assert.ok(qrData(none).includes('a=ask'));
    const picker = await say(postback(user(10), 'a=ask'));
    assert.equal(picker.quickReply.items[0].action.type, 'datetimepicker');
    const guide = await say(postback(user(10), 'a=askat', { datetime: `${DAY}T15:00` }));
    assert.equal(qrData(guide).at(-1), 'a=jobsdone');
    const sum = await pickJobs(user(10), ['foot'], 'อยากได้ช่างยอด');
    assert.match(sum.text, /ขอเวลา/); assert.match(sum.text, /เท้า/); assert.match(sum.text, /อยากได้ช่างยอด/);
    assert.deepEqual(qrData(sum), ['a=confirm', 'a=stop']);
    const done = await say(postback(user(10), 'a=confirm'));
    assert.match(done.text, /กำลังคอนเฟิร์มกับช่าง/);
    const a = (await db.query("SELECT id, status, staff_user_id, source FROM appointment WHERE location_id=$1", [bare.id])).rows[0];
    assert.deepEqual({ status: a.status, staff: a.staff_user_id, source: a.source }, { status: 'pending', staff: null, source: 'line_request' });
    assert.ok(calls.some((c) => c.body?.to === 'Cstaff3' && /ลูกค้าขอเวลา/.test(c.body.messages[0].template?.text || '')));
    // A request holds nobody's slot; the technician confirming it takes it.
    const own = await request(`/api/appointments/${a.id}/confirm`, {}); // owner, no technician picked
    assert.equal(own.status, 409); assert.equal(own.body.error, 'not_technician');
    assert.equal((await request(`/api/appointments/${a.id}/confirm`, { staff_user_id: staff[1].id })).status, 200);
    assert.equal((await db.query('SELECT staff_user_id FROM appointment WHERE id=$1', [a.id])).rows[0].staff_user_id, staff[1].id);
    assert.equal(pushesTo(user(10)).filter((c) => /คอนเฟิร์มนัดแล้ว/.test(c.body.messages[0].text)).length, 1);
    await request(`/api/locations/${bare.id}`, { active: false }, 'PUT');
  });

  test('ask the shop: request has no technician (a wanted one is only text); a busy confirmer is refused, a free one takes it', async () => {
    await register(user(11), 'เค');
    // staff[0] already has a confirmed appointment 08:00–09:00 (before opening) on DAY.
    const memberOther = (await db.query('SELECT member_id FROM customer_line WHERE line_user_id=$1', [user(1)])).rows[0].member_id;
    await db.query(`INSERT INTO appointment (store_id, location_id, member_id, service_id, staff_user_id, starts_at, ends_at, status, source)
      VALUES (1,$1,$2,$3,$4,($5::date + time '08:00') AT TIME ZONE 'Asia/Bangkok',($5::date + time '09:00') AT TIME ZONE 'Asia/Bangkok','confirmed','staff')`,
      [mainLoc.id, memberOther, svc.id, staff[0].id, DAY]);
    await toTime(user(11), mainLoc.id);
    await say(postback(user(11), 'a=ask'));
    await say(postback(user(11), 'a=askat', { datetime: `${DAY}T08:00` }));
    await pickJobs(user(11), ['hand'], `อยากได้ช่าง${staff[0].name}`); // the wish is text for the group
    await say(postback(user(11), 'a=confirm'));
    const req = (await db.query("SELECT a.id, a.staff_user_id FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1 AND a.source='line_request'", [user(11)])).rows[0];
    assert.equal(req.staff_user_id, null); // the picked technician is not attached
    const busy = await request(`/api/appointments/${req.id}/confirm`, { staff_user_id: staff[0].id });
    assert.equal(busy.status, 409); assert.equal(busy.body.error, 'busy');
    assert.equal((await db.query('SELECT status FROM appointment WHERE id=$1', [req.id])).rows[0].status, 'pending'); // still open for others
    assert.equal((await request(`/api/appointments/${req.id}/confirm`, { staff_user_id: staff[1].id })).status, 200);
    assert.equal((await db.query('SELECT staff_user_id, status FROM appointment WHERE id=$1', [req.id])).rows[0].staff_user_id, staff[1].id);
  });

  test('ask-the-shop requests: at most 3 per customer per 24 h, cancelled ones count', async () => {
    await register(user(12), 'แอล');
    const ask = async (hhmm) => {
      await say(postback(user(12), 'a=book'));
      await say(postback(user(12), `a=loc&id=${mainLoc.id}`));
      await say(postback(user(12), 'a=ask'));
      await say(postback(user(12), 'a=askat', { datetime: `${DAY}T${hhmm}` }));
      await pickJobs(user(12), []);
      return say(postback(user(12), 'a=confirm'));
    };
    for (const t of ['07:00', '07:10', '07:20']) {
      assert.match((await ask(t)).text, /คอนเฟิร์มกับช่าง/);
      const id = (await db.query("SELECT a.id FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1 AND a.status='pending' ORDER BY a.id DESC LIMIT 1", [user(12)])).rows[0].id;
      await say(postback(user(12), `a=cancel&id=${id}`)); // cancel → frees the open-booking cap, still counts
    }
    assert.match((await ask('07:30')).text, /วันละ 3 ครั้ง/);
  });

  test('job guide: toggles add up minutes; text + photos go to the group as details + links; photo link works', async () => {
    await register(user(13), 'เอ็ม');
    const card = await toTime(user(13), mainLoc.id);
    let m = await say(postback(user(13), `a=time&t=${cardTimes(card)[0]}`));
    assert.match(m.text, /ยังไม่ได้เลือก/);
    assert.match(m.text, /รูปที่ส่ง: ให้ช่างดูลายเท่านั้น ลบหลังวันนัด 30 วัน/); // members see the photo rule too
    m = await say(postback(user(13), 'a=job&k=hand&v=0'));
    m = await say(postback(user(13), 'a=job&k=hand&v=0')); // double tap on the same row: ignored
    assert.match(m.text, /เลือกแล้ว: มือ/);
    m = await say(postback(user(13), 'a=job&k=foot'));
    assert.match(m.text, /มือ, เท้า \(ประมาณ 120 นาที\)/); assert.equal(m.quickReply.items[0].action.label, '✓ มือ');
    m = await say(postback(user(13), 'a=job&k=foot')); // toggle off
    assert.match(m.text, /เลือกแล้ว: มือ \(ประมาณ 60 นาที\)/);
    m = await say(text(user(13), 'ลายดอกซากุระ อยากได้ช่างกร'));
    m = await say(ev(user(13), { type: 'message', message: { type: 'image', id: 'img1' } }));
    assert.match(m.text, /รูป 1/);
    const sum = await say(postback(user(13), 'a=jobsdone'));
    assert.match(sum.text, /มือ/); assert.match(sum.text, /ซากุระ/); assert.match(sum.text, /รูป 1/);
    const before = calls.length;
    const done = await say(postback(user(13), 'a=confirm'));
    assert.match(done.text, /กำลังคอนเฟิร์มกับช่าง/);
    const appt = (await db.query("SELECT a.id, a.note, a.ends_at - a.starts_at AS dur FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1 ORDER BY a.id DESC LIMIT 1", [user(13)])).rows[0];
    assert.match(appt.note, /มือ — ลายดอกซากุระ/); assert.equal(appt.dur.hours, 1);
    const push = calls.slice(before).find((c) => c.path === '/v2/bot/message/push' && c.body.to === 'Cstaff1');
    assert.equal(push.body.messages.length, 2); // card + details in one push
    const detail = push.body.messages[1].text;
    assert.match(detail, /ซากุระ/);
    const link = detail.match(/https:\/\/pos\.test(\/r\/[A-Za-z0-9_-]{24})/);
    assert.ok(link, detail);
    const img = await fetch(base + link[1]);
    assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(Buffer.from(await img.arrayBuffer()).toString(), 'JPEGDATA');
    assert.equal((await fetch(base + '/r/' + 'x'.repeat(24))).status, 404);
    // iPad list shows the note + photo token.
    const list = (await request(`/api/appointments?date=${DAY}`)).body.find((x) => x.id === appt.id);
    assert.match(list.note, /ซากุระ/); assert.equal(list.ref_tokens.length, 1);
    // Purge: 7 days after a cancel the photo is gone.
    await db.query("UPDATE appointment SET status='cancelled', decided_at=now() - interval '8 days' WHERE id=$1", [appt.id]);
    for (let i = 0; i < 30 && (await db.query('SELECT 1 FROM booking_ref_image WHERE appointment_id=$1', [appt.id])).rows.length; i++) await sleep(100);
    assert.equal((await db.query('SELECT count(*)::int n FROM booking_ref_image WHERE appointment_id=$1', [appt.id])).rows[0].n, 0);
  });

  test('photos sent together (separate webhooks, slow downloads) are all kept; a quick เสร็จแล้ว waits for them', async () => {
    await register(user(15), 'โอ');
    const card = await toTime(user(15), mainLoc.id);
    await say(postback(user(15), `a=time&t=${cardTimes(card)[0]}`));
    const photo = (id) => ev(user(15), { type: 'message', message: { type: 'image', id } });
    const done = postback(user(15), 'a=jobsdone');
    const before = calls.length;
    await Promise.all([hook([photo('slow1')]), hook([photo('slow2')]), hook([photo('slow3')]),
      new Promise((r) => setTimeout(r, 50)).then(() => hook([done]))]);
    const sum = calls.slice(before).find((c) => c.path === '/v2/bot/message/reply' && c.body.replyToken === done.replyToken).body.messages[0];
    assert.match(sum.text, /รูป 3/); // the summary came after all three photos
    assert.match((await say(postback(user(15), 'a=confirm'))).text, /กำลังคอนเฟิร์มกับช่าง/); // not "already done"
    const id = (await db.query("SELECT a.id FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1 ORDER BY a.id DESC LIMIT 1", [user(15)])).rows[0].id;
    assert.equal((await db.query('SELECT count(*)::int n FROM booking_ref_image WHERE appointment_id=$1', [id])).rows[0].n, 3);
  });

  test('photo limits: over 5 MB refused without storing; 8 per customer per day; photo outside booking gets a hint', async () => {
    await register(user(16), 'พี');
    assert.match((await say(ev(user(16), { type: 'message', message: { type: 'image', id: 'x1' } }))).text, /ส่งรูปลายได้ตอนจอง/);
    const card = await toTime(user(16), mainLoc.id);
    await say(postback(user(16), `a=time&t=${cardTimes(card)[0]}`));
    const r = await say(ev(user(16), { type: 'message', message: { type: 'image', id: 'big1' } }));
    assert.match(r.text, /ใหญ่เกิน 5 MB/);
    assert.equal((await db.query('SELECT count(*)::int n FROM booking_ref_image WHERE line_user_id=$1', [user(16)])).rows[0].n, 0);
    // 8 photos already today (e.g. book → cancel → repeat): the next one is refused.
    for (let i = 0; i < 8; i++) await db.query("INSERT INTO booking_ref_image (store_id, line_user_id, token, content_type, data) VALUES (1,$1,$2,'image/jpeg','x')", [user(16), 'tok' + i + 'x'.repeat(20)]);
    assert.match((await say(ev(user(16), { type: 'message', message: { type: 'image', id: 'ok9' } }))).text, /ครบ 8 รูป/);
    await say(postback(user(16), 'a=stop'));
  });

  test('picked jobs longer than the chosen time allows → pick a new time for that length', async () => {
    await register(user(14), 'เอ็น');
    const card = await toTime(user(14), mainLoc.id);
    await say(postback(user(14), 'a=time&t=19:00')); // 60 min fits until 20:00
    await say(postback(user(14), 'a=job&k=hand')); await say(postback(user(14), 'a=job&k=ext')); // 150 min
    const raw0 = calls.length;
    await hook([postback(user(14), 'a=jobsdone')]);
    const r = calls.slice(raw0).find((c) => c.path === '/v2/bot/message/reply').body.messages;
    assert.match(r[0].text, /19:00 ว่างไม่พอสำหรับ 150 นาที/);
    assert.equal(r[1].type, 'flex');
    assert.ok(!cardTimes(r[1]).includes('19:00') && !cardTimes(r[1]).includes('18:00'));
    await say(postback(user(14), 'a=stop'));
  });

  test('redelivered webhook event (same webhookEventId) is handled once', async () => {
    const e = { ...postback(user(1), 'a=mine'), webhookEventId: '01HREDELIVERY0000000000001' };
    const before = calls.length;
    assert.equal(await hook([e]), 200);
    assert.equal(await hook([{ ...e, deliveryContext: { isRedelivery: true } }]), 200);
    assert.equal(calls.slice(before).filter((c) => c.path === '/v2/bot/message/reply').length, 1);
  });

  test('two quick confirm taps (two webhooks): one booking, second told it is done', async () => {
    await register(user(8), 'เอช');
    await toConfirm(user(8), second.id, 0, '13:00');
    const e1 = postback(user(8), 'a=confirm'); const e2 = postback(user(8), 'a=confirm');
    const before = calls.length;
    await Promise.all([hook([e1]), hook([e2])]);
    const replies = calls.slice(before).filter((c) => c.path === '/v2/bot/message/reply').map((c) => c.body.messages[0].text);
    assert.equal(replies.filter((t) => /กำลังคอนเฟิร์มกับช่าง/.test(t)).length, 1, replies.join(' | '));
    assert.equal(replies.filter((t) => /ทำไปแล้ว/.test(t)).length, 1, replies.join(' | '));
    const n = (await db.query('SELECT count(*)::int n FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1', [user(8)])).rows[0].n;
    assert.equal(n, 1);
  });

  test('shop cancels on the iPad: customer told via shop OA, staff group told', async () => {
    const id = (await db.query("SELECT a.id FROM appointment a JOIN customer_line cl ON cl.member_id=a.member_id WHERE cl.line_user_id=$1 AND a.status IN ('pending','confirmed')", [user(8)])).rows[0].id;
    const r = await request(`/api/appointments/${id}/cancel`, {});
    assert.equal(r.status, 200); assert.equal(r.body.status, 'cancelled');
    const p = pushesTo(user(8)).filter((c) => /ร้านยกเลิกนัด/.test(c.body.messages[0].text));
    assert.equal(p.length, 1); assert.equal(p[0].auth, `Bearer ${TOKEN}`);
    assert.equal(groupPush('Cstaff2', new RegExp(`ร้านยกเลิกนัด .*\n#${id} `)).length, 1);
    // A customer's own cancel is not echoed back to them.
    assert.equal(pushesTo(user(1)).filter((c) => /ร้านยกเลิกนัด/.test(c.body.messages[0].text)).length, 0);
  });

  test('outcome retries: 403 stops at once; feature off pauses retries', async () => {
    const card = await toTime(user(8), second.id);
    await say(postback(user(8), `a=time&t=${cardTimes(card).at(-1)}`)); // any free time
    await pickJobs(user(8), ['hand']);
    await say(postback(user(8), 'a=confirm'));
    const id = (await db.query("SELECT id FROM appointment WHERE status='pending' ORDER BY id DESC LIMIT 1")).rows[0].id;
    failOnce.set(`push:${user(8)}`, 403); // token revoked
    const assigned = (await db.query('SELECT staff_user_id FROM appointment WHERE id=$1', [id])).rows[0].staff_user_id;
    assert.equal((await request(`/api/appointments/${id}/confirm`, { staff_user_id: assigned })).status, 200);
    const row = (await db.query('SELECT notified_status, notify_attempts FROM appointment WHERE id=$1', [id])).rows[0];
    assert.deepEqual(row, { notified_status: null, notify_attempts: 4 }); // given up, no retry
    await db.query('UPDATE appointment SET notify_next_at=now() WHERE id=$1', [id]);
    await sleep(600);
    assert.equal(pushesTo(user(8)).filter((c) => /คอนเฟิร์มนัดแล้ว/.test(c.body.messages[0].text)).length, 0);
    // Feature off: a due retry waits; feature back on: it goes out.
    await put('/api/platform/features', { features: { line_booking: false } }); // off first, then make it due (no tick in between)
    await db.query('UPDATE appointment SET notify_attempts=1, notify_next_at=now() WHERE id=$1', [id]);
    await sleep(600);
    assert.equal(pushesTo(user(8)).filter((c) => /คอนเฟิร์มนัดแล้ว/.test(c.body.messages[0].text)).length, 0);
    await put('/api/platform/features', { features: { line_booking: true } });
    for (let i = 0; i < 30 && !pushesTo(user(8)).some((c) => /คอนเฟิร์มนัดแล้ว/.test(c.body.messages[0].text)); i++) await sleep(100);
    assert.equal(pushesTo(user(8)).filter((c) => /คอนเฟิร์มนัดแล้ว/.test(c.body.messages[0].text)).length, 1);
  });

  test('staff cannot change booking settings or push promos; feature off = bot silent', async () => {
    const staffLogin = await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: staff[0].id, pin: '5678' }) })).json();
    const sh = { authorization: `Bearer ${staffLogin.token}`, 'content-type': 'application/json' };
    assert.equal((await fetch(`${base}/api/crm/push`, { method: 'POST', headers: sh, body: '{"text":"x"}' })).status, 403);
    assert.equal((await fetch(`${base}/api/booking/settings`, { method: 'PUT', headers: sh, body: '{}' })).status, 403);
    assert.equal((await fetch(`${base}/api/appointments?date=${DAY}`, { headers: sh })).status, 200);
    await put('/api/platform/features', { features: { line_booking: false } });
    const before = calls.length;
    assert.equal(await hook([postback(user(1), 'a=book')]), 200);
    assert.equal(calls.length, before);
  });
} finally {
  test('cleanup', async () => { if (process.env.E2E_LOG) console.log(h.log().slice(-3000)); await h.close(); fake.close(); });
}
