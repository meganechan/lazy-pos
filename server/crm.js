// Customer LINE booking + CRM (§CRM-1) on the store's OWN LINE OA.
// Identity: the customer is the `source.userId` of a webhook event whose
// signature was verified with that store's channel secret (route in index.js).
// Nothing here ever takes a LINE user id from a request body.
//
// index.js wires it once: crm.init(deps); app.use('/api', crm.router) after the
// auth gate; crm.tick() on the scheduler. line-hooks.js forwards webhook events.
import express from 'express';
import { randomUUID, randomBytes } from 'node:crypto';
import { createLineClient, retryKeyFor } from './adapters/line.js';
import { businessClock } from './line-attendance.js';
import {
  freeSlots, inHorizon, validDate, pointsFor, normalizePhone, cleanName, parseDecision, addDays,
  pb, quick, MENU, datePicker, apptLine, when, STATUS_TH, requestMessage,
  PDPA_SHORT, consentOffer, dayLabel, timeCard, ADVANCE_DAYS, LEAD_MIN, requestDetail,
  DEFAULT_BOOKING_MIN, REF_MAX_IMAGES, REF_MAX_BYTES, REF_MAX_PER_DAY, NOTE_MAX, cleanJobs, jobsMinutes, jobsLabel, jobsPicker,
  CANCEL_BEFORE_MIN, REMIND_BEFORE_MIN, CHAT_STATE_TTL_MIN, MAX_OPEN_PER_MEMBER,
} from './crm-logic.js';

let d = null; // { pool, q, audit, lineConfig, storeFeatures, storeLocations }
const q = (...a) => d.q(...a);

// Holds a slot: confirmed, or pending and not yet expired.
const HOLDS = `(a.status='confirmed' OR (a.status='pending' AND a.expires_at > now()))`;

async function bookingEnabled(storeId) {
  return !!(await d.storeFeatures(storeId)).line_booking;
}
async function bahtPerPoint(storeId) {
  return (await q('SELECT baht_per_point FROM store_crm WHERE store_id=$1', [storeId])).rows[0]?.baht_per_point || 100;
}
async function bookableLocations(storeId) {
  return (await q(
    // Every booking waits for a technician (Tony 2026-12-19), so every branch is
    // "approval" and always tells the staff group; location_booking.mode /
    // notify_staff are kept in the table but no longer change anything.
    `SELECT l.*, 'approval' AS mode, COALESCE(lb.approval_minutes,30) AS approval_minutes, true AS notify_staff
       FROM location l LEFT JOIN location_booking lb ON lb.location_id = l.id
      WHERE l.store_id=$1 AND l.active ORDER BY l.is_default DESC, l.id`, [storeId])).rows;
}
// Staff bookable at a location: the owner's staff_location picks for that
// branch; a branch with no picks = every active staff (so a new store works).
// ponytail: no per-day schedule yet (plan step 2) — a picked staff is bookable
// every open day of that branch.
async function bookableStaff(storeId, locationId) {
  return (await q(
    `SELECT u.id, u.name FROM app_user u
      WHERE u.store_id=$1 AND u.role='staff' AND u.active
        AND (NOT EXISTS (SELECT 1 FROM staff_location sl WHERE sl.location_id=$2)
             OR EXISTS (SELECT 1 FROM staff_location sl WHERE sl.location_id=$2 AND sl.user_id=u.id))
      ORDER BY u.id`, [storeId, locationId ?? null])).rows;
}
// Who is busy when: held appointments, plus (for today) bills a technician is
// working on or assigned to — started → until started_at + estimate (at least
// 15 min more while still in progress); not started → from now for the estimate.
// ponytail: estimate defaults to 30 min when a bill has none.
async function busyFor(storeId, date, query = q) {
  // Whole business day ± 1 day margin; overlap is checked precisely in freeSlots.
  return (await query(
    `SELECT a.id, a.staff_user_id, a.starts_at, a.ends_at FROM appointment a
      WHERE a.store_id=$1 AND ${HOLDS} AND a.staff_user_id IS NOT NULL
        AND a.starts_at < ($2::date + 2)::timestamptz AND a.ends_at > ($2::date - 1)::timestamptz
     UNION ALL
     SELECT NULL::int, t.assigned_user_id, COALESCE(t.started_at, now()),
            GREATEST(COALESCE(t.started_at, now()) + make_interval(mins => COALESCE(t.est_minutes, 30)),
                     now() + CASE WHEN t.status='in_progress' THEN interval '15 minutes' ELSE interval '0' END)
       FROM ticket t
      WHERE t.store_id=$1 AND $2::date = CURRENT_DATE AND t.assigned_user_id IS NOT NULL
        AND t.status IN ('open','in_progress') AND t.voided_at IS NULL AND t.created_at::date = CURRENT_DATE`,
    [storeId, date])).rows;
}
async function apptView(storeId, id, query = q) {
  return (await query(
    `SELECT a.*, s.name AS service_name, l.name AS location_name, u.name AS staff_name, m.name AS customer_name
       FROM appointment a
       JOIN location l ON l.id = a.location_id
       LEFT JOIN service s ON s.id = a.service_id
       LEFT JOIN app_user u ON u.id = a.staff_user_id
       LEFT JOIN member m ON m.id = a.member_id
      WHERE a.id=$1 AND a.store_id=$2`, [id, storeId])).rows[0] || null;
}
// Public links to a booking's reference photos (unguessable token, no login:
// the staff group opens them in LINE). Needs PUBLIC_BASE_URL; none → no links.
async function refLinks(apptId) {
  if (!d.publicBaseUrl) return [];
  return (await q('SELECT token FROM booking_ref_image WHERE appointment_id=$1 ORDER BY id', [apptId])).rows
    .map((r) => `${d.publicBaseUrl.replace(/\/$/, '')}/r/${r.token}`);
}
// Latest consent row wins (append-only history).
async function marketingConsent(memberId) {
  return (await q('SELECT granted, created_at FROM marketing_consent WHERE member_id=$1 ORDER BY id DESC LIMIT 1', [memberId])).rows[0] || null;
}

// ---- push to a customer through the store OA (only for: approval result,
// expiry, reminder, promotion). Failures never roll back booking state.
// → 'sent' | 'retry' | 'permanent' (retrying cannot fix it: no token, no LINE
// link, 401/403 = bad or revoked token).
async function pushCustomer(storeId, appt, text, key) {
  try {
    const cfg = await d.lineConfig(storeId);
    const to = (await q('SELECT line_user_id FROM customer_line WHERE store_id=$1 AND member_id=$2', [storeId, appt.member_id])).rows[0]?.line_user_id;
    if (!cfg?.token || !to) return 'permanent';
    await createLineClient({ accessToken: cfg.token }).push(to, [quick(text, MENU)], retryKeyFor(key));
    return 'sent';
  } catch (e) {
    console.error('[crm push]', storeId, key, e.message);
    return e.status === 401 || e.status === 403 ? 'permanent' : 'retry';
  }
}

// ---- booking (one transaction, store-level advisory lock) ----
// ponytail: one lock per store serializes all bookings of a shop — fine at
// salon volume; lock per staff if a store ever books many per second.
// The customer's words for the shop: picked jobs + free text.
const noteOf = (s) => [jobsLabel(s.jobs), s.note].filter(Boolean).join(' — ') || null;
// Reference photos picked up in the chat (same store + LINE user) now belong to the booking.
const linkRefs = (tx, storeId, lineUserId, ids, apptId) => (ids?.length && lineUserId
  ? tx('UPDATE booking_ref_image SET appointment_id=$4 WHERE store_id=$1 AND line_user_id=$2 AND id = ANY($3::int[]) AND appointment_id IS NULL', [storeId, lineUserId, ids, apptId])
  : null);
async function book(storeId, memberId, s, lineUserId = null, source = 'line') {
  const client = await d.pool.connect();
  const tx = (t, p) => client.query(t, p);
  try {
    await tx('BEGIN');
    await tx("SELECT pg_advisory_xact_lock(hashtext('appointment'), $1)", [storeId]);
    const loc = (await bookableLocations(storeId)).find((l) => l.id === s.location_id);
    const minutes = jobsMinutes(s.jobs); // from the picked jobs, never from the client
    const staffIds = (await bookableStaff(storeId, s.location_id)).map((u) => u.id);
    if (!loc) { await tx('ROLLBACK'); return { ok: false, reason: 'gone' }; }
    // Under the same lock, so two quick confirms cannot both pass the cap.
    if (memberId) {
      const open = (await tx(`SELECT count(*)::int n FROM appointment a WHERE a.store_id=$1 AND a.member_id=$2 AND ${HOLDS} AND a.ends_at > now()`,
        [storeId, memberId])).rows[0].n;
      if (open >= MAX_OPEN_PER_MEMBER) { await tx('ROLLBACK'); return { ok: false, reason: 'limit' }; }
    }
    if (s.request) return await requestInsert(tx, storeId, memberId, loc, minutes, s, lineUserId);
    const slot = freeSlots({ loc, date: s.date, durationMin: minutes, staffIds, busy: await busyFor(storeId, s.date, tx) })
      .find((x) => x.time === s.time);
    if (!slot) { await tx('ROLLBACK'); return { ok: false, reason: 'taken' }; }
    // "Anyone": the free technician with the fewest held appointments that day.
    const busy = await busyFor(storeId, s.date, tx);
    const load = (id) => busy.filter((b) => b.staff_user_id === id && businessClock(new Date(b.starts_at)).day === s.date).length;
    const staffId = [...slot.staffIds].sort((x, y) => load(x) - load(y) || x - y)[0];
    // Tony 2026-12-19: never confirmed automatically — a technician confirms every booking.
    const approval = true;
    const row = (await tx(
      `INSERT INTO appointment (store_id, location_id, member_id, service_id, staff_user_id, starts_at, ends_at, status, source, expires_at, note)
       VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8, CASE WHEN $7='pending' THEN now() + make_interval(mins => $9::int) END, $10)
       RETURNING id`,
      [storeId, loc.id, memberId, staffId, slot.startsAt, slot.endsAt,
       approval ? 'pending' : 'confirmed', source, loc.approval_minutes, noteOf(s)])).rows[0];
    await linkRefs(tx, storeId, lineUserId, s.images, row.id);
    await tx('COMMIT');
    await d.audit(null, storeId, 'appointment_create', 'appointment', row.id, { via: source, member_id: memberId, status: approval ? 'pending' : 'confirmed' });
    return { ok: true, appt: await apptView(storeId, row.id), approval, minutes: loc.approval_minutes, notify: loc.notify_staff };
  } catch (e) {
    await tx('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

// "Ask the shop": a time the system could not offer (branch closed in the
// system, no free technician, or full). Always a pending request to the staff
// group; it holds nobody's slot (no technician yet) and the technician who
// confirms takes it. Runs inside book()'s transaction and lock.
async function requestInsert(tx, storeId, memberId, loc, minutes, s, lineUserId) {
  const startsAt = new Date(`${s.date}T${s.time}:00+07:00`);
  if (!inHorizon(s.date, today()) || !(startsAt.getTime() > Date.now())) { await tx('ROLLBACK'); return { ok: false, reason: 'gone' }; }
  // Each request posts to the staff group (shared owo quota): at most
  // MAX_ASKS_PER_DAY per customer in 24 h, counting cancelled ones, so
  // cancel → ask again cannot loop.
  const asks = (await tx(`SELECT count(*)::int n FROM appointment WHERE store_id=$1 AND member_id=$2 AND source='line_request' AND created_at > now() - interval '24 hours'`,
    [storeId, memberId])).rows[0].n;
  if (asks >= MAX_ASKS_PER_DAY) { await tx('ROLLBACK'); return { ok: false, reason: 'ask_limit' }; }
  const row = (await tx(
    `INSERT INTO appointment (store_id, location_id, member_id, service_id, staff_user_id, starts_at, ends_at, status, source, expires_at, note)
     VALUES ($1,$2,$3,NULL,NULL,$4,$4::timestamptz + make_interval(mins => $5::int),'pending','line_request', now() + make_interval(mins => $6::int), $7)
     RETURNING id`,
    [storeId, loc.id, memberId, startsAt, minutes, loc.approval_minutes, noteOf(s)])).rows[0];
  await linkRefs(tx, storeId, lineUserId, s.images, row.id);
  await tx('COMMIT');
  await d.audit(null, storeId, 'appointment_create', 'appointment', row.id, { via: 'line_request', member_id: memberId, status: 'pending' });
  return { ok: true, appt: await apptView(storeId, row.id), approval: true, request: true, minutes: loc.approval_minutes, notify: true };
}

// ---- one-shot decision (staff group via owo bot, or iPad) ----
// The single conditional UPDATE is the guard: only a still-pending, unexpired
// request changes, exactly once; a second / late press gets a reason.
// Taken under the same per-store lock as book(), so a confirm right at
// expires_at cannot interleave with a new booking of the freed slot.
// locationId (staff group bound to a branch) limits which requests it may decide.
// An unassigned "ask the shop" request is confirmed by a technician who takes
// it: technicianId must be an active staff bookable at that branch and free
// for the whole time (appointments + today's walk-in bills) — checked under the
// same lock as book(). Busy / not a technician → refused, request stays pending
// for someone else.
export async function decideAppointment({ storeId, appointmentId, decision, staffUserId, technicianId = staffUserId, locationId = null }) {
  if (!['confirm', 'reject'].includes(decision)) return { ok: false, reason: 'bad_decision' };
  const status = decision === 'confirm' ? 'confirmed' : 'rejected';
  const client = await d.pool.connect();
  const tx = (t, p) => client.query(t, p);
  let result;
  try {
    await tx('BEGIN');
    await tx("SELECT pg_advisory_xact_lock(hashtext('appointment'), $1)", [storeId]);
    const cur = (await tx('SELECT * FROM appointment WHERE id=$1 AND store_id=$2 FOR UPDATE', [appointmentId, storeId])).rows[0];
    if (!cur || (locationId != null && cur.location_id !== locationId)) result = { ok: false, reason: 'not_found' };
    else if (cur.status !== 'pending' || !(new Date(cur.expires_at) > new Date()))
      result = { ok: false, reason: cur.status === 'pending' || cur.status === 'expired' ? 'expired' : 'already_decided' };
    else {
      // Only a technician confirms (Tony 2026-12-19): an active staff bookable
      // at that branch, free for the whole time apart from this booking. They
      // take it — also when the system had pre-assigned someone else.
      let tech = cur.staff_user_id;
      if (status === 'confirmed') {
        const id = Number(technicianId);
        if (!(await bookableStaff(storeId, cur.location_id)).some((u) => u.id === id)) result = { ok: false, reason: 'not_technician' };
        else {
          const s = new Date(cur.starts_at).getTime(); const e = new Date(cur.ends_at).getTime();
          const busy = await busyFor(storeId, businessClock(new Date(cur.starts_at)).day, tx);
          if (busy.some((b) => b.id !== cur.id && b.staff_user_id === id && new Date(b.starts_at).getTime() < e && s < new Date(b.ends_at).getTime()))
            result = { ok: false, reason: 'busy' };
          else tech = id;
        }
      }
      if (!result) {
        await tx(`UPDATE appointment SET status=$3, decided_by=$4, decided_at=now(), staff_user_id=$5 WHERE id=$1 AND store_id=$2`,
          [appointmentId, storeId, status, staffUserId || null, tech]);
        result = { ok: true };
      }
    }
    await tx(result.ok ? 'COMMIT' : 'ROLLBACK');
  } catch (e) { await tx('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  if (!result.ok) return { ...result, appointment: result.reason === 'not_found' ? undefined : await apptView(storeId, appointmentId) };
  await d.audit(staffUserId || null, storeId, `appointment_${status}`, 'appointment', appointmentId, null);
  await notifyOutcome(storeId, appointmentId);
  return { ok: true, appointment: await apptView(storeId, appointmentId) };
}

// Tell the customer an outcome once: approval result (confirmed / rejected /
// expired) or a cancel by the shop (decided_by set; a customer's own cancel
// has decided_by NULL and is not echoed back). notified_status is claimed
// before the push; a failure releases it with backoff 1, 5, 15, 60 min, then
// gives up (also at once on 401/403 or no LINE link). The LINE retry key
// drops a duplicate if an earlier push did land.
const RETRY_BACKOFF_MIN = [1, 5, 15, 60];
const OUTCOME_SQL = `(status IN ('confirmed','rejected','expired') OR (status='cancelled' AND decided_by IS NOT NULL))`;
const OUTCOME_TEXT = {
  cancelled: (a) => `ร้านยกเลิกนัดนี้ ขออภัย 🙏\n${apptLine(a)}\nติดต่อร้าน หรือจองเวลาใหม่ได้`,
  confirmed: (a) => `ช่าง${a.staff_name ? a.staff_name + ' ' : ''}คอนเฟิร์มนัดแล้ว ✅\n${apptLine(a)}`,
  rejected: (a) => `ร้านไม่สะดวกรับนัดนี้ ขออภัย 🙏\n${apptLine(a)}\nลองเลือกเวลาอื่นได้`,
  expired: (a) => `ร้านยังไม่ยืนยันนัดนี้ (หมดเวลารอ) ขออภัย 🙏\n${apptLine(a)}\nจองเวลาอื่นได้เลย`,
};
async function notifyOutcome(storeId, id) {
  if (!(await bookingEnabled(storeId))) return;
  const claimed = (await q(
    `UPDATE appointment SET notified_status=status
      WHERE id=$1 AND store_id=$2 AND ${OUTCOME_SQL} AND decided_at IS NOT NULL
        AND notified_status IS DISTINCT FROM status
        AND notify_attempts < $3 AND (notify_next_at IS NULL OR notify_next_at <= now())
      RETURNING status, notify_attempts`,
    [id, storeId, RETRY_BACKOFF_MIN.length])).rows[0];
  if (!claimed) return;
  const appt = await apptView(storeId, id);
  const r = await pushCustomer(storeId, appt, OUTCOME_TEXT[appt.status](appt), `appt:${id}:${appt.status}`);
  if (r === 'sent') return;
  const attempts = r === 'permanent' ? RETRY_BACKOFF_MIN.length : claimed.notify_attempts + 1;
  await q(
    `UPDATE appointment SET notified_status=NULL, notify_attempts=$3,
            notify_next_at = now() + make_interval(mins => $4::int)
      WHERE id=$1 AND notified_status=$2`,
    [id, appt.status, attempts, RETRY_BACKOFF_MIN[Math.min(attempts, RETRY_BACKOFF_MIN.length) - 1]]);
}

// ---- chat state per LINE user (expires) ----
async function customerRow(storeId, userId) {
  await q('INSERT INTO customer_line (store_id, line_user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [storeId, userId]);
  return (await q('SELECT * FROM customer_line WHERE store_id=$1 AND line_user_id=$2', [storeId, userId])).rows[0];
}
async function setState(storeId, userId, state) {
  await q(
    `UPDATE customer_line SET chat_state=$3, state_expires_at=now() + make_interval(mins => $4::int)
      WHERE store_id=$1 AND line_user_id=$2`, [storeId, userId, state, CHAT_STATE_TTL_MIN]);
}

const today = () => businessClock().day;
const MAX_ASKS_PER_DAY = 3;
const instantMs = (date, time) => new Date(`${date}T${time}:00+07:00`).getTime();

// ---- booking chat: [branch] → day → time (card) → jobs + note/photos → [name] → confirm ----
// st = { step: 'book'|'jobs'|'reg_name'|'reg_phone'|'summary', data: { location_id,
//        date, time, request?, jobs: [], note, images: [ref ids] }, reg: { name, phone } }
async function locOf(storeId, id) { return (await bookableLocations(storeId)).find((l) => l.id === id) || null; }
const minutesOf = (data) => (data.jobs ? jobsMinutes(data.jobs) : DEFAULT_BOOKING_MIN);
async function slotsOn(storeId, loc, durationMin, date, busy) {
  const staff = (await bookableStaff(storeId, loc.id)).map((u) => u.id);
  return freeSlots({ loc, date, durationMin, staffIds: staff, busy: busy || await busyFor(storeId, date) });
}
const askShopBtn = (label = 'ขอเวลาอื่น (ถามร้าน)') => pb(label, 'a=ask', label);

async function startBooking(ctx) {
  const locs = await bookableLocations(ctx.storeId);
  if (!locs.length) return ctx.reply(quick('ตอนนี้ยังไม่เปิดรับจองทาง LINE โทรหาร้านได้เลย', MENU));
  if (locs.length === 1) return askDate(ctx, { step: 'book', data: { location_id: locs[0].id } });
  await setState(ctx.storeId, ctx.userId, { step: 'book', data: {} });
  return ctx.reply(quick('จองที่สาขาไหน?', locs.map((l) => pb(l.name, `a=loc&id=${l.id}`, l.name))));
}
// Day buttons: the next days that still have a free time; closed/full days are
// left out. No day at all → offer to ask the shop instead of "no slots".
async function askDate(ctx, st, lead = null) {
  const out = (m) => ctx.reply(lead ? [lead, m] : m);
  const loc = await locOf(ctx.storeId, st.data.location_id);
  if (!loc) return restart(ctx);
  const t = today(); const mins = minutesOf(st.data);
  const days = [];
  for (let i = 0; i <= ADVANCE_DAYS && days.length < 7; i++) {
    const date = addDays(t, i);
    if ((await slotsOn(ctx.storeId, loc, mins, date)).length) days.push(date);
  }
  st.step = 'book'; delete st.data.date; delete st.data.time; delete st.data.request;
  await setState(ctx.storeId, ctx.userId, st);
  if (!days.length)
    return out(quick('ระบบยังไม่มีคิวว่างให้เลือกช่วงนี้ — ส่งคำขอให้ร้านช่วยหาเวลาได้ ร้านจะตอบกลับในแชทนี้', [askShopBtn('ถามร้าน / ขอเวลา'), ...MENU]));
  return out(quick('วันไหนดี?', [
    ...days.map((date) => pb(dayLabel(date, t), `a=date&d=${date}`, dayLabel(date, t))), datePicker(t), askShopBtn(),
  ]));
}
// lead: an optional message sent first in the same reply (one reply token).
async function askTime(ctx, st, lead = null) {
  const out = (m) => ctx.reply(lead ? [lead, m] : m);
  const loc = await locOf(ctx.storeId, st.data.location_id);
  if (!loc || !validDate(st.data.date)) return restart(ctx);
  const mins = minutesOf(st.data);
  const slots = await slotsOn(ctx.storeId, loc, mins, st.data.date);
  st.step = 'book'; delete st.data.time; delete st.data.request;
  await setState(ctx.storeId, ctx.userId, st);
  const label = dayLabel(st.data.date, today());
  if (!slots.length)
    return out(quick(`${label} ระบบไม่มีเวลาว่างให้เลือก — ส่งคำขอให้ร้านช่วยดูได้ หรือเลือกวันอื่น`, [askShopBtn('ถามร้าน (เวลาอื่น)'), pb('เลือกวันอื่น', 'a=days', 'เลือกวันอื่น')]));
  return out(timeCard({
    title: label, subtitle: `${loc.name} · ประมาณ ${mins} นาที`,
    times: slots.map((x) => x.time),
    footer: [['ถามร้าน (เวลาอื่น)', 'a=ask'], ['เปลี่ยนวัน', 'a=days']],
  }));
}
// After a time: the job guide (toggle buttons) + free text / photos.
async function askJobs(ctx, st, lead = null) {
  st.step = 'jobs'; st.data.jobs ||= []; st.data.images ||= [];
  await setState(ctx.storeId, ctx.userId, st);
  const m = jobsPicker(st.data.jobs, st.data.images.length, st.data.jv || 0);
  return ctx.reply(lead ? [lead, m] : m);
}
// "เสร็จแล้ว": the picked time must still fit the summed minutes (requests skip
// the check — the shop decides); then name (first time) or the summary.
async function jobsDone(ctx, cust, st) {
  if (!st.data.request) {
    const loc = await locOf(ctx.storeId, st.data.location_id);
    if (!loc) return restart(ctx);
    const fits = (await slotsOn(ctx.storeId, loc, minutesOf(st.data), st.data.date)).some((x) => x.time === st.data.time);
    if (!fits) return askTime(ctx, st, quick(`${st.data.time} ว่างไม่พอสำหรับ ${minutesOf(st.data)} นาที — เลือกเวลาใหม่`));
  }
  st.data.jobs_done = true;
  return cust.member_id ? askSummary(ctx, st) : askName(ctx, st);
}
async function askName(ctx, st) {
  st.step = 'reg_name'; st.reg ||= {};
  let lineName = null;
  try { lineName = cleanName((await ctx.client?.profile?.(ctx.userId))?.displayName); } catch {}
  st.reg.line_name = lineName;
  await setState(ctx.storeId, ctx.userId, st);
  return ctx.reply(quick(`ครั้งแรก ขอชื่อเรียกของคุณ (พิมพ์ตอบได้เลย)\n${PDPA_SHORT}`, lineName ? [pb(`ใช้ชื่อ ${lineName}`, 'a=lname', lineName)] : []));
}
async function askSummary(ctx, st) {
  const loc = await locOf(ctx.storeId, st.data.location_id);
  if (!loc) return restart(ctx);
  st.step = 'summary';
  await setState(ctx.storeId, ctx.userId, st);
  const head = st.data.request ? 'ขอเวลา' : 'สรุปนัด';
  const what = [jobsLabel(st.data.jobs) || 'ยังไม่ระบุ', st.data.note ? `"${st.data.note}"` : '', st.data.images?.length ? `รูป ${st.data.images.length}` : ''].filter(Boolean).join(' · ');
  const who = st.reg?.name ? `\nชื่อ: ${st.reg.name}${st.reg.phone ? ' · ' + st.reg.phone : ''}\n${PDPA_SHORT}` : '';
  return ctx.reply(quick(
    `${head}\n${dayLabel(st.data.date, today())} ${st.data.date} ${st.data.time} (ประมาณ ${minutesOf(st.data)} นาที) · ${loc.name}\n${what}\nช่างจะคอนเฟิร์มกลับภายใน ${loc.approval_minutes} นาที${who}`,
    [pb(st.data.request ? 'ส่งคำขอ' : 'ยืนยันจอง', 'a=confirm', st.data.request ? 'ส่งคำขอ' : 'ยืนยันจอง'), pb('ยกเลิก', 'a=stop', 'ยกเลิก')],
  ));
}
// After a time is chosen: the job guide (once), then name/summary.
const afterTime = (ctx, cust, st) => (st.data.jobs_done ? jobsDone(ctx, cust, st) : askJobs(ctx, st));

// A reference photo sent during the job step: kept in the app DB (no external
// storage), served to the staff group by an unguessable link, purged by the tick.
async function saveRefImage(ctx, st, messageId) {
  if ((st.data.images || []).length >= REF_MAX_IMAGES) return { ok: false, reason: 'too_many' };
  // Per customer per 24 h, booked or not (book → cancel → repeat can't fill the DB).
  const today24 = (await q(`SELECT count(*)::int n FROM booking_ref_image WHERE store_id=$1 AND line_user_id=$2 AND created_at > now() - interval '24 hours'`,
    [ctx.storeId, ctx.userId])).rows[0].n;
  if (today24 >= REF_MAX_PER_DAY) return { ok: false, reason: 'daily' };
  let content;
  try { content = await ctx.client?.content?.(messageId, REF_MAX_BYTES); } catch (e) {
    console.error('[crm image]', ctx.storeId, e.message);
    if (e.tooLarge) return { ok: false, reason: 'size' };
  }
  if (!content?.data?.length) return { ok: false, reason: 'fetch' };
  if (content.data.length > REF_MAX_BYTES || !/^image\/(jpeg|png|webp)$/.test(content.type || '')) return { ok: false, reason: 'size' };
  const row = (await q(
    `INSERT INTO booking_ref_image (store_id, line_user_id, token, content_type, data) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [ctx.storeId, ctx.userId, randomBytes(18).toString('base64url'), content.type, content.data])).rows[0];
  st.data.images = [...(st.data.images || []), row.id];
  return { ok: true };
}

async function restart(ctx) {
  await setState(ctx.storeId, ctx.userId, {});
  return ctx.reply(quick('ข้อมูลไม่ครบหรือหมดเวลา เริ่มใหม่ได้เลย', MENU));
}

async function showMine(ctx, memberId) {
  const rows = (await q(
    `SELECT a.id FROM appointment a WHERE a.store_id=$1 AND a.member_id=$2
        AND (${HOLDS}) AND a.starts_at > now() ORDER BY a.starts_at LIMIT 5`, [ctx.storeId, memberId])).rows;
  if (!rows.length) return ctx.reply(quick('ยังไม่มีนัด', MENU));
  const appts = await Promise.all(rows.map((r) => apptView(ctx.storeId, r.id)));
  const cancellable = appts.filter((a) => new Date(a.starts_at).getTime() - Date.now() > CANCEL_BEFORE_MIN * 60000);
  return ctx.reply(quick(
    appts.map((a) => `${apptLine(a)}\n  ${STATUS_TH[a.status]}`).join('\n'),
    [...cancellable.map((a) => pb(`ยกเลิก #${a.id}`, `a=cancel&id=${a.id}`, `ยกเลิกนัด #${a.id}`)), ...MENU],
  ));
}
async function memberPoints(storeId, memberId) {
  const rate = await bahtPerPoint(storeId);
  const bills = (await q(
    `SELECT t.id, t.closed_at,
            (SELECT COALESCE(SUM(p.amount),0)::float FROM payment p WHERE p.ticket_id=t.id AND p.status='success') AS paid,
            (SELECT string_agg(COALESCE(s.name, ti.custom_name), ', ') FROM ticket_item ti LEFT JOIN service s ON s.id=ti.service_id WHERE ti.ticket_id=t.id) AS items
       FROM ticket t
      WHERE t.member_id=$1 AND t.store_id=$2 AND t.status='closed' AND t.voided_at IS NULL
      ORDER BY t.closed_at DESC`, [memberId, storeId])).rows.map((b) => ({ ...b, points: pointsFor(b.paid, rate) }));
  return { baht_per_point: rate, points: bills.reduce((n, b) => n + b.points, 0), bills };
}
async function showPoints(ctx, memberId) {
  const p = await memberPoints(ctx.storeId, memberId);
  const c = await marketingConsent(memberId);
  const hist = p.bills.slice(0, 5).map((b) => `${when(b.closed_at)} ${b.items || '-'} ฿${b.paid} (+${b.points})`).join('\n');
  return ctx.reply(quick(
    `แต้มสะสม ${p.points} แต้ม (ทุก ฿${p.baht_per_point} = 1 แต้ม)\n${hist || 'ยังไม่มีประวัติ'}\n\nรับข่าวสาร/โปรโมชัน: ${c?.granted ? 'รับ' : 'ไม่รับ'}`,
    [c?.granted ? pb('หยุดรับข่าวสาร', 'a=consent&v=0', 'หยุดรับข่าวสาร') : pb('ยินยอมรับข่าวสาร', 'a=consent&v=1', 'ยินยอมรับข่าวสาร'), ...MENU],
  ));
}

async function registerMember(ctx, reg) {
  const { storeId, userId } = ctx;
  const client = await d.pool.connect();
  const tx = (t, p) => client.query(t, p);
  let memberId;
  try {
    await tx('BEGIN');
    const locked = (await tx('SELECT member_id FROM customer_line WHERE store_id=$1 AND line_user_id=$2 FOR UPDATE', [storeId, userId])).rows[0];
    memberId = locked?.member_id;
    if (!memberId) {
      // Always a NEW member keyed on the verified LINE user. Never attach to an
      // existing member by typed phone/name (that would hand someone else's
      // history and points to whoever types their number).
      memberId = (await tx('INSERT INTO member (store_id, name, phone, notes) VALUES ($1,$2,$3,$4) RETURNING id',
        [storeId, reg.name, reg.phone || null, 'สมัครผ่าน LINE'])).rows[0].id;
      // pdpa_ack_at: the short privacy line was on the summary they confirmed.
      // Marketing consent stays opt-in (offered after booking).
      await tx('UPDATE customer_line SET member_id=$3, pdpa_ack_at=now() WHERE store_id=$1 AND line_user_id=$2', [storeId, userId, memberId]);
    }
    await tx('COMMIT');
  } catch (e) { await tx('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  await d.audit(null, storeId, 'member_line_register', 'member', memberId, null);
  return memberId;
}

// Post to the branch's staff group (owo bot). Each push counts once per group
// member against the shared owo quota; a failure never undoes the booking.
// → true when the group got it.
async function notifyStaff(ctx, locationId, message, key) {
  if (!ctx.staffPush) return false;
  try { await ctx.staffPush(ctx.storeId, locationId, Array.isArray(message) ? message : [message], key); return true; }
  catch (e) { console.error('[crm staffPush]', ctx.storeId, key, e.message); return false; }
}

// Customer 1:1 event (signature already verified by the webhook route).
// ctx = { storeId, reply(msg), staffPush?(storeId, locationId, messages, key) }
// One customer's events run one at a time, in arrival order: LINE delivers each
// photo of a multi-photo send (and a quick "เสร็จแล้ว") as its own webhook, and
// every handler reads → changes → writes the chat state.
// ponytail: in memory (one app instance) — use pg_advisory_lock on
// (store, user) if the app ever runs several instances.
const userQueues = new Map();
export function handleCustomerEvent(ctx, ev) {
  const src = ev.source || {};
  if (src.type !== 'user' || !src.userId) return Promise.resolve();
  const key = `${ctx.storeId}:${src.userId}`;
  const run = (userQueues.get(key) || Promise.resolve()).then(() => handleOne(ctx, ev), () => handleOne(ctx, ev));
  const tail = run.catch(() => {});
  userQueues.set(key, tail);
  tail.then(() => { if (userQueues.get(key) === tail) userQueues.delete(key); });
  return run;
}
async function handleOne(ctx, ev) {
  const src = ev.source || {};
  if (!(await bookingEnabled(ctx.storeId))) return;
  // LINE redelivers after timeouts; handle each webhookEventId once (same
  // table as the staff webhook; pruned there after 2 days).
  if (ev.webhookEventId && !(await q(
    'INSERT INTO line_event_seen (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id',
    [ev.webhookEventId])).rows[0]) return;
  if (ev.type === 'unfollow') return;
  ctx = { ...ctx, userId: src.userId };
  const cust = await customerRow(ctx.storeId, src.userId);
  const live = cust.state_expires_at && new Date(cust.state_expires_at) > new Date();
  const st = live && cust.chat_state?.step ? cust.chat_state : { data: {} };
  st.data ||= {};
  const p = ev.type === 'postback' ? new URLSearchParams(ev.postback?.data || '') : null;
  const a = p?.get('a');
  const text = ev.type === 'message' && ev.message?.type === 'text' ? ev.message.text.trim() : null;

  const memberId = cust.member_id;
  const pick = (k) => Number(p?.get(k));

  // Registration steps (only when a booking needs it, or "สมัครสะสมแต้ม").
  if (st.step === 'reg_name' && (text || a === 'lname')) {
    const name = cleanName(a === 'lname' ? st.reg?.line_name : text);
    if (!name) return ctx.reply(quick('ขอชื่อสั้นๆ (ไม่เกิน 60 ตัวอักษร)'));
    st.reg = { ...st.reg, name }; st.step = 'reg_phone';
    await setState(ctx.storeId, ctx.userId, st);
    return ctx.reply(quick(`คุณ${name} ขอเบอร์โทรไว้ติดต่อเรื่องนัด (ไม่บังคับ)`, [pb('ข้าม', 'a=skipphone', 'ข้าม')]));
  }
  if (st.step === 'reg_phone' && (text || a === 'skipphone')) {
    if (text) {
      const phone = normalizePhone(text);
      if (!phone) return ctx.reply(quick('เบอร์ไม่ถูกต้อง พิมพ์ใหม่ เช่น 0812345678', [pb('ข้าม', 'a=skipphone', 'ข้าม')]));
      st.reg.phone = phone;
    }
    if (st.intent === 'register') {
      await setState(ctx.storeId, ctx.userId, {});
      await registerMember(ctx, st.reg);
      return ctx.reply(quick(`สมัครสะสมแต้มแล้ว ✅\n${PDPA_SHORT}`, [consentOffer(), ...MENU]));
    }
    return askSummary(ctx, st);
  }
  if (ev.type === 'follow') return ctx.reply(quick('ยินดีต้อนรับ 🙏 กด "จองคิว" ด้านล่างได้เลย', MENU));

  // Job step: toggles, free text (details / wanted technician) and photos.
  if (st.step === 'jobs') {
    if (a === 'job') {
      // Buttons carry the picker version: a second tap on an old row is ignored.
      if (p.get('v') != null && Number(p.get('v')) !== (st.data.jv || 0)) return askJobs(ctx, st);
      st.data.jv = (st.data.jv || 0) + 1;
      const k = p.get('k'); const jobs = new Set(st.data.jobs || []);
      if (k === 'unsure') { jobs.clear(); jobs.add('unsure'); } else if (cleanJobs([k]).length) { jobs.delete('unsure'); jobs.has(k) ? jobs.delete(k) : jobs.add(k); }
      st.data.jobs = cleanJobs([...jobs]);
      return askJobs(ctx, st);
    }
    if (text) {
      st.data.note = [st.data.note, text].filter(Boolean).join(' / ').slice(0, NOTE_MAX);
      return askJobs(ctx, st);
    }
    if (ev.type === 'message' && ev.message?.type === 'image') {
      const r = await saveRefImage(ctx, st, ev.message.id);
      await setState(ctx.storeId, ctx.userId, st);
      if (!r.ok) return askJobs(ctx, st, quick({ too_many: `ส่งรูปได้สูงสุด ${REF_MAX_IMAGES} รูปต่อการจอง`, daily: `วันนี้ส่งรูปครบ ${REF_MAX_PER_DAY} รูปแล้ว พิมพ์บอกแทนได้`, size: 'รูปใหญ่เกิน 5 MB หรือไม่ใช่รูป ลองรูปอื่น' }[r.reason] || 'รับรูปนี้ไม่ได้ ลองส่งใหม่ หรือพิมพ์บอกแทน'));
      return askJobs(ctx, st);
    }
    if (a === 'jobsdone') return jobsDone(ctx, cust, st);
  }

  switch (a) {
    case 'book': return startBooking(ctx);
    case 'loc': {
      if (!(await locOf(ctx.storeId, pick('id')))) return restart(ctx);
      return askDate(ctx, { step: 'book', data: { location_id: pick('id') } });
    }
    case 'days': return st.data.location_id ? askDate(ctx, st) : restart(ctx);
    case 'date': {
      if (!st.data.location_id) return restart(ctx);
      const date = ev.postback?.params?.date || p.get('d');
      if (!inHorizon(date, today())) return askDate(ctx, st);
      st.data.date = date;
      return askTime(ctx, st);
    }
    case 'time': {
      if (!validDate(st.data.date) || !/^\d\d:\d\d$/.test(p.get('t') || '')) return restart(ctx);
      st.data.time = p.get('t'); delete st.data.request;
      return afterTime(ctx, cust, st);
    }
    case 'ask': { // ask the shop: customer proposes a day + time
      const loc = await locOf(ctx.storeId, st.data.location_id);
      if (!loc) return restart(ctx);
      const t = today();
      const day = validDate(st.data.date) ? st.data.date : t;
      return ctx.reply(quick('อยากได้วันไหน เวลาไหน? เลือกแล้วร้านจะยืนยันในแชทนี้', [{
        type: 'action', action: { type: 'datetimepicker', label: 'เลือกวันเวลา', data: 'a=askat', mode: 'datetime',
          initial: `${day}T13:00`, min: `${t}T00:00`, max: `${addDays(t, ADVANCE_DAYS)}T23:59` },
      }]));
    }
    case 'askat': {
      const m = String(ev.postback?.params?.datetime || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/);
      if (!m || !st.data.location_id) return restart(ctx);
      if (!inHorizon(m[1], today()) || instantMs(m[1], m[2]) < Date.now() + LEAD_MIN * 60000)
        return ctx.reply(quick(`เลือกเวลาล่วงหน้าอย่างน้อย ${LEAD_MIN} นาที ภายใน ${ADVANCE_DAYS} วัน`, [askShopBtn('เลือกใหม่')]));
      st.data.date = m[1]; st.data.time = m[2]; st.data.request = true;
      return afterTime(ctx, cust, st);
    }
    case 'confirm': {
      // Claim the summary atomically: of two quick taps (two webhooks) only one
      // gets the state back; the other sees it already taken.
      const claimed = (await q(
        // (self-join: RETURNING gives the new row, o keeps the state before it)
        `UPDATE customer_line c SET chat_state='{}'
           FROM customer_line o
          WHERE c.store_id=$1 AND c.line_user_id=$2 AND o.store_id=c.store_id AND o.line_user_id=c.line_user_id
            AND c.state_expires_at > now() AND c.chat_state->>'step'='summary'
          RETURNING o.chat_state`,
        [ctx.storeId, ctx.userId])).rows[0]?.chat_state;
      if (!claimed) return ctx.reply(quick('รายการนี้ทำไปแล้ว ดูได้ที่ "นัดของฉัน"', MENU));
      const mid = memberId || (claimed.reg?.name ? await registerMember(ctx, claimed.reg) : null);
      if (!mid) return restart(ctx);
      const r = await book(ctx.storeId, mid, claimed.data, ctx.userId);
      if (r.reason === 'ask_limit') return ctx.reply(quick(`ส่งคำขอถึงร้านได้วันละ ${MAX_ASKS_PER_DAY} ครั้ง — โทรหาร้านได้เลย`, MENU));
      if (r.reason === 'limit') return ctx.reply(quick(`มีนัดที่ยังไม่ถึงครบ ${MAX_OPEN_PER_MEMBER} นัดแล้ว ยกเลิกนัดเดิมใน "นัดของฉัน" ก่อนจองเพิ่ม`, MENU));
      if (!r.ok) {
        if (claimed.data.request) return restart(ctx);
        return askTime(ctx, { step: 'book', data: claimed.data }, quick('เวลานั้นเพิ่งมีคนจองไป เลือกเวลาใหม่ได้เลย'));
      }
      const extra = (await marketingConsent(mid)) ? [] : [consentOffer()];
      // Every booking waits for a technician (staff group or iPad): card + details/photos in one push.
      const sent = await notifyStaff(ctx, r.appt.location_id, [requestMessage(r.appt), requestDetail(r.appt, await refLinks(r.appt.id))], `appt:${r.appt.id}:request`);
      return ctx.reply(quick(sent
        ? `กำลังคอนเฟิร์มกับช่าง ⏳ จะแจ้งกลับในแชทนี้ภายใน ${r.minutes} นาที\n${apptLine(r.appt)}`
        : `บันทึกคำขอแล้ว ร้านจะเห็นในระบบของร้าน (ถ้าด่วนโทรหาร้านได้)\n${apptLine(r.appt)}`, [...extra, ...MENU]));
    }
    case 'stop':
      await setState(ctx.storeId, ctx.userId, {});
      return ctx.reply(quick('ยกเลิกการจองแล้ว', MENU));
    case 'mine':
      return memberId ? showMine(ctx, memberId) : ctx.reply(quick('ยังไม่มีนัด', MENU));
    case 'register':
      if (memberId) return showPoints(ctx, memberId);
      return askName(ctx, { step: 'reg_name', intent: 'register', data: {} });
    case 'cancel': {
      if (!memberId) return ctx.reply(quick('ยังไม่มีนัด', MENU));
      const row = (await q(
        // decided_by NULL = the customer's own cancel (not echoed back), also
        // after a technician had confirmed it.
        `UPDATE appointment SET status='cancelled', decided_at=now(), decided_by=NULL
          WHERE id=$1 AND store_id=$2 AND member_id=$3 AND status IN ('pending','confirmed')
            AND starts_at > now() + make_interval(mins => $4::int) RETURNING id, location_id`,
        [pick('id'), ctx.storeId, memberId, CANCEL_BEFORE_MIN])).rows[0];
      if (row) {
        await d.audit(null, ctx.storeId, 'appointment_cancelled', 'appointment', row.id, { via: 'line_customer' });
        const loc = (await bookableLocations(ctx.storeId)).find((l) => l.id === row.location_id);
        if (loc?.notify_staff) {
          const ap = await apptView(ctx.storeId, row.id);
          await notifyStaff(ctx, row.location_id, { type: 'text', text: `❌ ลูกค้ายกเลิกนัด\n${apptLine(ap)}\nลูกค้า ${ap.customer_name}` }, `appt:${row.id}:cancelled`);
        }
      }
      return ctx.reply(quick(row ? `ยกเลิกนัด #${row.id} แล้ว` : `ยกเลิกไม่ได้ (ต้องก่อนนัด ${CANCEL_BEFORE_MIN / 60} ชม.) โทรหาร้านได้`, MENU));
    }
    case 'points':
      if (memberId) return showPoints(ctx, memberId);
      return ctx.reply(quick('ยังไม่ได้เป็นสมาชิก — สมัครครั้งเดียว จองและจ่ายที่ร้านแล้วได้แต้มอัตโนมัติ', [pb('สมัครสะสมแต้ม', 'a=register', 'สมัครสะสมแต้ม'), ...MENU]));
    case 'consent': {
      if (!memberId) return ctx.reply(quick('สมัครสะสมแต้มก่อน แล้วค่อยเลือกรับข่าวสารได้', [pb('สมัครสะสมแต้ม', 'a=register', 'สมัครสะสมแต้ม')]));
      const granted = p.get('v') === '1';
      await q('INSERT INTO marketing_consent (store_id, member_id, granted, source) VALUES ($1,$2,$3,$4)', [ctx.storeId, memberId, granted, 'line_chat']);
      await d.audit(null, ctx.storeId, 'marketing_consent', 'member', memberId, { granted });
      return ctx.reply(quick(granted ? 'รับข่าวสาร/โปรโมชันแล้ว ✅' : 'หยุดส่งข่าวสาร/โปรโมชันแล้ว (ยังได้แจ้งเตือนนัดตามปกติ)', MENU));
    }
  }
  if (ev.type === 'message' && ev.message?.type === 'image')
    return ctx.reply(quick('ส่งรูปลายได้ตอนจอง — กด "จองคิว" เลือกเวลา แล้วส่งรูปในขั้นเลือกงาน', MENU));
  return ctx.reply(quick('เลือกเมนูได้เลย', MENU));
}

// Staff group (owo bot) events forwarded by line-hooks.onStaffGroupEvent.
// ctx = { storeId, staffUser:{id,name}|null, reply(msg) } → true when handled.
export async function handleStaffGroupEvent(ctx, ev) {
  if (ev.type !== 'message' || ev.message?.type !== 'text') return false;
  const cmd = parseDecision(ev.message.text);
  if (!cmd) return false;
  if (!ctx.staffUser) { await ctx.reply({ type: 'text', text: 'ยังไม่ได้ผูก LINE กับพนักงาน — ให้เจ้าของร้านผูกก่อน' }); return true; }
  const r = await decideAppointment({ storeId: ctx.storeId, appointmentId: cmd.id, decision: cmd.decision, staffUserId: ctx.staffUser.id, locationId: ctx.locationId ?? null });
  const msg = r.ok
    ? `${cmd.decision === 'confirm' ? '✅ ยืนยัน' : '❌ ปฏิเสธ'} #${cmd.id} โดย ${ctx.staffUser.name} — แจ้งลูกค้าแล้ว`
    : { not_found: `ไม่พบคำขอ #${cmd.id}`, expired: `#${cmd.id} หมดเวลาแล้ว ลูกค้าได้รับแจ้งว่ายังไม่ยืนยัน`, already_decided: `#${cmd.id} ตอบไปแล้ว (${STATUS_TH[r.appointment?.status] || ''})`,
        busy: `${ctx.staffUser.name} มีคิวเวลานี้แล้ว — #${cmd.id} ยังรอช่างคนอื่นกดยืนยัน`,
        not_technician: `${ctx.staffUser.name} ไม่ได้เป็นช่างที่รับจองสาขานี้ — #${cmd.id} ยังรอช่างคนอื่น` }[r.reason] || 'ทำรายการไม่ได้';
  await ctx.reply({ type: 'text', text: msg });
  return true;
}

// ---- scheduler: expire pending requests + reminders ----
let ticking = false;
export async function tick() {
  if (ticking || !d) return;
  ticking = true;
  try {
    const expired = (await q(
      `UPDATE appointment SET status='expired', decided_at=now()
        WHERE status='pending' AND expires_at <= now() RETURNING id, store_id`)).rows;
    for (const e of expired) await d.audit(null, e.store_id, 'appointment_expired', 'appointment', e.id, null);
    // Outcomes the customer has not been told yet (new expiries + failed
    // pushes whose backoff is due), only for stores with LINE booking on.
    // After the last backoff step "นัดของฉัน" is the customer's fallback.
    const untold = (await q(
      `SELECT a.id, a.store_id FROM appointment a
         JOIN store_settings ss ON ss.store_id = a.store_id AND (ss.features->>'line_booking')::boolean IS TRUE
        WHERE ${OUTCOME_SQL.replace(/\b(status|decided_by)\b/g, 'a.$1')} AND a.decided_at IS NOT NULL
          AND a.notified_status IS DISTINCT FROM a.status AND a.member_id IS NOT NULL
          AND a.notify_attempts < $1 AND (a.notify_next_at IS NULL OR a.notify_next_at <= now())
        ORDER BY a.id LIMIT 50`, [RETRY_BACKOFF_MIN.length])).rows;
    for (const u of untold) await notifyOutcome(u.store_id, u.id);
    // Reference photos (PDPA): gone 30 days after the appointment, 7 days after
    // it was rejected / expired / cancelled, or 1 day if never booked.
    await q(`DELETE FROM booking_ref_image r
              WHERE (r.appointment_id IS NULL AND r.created_at < now() - interval '1 day')
                 OR EXISTS (SELECT 1 FROM appointment a WHERE a.id = r.appointment_id
                              AND (a.ends_at < now() - interval '30 days'
                                   OR (a.status IN ('rejected','expired','cancelled') AND a.decided_at < now() - interval '7 days')))`);
    // Remind once, only bookings made before the reminder window opened.
    const due = (await q(
      `UPDATE appointment a SET reminded_at=now()
         FROM store_settings ss
        WHERE ss.store_id = a.store_id AND (ss.features->>'line_booking')::boolean IS TRUE
          AND a.status='confirmed' AND a.reminded_at IS NULL AND a.member_id IS NOT NULL
          AND a.starts_at > now() AND a.starts_at <= now() + make_interval(mins => $1::int)
          AND a.created_at < a.starts_at - make_interval(mins => $1::int)
        RETURNING a.id, a.store_id`, [REMIND_BEFORE_MIN])).rows;
    for (const r of due) {
      const appt = await apptView(r.store_id, r.id);
      const sent = await pushCustomer(r.store_id, appt, `⏰ เตือนนัดวันนี้\n${apptLine(appt)}`, `appt:${r.id}:remind`);
      // Release the claim so the next tick retries; the retry key stops duplicates.
      if (sent === 'retry') await q('UPDATE appointment SET reminded_at=NULL WHERE id=$1 AND starts_at > now()', [r.id]);
    }
  } finally { ticking = false; }
}

// ---- staff / owner API (mounted after the auth gate) ----
export const router = express.Router();
const owner = (req, res, next) => (req.user?.role === 'owner' ? next() : res.status(403).json({ error: 'forbidden' }));

// Appointment list for the iPad (store-wide, optional ?date & ?location_id).
router.get('/appointments', async (req, res) => {
  const date = validDate(req.query.date) ? req.query.date : today();
  const params = [req.user.storeId, date];
  let locSql = '';
  if (req.query.location_id) { params.push(Number(req.query.location_id)); locSql = `AND a.location_id=$${params.length}`; }
  const rows = (await q(
    `SELECT a.id, a.location_id, a.member_id, a.service_id, a.staff_user_id, a.starts_at, a.ends_at, a.status, a.source, a.expires_at, a.note,
            ARRAY(SELECT r.token FROM booking_ref_image r WHERE r.appointment_id = a.id ORDER BY r.id) AS ref_tokens,
            s.name AS service_name, l.name AS location_name, u.name AS staff_name, m.name AS customer_name, m.phone AS customer_phone
       FROM appointment a JOIN location l ON l.id=a.location_id
       LEFT JOIN service s ON s.id=a.service_id LEFT JOIN app_user u ON u.id=a.staff_user_id LEFT JOIN member m ON m.id=a.member_id
      WHERE a.store_id=$1 AND a.starts_at >= $2::date::timestamptz AND a.starts_at < ($2::date + 1)::timestamptz ${locSql}
      ORDER BY a.starts_at`, params)).rows;
  res.json(rows);
});

for (const decision of ['confirm', 'reject']) {
  router.post(`/appointments/:id/${decision}`, async (req, res) => {
    // An unassigned request needs the technician who takes it (iPad: picked in
    // the list, default the logged-in user).
    const r = await decideAppointment({ storeId: req.user.storeId, appointmentId: Number(req.params.id), decision, staffUserId: req.user.id,
      technicianId: req.body?.staff_user_id ?? req.user.id });
    if (!r.ok) return res.status(r.reason === 'not_found' ? 404 : 409).json({ error: r.reason });
    res.json(r.appointment);
  });
}

// Technicians the iPad can assign to an unassigned request, per branch.
router.get('/appointments/technicians', async (req, res) => {
  const locs = await bookableLocations(req.user.storeId);
  res.json(Object.fromEntries(await Promise.all(locs.map(async (l) => [l.id, await bookableStaff(req.user.storeId, l.id)]))));
});

router.post('/appointments/:id/cancel', async (req, res) => {
  const row = (await q(
    `UPDATE appointment SET status='cancelled', decided_by=$3, decided_at=now()
      WHERE id=$1 AND store_id=$2 AND status IN ('pending','confirmed') RETURNING id, location_id`,
    [Number(req.params.id), req.user.storeId, req.user.id])).rows[0];
  if (!row) return res.status(409).json({ error: 'not_cancellable' });
  await d.audit(req.user.id, req.user.storeId, 'appointment_cancelled', 'appointment', row.id, { via: 'staff' });
  await notifyOutcome(req.user.storeId, row.id); // customer, via the shop OA (retried by the tick)
  const a = await apptView(req.user.storeId, row.id);
  const loc = (await bookableLocations(req.user.storeId)).find((l) => l.id === row.location_id);
  if (loc?.notify_staff) await notifyStaff({ storeId: req.user.storeId, staffPush: d.staffPush }, row.location_id,
    { type: 'text', text: `❌ ร้านยกเลิกนัด (โดย ${req.user.name})\n${apptLine(a)}\nลูกค้า ${a.customer_name || '-'}` }, `appt:${row.id}:shop_cancelled`);
  res.json(a);
});

router.get('/booking/settings', owner, async (req, res) => {
  const storeId = req.user.storeId;
  const [locs, staff, picks] = await Promise.all([
    bookableLocations(storeId),
    q("SELECT id, name FROM app_user WHERE store_id=$1 AND role='staff' AND active ORDER BY id", [storeId]).then((r) => r.rows),
    q('SELECT location_id, user_id FROM staff_location WHERE store_id=$1', [storeId]).then((r) => r.rows),
  ]);
  res.json({
    baht_per_point: await bahtPerPoint(storeId),
    staff,
    locations: locs.map((l) => ({
      location_id: l.id, name: l.name, approval_minutes: l.approval_minutes,
      staff_ids: picks.filter((x) => x.location_id === l.id).map((x) => x.user_id), // [] = every active staff
    })),
  });
});

// Validates everything first, then writes in one transaction (no half-saved form).
router.put('/booking/settings', owner, async (req, res) => {
  const b = req.body || {};
  const storeId = req.user.storeId;
  const n = b.baht_per_point === undefined ? null : Number(b.baht_per_point);
  if (n !== null && (!Number.isInteger(n) || n < 1 || n > 100000)) return res.status(400).json({ error: 'bad baht_per_point' });
  const staffIds = new Set((await q("SELECT id FROM app_user WHERE store_id=$1 AND role='staff'", [storeId])).rows.map((r) => r.id));
  const rows = [];
  for (const l of Array.isArray(b.locations) ? b.locations : []) {
    const mins = l.approval_minutes === undefined ? 30 : Number(l.approval_minutes);
    if (!Number.isInteger(mins) || mins < 5 || mins > 1440) return res.status(400).json({ error: 'bad approval_minutes' });
    const own = (await q('SELECT id FROM location WHERE id=$1 AND store_id=$2', [Number(l.location_id), storeId])).rows[0];
    if (!own) return res.status(404).json({ error: 'location not found' });
    const picks = l.staff_ids === undefined ? undefined : (Array.isArray(l.staff_ids) ? [...new Set(l.staff_ids.map(Number))] : null);
    if (picks === null || (picks && !picks.every((id) => staffIds.has(id)))) return res.status(400).json({ error: 'bad staff_ids' });
    rows.push({ id: own.id, mins, picks });
  }
  const client = await d.pool.connect();
  const tx = (t, p) => client.query(t, p);
  try {
    await tx('BEGIN');
    if (n !== null) await tx(`INSERT INTO store_crm (store_id, baht_per_point) VALUES ($1,$2)
             ON CONFLICT (store_id) DO UPDATE SET baht_per_point=$2, updated_at=now()`, [storeId, n]);
    for (const r of rows) {
      await tx(`INSERT INTO location_booking (location_id, store_id, mode, approval_minutes, notify_staff) VALUES ($1,$2,'approval',$3,true)
               ON CONFLICT (location_id) DO UPDATE SET mode='approval', approval_minutes=$3, notify_staff=true`, [r.id, storeId, r.mins]);
      if (r.picks) {
        await tx('DELETE FROM staff_location WHERE location_id=$1', [r.id]);
        if (r.picks.length) await tx('INSERT INTO staff_location (store_id, user_id, location_id) SELECT $1, u, $2 FROM unnest($3::int[]) u', [storeId, r.id, r.picks]);
      }
    }
    await tx('COMMIT');
  } catch (e) { await tx('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  await d.audit(req.user.id, storeId, 'booking_settings_update', 'store_crm', storeId, b);
  res.json({ ok: true });
});

// CRM view of one member: points, bills, consent history, LINE linked.
router.get('/crm/members/:id', async (req, res) => {
  const m = (await q('SELECT id, name, phone FROM member WHERE id=$1 AND store_id=$2', [req.params.id, req.user.storeId])).rows[0];
  if (!m) return res.status(404).json({ error: 'not found' });
  const [pts, consent, line] = await Promise.all([
    memberPoints(req.user.storeId, m.id),
    q('SELECT granted, source, created_at FROM marketing_consent WHERE member_id=$1 ORDER BY id DESC', [m.id]).then((r) => r.rows),
    q('SELECT 1 FROM customer_line WHERE store_id=$1 AND member_id=$2', [req.user.storeId, m.id]).then((r) => r.rows.length > 0),
  ]);
  res.json({ ...m, ...pts, consent_history: consent, marketing: !!consent[0]?.granted, line_linked: line });
});

// Targeted push (owner): promotion → only members whose latest consent is
// granted; kind 'notice' is not offered here (reminders are automatic).
// Audience: member_ids, or service_id (+ within_days) from closed bills.
// dry_run → recipient count only (push quota is per recipient).
router.post('/crm/push', owner, async (req, res) => {
  const b = req.body || {};
  const storeId = req.user.storeId;
  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (!text || text.length > 2000) return res.status(400).json({ error: 'text required (≤2000)' });
  const params = [storeId];
  let filter = '';
  if (Array.isArray(b.member_ids)) {
    params.push(b.member_ids.map(Number).filter(Number.isInteger));
    filter += ` AND cl.member_id = ANY($${params.length}::int[])`;
  }
  if (b.service_id != null) {
    params.push(Number(b.service_id));
    const svc = `$${params.length}`;
    params.push(Number.isInteger(Number(b.within_days)) && Number(b.within_days) > 0 ? Number(b.within_days) : 3650);
    filter += ` AND EXISTS (SELECT 1 FROM ticket t JOIN ticket_item ti ON ti.ticket_id=t.id
                 WHERE t.store_id=$1 AND t.member_id=cl.member_id AND t.status='closed' AND t.voided_at IS NULL
                   AND ti.service_id=${svc} AND t.closed_at > now() - make_interval(days => $${params.length}::int))`;
  }
  const to = (await q(
    `SELECT cl.line_user_id FROM customer_line cl
      WHERE cl.store_id=$1 AND cl.member_id IS NOT NULL
        AND (SELECT granted FROM marketing_consent mc WHERE mc.member_id=cl.member_id ORDER BY mc.id DESC LIMIT 1) IS TRUE
        ${filter}`, params)).rows.map((r) => r.line_user_id);
  if (b.dry_run) return res.json({ recipients: to.length, sent: 0 });
  // Idempotent send: the client makes one key per composed message; a double
  // click, client retry or a retry after a failed batch never re-sends to
  // anyone already claimed under that key (crm_push_recipient PK).
  const key = typeof b.idempotency_key === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(b.idempotency_key) ? b.idempotency_key : null;
  if (!key) return res.status(400).json({ error: 'idempotency_key required' });
  if (!to.length) return res.json({ recipients: 0, sent: 0 });
  const cfg = await d.lineConfig(storeId);
  if (!cfg?.token) return res.status(409).json({ error: 'line_not_configured' });
  const client = createLineClient({ accessToken: cfg.token });
  let sent = 0; let failed = null;
  // A batch keeps its id (= LINE retry key) across retries: a failed batch is
  // re-sent as the same batch, so if the first call did land LINE drops it,
  // whatever else was claimed meanwhile. Someone who withdrew consent since is
  // released from the batch first.
  await q(`DELETE FROM crm_push_recipient WHERE store_id=$1 AND idem_key=$2 AND failed AND NOT (line_user_id = ANY($3::text[]))`, [storeId, key, to]);
  const send = async (batchId, ids) => {
    try {
      await client.multicast(ids, [{ type: 'text', text }], retryKeyFor(`promo:${storeId}:${key}:${batchId}`));
      sent += ids.length;
    } catch (e) {
      await q('UPDATE crm_push_recipient SET failed=true WHERE store_id=$1 AND idem_key=$2 AND batch_id=$3', [storeId, key, batchId]);
      failed = e.message;
    }
  };
  for (const { batch_id } of (await q(
    'SELECT DISTINCT batch_id FROM crm_push_recipient WHERE store_id=$1 AND idem_key=$2 AND failed', [storeId, key])).rows) {
    if (failed) break;
    // Claim the retry: a concurrent duplicate request gets no rows.
    const ids = (await q(
      'UPDATE crm_push_recipient SET failed=false WHERE store_id=$1 AND idem_key=$2 AND batch_id=$3 AND failed RETURNING line_user_id',
      [storeId, key, batch_id])).rows.map((r) => r.line_user_id);
    if (ids.length) await send(batch_id, ids);
  }
  for (let i = 0; i < to.length && !failed; i += 500) {
    // Claim first: a concurrent duplicate request claims nobody and sends nothing.
    const batchId = randomUUID();
    const ids = (await q(
      `INSERT INTO crm_push_recipient (store_id, idem_key, line_user_id, batch_id)
       SELECT $1, $2, u, $4 FROM unnest($3::text[]) u ON CONFLICT DO NOTHING RETURNING line_user_id`,
      [storeId, key, to.slice(i, i + 500), batchId])).rows.map((r) => r.line_user_id);
    if (ids.length) await send(batchId, ids);
  }
  await d.audit(req.user.id, storeId, 'crm_push', 'store', storeId, { recipients: to.length, sent, idempotency_key: key, service_id: b.service_id ?? null, failed });
  if (failed) return res.status(502).json({ error: 'line_push_failed', recipients: to.length, sent });
  res.json({ recipients: to.length, sent });
});

// Public (no login): a reference photo by its unguessable token.
export const publicRouter = express.Router();
publicRouter.get('/r/:token', async (req, res) => {
  const row = /^[A-Za-z0-9_-]{24}$/.test(req.params.token)
    ? (await q('SELECT content_type, data FROM booking_ref_image WHERE token=$1', [req.params.token])).rows[0] : null;
  if (!row) return res.status(404).send('not found');
  res.set({ 'content-type': row.content_type, 'cache-control': 'private, max-age=3600', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
  res.send(row.data);
});

export const crm = {
  init(deps) { d = deps; },
  handleCustomerEvent, handleStaffGroupEvent, decideAppointment, tick, router, publicRouter,
};
