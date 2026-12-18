// Customer LINE booking + CRM (§CRM-1): pure helpers, no DB / network, so the
// slot, points and chat-message rules are unit-testable (crm-logic.test.js).
import { hoursToday, validHhmm } from './line-attendance.js';

export const SLOT_STEP_MIN = 15;
export const ADVANCE_DAYS = 14;
export const LEAD_MIN = 30;          // earliest bookable start = now + 30 min
export const CANCEL_BEFORE_MIN = 60; // customer may cancel until 1 h before
export const REMIND_BEFORE_MIN = 120;
export const CHAT_STATE_TTL_MIN = 30;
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
export const consentOffer = () => pb('รับข่าวสาร/โปรจากร้าน', 'a=consent&v=1', 'รับข่าวสาร/โปรจากร้าน');

// 'วันนี้' / 'พรุ่งนี้' / 'ศ. 19 ธ.ค.' for a YYYY-MM-DD business date.
export function dayLabel(date, today) {
  if (date === today) return 'วันนี้';
  if (date === addDays(today, 1)) return 'พรุ่งนี้';
  return new Intl.DateTimeFormat('th-TH', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${date}T00:00:00Z`));
}

// Flex carousel of services (LINE: ≤12 bubbles): over 12 → 11 per page plus a
// "ดูบริการเพิ่ม" bubble to the next page.
export function serviceCarousel(services, page = 0) {
  const per = services.length > 12 ? 11 : 12;
  const list = services.slice(page * per, page * per + per);
  const more = services.length > (page + 1) * per;
  const moreBubble = { type: 'bubble', size: 'micro',
    body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: `อีก ${services.length - (page + 1) * per} บริการ`, size: 'sm', wrap: true }] },
    footer: { type: 'box', layout: 'vertical', contents: [
      { type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: 'ดูบริการเพิ่ม', data: `a=svcpage&p=${page + 1}`, displayText: 'ดูบริการเพิ่ม' } }] } };
  return {
    type: 'flex', altText: 'เลือกบริการ',
    contents: { type: 'carousel', contents: [...list.map((s) => ({
      type: 'bubble', size: 'micro',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: s.name, weight: 'bold', wrap: true, size: 'sm' },
        { type: 'text', text: `฿${Number(s.base_price).toLocaleString('en-US')} · ${s.duration_min} นาที`, size: 'xs', color: '#888888' },
      ] },
      footer: { type: 'box', layout: 'vertical', contents: [
        { type: 'button', style: 'primary', height: 'sm', action: { type: 'postback', label: 'เลือก', data: `a=svc&id=${s.id}`, displayText: s.name } },
      ] },
    })), ...(more ? [moreBubble] : [])] },
  };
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
export const apptLine = (a) => `#${a.id} ${when(a.starts_at)} ${a.service_name || ''} · ${a.location_name || ''}${a.staff_name ? ' · ' + a.staff_name : ''}`.trim();
export const STATUS_TH = { pending: 'รอร้านยืนยัน', confirmed: 'ยืนยันแล้ว', rejected: 'ร้านปฏิเสธ', expired: 'ร้านยังไม่ยืนยัน (หมดเวลา)', cancelled: 'ยกเลิกแล้ว' };

// Staff-group request card: message actions so LINE includes who pressed.
export function requestMessage(a) {
  return {
    type: 'template',
    altText: `คำขอจอง #${a.id} ${when(a.starts_at)}`,
    template: {
      type: 'buttons',
      text: label2(`${a.source === 'line_request' ? 'ลูกค้าขอเวลา (นอกตาราง)' : 'คำขอจอง'} #${a.id}\n${when(a.starts_at)} ${a.service_name}\n${a.customer_name} · ${a.location_name}${a.staff_name ? ' · ' + a.staff_name : ''}\nตอบภายใน ${thTime(new Date(a.expires_at))}`),
      actions: [
        { type: 'message', label: 'ยืนยัน', text: `ยืนยัน #${a.id}` },
        { type: 'message', label: 'ปฏิเสธ', text: `ปฏิเสธ #${a.id}` },
      ],
    },
  };
}
// Buttons template text without image: max 160 chars.
const label2 = (s) => (s.length > 160 ? s.slice(0, 159) + '…' : s);
