// Customer LINE booking + CRM (§CRM-1): pure helpers, no DB / network, so the
// slot, points and chat-message rules are unit-testable (crm-logic.test.js).
import { hoursToday, validHhmm } from './line-attendance.js';

export const SLOT_STEP_MIN = 15;
export const ADVANCE_DAYS = 14;
export const LEAD_MIN = 30;          // earliest bookable start = now + 30 min
export const CANCEL_BEFORE_MIN = 60; // customer may cancel until 1 h before
export const REMIND_BEFORE_MIN = 120;
export const CHAT_STATE_TTL_MIN = 30;
// Tony 2026-12-19: the customer picks a time, then types / sends photos of what
// they want — no service menu. A slot is held for this long.
// ponytail: one default for every booking; add a one-tap job type (or a
// per-store setting) if 60 min is wrong for many jobs.
export const DEFAULT_BOOKING_MIN = 60;
// Reference photos from the customer (shown to the staff group as links).
export const REF_MAX_IMAGES = 4;
export const REF_MAX_BYTES = 5 * 1024 * 1024;
export const REF_MAX_PER_DAY = 8; // per customer per 24 h (booked or not)
export const NOTE_MAX = 500;
// Job guide (Tony 2026-12-19): one customer often has several things done, so
// no single "service" question — tap any of these (toggle), then "เสร็จแล้ว".
// Minutes add up to hold the slot.
// ponytail: fixed list + minutes; make them a per-store setting when a shop
// needs other jobs or times.
export const JOBS = [
  ['hand', 'มือ', 60], ['foot', 'เท้า', 60], ['ext', 'ต่อเล็บ', 90],
  ['remove', 'ถอด/ล้าง', 30], ['spa', 'สปา', 45], ['unsure', 'ยังไม่แน่ใจ', 0],
];
export const JOB_MAX_MIN = 300; // every job together is 285
export const cleanJobs = (keys) => JOBS.map(([k]) => k).filter((k) => (keys || []).includes(k));
export function jobsMinutes(keys) {
  const sum = JOBS.filter(([k]) => (keys || []).includes(k)).reduce((n, [, , m]) => n + m, 0);
  return Math.min(JOB_MAX_MIN, sum || DEFAULT_BOOKING_MIN); // nothing / only "ยังไม่แน่ใจ" → default
}
export const jobsLabel = (keys) => JOBS.filter(([k]) => (keys || []).includes(k)).map(([, l]) => l).join(', ');
export function jobsPicker(keys, images = 0, version = 0) {
  const sel = cleanJobs(keys);
  const head = sel.length ? `เลือกแล้ว: ${jobsLabel(sel)} (ประมาณ ${jobsMinutes(sel)} นาที)` : 'ยังไม่ได้เลือก';
  return quick(
    `ทำอะไรบ้าง? กดได้หลายอย่าง แล้วกด "เสร็จแล้ว"\nพิมพ์รายละเอียด/ช่างที่อยากได้ หรือส่งรูปลายได้เลย\n${PHOTO_NOTICE}\n${head}${images ? ` · รูป ${images}` : ''}`,
    [...JOBS.map(([k, l]) => pb(`${sel.includes(k) ? '✓ ' : ''}${l}`, `a=job&k=${k}&v=${version}`, l)), pb('เสร็จแล้ว ›', 'a=jobsdone', 'เสร็จแล้ว')],
  );
}
export const MAX_OPEN_PER_MEMBER = 2; // open (upcoming) bookings one customer may hold
// ponytail: a location whose close time is null ("varies", RM) books until
// 20:00; make it a per-location field if a shop needs another default.
export const DEFAULT_CLOSE = '20:00';

const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
export const validDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
// Business time is Asia/Bangkok, fixed +07:00 (no DST).
export const instantOf = (date, time) => new Date(`${date}T${time}:00+07:00`);
export const weekdayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Opening window of a location on a date, in minutes, or null when closed.
export function openWindow(loc, date) {
  const h = hoursToday(loc, { day: date, weekday: weekdayOf(date) });
  if (!h) return null;
  const close = validHhmm(h.close) ? h.close : DEFAULT_CLOSE;
  const o = toMin(h.open); const c = toMin(close);
  return c > o ? { open: o, close: c } : null; // ponytail: no past-midnight closing
}

// Free start times for one service on one date.
// busy: [{ staff_user_id, starts_at, ends_at }] (Date|string) holding a slot.
// staffIds: candidate staff (one id when the customer picked someone).
// Returns [{ time:'HH:MM', startsAt:Date, endsAt:Date, staffIds:[free...] }].
export function freeSlots({ loc, date, durationMin, staffIds, busy, now = new Date(), stepMin = SLOT_STEP_MIN, leadMin = LEAD_MIN }) {
  const win = openWindow(loc, date);
  if (!win || !staffIds.length || !(durationMin > 0)) return [];
  const earliest = now.getTime() + leadMin * 60000;
  const spans = busy.map((b) => ({ id: b.staff_user_id, s: new Date(b.starts_at).getTime(), e: new Date(b.ends_at).getTime() }));
  const out = [];
  for (let m = win.open; m + durationMin <= win.close; m += stepMin) {
    const s = instantOf(date, hhmm(m)).getTime();
    if (s < earliest) continue;
    const e = s + durationMin * 60000;
    const free = staffIds.filter((id) => !spans.some((b) => b.id === id && b.s < e && s < b.e));
    if (free.length) out.push({ time: hhmm(m), startsAt: new Date(s), endsAt: new Date(e), staffIds: free });
  }
  return out;
}

// Is the date inside the booking horizon (today .. today + ADVANCE_DAYS)?
export const inHorizon = (date, today) => validDate(date) && date >= today && date <= addDays(today, ADVANCE_DAYS);

// Points are derived from paid, closed, non-voided bills at read time:
// floor(paid / baht_per_point) per bill. No ledger → nothing to double-award.
// ponytail: changing baht_per_point re-rates old bills too; add a ledger when
// points get redeemed or the rate needs to be frozen per bill.
export const pointsFor = (paid, bahtPerPoint) => Math.max(0, Math.floor(Number(paid) / bahtPerPoint));

export function normalizePhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return /^0\d{8,9}$/.test(d) ? d : null;
}
export const cleanName = (raw) => {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  return s && s.length <= 60 ? s : null;
};

// Staff group commands (owo staff bot, message action text — LINE gives a
// userId in a group only for message events, not postbacks).
export function parseDecision(text) {
  const m = String(text || '').trim().match(/^(ยืนยัน|ปฏิเสธ)\s*#(\d+)$/);
  return m ? { decision: m[1] === 'ยืนยัน' ? 'confirm' : 'reject', id: Number(m[2]) } : null;
}

// ---- LINE message builders (Thai, short) ----
const label = (s) => { const t = String(s); return t.length > 20 ? t.slice(0, 19) + '…' : t; };
export const pb = (text, data, displayText) => ({
  type: 'action', action: { type: 'postback', label: label(text), data, ...(displayText ? { displayText } : {}) },
});
// LINE allows at most 13 quick reply items.
export function quick(text, items) {
  const msg = { type: 'text', text };
  if (items?.length) msg.quickReply = { items: items.slice(0, 13) };
  return msg;
}
export const MENU = [pb('จองคิว', 'a=book', 'จองคิว'), pb('นัดของฉัน', 'a=mine', 'นัดของฉัน'), pb('แต้มของฉัน', 'a=points', 'แต้มของฉัน')];
export const datePicker = (today) => ({
  type: 'action',
  action: { type: 'datetimepicker', label: 'เลือกวัน', data: 'a=date', mode: 'date', initial: today, min: today, max: addDays(today, ADVANCE_DAYS) },
});

export const PDPA_SHORT = 'ร้านเก็บชื่อ/เบอร์/LINE ID ไว้ใช้เรื่องนัดและแต้มเท่านั้น';
// Shown where photos are asked for (every customer, not only first-timers).
export const PHOTO_NOTICE = 'รูปที่ส่ง: ให้ช่างดูลายเท่านั้น ลบหลังวันนัด 30 วัน (ยกเลิก/ไม่ได้จอง ลบภายใน 7 วัน)';
export const consentOffer = () => pb('รับข่าวสาร/โปรจากร้าน', 'a=consent&v=1', 'รับข่าวสาร/โปรจากร้าน');

// 'วันนี้' / 'พรุ่งนี้' / 'ศ. 19 ธ.ค.' for a YYYY-MM-DD business date.
export function dayLabel(date, today) {
  if (date === today) return 'วันนี้';
  if (date === addDays(today, 1)) return 'พรุ่งนี้';
  return new Intl.DateTimeFormat('th-TH', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${date}T00:00:00Z`));
}

// One card with every free start time, grouped morning / afternoon / evening,
// 4 per row, plus footer actions. LINE flex: a bubble must stay under 30 KB.
const PERIODS = [['เช้า', '00:00', '12:00'], ['บ่าย', '12:00', '17:00'], ['เย็น', '17:00', '24:00']];
export function timeCard({ title, subtitle, times, footer }) {
  const cell = (t) => ({
    type: 'box', layout: 'vertical', flex: 1, cornerRadius: 'md', borderWidth: '1px', borderColor: '#cccccc', paddingAll: '6px',
    action: { type: 'postback', label: t, data: `a=time&t=${t}`, displayText: t },
    contents: [{ type: 'text', text: t, size: 'sm', align: 'center' }],
  });
  const filler = { type: 'filler', flex: 1 };
  const sections = [];
  for (const [name, from, to] of PERIODS) {
    const ts = times.filter((t) => t >= from && t < to);
    if (!ts.length) continue;
    sections.push({ type: 'text', text: name, size: 'xs', color: '#888888', margin: 'md' });
    for (let i = 0; i < ts.length; i += 4) {
      const row = ts.slice(i, i + 4).map(cell);
      while (row.length < 4) row.push(filler);
      sections.push({ type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm', contents: row });
    }
  }
  return {
    type: 'flex', altText: `${title} เลือกเวลา`,
    contents: {
      type: 'bubble',
      body: { type: 'box', layout: 'vertical', contents: [
        { type: 'text', text: title, weight: 'bold' },
        { type: 'text', text: subtitle, size: 'xs', color: '#888888', wrap: true },
        ...sections,
      ] },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: footer.map(([label, data]) => (
        { type: 'button', style: 'link', height: 'sm', action: { type: 'postback', label, data, displayText: label } })) },
    },
  };
}

const thDate = (d) => new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', weekday: 'short', day: 'numeric', month: 'short' }).format(d);
const thTime = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' }).format(d);
export const when = (d) => `${thDate(new Date(d))} ${thTime(new Date(d))}`;
export const apptLine = (a) => `#${a.id} ${when(a.starts_at)} · ${a.location_name || ''}${a.staff_name ? ' · ช่าง' + a.staff_name : ''}`;
export const STATUS_TH = { pending: 'กำลังคอนเฟิร์มกับช่าง', confirmed: 'ยืนยันแล้ว', rejected: 'ร้านปฏิเสธ', expired: 'ร้านยังไม่ยืนยัน (หมดเวลา)', cancelled: 'ยกเลิกแล้ว' };

// Staff-group request card: message actions so LINE includes who pressed.
export function requestMessage(a) {
  return {
    type: 'template',
    altText: `คำขอจอง #${a.id} ${when(a.starts_at)}`,
    template: {
      type: 'buttons',
      text: label2(`${a.source === 'line_request' ? 'ลูกค้าขอเวลา (นอกตาราง)' : 'คำขอจอง'} #${a.id}\n${when(a.starts_at)} (${Math.round((new Date(a.ends_at) - new Date(a.starts_at)) / 60000)} นาที)\n${a.customer_name} · ${a.location_name}\nตอบภายใน ${thTime(new Date(a.expires_at))}`),
      actions: [
        { type: 'message', label: 'ยืนยัน', text: `ยืนยัน #${a.id}` },
        { type: 'message', label: 'ปฏิเสธ', text: `ปฏิเสธ #${a.id}` },
      ],
    },
  };
}
// What the customer asked for + reference photo links, sent with the card
// (same push, so no extra quota).
export function requestDetail(a, links) {
  const lines = [`รายละเอียด #${a.id}: ${a.note || '(ไม่ได้ระบุ — ถามลูกค้าที่ร้าน)'}`];
  if (links.length) lines.push(`รูปจากลูกค้า ${links.length} รูป:`, ...links);
  return { type: 'text', text: lines.join('\n').slice(0, 5000) };
}
// Buttons template text without image: max 160 chars.
const label2 = (s) => (s.length > 160 ? s.slice(0, 159) + '…' : s);
