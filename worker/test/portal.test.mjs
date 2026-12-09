// The office portal (plans/office-portal.md): the Access token check, the /portal/ pages, who may use the
// portal API, and the hand confirmations (verify a photo, resolve a flag, course completed) with who and when.
// Run from worker/: npm test   (starts its own `wrangler dev` on port 8798, then removes its state)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, webcrypto } from 'node:crypto';
import { verifyAccessJwt, accessEmail } from '../src/portal.js';

const WORKER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
// Monday 7 Dec 2026, 8:00 am in Arizona.
const clock = Date.UTC(2026, 11, 7, 15, 0);
let state;
let server;

// ---------- unit: the Cloudflare Access token ----------

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const enc = (obj) => b64u(JSON.stringify(obj));

async function signer() {
  const { privateKey, publicKey } = await webcrypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await webcrypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
  const sign = async (head, body) => {
    const data = `${enc(head)}.${enc(body)}`;
    return `${data}.${b64u(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(data)))}`;
  };
  return { jwk, sign };
}

test('the Access token: right team, app, time and signature pass; anything else is refused', async () => {
  const { jwk, sign } = await signer();
  const other = await signer();
  const now = Date.UTC(2026, 11, 7, 15, 0);
  const s = now / 1000;
  const opts = { team: 'ksds', aud: 'AUD123', now, getKeys: async () => [jwk] };
  const head = { alg: 'RS256', kid: 'k1' };
  const good = { aud: ['AUD123'], iss: 'https://ksds.cloudflareaccess.com', exp: s + 600, iat: s - 10, email: 'Office@Example.com' };
  assert.equal(await verifyAccessJwt(await sign(head, good), opts), 'office@example.com');
  const refused = async (token) => assert.rejects(verifyAccessJwt(token, opts), (e) => e.status === 403 && e.code === 'access');
  await refused(await sign(head, { ...good, aud: ['OTHER'] }));
  await refused(await sign(head, { ...good, iss: 'https://evil.cloudflareaccess.com' }));
  await refused(await sign(head, { ...good, exp: s - 1 }));
  await refused(await sign(head, { ...good, email: '' }));
  await refused(await sign({ alg: 'HS256', kid: 'k1' }, good));
  await refused(await sign({ alg: 'RS256', kid: 'nope' }, good));
  await refused(await other.sign(head, good)); // signed by a key that isn't the team's
  const [h, , sig] = (await sign(head, good)).split('.');
  await refused(`${h}.${enc({ ...good, email: 'someone@else.com' })}.${sig}`); // body changed after signing
  await refused('');
  await refused('not.a.token');
});

test('the live portal stays shut until the Access app is configured', async () => {
  const req = new Request('https://ksds-lessons.example.workers.dev/portal/');
  await assert.rejects(accessEmail(req, { ACCESS_TEAM: '', ACCESS_AUD: '' }, false, Date.now()), (e) => e.status === 503 && e.code === 'access-off');
  await assert.rejects(accessEmail(req, { ACCESS_TEAM: 'ksds', ACCESS_AUD: 'A' }, false, Date.now()), (e) => e.status === 403, 'no token');
  assert.equal(await accessEmail(req, {}, true, Date.now()), 'local');
});

// ---------- end to end ----------

const sh = (cmd) => execSync(cmd, { cwd: WORKER_DIR, stdio: 'pipe', env: { ...process.env, CI: '1' } }).toString();
const sql = (q) => JSON.parse(sh(`npx wrangler d1 execute ksds-lessons --local --persist-to "${state}" --json --command "${q}"`))[0].results;

before(async () => {
  state = mkdtempSync(join(tmpdir(), 'ksds-portal-test-'));
  sh(`npx wrangler d1 migrations apply ksds-lessons --local --persist-to "${state}"`);
  server = spawn('npx', ['wrangler', 'dev', '--local', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', `"${state}"`,
    '--var', 'TEST_CLOCK:1', '--show-interactive-dev-session=false'], { cwd: WORKER_DIR, shell: true, stdio: 'ignore' });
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

// The phone app's way in (Origin = the app) ...
async function phoneApi(path, { body, auth, raw } = {}) {
  const headers = { Origin: 'http://localhost:5173', 'X-Test-Now': String(clock) };
  if (auth) headers.Authorization = auth;
  let payload;
  if (raw !== undefined) { headers['Content-Type'] = 'image/jpeg'; payload = raw; } else if (body) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${BASE}${path}`, { method: payload !== undefined ? 'POST' : 'GET', headers, body: payload });
  return { ...(await res.json().catch(() => ({}))), http: res.status };
}

// ... and the portal's (same origin, /portal/api).
async function office(path, { body, auth, origin = BASE } = {}) {
  const headers = { 'X-Test-Now': String(clock) };
  if (origin) headers.Origin = origin;
  if (auth) headers.Authorization = auth;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}/portal/api${path}`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  const type = res.headers.get('Content-Type') || '';
  if (type.startsWith('image/')) return { http: res.status, type, bytes: (await res.arrayBuffer()).byteLength };
  return { ...(await res.json().catch(() => ({}))), http: res.status };
}

function jpeg() {
  const parts = [[0xff, 0xd8], [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0], [0xff, 0xda, 0x00, 0x02], [1, 2, 3, 4], [0xff, 0xd9]];
  return new Uint8Array(parts.flat());
}

async function firstSignIn(call, username, temp, password, pin) {
  const r = await call('/auth/sign-in', { body: { username, password: temp, label: 'Test' } });
  assert.equal(r.http, 200, r.error);
  const auth = `Session ${r.session}`;
  assert.equal((await call('/auth/password', { body: { password }, auth })).needs, 'pin-set');
  assert.equal((await call('/auth/pin-set', { body: { pin }, auth })).needs, '');
  return auth;
}

let ownerPhone;
let admin;
let desk;
let pat;

test('set up: the master admin phone makes an admin, an office account and an instructor', async () => {
  ownerPhone = device();
  assert.equal((await phoneApi('/admin/claim', { body: { name: 'Earlie' }, auth: ownerPhone })).http, 200);
  const make = async (name, username, role) => {
    const r = await phoneApi('/admin/accounts/create', { body: { name, username, role }, auth: ownerPhone });
    assert.equal(r.http, 200, r.error);
    return r.created.password;
  };
  admin = await firstSignIn(office, 'boss.a', await make('Office Admin', 'boss.a', 'admin'), 'quiet blue mesa road', '482913');
  desk = await firstSignIn(office, 'front.desk', await make('Front Desk', 'front.desk', 'office'), 'sunny desk by window', '602417');
  pat = await firstSignIn(phoneApi, 'pat.r', await make('Pat Rivera', 'pat.r'), 'green truck on ray', '719356');
  assert.deepEqual(sql("SELECT username, role FROM accounts ORDER BY username"), [
    { username: 'boss.a', role: 'admin' }, { username: 'front.desk', role: 'office' }, { username: 'pat.r', role: 'instructor' },
  ]);
});

test('only the master admin can make office accounts', async () => {
  const r = await office('/admin/accounts/create', { body: { name: 'X', username: 'x.y', role: 'office' }, auth: admin });
  assert.equal(r.http, 404, 'account admin is not a portal route');
  const p = await phoneApi('/admin/accounts/create', { body: { name: 'X', username: 'x.y', role: 'office' }, auth: admin });
  assert.equal(p.http, 403);
});

test('the portal pages: served with a strict CSP, /portal goes to /portal/, the manifest installs it', async () => {
  const page = await fetch(`${BASE}/portal/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /KS Glovebox Office/);
  assert.match(page.headers.get('Content-Security-Policy'), /script-src 'self'/);
  assert.equal(page.headers.get('X-Content-Type-Options'), 'nosniff');
  const redirect = await fetch(`${BASE}/portal`, { redirect: 'manual' });
  assert.equal(redirect.status, 301);
  assert.equal(new URL(redirect.headers.get('Location')).pathname, '/portal/');
  const manifest = await (await fetch(`${BASE}/portal/manifest.webmanifest`)).json();
  assert.equal(manifest.start_url, '/portal/');
  assert.equal(manifest.display, 'standalone');
  assert.equal((await fetch(`${BASE}/portal/icons/icon-512.png`)).status, 200);
  assert.equal((await fetch(`${BASE}/portal/portal.js`)).status, 200);
  // Appearance: the theme script is a plain script in <head>, before the stylesheet, so there's no flash.
  const html = await (await fetch(`${BASE}/portal/`)).text();
  assert.ok(html.indexOf('<script src="theme.js">') > 0 && html.indexOf('<script src="theme.js">') < html.indexOf('portal.css'));
  assert.equal((await fetch(`${BASE}/portal/theme.js`)).status, 200);
});

test('who gets in: signed-in staff only, same origin only, portal routes only', async () => {
  assert.equal((await office('/me')).http, 401);
  assert.equal((await office('/office/overview')).http, 401);
  assert.equal((await office('/office/overview', { auth: admin, origin: 'https://evil.example' })).http, 403);
  assert.equal((await office('/office/overview', { auth: admin, origin: 'http://localhost:5173' })).http, 403, 'not even the phone app');
  assert.equal((await office('/office/overview', { auth: admin, origin: '' })).http, 200, 'same-origin GETs carry no Origin');
  // An instructor can sign in but sees nothing.
  const p = await office('/office/overview', { auth: pat });
  assert.deepEqual([p.http, p.code], [403, 'not-staff']);
  assert.equal((await office('/office/students?filter=recent', { auth: pat })).http, 403);
  // Phone-only routes aren't reachable through the portal, and portal routes not through the phone address.
  assert.equal((await office('/breakdown', { body: { raw: 'x' }, auth: admin })).http, 404);
  assert.equal((await office('/admin/phones', { auth: admin })).http, 404);
  assert.equal((await phoneApi('/office/overview', { auth: admin })).http, 404);
  // An office account works only in the portal.
  const m = await phoneApi('/me', { auth: desk });
  assert.deepEqual([m.http, m.code], [403, 'office-only']);
  assert.equal((await phoneApi('/permits/student', { body: { name: 'A Person' }, auth: desk })).http, 403);
  const me = await office('/me', { auth: desk });
  assert.deepEqual([me.http, me.account.role, me.accessEmail], [200, 'office', 'local']);
});

let lessons;

test('dashboard and calendar with the sample schedule', async () => {
  const f = await office('/admin/schedule/formats', { auth: desk });
  assert.deepEqual([f.http, f.formats?.[0]?.id], [200, 'mock'], 'office accounts import schedules too');
  const s = await office('/admin/schedule/sample', { body: {}, auth: desk });
  assert.equal(s.http, 200, s.error);
  assert.equal(s.from, '2026-12-07');
  const o = await office('/office/overview', { auth: desk });
  assert.equal(o.http, 200, o.error);
  assert.equal(o.today, '2026-12-07');
  assert.equal(o.lessons.today, 9);
  assert.equal(o.lessons.week, 33);
  assert.equal(o.lessons.sample, true);
  assert.equal(o.lessons.missingToday, 9, 'no photos on file yet');
  assert.deepEqual(o.team, { instructors: 1, admins: 1, office: 1 });
  assert.equal(o.upNext.length, 9);
  const d = await office('/office/day?day=2026-12-09', { auth: desk });
  assert.equal(d.http, 200, d.error);
  assert.equal(d.day, '2026-12-09');
  assert.deepEqual(d.strip.map((x) => x.day), ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);
  assert.equal(d.strip.reduce((n, x) => n + x.lessons, 0), 33);
  assert.equal(d.prevWeek, '2026-11-30');
  assert.equal((await office('/office/day?day=garbage', { auth: desk })).day, '2026-12-07', 'bad day = today');
  lessons = (await office('/office/day', { auth: desk })).lessons;
  assert.equal(lessons.length, 9);
  assert.ok(lessons.every((l) => l.missing === 'both' && !l.flag && l.student && l.instructor.endsWith('(sample)')));
});

test('resolving a flag by hand records who and when; ahead of the check it also stops that ping; reopen undoes it', async () => {
  const [first, second] = lessons;
  const r = await office('/office/resolve', { body: { lessonId: first.id, note: 'Paper copy in the office' }, auth: desk });
  assert.equal(r.http, 200, r.error);
  assert.deepEqual([r.resolved.by, r.resolved.note, r.resolved.at], ['Front Desk', 'Paper copy in the office', clock]);
  const check = await office('/admin/schedule/check', { body: {}, auth: desk });
  assert.equal(check.missing, 9);
  assert.equal(check.newAlerts, 8, 'the resolved lesson is not flagged again');
  const day = (await office('/office/day', { auth: desk })).lessons;
  const one = day.find((l) => l.id === first.id);
  assert.deepEqual([one.flag.resolved.by, one.flag.resolved.note, one.flag.checked], ['Front Desk', 'Paper copy in the office', false]);
  assert.equal(day.find((l) => l.id === second.id).flag.resolved, null);
  // Resolve one the check did flag, then reopen it: the flag stays, unresolved.
  assert.equal((await office('/office/resolve', { body: { lessonId: second.id }, auth: admin })).http, 200);
  assert.equal((await office('/office/overview', { auth: admin })).flags.resolved, 2);
  assert.equal((await office('/office/resolve', { body: { lessonId: second.id, undo: true }, auth: admin })).http, 200);
  const back = (await office('/office/day', { auth: desk })).lessons.find((l) => l.id === second.id);
  assert.deepEqual([!!back.flag, back.flag.resolved, back.flag.checked], [true, null, true]);
  // Reopening a lesson resolved ahead of the check removes its row, so the check can still flag it.
  assert.equal((await office('/office/resolve', { body: { lessonId: first.id, undo: true }, auth: desk })).http, 200);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM permit_alerts WHERE lesson_id = '${first.id}'`)[0].n, 0);
  assert.equal((await office('/admin/schedule/check', { body: {}, auth: desk })).newAlerts, 1);
  assert.equal((await office('/office/resolve', { body: { lessonId: '0'.repeat(32) }, auth: desk })).http, 404);
  assert.equal((await office('/office/resolve', { body: { lessonId: first.id }, auth: pat })).http, 403);
  const logged = sql("SELECT actor, details FROM access_log WHERE action = 'flag-resolve' ORDER BY id");
  assert.equal(logged.length, 2);
  assert.match(logged[0].details, /Front Desk <local>/);
});

test('verifying a photo and the course completed date, with who and when; the photo opens in the portal', async () => {
  const name = lessons[2].student;
  const rec = await phoneApi('/permits/student', { body: { name }, auth: pat });
  assert.equal(rec.http, 200, rec.error);
  for (const side of ['front', 'back']) assert.equal((await phoneApi(`/permits/upload?student=${rec.studentId}&side=${side}`, { raw: jpeg(), auth: pat })).http, 200);
  const list = await office('/office/students?filter=unverified', { auth: desk });
  assert.equal(list.http, 200, list.error);
  assert.equal(list.students.length, 1);
  const s = list.students[0];
  assert.deepEqual([s.name, s.by, s.front.by, s.front.verified, s.completed], [name, 'Pat Rivera', 'Pat Rivera', null, '']);
  const photo = await office(`/admin/permits/photo/${s.front.id}`, { auth: desk });
  assert.deepEqual([photo.http, photo.type], [200, 'image/jpeg']);
  const v = await office('/office/verify', { body: { id: s.front.id }, auth: desk });
  assert.deepEqual([v.http, v.verified.by, v.verified.at], [200, 'Front Desk', clock]);
  assert.equal((await office('/office/verify', { body: { id: s.back.id }, auth: admin })).http, 200);
  assert.equal((await office('/office/students?filter=unverified', { auth: desk })).students.length, 0);
  const found = (await office(`/office/students?q=${encodeURIComponent(name.split(' ')[1].toLowerCase())}`, { auth: desk })).students[0];
  assert.deepEqual([found.front.verified.by, found.back.verified.by], ['Front Desk', 'Office Admin']);
  assert.equal((await office('/office/verify', { body: { id: s.back.id, undo: true }, auth: admin })).verified, null);
  // Course completed: delete_on = + 3 years, with who set it.
  const c = await office('/office/completed', { body: { id: s.id, date: '2026-12-01' }, auth: desk });
  assert.deepEqual([c.http, c.deleteOn, c.completedBy], [200, '2029-12-01', 'Front Desk']);
  const after = (await office('/office/students?filter=recent', { auth: desk })).students.find((x) => x.id === s.id);
  assert.deepEqual([after.completed, after.deleteOn, after.completedBy.by, after.completedBy.at], ['2026-12-01', '2029-12-01', 'Front Desk', clock]);
  assert.equal((await office('/office/students?filter=nocompletion', { auth: desk })).students.length, 0);
  assert.equal((await office('/office/completed', { body: { id: s.id, date: '2027-01-01' }, auth: desk })).http, 400, 'not in the future');
  // Both sides on file: that student no longer counts as missing anywhere.
  const o = await office('/office/overview', { auth: desk });
  assert.equal(o.lessons.missingToday, 8);
  assert.deepEqual([o.coverage.people, o.coverage.both], [1, 1]);
  assert.equal(o.records.unverified, 1, 'the back was un-verified');
  assert.match(sql("SELECT details FROM access_log WHERE action = 'permit-completed' ORDER BY id DESC LIMIT 1")[0].details, /portal, Front Desk <local>/);
  assert.equal(sql("SELECT COUNT(*) AS n FROM access_log WHERE action = 'permit-verify'")[0].n, 2);
});

test('instructors list: accounts with their week, and schedule names with no account', async () => {
  const r = await office('/office/instructors', { auth: desk });
  assert.equal(r.http, 200, r.error);
  assert.deepEqual(r.people.map((p) => [p.name, p.role]), [['Office Admin', 'admin'], ['Front Desk', 'office'], ['Pat Rivera', 'instructor']]);
  assert.equal(r.people.find((p) => p.name === 'Pat Rivera').uploads30, 2);
  assert.deepEqual(r.unmatched, [], 'sample lessons are never counted as unmatched');
});

test('export: the records in a date range, with both photos, lessons and size; names never logged', async () => {
  const r = await office('/office/export?from=2026-12-01&to=2026-12-07', { auth: desk });
  assert.equal(r.http, 200, r.error);
  assert.equal(r.students.length, 1);
  const s = r.students[0];
  assert.equal(s.name, lessons[2].student);
  assert.deepEqual([s.by, s.startedDay, !!s.front, !!s.back, s.front.by, s.completed], ['Pat Rivera', '2026-12-07', true, true, 'Pat Rivera', '2026-12-01']);
  assert.ok(s.front.bytes > 0 && r.totalBytes === s.front.bytes + s.back.bytes);
  assert.ok(s.lessons.length >= 1 && s.lessons.every((l) => l.day === '2026-12-07' && l.instructor), 'the sample lesson for that name');
  assert.equal(r.truncated, false);
  // The photos in the list open through the photo route (the zip is built from those).
  assert.equal((await office(`/admin/permits/photo/${s.back.id}`, { auth: desk })).http, 200);
  // A range with nothing in it, a range that ends before the capture, and bad ranges.
  assert.equal((await office('/office/export?from=2026-11-01&to=2026-11-30', { auth: desk })).students.length, 0);
  assert.equal((await office('/office/export?from=2026-12-08&to=2026-12-31', { auth: desk })).students.length, 0);
  assert.equal((await office('/office/export?from=2026-12-07&to=2026-12-01', { auth: desk })).http, 400);
  assert.equal((await office('/office/export?from=2025-01-01&to=2026-12-07', { auth: desk })).http, 400, 'over 400 days');
  assert.equal((await office('/office/export?from=2026-02-30&to=2026-03-01', { auth: desk })).http, 400, 'no such day');
  assert.equal((await office('/office/export', { auth: desk })).http, 400);
  // Staff only, portal only.
  assert.equal((await office('/office/export?from=2026-12-01&to=2026-12-07', { auth: pat })).http, 403);
  assert.equal((await phoneApi('/office/export?from=2026-12-01&to=2026-12-07', { auth: admin })).http, 404);
  const logged = sql("SELECT target, details FROM access_log WHERE action = 'portal-export' ORDER BY id");
  assert.equal(logged[0].target, '2026-12-01..2026-12-07');
  assert.ok(logged.every((l) => !l.details.includes(s.name.split(' ')[1])), 'no names in the log');
});

test('wipe test data: master admin only, typed WIPE; permit data and files go, accounts and schedule stay', async () => {
  // An unmatched permit and a spelling fix, so every table has something.
  sql("INSERT INTO unmatched_permits (id, name, account_id, at) VALUES ('u1', 'Test Person', 'x', 1)");
  sql("INSERT INTO name_fixes (from_key, from_name, to_name, to_key, fixed_by, fixed_at) VALUES ('a b', 'A B', 'A C', 'a c', 'x', 1)");
  // Admins and office accounts can't wipe.
  for (const auth of [admin, desk]) {
    const r = await office('/office/wipe', { body: { confirm: 'WIPE' }, auth });
    assert.deepEqual([r.http, r.code], [403, 'not-master']);
    assert.equal((await office('/office/wipe', { auth })).http, 403);
  }
  assert.equal((await phoneApi('/office/wipe', { body: { confirm: 'WIPE' }, auth: admin })).http, 404, 'not from the phone address');
  // The master admin's account: made on the owner phone and signed in there (the phone's role passes on).
  const made = await phoneApi('/admin/accounts/create', { body: { name: 'Earlie', username: 'earlie.m' }, auth: ownerPhone });
  assert.equal(made.http, 200, made.error);
  const si = await phoneApi('/auth/sign-in', { body: { username: 'earlie.m', password: made.created.password, label: 'Test' }, auth: ownerPhone });
  assert.equal(si.http, 200, si.error);
  const owner = `Session ${si.session}`;
  assert.equal((await phoneApi('/auth/password', { body: { password: 'tall cactus at noon' }, auth: owner })).needs, 'pin-set');
  assert.equal((await phoneApi('/auth/pin-set', { body: { pin: '531864' }, auth: owner })).needs, '');
  assert.equal(sql("SELECT role FROM accounts WHERE username = 'earlie.m'")[0].role, 'owner');

  const c = await office('/office/wipe', { auth: owner });
  assert.equal(c.http, 200, c.error);
  assert.deepEqual([c.students, c.permits, c.unmatched_permits, c.name_fixes, c.files], [1, 2, 1, 1, 2]);
  assert.ok(c.permit_alerts > 0);
  const lessonsBefore = sql('SELECT COUNT(*) AS n FROM lessons')[0].n;
  const accountsBefore = sql('SELECT COUNT(*) AS n FROM accounts')[0].n;
  assert.equal((await office('/office/wipe', { body: {}, auth: owner })).http, 400, 'needs the typed WIPE');
  assert.equal((await office('/office/wipe', { body: { confirm: 'wipe' }, auth: owner })).http, 400);
  assert.equal(sql('SELECT COUNT(*) AS n FROM students')[0].n, 1, 'nothing gone without it');
  const w = await office('/office/wipe', { body: { confirm: 'WIPE' }, auth: owner });
  assert.equal(w.http, 200, w.error);
  assert.deepEqual([w.done, w.files, w.removed.students, w.removed.permits], [true, 2, 1, 2]);
  for (const t of ['students', 'permits', 'unmatched_permits', 'name_fixes', 'permit_alerts']) assert.equal(sql(`SELECT COUNT(*) AS n FROM ${t}`)[0].n, 0, t);
  const after = await office('/office/wipe', { auth: owner });
  assert.deepEqual([after.files, after.students], [0, 0], 'the photo files are gone from R2 too');
  assert.equal(sql('SELECT COUNT(*) AS n FROM lessons')[0].n, lessonsBefore, 'schedule kept');
  assert.equal(sql('SELECT COUNT(*) AS n FROM accounts')[0].n, accountsBefore, 'accounts kept');
  assert.equal((await office('/me', { auth: desk })).http, 200, 'sessions kept');
  assert.equal(sql("SELECT COUNT(*) AS n FROM access_log WHERE action = 'permit-wipe'")[0].n, 1);
  // A second wipe of an empty store is fine and logs nothing.
  assert.equal((await office('/office/wipe', { body: { confirm: 'WIPE' }, auth: owner })).done, true);
  assert.equal(sql("SELECT COUNT(*) AS n FROM access_log WHERE action = 'permit-wipe'")[0].n, 1);
});
