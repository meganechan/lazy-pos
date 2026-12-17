// Customer LINE booking + CRM (§CRM-1) on the store's OWN LINE OA.
// Identity: the customer is the `source.userId` of a webhook event whose
// signature was verified with that store's channel secret (route in index.js).
// Nothing here ever takes a LINE user id from a request body.
//
// index.js wires it once: crm.init(deps); app.use('/api', crm.router) after the
// auth gate; crm.tick() on the scheduler. line-hooks.js forwards webhook events.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { createLineClient, retryKeyFor } from './adapters/line.js';
import { businessClock } from './line-attendance.js';
import {
  freeSlots, inHorizon, validDate, pointsFor, normalizePhone, cleanName, parseDecision,
  pb, quick, MENU, datePicker, consentAsk, apptLine, when, STATUS_TH, requestMessage,
  CANCEL_BEFORE_MIN, REMIND_BEFORE_MIN, CHAT_STATE_TTL_MIN,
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
    `SELECT l.*, COALESCE(lb.mode,'direct') AS mode, COALESCE(lb.approval_minutes,30) AS approval_minutes,
            COALESCE(lb.notify_staff,true) AS notify_staff
       FROM location l LEFT JOIN location_booking lb ON lb.location_id = l.id
      WHERE l.store_id=$1 AND l.active ORDER BY l.is_default DESC, l.id`, [storeId])).rows;
}
// ponytail: every active staff is bookable at every location until staff
// schedules (plan step 2) say who works where on which day.
async function bookableStaff(storeId) {
  return (await q("SELECT id, name FROM app_user WHERE store_id=$1 AND role='staff' AND active ORDER BY id", [storeId])).rows;
}
async function bookableServices(storeId) {
  return (await q(
    `SELECT id, name, duration_min, base_price FROM service
      WHERE store_id=$1 AND active AND COALESCE(is_addon,false)=false ORDER BY category NULLS LAST, name`, [storeId])).rows;
}
async function busyFor(storeId, date, query = q) {
  // Whole business day ± 1 day margin; overlap is checked precisely in freeSlots.
  return (await query(
    `SELECT a.staff_user_id, a.starts_at, a.ends_at FROM appointment a
      WHERE a.store_id=$1 AND ${HOLDS}
        AND a.starts_at < ($2::date + 2)::timestamptz AND a.ends_at > ($2::date - 1)::timestamptz`,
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
// Latest consent row wins (append-only history).
async function marketingConsent(memberId) {
  return (await q('SELECT granted, created_at FROM marketing_consent WHERE member_id=$1 ORDER BY id DESC LIMIT 1', [memberId])).rows[0] || null;
}

// ---- push to a customer through the store OA (only for: approval result,
// expiry, reminder, promotion). Failures never roll back booking state.
async function pushCustomer(storeId, appt, text, key) {
  try {
    const cfg = await d.lineConfig(storeId);
    const to = (await q('SELECT line_user_id FROM customer_line WHERE store_id=$1 AND member_id=$2', [storeId, appt.member_id])).rows[0]?.line_user_id;
    if (!cfg?.token || !to) return false;
    await createLineClient({ accessToken: cfg.token }).push(to, [quick(text, MENU)], retryKeyFor(key));
    return true;
  } catch (e) {
    console.error('[crm push]', storeId, key, e.message);
    return false;
  }
}

// ---- booking (one transaction, store-level advisory lock) ----
// ponytail: one lock per store serializes all bookings of a shop — fine at
// salon volume; lock per staff if a store ever books many per second.
async function book(storeId, memberId, s, source = 'line') {
  const client = await d.pool.connect();
  const tx = (t, p) => client.query(t, p);
  try {
    await tx('BEGIN');
    await tx("SELECT pg_advisory_xact_lock(hashtext('appointment'), $1)", [storeId]);
    const loc = (await bookableLocations(storeId)).find((l) => l.id === s.location_id);
    const svc = (await tx('SELECT id, duration_min FROM service WHERE id=$1 AND store_id=$2 AND active', [s.service_id, storeId])).rows[0];
    const staff = (await bookableStaff(storeId)).map((u) => u.id);
    const staffIds = s.staff_id ? staff.filter((id) => id === s.staff_id) : staff;
    if (!loc || !svc) { await tx('ROLLBACK'); return { ok: false, reason: 'gone' }; }
    const slot = freeSlots({ loc, date: s.date, durationMin: svc.duration_min, staffIds, busy: await busyFor(storeId, s.date, tx) })
      .find((x) => x.time === s.time);
    if (!slot) { await tx('ROLLBACK'); return { ok: false, reason: 'taken' }; }
    const approval = loc.mode === 'approval';
    const row = (await tx(
      `INSERT INTO appointment (store_id, location_id, member_id, service_id, staff_user_id, starts_at, ends_at, status, source, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $8='pending' THEN now() + make_interval(mins => $10::int) END)
       RETURNING id`,
      [storeId, loc.id, memberId, svc.id, slot.staffIds[0], slot.startsAt, slot.endsAt,
       approval ? 'pending' : 'confirmed', source, loc.approval_minutes])).rows[0];
    await tx('COMMIT');
    await d.audit(null, storeId, 'appointment_create', 'appointment', row.id, { via: source, member_id: memberId, status: approval ? 'pending' : 'confirmed' });
    return { ok: true, appt: await apptView(storeId, row.id), approval, minutes: loc.approval_minutes, notify: loc.notify_staff };
  } catch (e) {
    await tx('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

// ---- one-shot decision (staff group via owo bot, or iPad) ----
// The single conditional UPDATE is the guard: only a still-pending, unexpired
// request changes, exactly once; a second / late press gets a reason.
export async function decideAppointment({ storeId, appointmentId, decision, staffUserId }) {
  if (!['confirm', 'reject'].includes(decision)) return { ok: false, reason: 'bad_decision' };
  const status = decision === 'confirm' ? 'confirmed' : 'rejected';
  const row = (await q(
    `UPDATE appointment SET status=$3, decided_by=$4, decided_at=now()
      WHERE id=$1 AND store_id=$2 AND status='pending' AND expires_at > now() RETURNING id`,
    [appointmentId, storeId, status, staffUserId || null])).rows[0];
  if (!row) {
    const cur = await apptView(storeId, appointmentId);
    if (!cur) return { ok: false, reason: 'not_found' };
    return { ok: false, reason: cur.status === 'pending' || cur.status === 'expired' ? 'expired' : 'already_decided', appointment: cur };
  }
  await d.audit(staffUserId || null, storeId, `appointment_${status}`, 'appointment', appointmentId, null);
  const appt = await apptView(storeId, appointmentId);
  await pushCustomer(storeId, appt,
    status === 'confirmed' ? `✅ ร้านยืนยันนัดแล้ว\n${apptLine(appt)}` : `ร้านไม่สะดวกรับนัดนี้ ขออภัย 🙏\n${apptLine(appt)}\nลองเลือกเวลาอื่นได้`,
    `appt:${appointmentId}:${status}`);
  return { ok: true, appointment: appt };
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

async function askLocationOrService(ctx, st) {
  const locs = (await bookableLocations(ctx.storeId));
  if (!locs.length) return ctx.reply(quick('ตอนนี้ยังไม่เปิดรับจอง', MENU));
  if (locs.length === 1 || st.data.location_id) {
    st.data.location_id ||= locs[0].id;
    return askService(ctx, st);
  }
  await setState(ctx.storeId, ctx.userId, st);
  return ctx.reply(quick('จองที่สาขาไหน?', locs.map((l) => pb(l.name, `a=loc&id=${l.id}`, l.name))));
}
async function askService(ctx, st) {
  await setState(ctx.storeId, ctx.userId, st);
  // ponytail: quick reply shows the first 13 services; switch to a flex
  // carousel when a shop has more bookable services.
  const svcs = await bookableServices(ctx.storeId);
  if (!svcs.length) return ctx.reply(quick('ร้านยังไม่มีบริการให้จอง', MENU));
  return ctx.reply(quick('สนใจบริการอะไร?', svcs.map((s) => pb(s.name, `a=svc&id=${s.id}`, s.name))));
}
async function askStaff(ctx, st) {
  await setState(ctx.storeId, ctx.userId, st);
  const staff = await bookableStaff(ctx.storeId);
  return ctx.reply(quick('เลือกช่าง', [pb('ช่างคนไหนก็ได้', 'a=staff&id=0', 'ช่างคนไหนก็ได้'), ...staff.map((u) => pb(u.name, `a=staff&id=${u.id}`, u.name))]));
}
async function askDate(ctx, st, prefix = '') {
  await setState(ctx.storeId, ctx.userId, st);
  const t = today();
  return ctx.reply(quick(`${prefix}วันไหนดี?`, [pb('วันนี้', `a=date&d=${t}`, 'วันนี้'), datePicker(t)]));
}
async function askTime(ctx, st, from = '') {
  const { storeId } = ctx;
  const loc = (await bookableLocations(storeId)).find((l) => l.id === st.data.location_id);
  const svc = (await bookableServices(storeId)).find((s) => s.id === st.data.service_id);
  if (!loc || !svc) return restart(ctx);
  const staff = (await bookableStaff(storeId)).map((u) => u.id);
  const staffIds = st.data.staff_id ? staff.filter((id) => id === st.data.staff_id) : staff;
  const slots = freeSlots({ loc, date: st.data.date, durationMin: svc.duration_min, staffIds, busy: await busyFor(storeId, st.data.date) });
  if (!slots.length) return askDate(ctx, st, `วันที่ ${st.data.date} ไม่มีช่องว่าง เลือกวันอื่น — `);
  await setState(storeId, ctx.userId, st);
  // 13 quick replies max: 11 times + "later" + change day.
  const rest = slots.filter((x) => x.time >= from);
  const page = (rest.length ? rest : slots).slice(0, 11);
  const more = slots.find((x) => x.time > page.at(-1).time);
  return ctx.reply(quick(`${st.data.date} ว่างเวลาไหนบ้าง (${svc.duration_min} นาที)`, [
    ...page.map((x) => pb(x.time, `a=time&t=${x.time}`, x.time)),
    ...(more ? [pb('เวลาถัดไป ›', `a=more&from=${more.time}`)] : []),
    datePicker(today()),
  ]));
}
async function askConfirm(ctx, st) {
  const { storeId } = ctx;
  const loc = (await bookableLocations(storeId)).find((l) => l.id === st.data.location_id);
  const svc = (await bookableServices(storeId)).find((s) => s.id === st.data.service_id);
  const staff = st.data.staff_id ? (await bookableStaff(storeId)).find((u) => u.id === st.data.staff_id) : null;
  if (!loc || !svc) return restart(ctx);
  await setState(storeId, ctx.userId, st);
  const note = loc.mode === 'approval' ? `\n(สาขานี้ร้านต้องยืนยันก่อน ภายใน ${loc.approval_minutes} นาที)` : '';
  return ctx.reply(quick(
    `สรุปนัด\n${st.data.date} ${st.data.time}\n${svc.name}\n${loc.name} · ${staff ? staff.name : 'ช่างคนไหนก็ได้'}${note}`,
    [pb('ยืนยันจอง', 'a=confirm', 'ยืนยันจอง'), pb('ยกเลิก', 'a=stop', 'ยกเลิก')],
  ));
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

async function registerMember(ctx, cust, st, granted) {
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
        [storeId, st.data.name, st.data.phone || null, 'สมัครผ่าน LINE'])).rows[0].id;
      await tx('UPDATE customer_line SET member_id=$3, pdpa_ack_at=now() WHERE store_id=$1 AND line_user_id=$2', [storeId, userId, memberId]);
      await tx('INSERT INTO marketing_consent (store_id, member_id, granted, source) VALUES ($1,$2,$3,$4)', [storeId, memberId, granted, 'line_register']);
    }
    await tx('COMMIT');
  } catch (e) { await tx('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  await d.audit(null, storeId, 'member_line_register', 'member', memberId, { marketing: granted });
  return memberId;
}

// Post to the branch's staff group (owo bot). Each push counts once per group
// member against the shared owo quota; a failure never undoes the booking.
async function notifyStaff(ctx, locationId, message, key) {
  if (!ctx.staffPush) return;
  try { await ctx.staffPush(ctx.storeId, locationId, [message], key); }
  catch (e) { console.error('[crm staffPush]', ctx.storeId, key, e.message); }
}

// Customer 1:1 event (signature already verified by the webhook route).
// ctx = { storeId, reply(msg), staffPush?(storeId, locationId, messages, key) }
export async function handleCustomerEvent(ctx, ev) {
  const src = ev.source || {};
  if (src.type !== 'user' || !src.userId) return;
  if (!(await bookingEnabled(ctx.storeId))) return;
  if (ev.type === 'unfollow') return;
  ctx = { ...ctx, userId: src.userId };
  const cust = await customerRow(ctx.storeId, src.userId);
  const live = cust.state_expires_at && new Date(cust.state_expires_at) > new Date();
  const st = live && cust.chat_state?.step ? cust.chat_state : { data: {} };
  st.data ||= {};
  const p = ev.type === 'postback' ? new URLSearchParams(ev.postback?.data || '') : null;
  const a = p?.get('a');
  const text = ev.type === 'message' && ev.message?.type === 'text' ? ev.message.text.trim() : null;

  // ---- first contact: register (name → phone optional → PDPA + consent) ----
  if (!cust.member_id) {
    if (st.step === 'reg_name' && text) {
      const name = cleanName(text);
      if (!name) return ctx.reply(quick('ขอชื่อเล่นสั้นๆ (ไม่เกิน 60 ตัวอักษร)'));
      st.step = 'reg_phone'; st.data.name = name;
      await setState(ctx.storeId, ctx.userId, st);
      return ctx.reply(quick(`สวัสดีคุณ${name} ขอเบอร์โทรไว้ติดต่อเรื่องนัด (หรือกดข้าม)`, [pb('ข้าม', 'a=skipphone', 'ข้าม')]));
    }
    if (st.step === 'reg_phone' && (text || a === 'skipphone')) {
      if (text) {
        const phone = normalizePhone(text);
        if (!phone) return ctx.reply(quick('เบอร์ไม่ถูกต้อง พิมพ์ใหม่ เช่น 0812345678', [pb('ข้าม', 'a=skipphone', 'ข้าม')]));
        st.data.phone = phone;
      }
      st.step = 'reg_consent';
      await setState(ctx.storeId, ctx.userId, st);
      return ctx.reply(consentAsk());
    }
    if (st.step === 'reg_consent' && a === 'consent') {
      const memberId = await registerMember(ctx, cust, st, p.get('v') === '1');
      if (!st.intent || st.intent === 'book') return askLocationOrService(ctx, { step: 'book', data: {} });
      await setState(ctx.storeId, ctx.userId, {});
      return st.intent === 'mine' ? showMine(ctx, memberId) : showPoints(ctx, memberId);
    }
    // Anything else starts (or restarts) registration, remembering the intent.
    const intent = ['book', 'mine', 'points'].includes(a) ? a : 'book';
    await setState(ctx.storeId, ctx.userId, { step: 'reg_name', intent, data: {} });
    return ctx.reply(quick('ยินดีต้อนรับ 🙏 ครั้งแรกขอชื่อเล่นของคุณก่อน (พิมพ์ตอบได้เลย)'));
  }

  const memberId = cust.member_id;
  if (ev.type === 'follow') return ctx.reply(quick('ยินดีต้อนรับกลับ 🙏', MENU));
  switch (a) {
    case 'book': return askLocationOrService(ctx, { step: 'book', data: {} });
    case 'loc': {
      const id = Number(p.get('id'));
      if (!(await bookableLocations(ctx.storeId)).some((l) => l.id === id)) return restart(ctx);
      return askService(ctx, { step: 'book', data: { location_id: id } });
    }
    case 'svc': {
      if (st.step !== 'book' || !st.data.location_id) return restart(ctx);
      const id = Number(p.get('id'));
      if (!(await bookableServices(ctx.storeId)).some((s) => s.id === id)) return restart(ctx);
      st.data.service_id = id; delete st.data.time;
      return askStaff(ctx, st);
    }
    case 'staff': {
      if (st.step !== 'book' || !st.data.service_id) return restart(ctx);
      const id = Number(p.get('id'));
      if (id && !(await bookableStaff(ctx.storeId)).some((u) => u.id === id)) return restart(ctx);
      st.data.staff_id = id || null;
      return askDate(ctx, st);
    }
    case 'date': {
      if (st.step !== 'book' || !st.data.service_id || !('staff_id' in st.data)) return restart(ctx);
      const date = ev.postback?.params?.date || p.get('d');
      if (!inHorizon(date, today())) return askDate(ctx, st, 'เลือกวันได้ภายใน 14 วัน — ');
      st.data.date = date;
      return askTime(ctx, st);
    }
    case 'more': {
      if (st.step !== 'book' || !validDate(st.data.date)) return restart(ctx);
      return askTime(ctx, st, String(p.get('from') || ''));
    }
    case 'time': {
      if (st.step !== 'book' || !validDate(st.data.date)) return restart(ctx);
      st.data.time = p.get('t');
      return askConfirm(ctx, st);
    }
    case 'confirm': {
      if (st.step !== 'book' || !st.data.time) return restart(ctx);
      const r = await book(ctx.storeId, memberId, st.data);
      if (!r.ok) { delete st.data.time; return askTime(ctx, st); } // slot just taken → fresh choices
      await setState(ctx.storeId, ctx.userId, {});
      if (r.approval) {
        await notifyStaff(ctx, r.appt.location_id, requestMessage(r.appt), `appt:${r.appt.id}:request`);
        return ctx.reply(quick(`ส่งคำขอแล้ว ⏳ ร้านจะยืนยันภายใน ${r.minutes} นาที\n${apptLine(r.appt)}`, MENU));
      }
      if (r.notify) await notifyStaff(ctx, r.appt.location_id, { type: 'text', text: `📅 นัดใหม่ (ยืนยันแล้ว)\n${apptLine(r.appt)}\nลูกค้า ${r.appt.customer_name}` }, `appt:${r.appt.id}:booked`);
      return ctx.reply(quick(`จองแล้ว ✅\n${apptLine(r.appt)}`, MENU));
    }
    case 'stop':
      await setState(ctx.storeId, ctx.userId, {});
      return ctx.reply(quick('ยกเลิกการจองแล้ว', MENU));
    case 'mine': return showMine(ctx, memberId);
    case 'cancel': {
      const row = (await q(
        `UPDATE appointment SET status='cancelled', decided_at=now()
          WHERE id=$1 AND store_id=$2 AND member_id=$3 AND status IN ('pending','confirmed')
            AND starts_at > now() + make_interval(mins => $4::int) RETURNING id, location_id`,
        [Number(p.get('id')), ctx.storeId, memberId, CANCEL_BEFORE_MIN])).rows[0];
      if (row) {
        await d.audit(null, ctx.storeId, 'appointment_cancelled', 'appointment', row.id, { via: 'line_customer' });
        const loc = (await bookableLocations(ctx.storeId)).find((l) => l.id === row.location_id);
        if (loc?.notify_staff) {
          const a = await apptView(ctx.storeId, row.id);
          await notifyStaff(ctx, row.location_id, { type: 'text', text: `❌ ลูกค้ายกเลิกนัด\n${apptLine(a)}\nลูกค้า ${a.customer_name}` }, `appt:${row.id}:cancelled`);
        }
      }
      return ctx.reply(quick(row ? `ยกเลิกนัด #${row.id} แล้ว` : `ยกเลิกไม่ได้ (ต้องก่อนนัด ${CANCEL_BEFORE_MIN / 60} ชม.) โทรหาร้านได้`, MENU));
    }
    case 'points': return showPoints(ctx, memberId);
    case 'consent': {
      const granted = p.get('v') === '1';
      await q('INSERT INTO marketing_consent (store_id, member_id, granted, source) VALUES ($1,$2,$3,$4)', [ctx.storeId, memberId, granted, 'line_chat']);
      await d.audit(null, ctx.storeId, 'marketing_consent', 'member', memberId, { granted });
      return ctx.reply(quick(granted ? 'รับข่าวสาร/โปรโมชันแล้ว ✅' : 'หยุดส่งข่าวสาร/โปรโมชันแล้ว (ยังได้แจ้งเตือนนัดตามปกติ)', MENU));
    }
  }
  return ctx.reply(quick('เลือกเมนูได้เลย', MENU));
}

// Staff group (owo bot) events forwarded by line-hooks.onStaffGroupEvent.
// ctx = { storeId, staffUser:{id,name}|null, reply(msg) } → true when handled.
export async function handleStaffGroupEvent(ctx, ev) {
  if (ev.type !== 'message' || ev.message?.type !== 'text') return false;
  const cmd = parseDecision(ev.message.text);
  if (!cmd) return false;
  if (!ctx.staffUser) { await ctx.reply({ type: 'text', text: 'ยังไม่ได้ผูก LINE กับพนักงาน — ให้เจ้าของร้านผูกก่อน' }); return true; }
  const r = await decideAppointment({ storeId: ctx.storeId, appointmentId: cmd.id, decision: cmd.decision, staffUserId: ctx.staffUser.id });
  const msg = r.ok
    ? `${cmd.decision === 'confirm' ? '✅ ยืนยัน' : '❌ ปฏิเสธ'} #${cmd.id} โดย ${ctx.staffUser.name} — แจ้งลูกค้าแล้ว`
    : { not_found: `ไม่พบคำขอ #${cmd.id}`, expired: `#${cmd.id} หมดเวลาแล้ว ลูกค้าได้รับแจ้งว่ายังไม่ยืนยัน`, already_decided: `#${cmd.id} ตอบไปแล้ว (${STATUS_TH[r.appointment?.status] || ''})` }[r.reason] || 'ทำรายการไม่ได้';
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
    for (const e of expired) {
      const appt = await apptView(e.store_id, e.id);
      await d.audit(null, e.store_id, 'appointment_expired', 'appointment', e.id, null);
      await pushCustomer(e.store_id, appt, `ร้านยังไม่ยืนยันนัดนี้ (หมดเวลารอ) ขออภัย 🙏\n${apptLine(appt)}\nจองเวลาอื่นได้เลย`, `appt:${e.id}:expired`);
    }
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
      if (!sent) await q('UPDATE appointment SET reminded_at=NULL WHERE id=$1 AND starts_at > now()', [r.id]);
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
    `SELECT a.id, a.location_id, a.member_id, a.service_id, a.staff_user_id, a.starts_at, a.ends_at, a.status, a.source, a.expires_at,
            s.name AS service_name, l.name AS location_name, u.name AS staff_name, m.name AS customer_name, m.phone AS customer_phone
       FROM appointment a JOIN location l ON l.id=a.location_id
       LEFT JOIN service s ON s.id=a.service_id LEFT JOIN app_user u ON u.id=a.staff_user_id LEFT JOIN member m ON m.id=a.member_id
      WHERE a.store_id=$1 AND a.starts_at >= $2::date::timestamptz AND a.starts_at < ($2::date + 1)::timestamptz ${locSql}
      ORDER BY a.starts_at`, params)).rows;
  res.json(rows);
});

for (const decision of ['confirm', 'reject']) {
  router.post(`/appointments/:id/${decision}`, async (req, res) => {
    const r = await decideAppointment({ storeId: req.user.storeId, appointmentId: Number(req.params.id), decision, staffUserId: req.user.id });
    if (!r.ok) return res.status(r.reason === 'not_found' ? 404 : 409).json({ error: r.reason });
    res.json(r.appointment);
  });
}

router.post('/appointments/:id/cancel', async (req, res) => {
  const row = (await q(
    `UPDATE appointment SET status='cancelled', decided_by=$3, decided_at=now()
      WHERE id=$1 AND store_id=$2 AND status IN ('pending','confirmed') RETURNING id`,
    [Number(req.params.id), req.user.storeId, req.user.id])).rows[0];
  if (!row) return res.status(409).json({ error: 'not_cancellable' });
  await d.audit(req.user.id, req.user.storeId, 'appointment_cancelled', 'appointment', row.id, { via: 'staff' });
  res.json(await apptView(req.user.storeId, row.id));
});

router.get('/booking/settings', owner, async (req, res) => {
  res.json({
    baht_per_point: await bahtPerPoint(req.user.storeId),
    locations: (await bookableLocations(req.user.storeId)).map((l) => ({ location_id: l.id, name: l.name, mode: l.mode, approval_minutes: l.approval_minutes, notify_staff: l.notify_staff })),
  });
});

router.put('/booking/settings', owner, async (req, res) => {
  const b = req.body || {};
  const storeId = req.user.storeId;
  if (b.baht_per_point !== undefined) {
    const n = Number(b.baht_per_point);
    if (!Number.isInteger(n) || n < 1 || n > 100000) return res.status(400).json({ error: 'bad baht_per_point' });
    await q(`INSERT INTO store_crm (store_id, baht_per_point) VALUES ($1,$2)
             ON CONFLICT (store_id) DO UPDATE SET baht_per_point=$2, updated_at=now()`, [storeId, n]);
  }
  for (const l of Array.isArray(b.locations) ? b.locations : []) {
    const mins = l.approval_minutes === undefined ? 30 : Number(l.approval_minutes);
    if (!['direct', 'approval'].includes(l.mode) || !Number.isInteger(mins) || mins < 5 || mins > 1440)
      return res.status(400).json({ error: 'bad location mode' });
    const own = (await q('SELECT id FROM location WHERE id=$1 AND store_id=$2', [Number(l.location_id), storeId])).rows[0];
    if (!own) return res.status(404).json({ error: 'location not found' });
    const notify = l.notify_staff === undefined ? true : !!l.notify_staff;
    await q(`INSERT INTO location_booking (location_id, store_id, mode, approval_minutes, notify_staff) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (location_id) DO UPDATE SET mode=$3, approval_minutes=$4, notify_staff=$5`, [own.id, storeId, l.mode, mins, notify]);
  }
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
  if (b.dry_run || !to.length) return res.json({ recipients: to.length, sent: 0 });
  const cfg = await d.lineConfig(storeId);
  if (!cfg?.token) return res.status(409).json({ error: 'line_not_configured' });
  const client = createLineClient({ accessToken: cfg.token });
  const campaign = randomUUID();
  let sent = 0;
  for (let i = 0; i < to.length; i += 500) {
    const chunk = to.slice(i, i + 500);
    await client.multicast(chunk, [{ type: 'text', text }], retryKeyFor(`promo:${campaign}:${i}`));
    sent += chunk.length;
  }
  await d.audit(req.user.id, storeId, 'crm_push', 'store', storeId, { recipients: sent, campaign, service_id: b.service_id ?? null });
  res.json({ recipients: to.length, sent });
});

export const crm = {
  init(deps) { d = deps; },
  handleCustomerEvent, handleStaffGroupEvent, decideAppointment, tick, router,
};
