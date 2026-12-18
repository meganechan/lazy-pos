// LINE attendance in the staff group (§LINE-1): pure helpers, no DB / network,
// so the scheduling and parsing rules are unit-testable (line-attendance.test.js).
import { BUSINESS_TIME_ZONE } from './business-time.js';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Business-time view of an instant: { day: 'YYYY-MM-DD', weekday: 0..6, hhmm: 'HH:MM' }.
export function businessClock(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, weekday: WEEKDAYS.indexOf(p.weekday), hhmm: `${p.hour}:${p.minute}` };
}

const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
export const validHhmm = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

// Opening hours of a location for the clock's day, or null when closed
// (weekday not set, or the date is in closed_dates).
export function hoursToday(loc, clock) {
  if (!loc.active) return null;
  if ((loc.closed_dates || []).includes(clock.day)) return null;
  const h = (loc.hours || {})[String(clock.weekday)];
  return h && validHhmm(h.open) ? h : null;
}

// Is the morning attendance post due? One post per store per day, at the
// earliest opening among locations open today.
// ponytail: fixed window after opening so a late deploy does not post at 20:00;
// make it a per-store setting if a shop asks.
export function morningPostDue(locations, clock, windowMin = 60) {
  const open = locations.map((loc) => ({ loc, hours: hoursToday(loc, clock) })).filter((x) => x.hours);
  if (!open.length) return { due: false, open };
  const first = Math.min(...open.map((x) => toMin(x.hours.open)));
  const now = toMin(clock.hhmm);
  return { due: now >= first && now < first + windowMin, open };
}

// Auto check-out of yesterday's still-open rows once the clock passes `at`.
export const autoCheckoutDue = (clock, at = '02:00') => toMin(clock.hhmm) >= toMin(at);

// Group text → command. Buttons in the morning post send these same texts
// (message actions), because LINE only includes source.userId for MESSAGE
// events in a group, not postbacks.
// Bind codes: 4 digits (easy to type on a phone; Thai digits ๐-๙ accepted,
// space optional). Older 8-character codes still parse until they expire.
const BIND_CODE = '(\\d{4}|[A-Za-z2-9]{8})';
const thaiDigits = (s) => s.replace(/[๐-๙]/g, (c) => String(c.charCodeAt(0) - 0x0e50));
export function parseCommand(text) {
  const t = thaiDigits(String(text || '').replace(/\s+/g, ' ').trim());
  let m;
  if ((m = t.match(/^เข้างาน(?: (.+))?$/))) return { kind: 'in', place: m[1] || '' };
  if (/^ออกงาน$/.test(t)) return { kind: 'out' };
  if ((m = t.match(new RegExp(`^ผูกกลุ่ม ?${BIND_CODE}$`)))) return { kind: 'bind_group', code: m[1].toUpperCase() };
  if ((m = t.match(new RegExp(`^ผูกพนักงาน ?${BIND_CODE}$`)))) return { kind: 'bind_staff', code: m[1].toUpperCase() };
  return null;
}

// Which location a check-in means. Named → that active location. Bare
// "เข้างาน" → the only location open today, else the only active one; else ask.
export function pickLocation(place, locations, clock) {
  const active = locations.filter((l) => l.active);
  if (place) return { loc: active.find((l) => l.name === place) || null, ask: false };
  const openToday = active.filter((l) => hoursToday(l, clock));
  const pool = openToday.length ? openToday : active;
  if (pool.length === 1) return { loc: pool[0], ask: false };
  return pool.length ? { loc: null, ask: true, choices: pool } : { loc: null, ask: false }; // none active: never an empty quick reply
}

const label20 = (s) => (s.length > 20 ? s.slice(0, 19) + '…' : s);
const checkInText = (loc, single) => (single ? 'เข้างาน' : `เข้างาน ${loc.name}`);

// Morning post: buttons template, one "เข้างาน <สาขา>" per location open today + "ออกงาน".
// ponytail: buttons template caps at 4 actions → first 3 locations; a 4+-branch
// store needs a carousel/flex.
export function morningPostMessage(open) {
  const single = open.length === 1;
  const lines = open.map(({ loc, hours }) => `${loc.name} ${hours.open}${hours.close ? '–' + hours.close : ''}`);
  const actions = open.slice(0, 3).map(({ loc }) => {
    const text = checkInText(loc, single);
    return { type: 'message', label: label20(text), text };
  });
  actions.push({ type: 'message', label: 'ออกงาน', text: 'ออกงาน' });
  const text = `วันนี้เปิด: ${lines.join(' · ')}\nกดเข้างานเมื่อถึงร้าน`;
  return {
    type: 'template',
    altText: 'เข้างานวันนี้ — กดปุ่มหรือพิมพ์ "เข้างาน"',
    template: { type: 'buttons', text: text.length > 160 ? text.slice(0, 159) + '…' : text, actions },
  };
}

export function chooseLocationMessage(choices) {
  return {
    type: 'text',
    text: 'เข้างานสาขาไหน?',
    quickReply: { items: choices.slice(0, 13).map((l) => ({
      type: 'action', action: { type: 'message', label: label20(l.name), text: `เข้างาน ${l.name}` },
    })) },
  };
}

// Reply after a check-in/out: who is on, per location. Location with nobody
// checked in = closed (shown as "ปิด").
export function summaryText(head, locations, onDuty) {
  const hhmm = (d) => businessClock(new Date(d)).hhmm;
  const parts = locations.filter((l) => l.active).map((l) => {
    const here = onDuty.filter((r) => r.location_id === l.id);
    return here.length
      ? `${l.name}: ${here.map((r) => `${r.name} ${hhmm(r.check_in_at)}`).join(', ')}`
      : `${l.name}: ปิด`;
  });
  return [head, ...parts].join('\n');
}
