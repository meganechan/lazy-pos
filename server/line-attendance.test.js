import test from 'node:test';
import assert from 'node:assert/strict';
import { businessClock, hoursToday, morningPostDue, autoCheckoutDue, parseCommand, pickLocation, morningPostMessage } from './line-attendance.js';
import { verifyLineSignature, retryKeyFor } from './adapters/line.js';
import { secretBox } from './secret-box.js';
import { createHmac, randomBytes } from 'node:crypto';

// RM example: main branch daily 11:00, closed Wednesday; second branch Sat/Sun only.
const everyDayButWed = Object.fromEntries([0, 1, 2, 4, 5, 6].map((d) => [String(d), { open: '11:00', close: null }]));
const main = { id: 1, name: 'สาขาหลัก', active: true, hours: everyDayButWed, closed_dates: ['2026-12-31'] };
const second = { id: 2, name: 'สาขารอง', active: true, hours: { 0: { open: '12:00' }, 6: { open: '12:00' } }, closed_dates: [] };
const at = (iso) => businessClock(new Date(iso));

test('business clock is Bangkok time', () => {
  assert.deepEqual(at('2026-12-17T04:05:00Z'), { day: '2026-12-17', weekday: 4, hhmm: '11:05' });
  assert.deepEqual(at('2026-12-16T18:30:00Z'), { day: '2026-12-17', weekday: 4, hhmm: '01:30' });
});

test('hours: closed weekday, closed date, inactive location', () => {
  assert.equal(hoursToday(main, at('2026-12-16T05:00:00Z')), null); // Wednesday
  assert.equal(hoursToday(main, at('2026-12-31T05:00:00Z')), null); // closed date
  assert.equal(hoursToday({ ...main, active: false }, at('2026-12-17T05:00:00Z')), null);
  assert.equal(hoursToday(main, at('2026-12-17T05:00:00Z')).open, '11:00');
});

test('morning post due at earliest opening, within the window only', () => {
  const locs = [main, second];
  assert.equal(morningPostDue(locs, at('2026-12-17T03:59:00Z')).due, false); // 10:59
  assert.equal(morningPostDue(locs, at('2026-12-17T04:00:00Z')).due, true); // 11:00
  assert.equal(morningPostDue(locs, at('2026-12-17T05:00:00Z')).due, false); // 12:00, window over
  assert.equal(morningPostDue(locs, at('2026-12-16T04:30:00Z')).due, false); // Wednesday: nothing open
  const sat = morningPostDue(locs, at('2026-12-19T04:10:00Z'));
  assert.equal(sat.due, true);
  assert.deepEqual(sat.open.map((x) => x.loc.id), [1, 2]);
});

test('auto check-out after 02:00', () => {
  assert.equal(autoCheckoutDue(at('2026-12-16T18:59:00Z')), false); // 01:59
  assert.equal(autoCheckoutDue(at('2026-12-16T19:00:00Z')), true); // 02:00
});

test('parse group commands', () => {
  assert.deepEqual(parseCommand(' เข้างาน '), { kind: 'in', place: '' });
  assert.deepEqual(parseCommand('เข้างาน  สาขารอง'), { kind: 'in', place: 'สาขารอง' });
  assert.deepEqual(parseCommand('ออกงาน'), { kind: 'out' });
  assert.deepEqual(parseCommand('ผูกกลุ่ม ab3k9xqz'), { kind: 'bind_group', code: 'AB3K9XQZ' });
  assert.deepEqual(parseCommand('ผูกพนักงาน AB3K9XQZ'), { kind: 'bind_staff', code: 'AB3K9XQZ' });
  assert.equal(parseCommand('สวัสดี'), null);
  assert.equal(parseCommand('ผูกกลุ่ม LAZY01'), null); // a shop code is not a bind code
  assert.deepEqual(parseCommand('ผูกพนักงาน 0427'), { kind: 'bind_staff', code: '0427' });
  assert.deepEqual(parseCommand('ผูกกลุ่ม๑๒๓๔'), { kind: 'bind_group', code: '1234' }); // Thai digits, no space
  assert.equal(parseCommand('ผูกพนักงาน 123'), null);
  assert.equal(parseCommand('ผูกพนักงาน 12345'), null);
});

test('pick location: named, single open, ask when ambiguous', () => {
  const locs = [main, second];
  assert.equal(pickLocation('สาขารอง', locs, at('2026-12-17T05:00:00Z')).loc.id, 2);
  assert.equal(pickLocation('ไม่มี', locs, at('2026-12-17T05:00:00Z')).loc, null);
  assert.equal(pickLocation('', locs, at('2026-12-17T05:00:00Z')).loc.id, 1); // Thu: only main open
  const sat = pickLocation('', locs, at('2026-12-19T05:00:00Z'));
  assert.equal(sat.ask, true);
  assert.equal(sat.choices.length, 2);
  assert.deepEqual(pickLocation('', [{ ...main, active: false }], at('2026-12-17T05:00:00Z')), { loc: null, ask: false });
});

test('morning post: one button per open branch + check-out, single branch says plain เข้างาน', () => {
  const two = morningPostMessage([{ loc: main, hours: main.hours[4] }, { loc: second, hours: second.hours[6] }]);
  assert.deepEqual(two.template.actions.map((a) => a.text), ['เข้างาน สาขาหลัก', 'เข้างาน สาขารอง', 'ออกงาน']);
  const one = morningPostMessage([{ loc: main, hours: main.hours[4] }]);
  assert.deepEqual(one.template.actions.map((a) => a.text), ['เข้างาน', 'ออกงาน']);
  assert.ok(two.template.actions.every((a) => a.label.length <= 20));
});

test('LINE signature verify', () => {
  const body = Buffer.from('{"events":[]}');
  const sig = createHmac('sha256', 'sekret').update(body).digest('base64');
  assert.equal(verifyLineSignature('sekret', body, sig), true);
  assert.equal(verifyLineSignature('other', body, sig), false);
  assert.equal(verifyLineSignature('sekret', body, undefined), false);
  assert.equal(verifyLineSignature('sekret', body, 'short'), false);
});

test('retry key is a stable UUID', () => {
  assert.match(retryKeyFor('a'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(retryKeyFor('a'), retryKeyFor('a'));
  assert.notEqual(retryKeyFor('a'), retryKeyFor('b'));
});

test('secret box: round trip, tamper fails, missing key = null', () => {
  const box = secretBox(randomBytes(32).toString('base64'));
  const sealed = box.seal('token-123');
  assert.notEqual(sealed, 'token-123');
  assert.equal(box.open(sealed), 'token-123');
  const parts = sealed.split(':'); parts[3] = Buffer.from('x').toString('base64');
  assert.throws(() => box.open(parts.join(':')));
  assert.equal(secretBox(undefined), null);
  assert.equal(secretBox('dG9vc2hvcnQ='), null);
});
