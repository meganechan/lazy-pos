import test from 'node:test';
import assert from 'node:assert/strict';
import { freeSlots, openWindow, inHorizon, pointsFor, normalizePhone, parseDecision, quick, pb, requestMessage, instantOf, dayLabel, timeCard, jobsMinutes, jobsPicker, cleanJobs, requestDetail } from './crm-logic.js';

// RM main: daily 11:00 (close varies → null), closed Wednesday.
const main = { id: 1, active: true, closed_dates: ['2026-12-31'],
  hours: Object.fromEntries([0, 1, 2, 4, 5, 6].map((d) => [String(d), { open: '11:00', close: null }])) };
const early = new Date('2026-12-01T00:00:00Z');

test('open window: null close = 20:00, Wednesday and closed dates closed', () => {
  assert.deepEqual(openWindow(main, '2026-12-18'), { open: 660, close: 1200 });
  assert.equal(openWindow(main, '2026-12-23'), null); // Wednesday
  assert.equal(openWindow(main, '2026-12-31'), null);
  assert.deepEqual(openWindow({ ...main, hours: { 5: { open: '10:00', close: '12:00' } } }, '2026-12-18'), { open: 600, close: 720 });
});

test('slots: 15-min grid, service fits before close', () => {
  const s = freeSlots({ loc: main, date: '2026-12-18', durationMin: 60, staffIds: [7], busy: [], now: early });
  assert.equal(s[0].time, '11:00');
  assert.equal(s.at(-1).time, '19:00');
  assert.equal(s.length, (19 - 11) * 4 + 1);
  assert.equal(s[0].startsAt.toISOString(), '2026-12-18T04:00:00.000Z');
});

test('slots: busy staff blocks overlapping starts only; other staff stays free', () => {
  const busy = [{ staff_user_id: 7, starts_at: instantOf('2026-12-18', '12:00'), ends_at: instantOf('2026-12-18', '13:00') }];
  const one = freeSlots({ loc: main, date: '2026-12-18', durationMin: 30, staffIds: [7], busy, now: early }).map((x) => x.time);
  assert.ok(one.includes('11:30'));   // ends 12:00 exactly → ok
  assert.ok(!one.includes('11:45'));  // overlaps 12:00
  assert.ok(!one.includes('12:45'));
  assert.ok(one.includes('13:00'));
  const two = freeSlots({ loc: main, date: '2026-12-18', durationMin: 30, staffIds: [7, 8], busy, now: early });
  assert.deepEqual(two.find((x) => x.time === '12:00').staffIds, [8]);
});

test('slots: nothing in the past or inside the 30-min lead', () => {
  const now = new Date('2026-12-18T07:10:00Z'); // 14:10 Bangkok
  const s = freeSlots({ loc: main, date: '2026-12-18', durationMin: 30, staffIds: [7], busy: [], now });
  assert.equal(s[0].time, '14:45');
  assert.deepEqual(freeSlots({ loc: main, date: '2026-12-23', durationMin: 30, staffIds: [7], busy: [], now: early }), []);
  assert.deepEqual(freeSlots({ loc: main, date: '2026-12-18', durationMin: 30, staffIds: [], busy: [], now: early }), []);
});

test('horizon: today .. +14 days', () => {
  assert.ok(inHorizon('2026-12-17', '2026-12-17'));
  assert.ok(inHorizon('2026-12-31', '2026-12-17'));
  assert.ok(!inHorizon('2027-01-01', '2026-12-17'));
  assert.ok(!inHorizon('2026-12-16', '2026-12-17'));
  assert.ok(!inHorizon('nope', '2026-12-17'));
});

test('points: floor per bill, never negative', () => {
  assert.equal(pointsFor(650, 100), 6);
  assert.equal(pointsFor(99.99, 100), 0);
  assert.equal(pointsFor(-5, 100), 0);
});

test('phone + staff decision parsing', () => {
  assert.equal(normalizePhone('081-234-5678'), '0812345678');
  assert.equal(normalizePhone('12345'), null);
  assert.deepEqual(parseDecision('ยืนยัน #12'), { decision: 'confirm', id: 12 });
  assert.deepEqual(parseDecision('ปฏิเสธ #3'), { decision: 'reject', id: 3 });
  assert.equal(parseDecision('ยืนยัน 12'), null);
});

test('LINE limits: ≤13 quick replies, labels ≤20, template text ≤160', () => {
  const m = quick('x', Array.from({ length: 20 }, (_, i) => pb('บริการยาวมากมากมากมากมาก ' + i, 'a=svc&id=' + i)));
  assert.equal(m.quickReply.items.length, 13);
  assert.ok(m.quickReply.items.every((i) => i.action.label.length <= 20));
  const r = requestMessage({ id: 9, starts_at: '2026-12-18T05:00:00Z', expires_at: '2026-12-18T04:30:00Z', service_name: 'x'.repeat(200), customer_name: 'a', location_name: 'b' });
  assert.ok(r.template.text.length <= 160);
  assert.deepEqual(r.template.actions.map((a) => a.text), ['ยืนยัน #9', 'ปฏิเสธ #9']);
});

test('day labels', () => {
  assert.equal(dayLabel('2026-12-18', '2026-12-18'), 'วันนี้');
  assert.equal(dayLabel('2026-12-19', '2026-12-18'), 'พรุ่งนี้');
  assert.match(dayLabel('2026-12-21', '2026-12-18'), /21/);
});

test('time card: all times, grouped, rows of 4, under the 30 KB flex limit', () => {
  const times = Array.from({ length: 40 }, (_, i) => `${String(10 + Math.floor(i / 4)).padStart(2, '0')}:${['00', '15', '30', '45'][i % 4]}`);
  const c = timeCard({ title: 't', subtitle: 's', times, footer: [['เลือกช่าง', 'a=pickstaff']] });
  const json = JSON.stringify(c);
  assert.ok(json.length < 30000, String(json.length));
  assert.equal((json.match(/a=time&t=/g) || []).length, 40);
  const rows = c.contents.body.contents.filter((x) => x.type === 'box');
  assert.ok(rows.every((r) => r.contents.length === 4));
  assert.deepEqual(c.contents.body.contents.filter((x) => x.type === 'text' && x.size === 'xs' && x.color).map((x) => x.text).slice(1), ['เช้า', 'บ่าย', 'เย็น']);
});

test('request card says it is outside the schedule', () => {
  const r = requestMessage({ id: 3, source: 'line_request', starts_at: '2026-12-18T08:00:00Z', ends_at: '2026-12-18T09:00:00Z', expires_at: '2026-12-18T07:30:00Z', customer_name: 'a', location_name: 'b' });
  assert.match(r.template.text, /ลูกค้าขอเวลา/); assert.match(r.template.text, /60 นาที/);
});


test('card footer labels fit (≤20)', () => {
  const c = timeCard({ title: 't', subtitle: 's', times: ['10:00'], footer: [['ถามร้าน (เวลาอื่น)', 'a=ask'], ['เปลี่ยนวัน', 'a=days']] });
  assert.ok(c.contents.footer.contents.every((b) => b.action.label.length <= 20));
});

test('job guide: minutes add up, unsure/none = 60, capped; picker marks picks', () => {
  assert.equal(jobsMinutes([]), 60);
  assert.equal(jobsMinutes(['unsure']), 60);
  assert.equal(jobsMinutes(['hand', 'foot']), 120);
  assert.equal(jobsMinutes(['hand', 'foot', 'ext', 'remove', 'spa']), 285); // every job fits under the 300 cap
  assert.deepEqual(cleanJobs(['foot', 'bogus', 'hand']), ['hand', 'foot']);
  const m = jobsPicker(['hand'], 2);
  assert.ok(m.quickReply.items.length <= 13);
  assert.equal(m.quickReply.items[0].action.label, '✓ มือ');
  assert.equal(m.quickReply.items.at(-1).action.data, 'a=jobsdone');
  assert.match(m.quickReply.items[0].action.data, /&v=0$/); // picker version on toggles
  assert.match(m.text, /ลบหลังวันนัด 30 วัน/); // photo notice where photos are asked for
  assert.match(m.text, /ประมาณ 60 นาที/); assert.match(m.text, /รูป 2/);
  const d = requestDetail({ id: 9, note: 'มือ — ลายดอกไม้ อยากได้ช่างกร' }, ['https://x/r/abc']);
  assert.match(d.text, /ลายดอกไม้/); assert.match(d.text, /https:\/\/x\/r\/abc/);
});

