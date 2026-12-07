// Permit photos, end to end against the real worker, a throwaway local D1 and local R2.
// Run from worker/: npm test   (starts its own `wrangler dev` on port 8798, then removes its state)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { jpegProblem, cleanJpeg, MAX_BYTES, DAILY_UPLOADS } from '../src/permits.js';

const WORKER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const HOUR = 3600e3;
let clock = Date.now();
let state;
let server;

const sh = (cmd) => execSync(cmd, { cwd: WORKER_DIR, stdio: 'pipe', env: { ...process.env, CI: '1' } }).toString();

before(async () => {
  state = mkdtempSync(join(tmpdir(), 'ksds-permits-test-'));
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

async function api(path, { body, auth, at = clock, raw, type, ip } = {}) {
  const headers = { Origin: 'http://localhost:5173', 'X-Test-Now': String(at) };
  if (auth) headers.Authorization = auth;
  if (ip) headers['CF-Connecting-IP'] = ip;
  let payload;
  if (raw !== undefined) {
    headers['Content-Type'] = type || 'image/jpeg';
    payload = raw;
  } else if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method: payload !== undefined ? 'POST' : 'GET', headers, body: payload });
  const ct = res.headers.get('Content-Type') || '';
  if (ct.startsWith('image/')) return { http: res.status, bytes: new Uint8Array(await res.arrayBuffer()), type: ct, cache: res.headers.get('Cache-Control') };
  const data = await res.json().catch(() => ({}));
  return { ...data, http: res.status };
}

// A small valid JPEG shape: SOI, APP0 JFIF, SOS, a few data bytes, EOI.
function jpeg(extra = 100, { exif = false } = {}) {
  const parts = [[0xff, 0xd8], [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]];
  if (exif) parts.push([0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  parts.push([0xff, 0xda, 0x00, 0x02]);
  parts.push([...randomBytes(extra)].map((b) => (b === 0xff ? 0x00 : b)));
  parts.push([0xff, 0xd9]);
  return new Uint8Array(parts.flat());
}

let ownerPhone;
let admin; // admin account session
let inst; // instructor account session
let instPhone; // an approved old-style instructor phone (no account)

async function firstSignIn(username, temp, password, pin) {
  const r = await api('/auth/sign-in', { body: { username, password: temp, label: 'Test phone' } });
  assert.equal(r.http, 200, r.error);
  const auth = `Session ${r.session}`;
  assert.equal((await api('/auth/password', { body: { password }, auth })).needs, 'pin-set');
  assert.equal((await api('/auth/pin-set', { body: { pin }, auth })).needs, '');
  return auth;
}

test('set up: master admin phone, an admin account, an instructor account, an old-style phone', async () => {
  ownerPhone = device();
  assert.equal((await api('/admin/claim', { body: { name: 'Earlie' }, auth: ownerPhone })).http, 200);
  const a = await api('/admin/accounts/create', { body: { name: 'Office Admin', username: 'office.a', role: 'admin' }, auth: ownerPhone });
  assert.equal(a.http, 200, a.error);
  const i = await api('/admin/accounts/create', { body: { name: 'Pat', username: 'pat.i' }, auth: ownerPhone });
  assert.equal(i.http, 200, i.error);
  admin = await firstSignIn('office.a', a.created.password, 'quiet blue mesa road', '482913');
  inst = await firstSignIn('pat.i', i.created.password, 'green truck on ray', '719356');
  instPhone = device();
  await api('/join', { body: { name: 'Lee' }, auth: instPhone });
  const phones = await api('/admin/phones', { auth: ownerPhone });
  await api('/admin/approve', { body: { id: phones.phones.find((p) => p.name === 'Lee').id }, auth: ownerPhone });
  assert.equal((await api('/me', { auth: instPhone })).status, 'approved');
});

const hasExif = (b) => b.some((v, i) => v === 0xff && b[i + 1] === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78);

test('the JPEG check: real shape passes, others are refused, Exif is cut out (not refused)', () => {
  assert.equal(jpegProblem(jpeg()), '');
  assert.equal(jpegProblem(new TextEncoder().encode('<html>hi</html>')), 'not-jpeg');
  assert.equal(jpegProblem(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'not-jpeg');
  assert.equal(jpegProblem(jpeg().slice(0, -2)), 'not-jpeg', 'cut short');
  const withExif = jpeg(100, { exif: true });
  const c = cleanJpeg(withExif);
  assert.equal(c.problem, '');
  assert.equal(c.bytes.length, withExif.length - 10, 'only the 10-byte Exif block is gone');
  assert.ok(!hasExif(c.bytes));
  assert.deepEqual([...c.bytes.slice(0, 20)], [...withExif.slice(0, 20)], 'SOI and JFIF kept');
  assert.deepEqual([...c.bytes.slice(20)], [...withExif.slice(30)], 'image data untouched');
  const plain = jpeg();
  assert.deepEqual([...cleanJpeg(plain).bytes], [...plain], 'nothing to cut: same bytes');
});

let studentId;

test('an instructor starts a record and uploads front and back; gets nothing back but ok', async () => {
  const s = await api('/permits/student', { body: { name: 'Jordan  Q. Student' }, auth: inst });
  assert.equal(s.http, 200, s.error);
  assert.match(s.studentId, /^[a-f0-9]{32}$/);
  assert.deepEqual(Object.keys(s).sort(), ['http', 'studentId'], 'no name or "already on file" hint comes back');
  studentId = s.studentId;
  for (const side of ['front', 'back']) {
    // The back carries an Exif block, as iPhone Safari's canvas JPEGs do: accepted, stored without it.
    const r = await api(`/permits/upload?student=${studentId}&side=${side}`, { raw: jpeg(5000, { exif: side === 'back' }), auth: inst });
    assert.equal(r.http, 200, r.error);
    assert.deepEqual(r, { ok: true, side, http: 200 });
  }
});

test('too big, not JPEG and wrong type header are refused', async () => {
  const big = jpeg(MAX_BYTES + 10);
  assert.equal((await api(`/permits/upload?student=${studentId}&side=front`, { raw: big, auth: inst })).code, 'too-big');
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const r = await api(`/permits/upload?student=${studentId}&side=front`, { raw: png, auth: inst });
  assert.equal(r.http, 415);
  assert.equal(r.code, 'not-jpeg');
  assert.equal((await api(`/permits/upload?student=${studentId}&side=front`, { raw: jpeg(), type: 'image/png', auth: inst })).code, 'not-jpeg');
  assert.equal((await api(`/permits/upload?student=${studentId}&side=middle`, { raw: jpeg(), auth: inst })).http, 400);
});

test('instructors can never list or view; old-style phones and the signed-out get nothing', async () => {
  const search = await api('/admin/permits?q=jordan', { auth: inst });
  assert.equal(search.http, 403);
  assert.equal(search.students, undefined);
  const list = await api('/admin/permits?q=jordan', { auth: admin });
  const photoId = list.students[0].front.id;
  assert.equal((await api(`/admin/permits/photo/${photoId}`, { auth: inst })).http, 403);
  // Old-style phones, even the master admin's, can't reach permits at all.
  assert.equal((await api('/admin/permits?q=jordan', { auth: ownerPhone })).http, 401);
  assert.equal((await api(`/admin/permits/photo/${photoId}`, { auth: ownerPhone })).http, 401);
  assert.equal((await api('/permits/student', { body: { name: 'Someone Else' }, auth: instPhone })).http, 401);
  assert.equal((await api(`/permits/upload?student=${studentId}&side=front`, { raw: jpeg(), auth: instPhone })).http, 401);
  assert.equal((await api('/permits/student', { body: { name: 'Someone Else' } })).http, 401);
  assert.equal((await api(`/admin/permits/photo/${photoId}`)).http, 401);
});

test("another instructor's record is closed to uploads, and so is a record over a day old", async () => {
  assert.equal((await api(`/permits/upload?student=${studentId}&side=front`, { raw: jpeg(), auth: admin })).http, 404, 'not the one who started it');
  assert.equal((await api(`/permits/upload?student=${'0'.repeat(32)}&side=front`, { raw: jpeg(), auth: inst })).http, 404);
  // A day later (both phones unlock with their PIN first), the record no longer takes photos.
  clock += 25 * HOUR;
  assert.equal((await api('/auth/pin', { body: { pin: '719356' }, auth: inst })).http, 200);
  assert.equal((await api('/auth/pin', { body: { pin: '482913' }, auth: admin })).http, 200);
  assert.equal((await api(`/permits/upload?student=${studentId}&side=front`, { raw: jpeg(), auth: inst })).http, 404);
});

test('an admin finds the student by part of the name and views both photos; each view is logged', async () => {
  const r = await api('/admin/permits?q=  JORDAN q', { auth: admin });
  assert.equal(r.http, 200, r.error);
  assert.equal(r.students.length, 1);
  const s = r.students[0];
  assert.equal(s.name, 'Jordan Q. Student');
  assert.equal(s.by, 'Pat');
  assert.ok(s.front && s.back);
  const photo = await api(`/admin/permits/photo/${s.front.id}`, { auth: admin });
  assert.equal(photo.http, 200);
  assert.equal(photo.type, 'image/jpeg');
  assert.match(photo.cache, /no-store/);
  assert.equal(jpegProblem(photo.bytes), '');
  const back = await api(`/admin/permits/photo/${s.back.id}`, { auth: admin });
  assert.equal(back.http, 200);
  assert.equal(jpegProblem(back.bytes), '');
  assert.ok(!hasExif(back.bytes), 'the stored back has no Exif block');
  assert.equal((await api('/admin/permits?q=nobody here', { auth: admin })).students.length, 0);
  assert.equal((await api('/admin/permits?q=j', { auth: admin })).http, 400, 'one letter is too broad');
  assert.equal((await api('/admin/permits?q=%25', { auth: admin })).http, 400, 'a bare wildcard is too broad');
  const views = sh(`npx wrangler d1 execute ksds-lessons --local --persist-to "${state}" --json --command "SELECT action, COUNT(*) AS n FROM access_log WHERE action LIKE 'permit-%' GROUP BY action"`);
  const counts = Object.fromEntries(JSON.parse(views)[0].results.map((x) => [x.action, x.n]));
  assert.equal(counts['permit-view'], 2);
  assert.equal(counts['permit-upload'], 2);
  assert.ok(counts['permit-search'] >= 2);
  assert.equal(counts['permit-student'], 1);
});

test('a locked sign-in (PIN due after 12 hours) is refused until unlocked', async () => {
  const at = clock + 13 * HOUR;
  const s = await api('/permits/student', { body: { name: 'Locked Out' }, auth: inst, at });
  assert.equal(s.http, 401);
  assert.equal(s.code, 'needs-pin');
  assert.equal((await api(`/permits/upload?student=${studentId}&side=front`, { raw: jpeg(), auth: inst, at })).code, 'needs-pin');
  assert.equal((await api('/admin/permits?q=jordan', { auth: admin, at })).code, 'needs-pin');
  assert.equal((await api('/auth/pin', { body: { pin: '719356' }, auth: inst, at })).http, 200);
  assert.equal((await api('/permits/student', { body: { name: 'Unlocked Now' }, auth: inst, at })).http, 200);
  clock = at;
  assert.equal((await api('/auth/pin', { body: { pin: '482913' }, auth: admin, at })).http, 200);
});

test('a disabled account is refused at once', async () => {
  const accts = await api('/admin/accounts', { auth: ownerPhone });
  const patId = accts.accounts.find((a) => a.username === 'pat.i').id;
  assert.equal((await api('/admin/accounts/disable', { body: { id: patId }, auth: ownerPhone })).http, 200);
  const r = await api('/permits/student', { body: { name: 'After Disable' }, auth: inst });
  assert.equal(r.http, 401);
  assert.equal(r.code, 'signed-out');
});

test(`uploads stop at ${DAILY_UPLOADS} sides a day per account`, async () => {
  const s = await api('/permits/student', { body: { name: 'Cap Test' }, auth: admin });
  assert.equal(s.http, 200, s.error);
  const small = jpeg(50);
  for (let i = 0; i < DAILY_UPLOADS; i += 1) {
    const r = await api(`/permits/upload?student=${s.studentId}&side=${i % 2 ? 'back' : 'front'}`, { raw: small, auth: admin });
    assert.equal(r.http, 200, `upload ${i + 1}: ${r.error}`);
  }
  assert.equal((await api(`/permits/upload?student=${s.studentId}&side=front`, { raw: small, auth: admin })).http, 429);
  assert.equal((await api('/permits/student', { body: { name: 'One More' }, auth: admin })).http, 429);
  clock += 25 * HOUR;
  assert.equal((await api('/auth/pin', { body: { pin: '482913' }, auth: admin })).http, 200);
  assert.equal((await api('/permits/student', { body: { name: 'Next Day' }, auth: admin })).http, 200);
});
