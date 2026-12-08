// Schedule import, the morning missing-permit-photo check and the admin missing list.
// Unit tests first (adapter, name matching, the check with a stand-in database), then end to end against
// the real worker, a throwaway local D1 and the mock schedule in worker/mock/.
// Run from worker/: npm test   (starts its own `wrangler dev` on port 8797, then removes its state)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { csvRows, usDate, clockTime, firstLast, cleanRows, parseSchedule, ScheduleFormatError, ADAPTERS } from '../src/schedule-adapters.js';
import { matchKey, matchInstructor, missingSides, pingText, azDay, dailyCheck } from '../src/schedule.js';
import { deleteOnFor } from '../src/permits.js';

const WORKER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const MOCK = readFileSync(join(WORKER_DIR, 'mock', 'tds-schedule-mock.csv'), 'utf8');
const PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
// Monday 7 Dec 2026, 6:00 am in Arizona: the mock schedule's first day.
let clock = Date.UTC(2026, 11, 7, 13, 0);
let state;
let server;

// ---------- unit: the adapter layer ----------

test('csvRows reads quotes, commas and newlines inside quotes, and a byte-order mark', () => {
  const rows = csvRows('﻿a,b\r\n"Rivera, Pat","say ""hi"""\n\n"two\nlines",x\n');
  assert.deepEqual(rows, [
    { line: 1, cells: ['a', 'b'] },
    { line: 2, cells: ['Rivera, Pat', 'say "hi"'] },
    { line: 4, cells: ['two\nlines', 'x'] },
  ]);
});

test('date, time and name helpers', () => {
  assert.equal(usDate('12/7/2026'), '2026-12-07');
  assert.equal(usDate('2026-12-07'), '');
  assert.equal(clockTime('7:30 AM'), '07:30');
  assert.equal(clockTime('12:15 pm'), '12:15');
  assert.equal(clockTime('12:00 AM'), '00:00');
  assert.equal(clockTime('1:00 p.m.'), '13:00');
  assert.equal(clockTime('13:45'), '13:45');
  assert.equal(clockTime('13:45 PM'), '');
  assert.equal(clockTime('soon'), '');
  assert.equal(firstLast('Rivera, Pat'), 'Pat Rivera');
  assert.equal(firstLast('  Pat   Rivera '), 'Pat Rivera');
});

test('cleanRows keeps good rows and reports bad ones by line, whatever the adapter', () => {
  const { lessons, skipped } = cleanRows([
    { line: 2, date: '2026-12-07', start: '07:30', instructor: 'Pat Rivera', student: 'Emma Wilson' },
    { line: 3, date: '2026-02-30', start: '07:30', instructor: 'Pat Rivera', student: 'Emma Wilson' },
    { line: 3, date: '2026-13-01', start: '07:30', instructor: 'Pat Rivera', student: 'Emma Wilson' },
    { line: 4, date: '2026-12-07', start: '25:00', instructor: 'Pat Rivera', student: 'Emma Wilson' },
    { line: 5, date: '2026-12-07', start: '07:30', instructor: '', student: 'Emma Wilson' },
    { line: 6, date: '2026-12-07', start: '07:30', instructor: 'Pat Rivera', student: '' },
    { line: 7, error: 'cancelled' },
  ]);
  assert.equal(lessons.length, 1);
  assert.deepEqual(lessons[0], { date: '2026-12-07', start: '07:30', instructor: 'Pat Rivera', student: 'Emma Wilson', studentRef: '' });
  assert.deepEqual(skipped, [
    { line: 3, why: 'no date' }, { line: 3, why: 'no date' }, { line: 4, why: 'no start time' }, { line: 5, why: 'no instructor' }, { line: 6, why: 'no student' }, { line: 7, why: 'cancelled' },
  ]);
});

test('the mock adapter reads the mock export: 33 lessons, the undated line skipped', () => {
  const { lessons, skipped } = parseSchedule('mock', MOCK);
  assert.equal(lessons.length, 33);
  assert.deepEqual(skipped, [{ line: 31, why: 'no date' }]);
  assert.deepEqual(lessons[0], { date: '2026-12-07', start: '07:30', instructor: 'Pat Rivera', student: 'Emma Wilson', studentRef: 'S10431' });
  assert.equal(new Set(lessons.map((l) => l.instructor)).size, 5);
  assert.equal(new Set(lessons.map((l) => l.date)).size, 6);
  // Columns are found by name, in any order.
  const reordered = 'Student,Instructor,Start Time,Date\n"Kim, Logan","Brooks, Dana",10:15 AM,12/08/2026\n';
  assert.deepEqual(parseSchedule('mock', reordered).lessons[0], { date: '2026-12-08', start: '10:15', instructor: 'Dana Brooks', student: 'Logan Kim', studentRef: '' });
});

test('a file in the wrong shape or an unknown format is refused clearly', () => {
  assert.throws(() => parseSchedule('mock', 'Name,Phone\nA,B\n'), ScheduleFormatError);
  assert.throws(() => parseSchedule('tds-2031', MOCK), ScheduleFormatError);
  assert.throws(() => parseSchedule('__proto__', MOCK), ScheduleFormatError);
  assert.deepEqual(Object.keys(ADAPTERS), ['mock']);
});

// ---------- unit: matching and the check ----------

test('student names match across middle initials, case, accents and punctuation', () => {
  assert.equal(matchKey('Ava M. Nguyen'), matchKey('AVA NGUYEN'));
  assert.equal(matchKey("Liam O'Brien"), matchKey('liam obrien'));
  assert.equal(matchKey('Sofía Ramírez'), 'sofia ramirez');
  assert.notEqual(matchKey('Ava Nguyen'), matchKey('Eva Nguyen'));
});

test('instructors match by full name, username, or a one-word account name if only one fits', () => {
  const accounts = [
    { id: 'pat', name: 'Pat Rivera', username: 'pat.r' },
    { id: 'sam', name: 'Sam', username: 'sam.o' },
    { id: 'dana1', name: 'Dana', username: 'dana.b' },
    { id: 'dana2', name: 'Dana', username: 'dana.k' },
  ];
  assert.equal(matchInstructor(accounts, 'pat  rivera'), 'pat');
  assert.equal(matchInstructor(accounts, 'pat.r'), 'pat');
  assert.equal(matchInstructor(accounts, 'Sam Ortiz'), 'sam');
  assert.equal(matchInstructor(accounts, 'Dana Brooks'), null, 'two Danas: no guessing');
  assert.equal(matchInstructor(accounts, 'Chris Yazzie'), null);
  assert.equal(matchInstructor(accounts, 'Pat Smith'), null, 'a full-name account is not matched by first name');
});

test('missing sides, the ping wording (no names) and the delete-on date', () => {
  const onFile = new Map([['ava nguyen', new Set(['front', 'back'])], ['ethan patel', new Set(['front'])]]);
  assert.equal(missingSides(onFile, 'Ava M. Nguyen'), '');
  assert.equal(missingSides(onFile, 'Ethan Patel'), 'back');
  assert.equal(missingSides(onFile, 'Emma Wilson'), 'both');
  const one = pingText([{ start: '07:30', missing: 'both' }]);
  assert.equal(one, "Permit photos still needed for today's lesson at 7:30 am (front and back). Tap Permit on the lesson screen.");
  const two = pingText([{ start: '07:30', missing: 'both' }, { start: '13:00', missing: 'back' }, { start: '15:45', missing: 'front' }]);
  assert.equal(two, "Permit photos still needed for today's lessons at 7:30 am (front and back), 1:00 pm (back) and 3:45 pm (front). Tap Permit on the lesson screen.");
  assert.equal(deleteOnFor('2026-12-01'), '2029-12-01');
  assert.equal(deleteOnFor('2028-02-29'), '2031-03-01', 'never early');
  assert.equal(azDay(Date.UTC(2026, 11, 8, 6, 59)), '2026-12-07', 'still the 7th in Arizona');
  assert.equal(azDay(Date.UTC(2026, 11, 8, 7, 0)), '2026-12-08');
});

// A stand-in for D1 that answers just the check's queries.
function fakeEnv({ lessons, permits, alerts = [] }) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => {
      if (sql.includes('FROM lessons WHERE day = ?')) return { results: lessons.filter((l) => l.day === args[0]) };
      if (sql.includes('FROM students s JOIN permits')) return { results: permits };
      if (sql.includes('FROM permit_alerts WHERE day = ?')) return { results: alerts.filter((x) => x.day === args[0]) };
      if (sql.includes('FROM name_fixes')) return { results: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
    run: async () => {
      if (sql.includes('UPDATE permit_alerts SET pinged')) {
        for (const r of JSON.parse(args[0])) { const a = alerts.find((x) => x.lesson_id === r.id); if (a) a.pinged = Math.max(a.pinged, r.n); }
        return { meta: { changes: 1 } };
      }
      if (!sql.includes('INSERT OR IGNORE INTO permit_alerts')) throw new Error(`unexpected write: ${sql}`);
      for (const r of JSON.parse(args[2])) if (!alerts.some((x) => x.lesson_id === r.lesson_id)) alerts.push({ ...r, day: args[0], checked_at: args[1] });
      return { meta: { changes: 1 } };
    },
  });
  return { env: { DB: { prepare: (sql) => stmt(sql) } }, alerts };
}

test('the check pings each instructor once with only their lessons, records everything, and never pings a lesson twice', async () => {
  const day = '2026-12-07';
  const { env, alerts } = fakeEnv({
    lessons: [
      { id: 'l1', day, start: '07:30', account_id: 'pat', student: 'Emma Wilson' },
      { id: 'l2', day, start: '10:15', account_id: 'pat', student: 'Ava Nguyen' },
      { id: 'l3', day, start: '13:00', account_id: 'pat', student: 'Ethan Patel' },
      { id: 'l4', day, start: '07:30', account_id: 'sam', student: 'Mason Lee' },
      { id: 'l5', day, start: '13:00', account_id: null, student: 'Olivia Chen' },
      { id: 'l6', day: '2026-12-08', start: '07:30', account_id: 'sam', student: 'Logan Kim' },
    ],
    permits: [{ name: 'Ava M. Nguyen', side: 'front' }, { name: 'Ava M. Nguyen', side: 'back' }, { name: 'ethan patel', side: 'front' }],
  });
  const calls = [];
  const notify = async (_env, accountId, items) => {
    calls.push({ accountId, items: items.map((i) => `${i.start} ${i.missing}`) });
    if (accountId === 'sam') throw new Error('push service down'); // must not stop the record
    return 2;
  };
  const r = await dailyCheck(env, Date.UTC(2026, 11, 7, 10, 17), { notify });
  assert.deepEqual(r, { day, lessons: 5, missing: 4, newAlerts: 4, instructorsPinged: 1, phonesReached: 2, unmatched: 1 });
  assert.deepEqual(calls, [{ accountId: 'pat', items: ['07:30 both', '13:00 back'] }, { accountId: 'sam', items: ['07:30 both'] }]);
  assert.deepEqual(alerts.map((a) => [a.lesson_id, a.account_id, a.missing, a.pinged]).sort(), [
    ['l1', 'pat', 'both', 2], ['l3', 'pat', 'back', 2], ['l4', 'sam', 'both', 0], ['l5', null, 'both', 0],
  ]);
  calls.length = 0;
  const again = await dailyCheck(env, Date.UTC(2026, 11, 7, 15, 0), { notify });
  assert.equal(again.newAlerts, 0);
  assert.equal(again.missing, 4);
  assert.equal(calls.length, 0, 'nobody pinged twice the same day');
  // An admin pressing Run today's check pings again every time, but never a lesson the office resolved.
  alerts.find((a) => a.lesson_id === 'l3').resolved_at = 1;
  for (let i = 0; i < 2; i++) {
    calls.length = 0;
    const forced = await dailyCheck(env, Date.UTC(2026, 11, 7, 16, 0), { notify, force: true });
    assert.deepEqual(forced, { day, lessons: 5, missing: 4, newAlerts: 0, instructorsPinged: 1, phonesReached: 2, unmatched: 1, repeat: true, lessonsPinged: 1, instructorsNoPings: 1 });
    assert.deepEqual(calls, [{ accountId: 'pat', items: ['07:30 both'] }, { accountId: 'sam', items: ['07:30 both'] }]);
  }
});

test('a day with no lessons does nothing', async () => {
  const { env, alerts } = fakeEnv({ lessons: [], permits: [] });
  const r = await dailyCheck(env, Date.UTC(2026, 11, 13, 10, 17), { notify: async () => { throw new Error('no'); } });
  assert.equal(r.lessons, 0);
  assert.equal(alerts.length, 0);
});

// ---------- end to end ----------

const sh = (cmd) => execSync(cmd, { cwd: WORKER_DIR, stdio: 'pipe', env: { ...process.env, CI: '1' } }).toString();
const sql = (q) => JSON.parse(sh(`npx wrangler d1 execute ksds-lessons --local --persist-to "${state}" --json --command "${q}"`))[0].results;

before(async () => {
  state = mkdtempSync(join(tmpdir(), 'ksds-pings-test-'));
  sh(`npx wrangler d1 migrations apply ksds-lessons --local --persist-to "${state}"`);
  sh(`npx wrangler d1 execute ksds-lessons --local --persist-to "${state}" --file mock/seed-permits.sql`);
  server = spawn('npx', ['wrangler', 'dev', '--local', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', `"${state}"`,
    '--var', 'TEST_CLOCK:1', '--test-scheduled', '--show-interactive-dev-session=false'], { cwd: WORKER_DIR, shell: true, stdio: 'ignore' });
  for (let i = 0; i < 120; i += 1) {
    try {
      await fetch(`${BASE}/me`, { headers: { Origin: 'http://localhost:5173' } });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('wrangler dev did not start');
});

after(() => {
  if (server?.pid) {
    try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch { server.kill(); }
  }
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    try { rmSync(state, { recursive: true, force: true }); break; } catch { /* still locked */ }
  }
});

const device = () => `Device ${randomBytes(16).toString('hex')}:${randomBytes(32).toString('base64url')}`;

async function api(path, { body, auth, at = clock, raw } = {}) {
  const headers = { Origin: 'http://localhost:5173', 'X-Test-Now': String(at) };
  if (auth) headers.Authorization = auth;
  let payload;
  if (raw !== undefined) {
    headers['Content-Type'] = 'image/jpeg';
    payload = raw;
  } else if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method: payload !== undefined ? 'POST' : 'GET', headers, body: payload });
  const data = await res.json().catch(() => ({}));
  return { ...data, http: res.status };
}

function jpeg() {
  const parts = [[0xff, 0xd8], [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0], [0xff, 0xda, 0x00, 0x02], [1, 2, 3, 4], [0xff, 0xd9]];
  return new Uint8Array(parts.flat());
}

async function firstSignIn(username, temp, password, pin) {
  const r = await api('/auth/sign-in', { body: { username, password: temp, label: 'Test phone' } });
  assert.equal(r.http, 200, r.error);
  const auth = `Session ${r.session}`;
  assert.equal((await api('/auth/password', { body: { password }, auth })).needs, 'pin-set');
  assert.equal((await api('/auth/pin-set', { body: { pin }, auth })).needs, '');
  return auth;
}

let ownerPhone;
let admin;
let pat;
let sam;

test('set up: an admin account and instructors "Pat Rivera", "Sam" and "Dana Brooks" (no Chris Yazzie, no Robin Hale)', async () => {
  ownerPhone = device();
  assert.equal((await api('/admin/claim', { body: { name: 'Earlie' }, auth: ownerPhone })).http, 200);
  const make = async (name, username, role) => {
    const r = await api('/admin/accounts/create', { body: { name, username, role }, auth: ownerPhone });
    assert.equal(r.http, 200, r.error);
    return r.created.password;
  };
  admin = await firstSignIn('office.a', await make('Office Admin', 'office.a', 'admin'), 'quiet blue mesa road', '482913');
  pat = await firstSignIn('pat.r', await make('Pat Rivera', 'pat.r'), 'green truck on ray', '719356');
  sam = await firstSignIn('sam.o', await make('Sam', 'sam.o'), 'red van on baseline', '305718');
  await make('Dana Brooks', 'dana.b');
});

test('only admin accounts can import, list or run the check; instructors and old-style phones get nothing', async () => {
  for (const auth of [pat, ownerPhone, undefined]) {
    const want = auth === pat ? 403 : 401;
    assert.equal((await api('/admin/schedule/import', { body: { format: 'mock', text: MOCK }, auth })).http, want);
    const list = await api('/admin/permits/missing?range=week', { auth });
    assert.equal(list.http, want);
    assert.equal(list.students, undefined);
    assert.equal((await api('/admin/schedule/check', { body: {}, auth })).http, want);
    assert.equal((await api('/admin/schedule/formats', { auth })).http, want);
  }
});

test('an admin imports the mock export: lessons stored, bad line and unmatched instructors reported', async () => {
  const f = await api('/admin/schedule/formats', { auth: admin });
  assert.deepEqual(f.formats, [{ id: 'mock', label: 'Mock TDS export (test data)' }]);
  assert.equal((await api('/admin/schedule/import', { body: { format: 'mock', text: '' }, auth: admin })).http, 400);
  assert.equal((await api('/admin/schedule/import', { body: { format: 'nope', text: MOCK }, auth: admin })).http, 400);
  const r = await api('/admin/schedule/import', { body: { format: 'mock', text: MOCK }, auth: admin });
  assert.equal(r.http, 200, r.error);
  assert.equal(r.lessons, 33);
  assert.equal(r.from, '2026-12-07');
  assert.equal(r.to, '2026-12-12');
  assert.deepEqual(r.skipped, [{ line: 31, why: 'no date' }]);
  assert.deepEqual(r.unmatchedInstructors, ['Chris Yazzie', 'Robin Hale']);
  const counts = sql('SELECT COUNT(*) AS n, COUNT(account_id) AS matched FROM lessons')[0];
  assert.deepEqual(counts, { n: 33, matched: 25 });
});

const names = (r) => r.students.map((s) => `${s.student}: ${s.missing}`).sort();

test("today's missing list: only students without both sides, with each lesson's instructor", async () => {
  const r = await api('/admin/permits/missing', { auth: admin });
  assert.equal(r.http, 200, r.error);
  assert.equal(r.range, 'today');
  assert.equal(r.from, '2026-12-07');
  assert.equal(r.lessonsInRange, 9);
  assert.deepEqual(names(r), ['Emma Wilson: both', 'Ethan Patel: back', 'Isabella Garcia: both', 'Lucas Martinez: front', 'Mason Lee: both', 'Olivia Chen: back']);
  const olivia = r.students.find((s) => s.student === 'Olivia Chen');
  assert.deepEqual(olivia.lessons, [{ day: '2026-12-07', start: '13:00', instructor: 'Robin Hale', matched: false, checked: false, pinged: 0 }]);
  assert.equal(olivia.ref, 'S10424');
  const mason = r.students.find((s) => s.student === 'Mason Lee');
  assert.equal(mason.lessons[0].instructor, 'Sam', 'shown by the matched account name');
});

test('the week list and the name search', async () => {
  const w = await api('/admin/permits/missing?range=week', { auth: admin });
  assert.equal(w.to, '2026-12-13');
  assert.equal(w.lessonsInRange, 33);
  assert.equal(w.students.length, 9);
  assert.deepEqual(w.students.find((s) => s.student === 'Emma Wilson').lessons.map((l) => l.day), ['2026-12-07', '2026-12-09', '2026-12-11']);
  const q = await api('/admin/permits/missing?range=week&q=WILS', { auth: admin });
  assert.deepEqual(names(q), ['Emma Wilson: both']);
  assert.equal((await api('/admin/permits/missing?range=week&q=nguyen', { auth: admin })).students.length, 0, 'Ava has both sides on file');
  // A day with nothing imported says so (that far on, the admin unlocks with the PIN first).
  const at = Date.UTC(2026, 11, 20, 15, 0);
  assert.equal((await api('/auth/pin', { body: { pin: '482913' }, auth: admin, at })).http, 200);
  const later = await api('/admin/permits/missing', { auth: admin, at });
  assert.equal(later.http, 200, later.error);
  assert.equal(later.lessonsInRange, 0);
  assert.deepEqual(later.students, []);
});

test('running the check records each missing lesson once; a re-import keeps the flags and a second run by hand pings again', async () => {
  const r = await api('/admin/schedule/check', { body: {}, auth: admin });
  assert.equal(r.http, 200, r.error);
  assert.equal(r.day, '2026-12-07');
  assert.equal(r.lessons, 9);
  assert.equal(r.missing, 6);
  assert.equal(r.newAlerts, 6);
  assert.equal(r.unmatched, 2, 'Isabella (Chris Yazzie) and Olivia (Robin Hale)');
  assert.equal(r.phonesReached, 0, 'no phone has pings turned on here');
  const rows = sql('SELECT a.missing, a.account_id IS NULL AS unmatched, l.student FROM permit_alerts a JOIN lessons l ON l.id = a.lesson_id ORDER BY l.student');
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.find((x) => x.student === 'Lucas Martinez'), { missing: 'front', unmatched: 0, student: 'Lucas Martinez' });
  assert.equal((await api('/admin/schedule/import', { body: { format: 'mock', text: MOCK }, auth: admin })).http, 200);
  const again = await api('/admin/schedule/check', { body: {}, auth: admin });
  assert.equal(again.newAlerts, 0);
  assert.equal(again.missing, 6);
  assert.equal(again.repeat, true, 'a run by hand pings again (no phone has pings on here, so none reached)');
  assert.equal(sql('SELECT COUNT(*) AS n FROM permit_alerts')[0].n, 6, 'still one flag per lesson');
  const list = await api('/admin/permits/missing', { auth: admin });
  assert.ok(list.students.every((s) => s.lessons.every((l) => l.checked)));
});

test('a student drops off once both sides are on file; one side only keeps them listed', async () => {
  const emma = await api('/permits/student', { body: { name: 'Emma J. Wilson' }, auth: pat });
  assert.equal(emma.http, 200, emma.error);
  assert.equal((await api(`/permits/upload?student=${emma.studentId}&side=front`, { raw: jpeg(), auth: pat })).http, 200);
  let r = await api('/admin/permits/missing', { auth: admin });
  assert.equal(r.students.find((s) => s.student === 'Emma Wilson').missing, 'back');
  assert.equal((await api(`/permits/upload?student=${emma.studentId}&side=back`, { raw: jpeg(), auth: pat })).http, 200);
  // Mason's back arrives in a separate record by another instructor: sides add up across records.
  const mason = await api('/permits/student', { body: { name: 'mason lee' }, auth: sam });
  assert.equal((await api(`/permits/upload?student=${mason.studentId}&side=back`, { raw: jpeg(), auth: sam })).http, 200);
  r = await api('/admin/permits/missing', { auth: admin });
  assert.deepEqual(names(r), ['Ethan Patel: back', 'Isabella Garcia: both', 'Lucas Martinez: front', 'Mason Lee: front', 'Olivia Chen: back']);
  const w = await api('/admin/permits/missing?range=week', { auth: admin });
  assert.equal(w.students.some((s) => s.student === 'Emma Wilson'), false, 'gone from later days too');
});

test("barcode matching: an instructor gets only their own week's lessons and can attach a record to one", async () => {
  const mine = await api('/permits/my-lessons', { auth: pat });
  assert.equal(mine.http, 200, mine.error);
  assert.equal(mine.today, '2026-12-07');
  const all = sql("SELECT id, day, start, student FROM lessons WHERE account_id = (SELECT id FROM accounts WHERE username = 'pat.r') ORDER BY day, start");
  assert.ok(all.length > 0);
  assert.deepEqual(mine.lessons, all, "exactly Pat's lessons, nothing else (no instructor, no permit status)");
  assert.deepEqual(Object.keys(mine.lessons[0]).sort(), ['day', 'id', 'start', 'student']);
  const samLessons = (await api('/permits/my-lessons', { auth: sam })).lessons;
  assert.ok(samLessons.every((l) => !all.some((p) => p.id === l.id)), "Sam never sees Pat's students");
  assert.deepEqual((await api('/permits/my-lessons', { auth: admin })).lessons, []);
  assert.equal((await api('/permits/my-lessons', { auth: ownerPhone })).http, 401);
  assert.equal((await api('/permits/my-lessons')).http, 401);
  // Attaching to a lesson takes the schedule's spelling, whatever was typed.
  const l = mine.lessons[0];
  const r = await api('/permits/student', { body: { lessonId: l.id, name: 'ignored', via: 'barcode' }, auth: pat });
  assert.equal(r.http, 200, r.error);
  assert.equal(sql(`SELECT name FROM students WHERE id = '${r.studentId}'`)[0].name, l.student);
  assert.equal(sql(`SELECT details FROM access_log WHERE action = 'permit-student' AND target = '${r.studentId}'`)[0].details, 'barcode, lesson');
  // Someone else's lesson, or a made-up id, is refused.
  assert.equal((await api('/permits/student', { body: { lessonId: l.id, via: 'barcode' }, auth: sam })).http, 404);
  assert.equal((await api('/permits/student', { body: { lessonId: 'nope' }, auth: pat })).http, 404);
  sql(`DELETE FROM students WHERE id = '${r.studentId}'`); // leave the later tests' counts as they were
});

test('admins record course completion; delete_on is completion + 3 years', async () => {
  const s = (await api('/admin/permits?q=emma', { auth: admin })).students[0];
  assert.equal(s.completed, '');
  assert.equal(s.deleteOn, '');
  const set = await api('/admin/permits/completed', { body: { id: s.id, date: '2026-12-01' }, auth: admin });
  assert.deepEqual([set.http, set.id, set.completed, set.deleteOn, set.completedBy], [200, s.id, '2026-12-01', '2029-12-01', 'Office Admin']);
  const after = (await api('/admin/permits?q=emma', { auth: admin })).students[0];
  assert.equal(after.completed, '2026-12-01');
  assert.equal(after.deleteOn, '2029-12-01');
  assert.deepEqual(sql(`SELECT course_completed, delete_on FROM students WHERE id = '${s.id}'`)[0], { course_completed: '2026-12-01', delete_on: '2029-12-01' });
  assert.equal((await api('/admin/permits/completed', { body: { id: s.id, date: '2026-12-25' }, auth: admin })).http, 400, 'not in the future');
  assert.equal((await api('/admin/permits/completed', { body: { id: s.id, date: '2026-13-01' }, auth: admin })).http, 400);
  assert.equal((await api('/admin/permits/completed', { body: { id: '0'.repeat(32), date: '2026-12-01' }, auth: admin })).http, 404);
  assert.equal((await api('/admin/permits/completed', { body: { id: s.id, date: '2026-12-01' }, auth: pat })).http, 403);
  assert.equal((await api('/admin/permits/completed', { body: { id: s.id, date: '2026-12-01' }, auth: ownerPhone })).http, 401);
  const cleared = await api('/admin/permits/completed', { body: { id: s.id, date: '' }, auth: admin });
  assert.deepEqual([cleared.completed, cleared.deleteOn], ['', '']);
  assert.equal(sql("SELECT COUNT(*) AS n FROM access_log WHERE action = 'permit-completed'")[0].n, 2);
});

test('the sample schedule: admins only, moved to start today, pings only the admin who loaded it, cleared without touching imports', async () => {
  for (const [auth, want] of [[pat, 403], [ownerPhone, 401], [undefined, 401]]) {
    assert.equal((await api('/admin/schedule/sample', { body: {}, auth })).http, want);
    assert.equal((await api('/admin/schedule/sample/clear', { body: {}, auth })).http, want);
  }
  const at = Date.UTC(2026, 11, 20, 15, 0); // Sunday 20 Dec, 8 am Arizona
  assert.equal((await api('/auth/pin', { body: { pin: '482913' }, auth: admin, at })).http, 200);
  const imported = sql("SELECT COUNT(*) AS n FROM lessons WHERE source != 'sample'")[0].n;
  const r = await api('/admin/schedule/sample', { body: {}, auth: admin, at });
  assert.equal(r.http, 200, r.error);
  assert.deepEqual([r.lessons, r.from, r.to, r.yours], [33, '2026-12-20', '2026-12-25', 10]);
  // Loading twice keeps 33 (it replaces itself).
  assert.equal((await api('/admin/schedule/sample', { body: {}, auth: admin, at })).lessons, 33);
  assert.equal(sql("SELECT COUNT(*) AS n FROM lessons WHERE source = 'sample'")[0].n, 33);
  assert.equal(sql("SELECT COUNT(*) AS n FROM lessons WHERE source != 'sample'")[0].n, imported, 'imported lessons untouched');
  const adminId = sql("SELECT id FROM accounts WHERE username = 'office.a'")[0].id;
  const owners = sql("SELECT DISTINCT account_id FROM lessons WHERE source = 'sample'").map((x) => x.account_id).sort();
  assert.deepEqual(owners, [null, adminId].sort(), 'only the loading admin, never a real instructor');
  const list = await api('/admin/permits/missing', { auth: admin, at });
  assert.equal(list.http, 200, list.error);
  assert.equal(list.sampleLessons, 33);
  assert.equal(list.lessonsInRange, 9);
  assert.ok(list.students.length > 0);
  assert.ok(list.students.every((s) => s.lessons.every((l) => l.sample === true && l.instructor.endsWith('(sample)'))));
  const check = await api('/admin/schedule/check', { body: {}, auth: admin, at });
  assert.equal(check.http, 200, check.error);
  assert.equal(check.day, '2026-12-20');
  assert.ok(check.newAlerts > 0);
  const told = sql("SELECT DISTINCT account_id FROM permit_alerts WHERE day = '2026-12-20' AND account_id IS NOT NULL").map((x) => x.account_id);
  assert.deepEqual(told, [adminId]);
  const cleared = await api('/admin/schedule/sample/clear', { body: {}, auth: admin, at });
  assert.deepEqual(cleared, { removed: 33, http: 200 });
  assert.equal(sql("SELECT COUNT(*) AS n FROM lessons WHERE source = 'sample'")[0].n, 0);
  assert.equal(sql("SELECT COUNT(*) AS n FROM permit_alerts WHERE day = '2026-12-20'")[0].n, 0, 'its alerts go too');
  assert.equal(sql("SELECT COUNT(*) AS n FROM lessons WHERE source != 'sample'")[0].n, imported);
  assert.equal((await api('/admin/permits/missing', { auth: admin, at })).sampleLessons, 0);
  assert.equal(sql("SELECT COUNT(*) AS n FROM access_log WHERE action = 'schedule-sample'")[0].n, 3);
});

test('the morning cron runs the check on its own (today, real clock)', async () => {
  // The cron uses the real date, so give it a lesson today with a student who has nothing on file.
  const today = azDay(Date.now());
  const [y, m, d] = today.split('-');
  const csv = `Date,Start Time,Instructor,Student\n${m}/${d}/${y},8:00 AM,"Rivera, Pat","Cron, Casey"\n`;
  assert.equal((await api('/admin/schedule/import', { body: { format: 'mock', text: csv }, auth: admin })).http, 200);
  const res = await fetch(`${BASE}/__scheduled?cron=17+10+*+*+*`);
  assert.equal(res.status, 200);
  const rows = sql(`SELECT a.missing, a.day FROM permit_alerts a JOIN lessons l ON l.id = a.lesson_id WHERE l.student = 'Casey Cron'`);
  assert.deepEqual(rows, [{ missing: 'both', day: today }]);
  assert.ok(sql("SELECT COUNT(*) AS n FROM access_log WHERE action = 'permit-check' AND actor = 'server'")[0].n >= 1);
});

// ---------- permit names (v3.26.0): fix spelling on file, unmatched permits ----------

test('"Fix spelling on file": the permit\'s spelling goes on file with who and when, lessons and later imports follow', async () => {
  const at = Date.UTC(2026, 11, 21, 17, 0); // Mon Dec 21, 10:00 am in Arizona
  for (const [auth, pin] of [[admin, '482913'], [pat, '719356'], [sam, '305718']]) {
    assert.equal((await api('/auth/pin', { body: { pin }, auth, at })).http, 200);
  }
  const csv = 'Date,Start Time,Instructor,Student\n'
    + '12/21/2026,10:15 AM,"Rivera, Pat","Okonkow, Kai"\n'
    + '12/21/2026,1:00 PM,"Rivera, Pat","Bell, Noor"\n'
    + '12/22/2026,9:00 AM,"Ortiz, Sam","Okonkow, Kai"\n';
  assert.equal((await api('/admin/schedule/import', { body: { format: 'mock', text: csv }, auth: admin, at })).http, 200);
  const ids = sql("SELECT id FROM lessons WHERE day IN ('2026-12-21', '2026-12-22') ORDER BY id").map((x) => x.id);
  // An older record under the schedule's spelling, front only (Sam, by typing it).
  const older = await api('/permits/student', { body: { name: 'Kai Okonkow', via: 'typed' }, auth: sam, at });
  assert.equal((await api(`/permits/upload?student=${older.studentId}&side=front`, { raw: jpeg(), auth: sam, at })).http, 200);
  // Pat scans KAI OKONKWO, taps the "Did you mean" Kai Okonkow: the record starts under the schedule's spelling.
  const kai = (await api('/permits/my-lessons', { auth: pat, at })).lessons.find((l) => l.student === 'Kai Okonkow');
  const rec = await api('/permits/student', { body: { lessonId: kai.id, via: 'close' }, auth: pat, at });
  assert.equal(rec.http, 200, rec.error);
  // Someone else can't respell Pat's record; a closed or made-up record is refused.
  assert.equal((await api('/permits/fix-name', { body: { studentId: rec.studentId, name: 'Kai Okonkwo' }, auth: sam, at })).http, 404);
  assert.equal((await api('/permits/fix-name', { body: { studentId: 'f'.repeat(32), name: 'Kai Okonkwo' }, auth: pat, at })).http, 404);
  assert.equal((await api('/permits/fix-name', { body: { studentId: rec.studentId, name: 'Kai Okonkwo' }, auth: ownerPhone, at })).http, 401);
  const fix = await api('/permits/fix-name', { body: { studentId: rec.studentId, name: 'Kai Okonkwo' }, auth: pat, at });
  assert.deepEqual(fix, { name: 'Kai Okonkwo', lessons: 2, changed: true, http: 200 });
  const patId = sql("SELECT id FROM accounts WHERE username = 'pat.r'")[0].id;
  assert.deepEqual(sql(`SELECT name, name_was, name_fixed_by, name_fixed_at FROM students WHERE id = '${rec.studentId}'`)[0],
    { name: 'Kai Okonkwo', name_was: 'Kai Okonkow', name_fixed_by: patId, name_fixed_at: at });
  assert.equal(sql(`SELECT name FROM students WHERE id = '${older.studentId}'`)[0].name, 'Kai Okonkwo', 'the older record too');
  assert.deepEqual(sql("SELECT student FROM lessons WHERE student LIKE 'Kai%' ORDER BY day").map((x) => x.student), ['Kai Okonkwo', 'Kai Okonkwo'], "Sam's lesson too: same student");
  assert.deepEqual(sql("SELECT id FROM lessons WHERE day IN ('2026-12-21', '2026-12-22') ORDER BY id").map((x) => x.id), ids, 'lesson ids unchanged');
  // The same spelling again changes nothing.
  assert.equal((await api('/permits/fix-name', { body: { studentId: rec.studentId, name: 'KAI OKONKWO' }, auth: pat, at })).changed, false);
  // The next import still has the old spelling: it gets the permit's, with the same lesson ids (no second ping).
  assert.equal((await api('/admin/schedule/import', { body: { format: 'mock', text: csv }, auth: admin, at })).http, 200);
  assert.deepEqual(sql("SELECT student FROM lessons WHERE student LIKE 'Kai%'").map((x) => x.student), ['Kai Okonkwo', 'Kai Okonkwo']);
  assert.deepEqual(sql("SELECT id FROM lessons WHERE day IN ('2026-12-21', '2026-12-22') ORDER BY id").map((x) => x.id), ids);
  // Back on Pat's record + front on Sam's older one = both on file: Kai drops off the missing list.
  assert.equal((await api(`/permits/upload?student=${rec.studentId}&side=back`, { raw: jpeg(), auth: pat, at })).http, 200);
  const miss = await api('/admin/permits/missing?range=week&q=okonk', { auth: admin, at });
  assert.deepEqual(miss.students, []);
  // Admins see the fix with the old spelling, who and when.
  const found = (await api('/admin/permits?q=okonkwo', { auth: admin, at })).students.find((s) => s.id === rec.studentId);
  assert.deepEqual(found.nameFix, { was: 'Kai Okonkow', by: 'Pat Rivera', at });
  const list = await api('/admin/permits/unmatched', { auth: admin, at });
  assert.deepEqual(list.fixes, [{ from: 'Kai Okonkow', to: 'Kai Okonkwo', by: 'Pat Rivera', at }]);
  // A name that isn't on Pat's schedule can't be respelled from the phone.
  const other = await api('/permits/student', { body: { name: 'Lee Someone', via: 'typed' }, auth: pat, at });
  const no = await api('/permits/fix-name', { body: { studentId: other.studentId, name: 'Lee Sommeone' }, auth: pat, at });
  assert.deepEqual([no.http, no.code], [404, 'no-lesson']);
  // The log holds no names.
  const logged = sql("SELECT details FROM access_log WHERE action = 'permit-name-fix'");
  assert.deepEqual(logged, [{ details: '2 lessons' }]);
});

test('unmatched permits: recorded with name, instructor, time and nearest lesson; admins and the office see and handle them', async () => {
  const at = Date.UTC(2026, 11, 21, 17, 0); // 10:00 am: Pat's 10:15 lesson is the nearest
  const r = await api('/permits/unmatched', { body: { name: 'Riley Park' }, auth: pat, at });
  assert.equal(r.http, 200, r.error);
  assert.match(r.studentId, /^[a-f0-9]{32}$/);
  assert.equal(sql(`SELECT name FROM students WHERE id = '${r.studentId}'`)[0].name, 'Riley Park', 'a permit record under the permit\'s name');
  assert.equal((await api(`/permits/upload?student=${r.studentId}&side=back`, { raw: jpeg(), auth: pat, at })).http, 200);
  const row = sql(`SELECT name, lesson_day, lesson_start, lesson_student, at, resolved_at FROM unmatched_permits WHERE student_id = '${r.studentId}'`)[0];
  assert.deepEqual(row, { name: 'Riley Park', lesson_day: '2026-12-21', lesson_start: '10:15', lesson_student: 'Kai Okonkwo', at, resolved_at: null });
  assert.deepEqual(Object.keys(sql('SELECT * FROM unmatched_permits LIMIT 1')[0]).sort(),
    ['account_id', 'at', 'id', 'lesson_day', 'lesson_id', 'lesson_start', 'lesson_student', 'name', 'resolved_at', 'resolved_by', 'student_id'], 'nothing else from the card');
  // Sam has no lesson today: recorded without one. Bad input refused.
  await api('/permits/unmatched', { body: { name: 'Noah Quill' }, auth: sam, at });
  assert.equal(sql("SELECT lesson_id FROM unmatched_permits WHERE name = 'Noah Quill'")[0].lesson_id, null);
  assert.equal((await api('/permits/unmatched', { body: { name: '' }, auth: pat, at })).http, 400);
  assert.equal((await api('/permits/unmatched', { body: { name: 'Riley Park' }, auth: ownerPhone, at })).http, 401);
  // Instructors can't list or handle them; admins can.
  assert.equal((await api('/admin/permits/unmatched', { auth: pat, at })).http, 403);
  const list = await api('/admin/permits/unmatched', { auth: admin, at });
  assert.equal(list.http, 200, list.error);
  const riley = list.open.find((u) => u.name === 'Riley Park');
  assert.deepEqual({ ...riley, id: undefined }, {
    id: undefined, name: 'Riley Park', studentId: r.studentId, instructor: 'Pat Rivera', at,
    lesson: { day: '2026-12-21', start: '10:15', student: 'Kai Okonkwo' }, resolved: null,
  });
  assert.equal((await api('/admin/permits/unmatched/resolve', { body: { id: riley.id }, auth: pat, at })).http, 403);
  const done = await api('/admin/permits/unmatched/resolve', { body: { id: riley.id }, auth: admin, at });
  assert.deepEqual(done.resolved, { by: 'Office Admin', at });
  let after = await api('/admin/permits/unmatched', { auth: admin, at });
  assert.equal(after.open.some((u) => u.id === riley.id), false);
  assert.deepEqual(after.handled.find((u) => u.id === riley.id).resolved, { by: 'Office Admin', at });
  await api('/admin/permits/unmatched/resolve', { body: { id: riley.id, undo: true }, auth: admin, at });
  after = await api('/admin/permits/unmatched', { auth: admin, at });
  assert.ok(after.open.some((u) => u.id === riley.id), 'reopened');
  assert.equal((await api('/admin/permits/unmatched/resolve', { body: { id: 'nope' }, auth: admin, at })).http, 404);
  // The log holds no names.
  const logs = sql("SELECT details FROM access_log WHERE action LIKE 'permit-unmatched%' OR (action = 'permit-student' AND details = 'unmatched')");
  assert.ok(logs.length >= 4);
  assert.ok(logs.every((x) => !/Riley|Park|Noah|Quill/.test(x.details || '')));
});
