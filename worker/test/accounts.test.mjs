// Instructor accounts, end to end against the real worker and a throwaway local D1.
// Run from worker/: npm test   (starts `wrangler dev` on port 8799 with its own database, then removes it)
//
// The worker's clock is moved with the X-Test-Now header, which only works with --var TEST_CLOCK:1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const WORKER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const MIN = 60e3;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.now();
let clock = T0;
let state;
let server;

const sh = (cmd) => execSync(cmd, { cwd: WORKER_DIR, stdio: 'pipe', env: { ...process.env, CI: '1' } }).toString();

before(async () => {
  state = mkdtempSync(join(tmpdir(), 'ksds-test-'));
  sh(`npx wrangler d1 migrations apply ksds-lessons --local --persist-to "${state}"`);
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
  // Give the killed processes a moment to let go of the database files.
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    try { rmSync(state, { recursive: true, force: true }); break; } catch { /* still locked */ }
  }
});

const device = () => `Device ${randomBytes(16).toString('hex')}:${randomBytes(32).toString('base64url')}`;

async function api(path, { body, auth, at = clock, ip } = {}) {
  const headers = { Origin: 'http://localhost:5173', 'X-Test-Now': String(at) };
  if (auth) headers.Authorization = auth;
  if (body) headers['Content-Type'] = 'application/json';
  if (ip) headers['CF-Connecting-IP'] = ip;
  const res = await fetch(`${BASE}${path}`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { ...data, http: res.status };
}

const session = (s) => `Session ${s}`;
// Signs in and gets through the first password and PIN, as a new instructor would.
async function firstSignIn(username, temp, password, pin, extra = {}) {
  const r = await api('/auth/sign-in', { body: { username, password: temp, label: 'Test phone' }, ...extra });
  assert.equal(r.http, 200, r.error);
  const auth = session(r.session);
  assert.equal(r.needs, 'password');
  assert.equal((await api('/auth/password', { body: { password }, auth })).needs, 'pin-set');
  assert.equal((await api('/auth/pin-set', { body: { pin }, auth })).needs, '');
  return { auth, first: r };
}

let ownerPhone = device(); // whichever phone wins the claim race below
const eliPhone = device();
const patOld = device(); // Pat's old-style phone, approved late in the run
let eliTemp;
let earlieTemp;
let eli; // Eli's session
let earlie;
let sam;
let samId;

test('old-style phones still work: claim admin (one winner when two race), join, approve', async () => {
  const rival = device();
  const [a, b] = await Promise.all([ownerPhone, rival].map((auth) => api('/admin/claim', { body: { name: 'Earlie' }, auth })));
  assert.deepEqual([a.http, b.http].sort(), [200, 403], 'exactly one claim wins');
  if (b.http === 200) ownerPhone = rival;
  assert.equal((a.http === 200 ? a : b).owner, true);
  assert.equal((await api('/admin/claim', { body: { name: 'Late' }, auth: device() })).http, 403);
  const join = await api('/join', { body: { name: 'Eli' }, auth: eliPhone });
  assert.equal(join.status, 'pending');
  const phones = await api('/admin/phones', { auth: ownerPhone });
  const eliRow = phones.phones.find((p) => p.name === 'Eli');
  await api('/admin/approve', { body: { id: eliRow.id }, auth: ownerPhone });
  const me = await api('/me', { auth: eliPhone });
  assert.equal(me.status, 'approved');
  assert.equal((await api('/test-routes', { auth: eliPhone })).http, 200);
});

test('nobody signed in gets a signed-out refusal', async () => {
  const r = await api('/test-routes');
  assert.equal(r.http, 401);
  assert.equal(r.code, 'signed-out');
});

test('the master admin creates accounts; temporary password shown once', async () => {
  const e = await api('/admin/accounts/create', { body: { name: 'Earlie', username: 'Earlie' }, auth: ownerPhone });
  assert.equal(e.http, 200, e.error);
  assert.equal(e.created.username, 'earlie');
  assert.match(e.created.password, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  earlieTemp = e.created.password;
  const r = await api('/admin/accounts/create', { body: { name: 'Eli', username: 'eli.w', role: 'admin' }, auth: ownerPhone });
  assert.equal(r.http, 200, r.error);
  eliTemp = r.created.password;
  assert.equal(r.accounts.find((a) => a.username === 'eli.w').role, 'admin');
  assert.equal(r.notMoved.length, 2, 'both approved phones are listed as not moved yet');
  const again = await api('/admin/accounts/create', { body: { name: 'Eli 2', username: 'ELI.W' }, auth: ownerPhone });
  assert.equal(again.http, 409);
  const bad = await api('/admin/accounts/create', { body: { name: 'X', username: 'has space' }, auth: ownerPhone });
  assert.equal(bad.http, 400);
  const notAdmin = await api('/admin/accounts', { auth: device() });
  assert.equal(notAdmin.http, 403);
});

test('wrong password and unknown username get the same message', async () => {
  const a = await api('/auth/sign-in', { body: { username: 'eli.w', password: 'wrong password!' } });
  const b = await api('/auth/sign-in', { body: { username: 'nobody.here', password: 'wrong password!' } });
  assert.equal(a.http, 401);
  assert.equal(b.http, 401);
  assert.equal(a.error, 'Wrong username or password.');
  assert.equal(b.error, a.error);
});

test("Eli signs in on his approved phone: it's linked and must pick a password, then a PIN", async () => {
  const r = await api('/auth/sign-in', { body: { username: 'eli.w', password: eliTemp, label: 'iPhone, Safari' }, auth: eliPhone });
  assert.equal(r.http, 200, r.error);
  assert.equal(r.linked, true);
  assert.equal(r.needs, 'password');
  assert.match(r.session, /^[a-f0-9]{32}:[A-Za-z0-9_-]{43}$/);
  eli = session(r.session);
  assert.equal((await api('/me', { auth: eliPhone })).status, 'moved', 'the old phone secret stops working');
  const blocked = await api('/test-routes', { auth: eli });
  assert.equal(blocked.http, 401);
  assert.equal(blocked.code, 'needs-password');

  for (const weak of ['short', 'Password2026!', 'keyskills12345', 'eli.w is me 123', '1111111111']) {
    const w = await api('/auth/password', { body: { password: weak }, auth: eli });
    assert.equal(w.http, 400, `"${weak}" should be refused`);
  }
  const same = await api('/auth/password', { body: { password: eliTemp }, auth: eli });
  assert.equal(same.http, 400);
  const ok = await api('/auth/password', { body: { password: 'blue truck on ray road' }, auth: eli });
  assert.equal(ok.needs, 'pin-set');
  assert.equal((await api('/test-routes', { auth: eli })).code, 'needs-pin-set');
  assert.equal((await api('/auth/pin-set', { body: { pin: '123456' }, auth: eli })).http, 400);
  assert.equal((await api('/auth/pin-set', { body: { pin: '12345' }, auth: eli })).http, 400);
  const pinned = await api('/auth/pin-set', { body: { pin: '482915' }, auth: eli });
  assert.equal(pinned.needs, '');
  assert.equal(pinned.admin, true);
  assert.equal(pinned.owner, false);
  assert.equal((await api('/test-routes', { auth: eli })).http, 200);
});

test('a temporary password works for one sign-in, within 72 hours', async () => {
  const t = await api('/admin/accounts/create', { body: { name: 'Tess', username: 'tess' }, auth: ownerPhone });
  const first = await api('/auth/sign-in', { body: { username: 'tess', password: t.created.password } });
  assert.equal(first.http, 200, first.error);
  const again = await api('/auth/sign-in', { body: { username: 'tess', password: t.created.password } });
  assert.equal(again.http, 403);
  assert.equal(again.code, 'temp-expired');
  assert.match(again.error, /ask your admin for a new one/i);
  assert.equal((await api('/auth/password', { body: { password: 'blue gate by the canal' }, auth: session(first.session) })).needs, 'pin-set', 'the first sign-in still finishes');

  const u = await api('/admin/accounts/create', { body: { name: 'Uma', username: 'uma' }, auth: ownerPhone });
  const late = await api('/auth/sign-in', { body: { username: 'uma', password: u.created.password }, at: clock + 73 * HOUR });
  assert.equal(late.code, 'temp-expired', 'after 72 hours');
  // A reset hands out a fresh one, good for another 72 hours.
  const r = await api('/admin/accounts/reset', { body: { id: u.created.id }, auth: ownerPhone, at: clock + 73 * HOUR });
  const ok = await api('/auth/sign-in', { body: { username: 'uma', password: r.created.password }, at: clock + 74 * HOUR });
  assert.equal(ok.http, 200, ok.error);
});

test('a temporary-password session can only change the password, even on an admin account', async () => {
  const w = await api('/admin/accounts/create', { body: { name: 'Wren', username: 'wren', role: 'admin' }, auth: ownerPhone });
  assert.equal(w.http, 200, w.error);
  const s = await api('/auth/sign-in', { body: { username: 'wren', password: w.created.password } });
  assert.equal(s.needs, 'password');
  const auth = session(s.session);
  const blocked = [
    ['/test-routes'], ['/admin/accounts'], ['/admin/phones'],
    ['/admin/accounts/create', { name: 'Zed', username: 'zed', role: 'admin' }],
    ['/admin/accounts/reset', { id: w.created.id }], ['/admin/accounts/role', { id: w.created.id, role: 'admin' }],
    ['/admin/accounts/disable', { id: w.created.id }], ['/admin/role', { id: 'x', admin: true }],
    ['/admin/approve', { id: 'x' }], ['/admin/key', { key: 'AIzaFake' }], ['/admin/push', { subscription: null }],
    ['/push', { subscription: null }], ['/breakdown', { raw: 'notes' }], ['/modify', { raw: 'a', current: 'b', change: 'c' }],
    ['/route', { points: [[33.3, -111.9], [33.31, -111.91]] }], ['/geocode', { text: '6909 W Ray Rd' }],
    ['/test-routes', { name: 'x', route: {} }], ['/test-routes/delete', { id: 'x' }], ['/join', { name: 'x' }],
  ];
  for (const [path, body] of blocked) {
    const r = await api(path, { body, auth });
    assert.equal(r.http, 401, `${path} must be refused, got ${r.http}`);
    assert.equal(r.code, 'needs-password', path);
  }
  assert.equal((await api('/auth/pin-set', { body: { pin: '582941' }, auth })).http, 403, 'no PIN before the password');
  assert.equal((await api('/admin/accounts', { auth: ownerPhone })).accounts.some((a) => a.username === 'zed'), false, 'nothing was made');
  assert.equal((await api('/me', { auth })).needs, 'password', '/me still answers');
  assert.equal((await api('/auth/password', { body: { password: 'a bird sings at sunrise' }, auth })).needs, 'pin-set');
});

test('a temporary password still works just before 72 hours', async () => {
  const y = await api('/admin/accounts/create', { body: { name: 'Yara', username: 'yara' }, auth: ownerPhone });
  const ok = await api('/auth/sign-in', { body: { username: 'yara', password: y.created.password }, at: clock + 71 * HOUR });
  assert.equal(ok.http, 200, ok.error);
});

test('two sign-ins with the same temporary password sent at once: only one gets in', async () => {
  const x = await api('/admin/accounts/create', { body: { name: 'Xan', username: 'xan' }, auth: ownerPhone });
  const at = clock + 2 * MIN;
  const replies = await Promise.all([0, 1, 2].map(() => api('/auth/sign-in', { body: { username: 'xan', password: x.created.password }, at })));
  assert.equal(replies.filter((r) => r.http === 200).length, 1, replies.map((r) => r.http).join(','));
  assert.ok(replies.filter((r) => r.http !== 200).every((r) => r.code === 'temp-expired'));
});

test('guesses sent side by side are all counted: at most 5 get checked', async () => {
  const ip = '198.51.100.7';
  const replies = await Promise.all(Array.from({ length: 10 }, () => api('/auth/sign-in', { body: { username: 'tess', password: 'a wrong guess here' }, ip, at: clock + MIN })));
  const wrong = replies.filter((r) => r.code === 'wrong').length;
  assert.ok(wrong <= 5, `${wrong} wrong-password answers; the rest should be locked`);
  assert.equal((await api('/auth/sign-in', { body: { username: 'tess', password: 'blue gate by the canal' }, ip, at: clock + MIN })).code, 'locked');
});

test("Earlie signs in on the master admin's phone and stays master admin", async () => {
  const r = await firstSignIn('earlie', earlieTemp, 'coffee at the ray road office', '730193', { auth: ownerPhone });
  earlie = r.auth;
  assert.equal(r.first.linked, true);
  const me = await api('/me', { auth: earlie });
  assert.equal(me.owner, true);
  assert.equal(me.account.role, 'owner');
  const list = await api('/admin/accounts', { auth: earlie });
  assert.equal(list.notMoved.length, 0, 'everyone has moved over');
  assert.equal(list.accounts[0].username, 'earlie');
  assert.equal(list.accounts[0].phones.length, 1);
  assert.ok(list.accounts[0].last_sign_in, 'last sign-in is shown');
});

test("an admin can't make admins or touch the master admin's account", async () => {
  assert.equal((await api('/admin/accounts/create', { body: { name: 'Bo', username: 'bo', role: 'admin' }, auth: eli })).http, 403);
  const list = await api('/admin/accounts', { auth: eli });
  const earlieId = list.accounts.find((a) => a.username === 'earlie').id;
  assert.equal((await api('/admin/accounts/reset', { body: { id: earlieId }, auth: eli })).http, 403);
  assert.equal((await api('/admin/accounts/disable', { body: { id: earlieId }, auth: eli })).http, 403);
  assert.equal((await api('/admin/accounts/role', { body: { id: earlieId, role: 'instructor' }, auth: eli })).http, 403);
  const r = await api('/admin/accounts/create', { body: { name: 'Sam', username: 'sam.k' }, auth: eli });
  assert.equal(r.http, 200);
  samId = r.created.id;
  sam = (await firstSignIn('sam.k', r.created.password, 'tacos on tuesday nights', '271828')).auth;
  assert.equal((await api('/admin/accounts', { auth: sam })).http, 403, 'instructors have no admin area');
});

test('disable ends every session at once; enable needs a fresh sign-in', async () => {
  const second = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'tacos on tuesday nights' } });
  const sam2 = session(second.session);
  await api('/auth/pin-set', { body: { pin: '314159' }, auth: sam2 });
  const off = await api('/admin/accounts/disable', { body: { id: samId }, auth: eli });
  assert.equal(off.accounts.find((a) => a.id === samId).status, 'disabled');
  for (const auth of [sam, sam2]) {
    const r = await api('/test-routes', { auth });
    assert.equal(r.http, 401);
    assert.equal(r.code, 'signed-out');
  }
  const refused = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'tacos on tuesday nights' } });
  assert.equal(refused.http, 403);
  await api('/admin/accounts/enable', { body: { id: samId }, auth: eli });
  assert.equal((await api('/test-routes', { auth: sam })).code, 'signed-out', 'old sessions stay ended');
  const back = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'tacos on tuesday nights' } });
  assert.equal(back.http, 200);
  assert.equal(back.needs, 'pin-set', 'a new phone session sets its own PIN');
  sam = session(back.session);
  await api('/auth/pin-set', { body: { pin: '271828' }, auth: sam });
  assert.equal((await api('/admin/accounts/disable', { body: { id: (await api('/me', { auth: eli })).account.id }, auth: eli })).http, 400, "can't turn off your own account");
});

test('sign out one phone leaves the others signed in', async () => {
  const other = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'tacos on tuesday nights', label: 'Old Android' } });
  const otherAuth = session(other.session);
  await api('/auth/pin-set', { body: { pin: '161803' }, auth: otherAuth });
  const sid = other.session.split(':')[0];
  const list = await api('/admin/sessions/end', { body: { id: sid }, auth: eli });
  assert.equal(list.accounts.find((a) => a.id === samId).phones.length, 1);
  assert.equal((await api('/test-routes', { auth: otherAuth })).code, 'signed-out');
  assert.equal((await api('/test-routes', { auth: sam })).http, 200);
});

test('the PIN is asked after 12 hours unused; 5 wrong PINs end the session', async () => {
  clock += 11 * HOUR;
  assert.equal((await api('/test-routes', { auth: sam })).http, 200, 'still fine after 11 hours');
  clock += 13 * HOUR;
  const locked = await api('/test-routes', { auth: sam });
  assert.equal(locked.code, 'needs-pin');
  assert.equal((await api('/me', { auth: sam })).needs, 'pin');
  for (let i = 0; i < 4; i += 1) {
    const w = await api('/auth/pin', { body: { pin: '000001' }, auth: sam });
    assert.equal(w.http, 401);
    assert.equal(w.code, 'wrong');
  }
  const ok = await api('/auth/pin', { body: { pin: '271828' }, auth: sam });
  assert.equal(ok.needs, '');
  assert.equal((await api('/test-routes', { auth: sam })).http, 200);
  clock += 13 * HOUR;
  let last;
  for (let i = 0; i < 5; i += 1) last = await api('/auth/pin', { body: { pin: '999999' }, auth: sam });
  assert.equal(last.code, 'signed-out');
  assert.equal((await api('/me', { auth: sam })).code, 'signed-out');
  // Those 5 wrong PINs also locked the username for 15 minutes.
  const tooSoon = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'tacos on tuesday nights' } });
  assert.equal(tooSoon.code, 'locked');
  clock += 16 * MIN;
  const back = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'tacos on tuesday nights' } });
  assert.equal(back.http, 200);
  sam = session(back.session);
  await api('/auth/pin-set', { body: { pin: '271828' }, auth: sam });
});

test('5 wrong passwords lock the username for 15 minutes, then 30 the next time that day', async () => {
  clock += DAY; // a new day, so the PIN lockout above doesn't count toward the doubling
  assert.equal((await api('/auth/pin', { body: { pin: '482915' }, auth: eli })).needs, '', 'Eli unlocks his phone');
  for (let i = 0; i < 4; i += 1) assert.equal((await api('/auth/sign-in', { body: { username: 'sam.k', password: 'not my password' } })).code, 'wrong');
  const fifth = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'not my password' } });
  assert.equal(fifth.http, 429);
  assert.match(fifth.error, /15 minutes/);
  const right = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'tacos on tuesday nights' } });
  assert.equal(right.code, 'locked', 'even the right password waits');
  clock += 16 * MIN;
  for (let i = 0; i < 4; i += 1) await api('/auth/sign-in', { body: { username: 'sam.k', password: 'not my password' } });
  const again = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'not my password' } });
  assert.match(again.error, /30 minutes/);
  // The lockout shows in the admin list, and a password reset clears it.
  const list = await api('/admin/accounts', { auth: eli });
  assert.ok(list.accounts.find((a) => a.id === samId).locked > clock);
  const reset = await api('/admin/accounts/reset', { body: { id: samId }, auth: eli });
  assert.equal(reset.created.reset, true);
  assert.equal(reset.accounts.find((a) => a.id === samId).locked, 0);
  assert.equal(reset.accounts.find((a) => a.id === samId).phones.length, 0, 'reset ends every session');
  assert.equal((await api('/test-routes', { auth: sam })).code, 'signed-out');
  sam = (await firstSignIn('sam.k', reset.created.password, 'tacos on wednesday too', '271828')).auth;
});

test('changing your own password needs the current one and signs out your other phones', async () => {
  const other = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'tacos on wednesday too' } });
  const otherAuth = session(other.session);
  assert.equal((await api('/auth/password', { body: { current: 'nope nope nope', password: 'a brand new phrase here' }, auth: sam })).code, 'wrong');
  const ok = await api('/auth/password', { body: { current: 'tacos on wednesday too', password: 'a brand new phrase here' }, auth: sam });
  assert.equal(ok.http, 200);
  assert.equal((await api('/me', { auth: otherAuth })).code, 'signed-out');
  assert.equal((await api('/test-routes', { auth: sam })).http, 200);
});

test('sessions end after 30 days unused, and after 90 days however often used', async () => {
  const idle = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'a brand new phrase here' } });
  const idleAuth = session(idle.session);
  await api('/auth/pin-set', { body: { pin: '577215' }, auth: idleAuth });
  const start = clock;
  assert.equal((await api('/me', { auth: idleAuth, at: start + 29 * DAY })).needs, 'pin', 'day 29: just the PIN');
  assert.equal((await api('/me', { auth: idleAuth, at: start + 31 * DAY })).code, 'signed-out', 'day 31: signed out');

  // Used every 20 days (PIN each time): fine until the 90-day limit.
  for (let d = 20; d <= 80; d += 20) {
    const r = await api('/auth/pin', { body: { pin: '271828' }, auth: sam, at: start + d * DAY });
    assert.equal(r.needs, '', `day ${d}`);
  }
  assert.equal((await api('/me', { auth: sam, at: start + 91 * DAY })).code, 'signed-out', 'day 91: password needed again');
  clock = start + 92 * DAY;
  sam = session((await api('/auth/sign-in', { body: { username: 'sam.k', password: 'a brand new phrase here' } })).session);
  await api('/auth/pin-set', { body: { pin: '271828' }, auth: sam });
  // Eli's and Earlie's sessions also lapsed; sign them in again for the rest.
  eli = session((await api('/auth/sign-in', { body: { username: 'eli.w', password: 'blue truck on ray road' } })).session);
  await api('/auth/pin-set', { body: { pin: '482915' }, auth: eli });
  earlie = session((await api('/auth/sign-in', { body: { username: 'earlie', password: 'coffee at the ray road office' } })).session);
  await api('/auth/pin-set', { body: { pin: '730193' }, auth: earlie });
});

test('old phone approval keeps working alongside accounts', async () => {
  const newPhone = patOld;
  await api('/join', { body: { name: 'Pat' }, auth: newPhone });
  const phones = await api('/admin/phones', { auth: earlie });
  const moved = phones.phones.filter((p) => p.status === 'moved');
  assert.ok(moved.length && moved.every((p) => p.account?.username), 'moved phones are listed with their account');
  const pat = phones.phones.find((p) => p.name === 'Pat');
  await api('/admin/approve', { body: { id: pat.id }, auth: earlie });
  assert.equal((await api('/me', { auth: newPhone })).status, 'approved');
  assert.equal((await api('/test-routes', { auth: newPhone })).http, 200);
  const list = await api('/admin/accounts', { auth: eli });
  assert.deepEqual(list.notMoved.map((p) => p.name), ['Pat']);
});

test("an account made from a phone's card is linked to it; name matches link too; sign-in there moves it", async () => {
  const patPhone = device();
  await api('/join', { body: { name: 'Pat (iPad)' }, auth: patPhone });
  let phones = await api('/admin/phones', { auth: eli });
  const ipad = phones.phones.find((p) => p.name === 'Pat (iPad)');
  await api('/admin/approve', { body: { id: ipad.id }, auth: eli });
  const pat = phones.phones.find((p) => p.name === 'Pat');
  assert.equal(pat.account, null, 'no account yet');

  const made = await api('/admin/accounts/create', { body: { name: 'Pat', username: 'pat', phoneId: pat.id }, auth: eli });
  assert.equal(made.http, 200, made.error);
  assert.equal(made.created.phone, 'Pat');
  assert.match(made.created.password, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  const acct = made.accounts.find((a) => a.username === 'pat');
  // The iPad was matched by name ("Pat (iPad)" = "Pat").
  assert.deepEqual(acct.linkedPhones.map((p) => [p.name, p.signedIn]), [['Pat', false], ['Pat (iPad)', false]]);
  assert.equal(made.notMoved.find((p) => p.name === 'Pat').account, 'pat');
  const twice = await api('/admin/accounts/create', { body: { name: 'Pat', username: 'pat2', phoneId: pat.id }, auth: eli });
  assert.equal(twice.http, 409, 'a linked phone gets no second account');

  phones = await api('/admin/phones', { auth: eli });
  assert.equal(phones.phones.find((p) => p.id === pat.id).account.username, 'pat');
  assert.equal(phones.phones.find((p) => p.id === pat.id).status, 'approved', 'still works until Pat signs in');
  assert.equal((await api('/test-routes', { auth: patOld })).http, 200);

  // Unlinking a wrong guess sticks: the name match doesn't link it again.
  const un = await api('/admin/phones/unlink', { body: { id: ipad.id }, auth: eli });
  assert.equal(un.phones.find((p) => p.id === ipad.id).account, null);
  assert.equal((await api('/admin/phones', { auth: eli })).phones.find((p) => p.id === ipad.id).account, null);

  // Pat signs in on the phone: it moves and stays listed with the account and last sign-in.
  const s = await api('/auth/sign-in', { body: { username: 'pat', password: made.created.password }, auth: patOld });
  assert.equal(s.http, 200, s.error);
  assert.equal(s.linked, true);
  phones = await api('/admin/phones', { auth: eli });
  const after = phones.phones.find((p) => p.id === pat.id);
  assert.equal(after.status, 'moved');
  assert.equal(after.account.username, 'pat');
  assert.ok(after.account.last_sign_in);
});

test('role carry-over: only a real sign-in on the phone gives its role, once, and never lowers one', async () => {
  const sql = (q) => sh(`npx wrangler d1 execute ksds-lessons --local --persist-to "${state}" --command "${q}"`);
  const approve = async (auth, name, admin = false) => {
    await api('/join', { body: { name }, auth });
    const row = (await api('/admin/phones', { auth: earlie })).phones.find((p) => p.name === name && p.status === 'pending');
    await api('/admin/approve', { body: { id: row.id }, auth: earlie });
    if (admin) assert.equal((await api('/admin/role', { body: { id: row.id, admin: true }, auth: earlie })).http, 200);
    return row.id;
  };
  const account = async (username) => (await api('/admin/accounts', { auth: earlie })).accounts.find((a) => a.username === username);

  // A name match links the phone as a badge, but gives no role, and neither does signing in elsewhere.
  const quinnPc = device();
  await approve(quinnPc, 'Quinn (PC)', true);
  const made = await api('/admin/accounts/create', { body: { name: 'Quinn', username: 'quinn' }, auth: eli });
  let q = made.accounts.find((a) => a.username === 'quinn');
  assert.deepEqual(q.linkedPhones.map((p) => [p.name, p.signedIn]), [['Quinn (PC)', false]], 'linked by name');
  assert.equal(q.role, 'instructor', 'a name match gives no role');
  const elsewhere = await firstSignIn('quinn', made.created.password, 'green cactus by the canal', '864213');
  assert.equal((await api('/me', { auth: elsewhere.auth })).admin, false, 'signing in on another phone gives no role');
  q = await account('quinn');
  assert.equal(q.role, 'instructor');
  assert.equal(q.roleFrom, '');

  // A real sign-in on the admin phone itself gives admin, shown as coming from that phone.
  const r = await api('/auth/sign-in', { body: { username: 'quinn', password: 'green cactus by the canal' }, auth: quinnPc });
  assert.equal(r.http, 200, r.error);
  assert.equal(r.linked, true);
  assert.equal(r.account.role, 'admin');
  q = await account('quinn');
  assert.equal(q.role, 'admin');
  assert.equal(q.roleFrom, 'Quinn (PC)');
  assert.equal((await account('earlie')).roleFrom, 'Earlie', "Earlie's master admin came from her phone");

  // Roles never go down: the master admin signing in on an admin phone, an admin on a plain phone.
  const desk = device();
  await approve(desk, 'Front desk', true);
  const e = await api('/auth/sign-in', { body: { username: 'earlie', password: 'coffee at the ray road office' }, auth: desk });
  assert.equal(e.account.role, 'owner');
  const loaner = device();
  await approve(loaner, 'Loaner');
  const el = await api('/auth/sign-in', { body: { username: 'eli.w', password: 'blue truck on ray road' }, auth: loaner });
  assert.equal(el.account.role, 'admin');

  // Master admin comes from a phone once: another phone made master admin again gives no second one ...
  const spare = device();
  const spareId = await approve(spare, 'Spare');
  sql(`UPDATE phones SET admin = 1, owner = 1 WHERE id = '${spareId}'`);
  const robin = await api('/admin/accounts/create', { body: { name: 'Robin', username: 'robin' }, auth: eli });
  const rb = await api('/auth/sign-in', { body: { username: 'robin', password: robin.created.password }, auth: spare });
  assert.equal(rb.http, 200, rb.error);
  assert.equal(rb.account.role, 'admin', 'not a second master admin');
  // ... and the Admin phone itself is spent for anyone else who signs in on it.
  const adminPhoneId = (await api('/admin/phones', { auth: earlie })).phones.find((p) => p.name === 'Earlie' && p.status === 'moved').id;
  sql(`UPDATE phones SET status = 'approved', admin = 1, owner = 1 WHERE id = '${adminPhoneId}'`);
  const kit = await api('/admin/accounts/create', { body: { name: 'Kit', username: 'kit' }, auth: eli });
  const k = await api('/auth/sign-in', { body: { username: 'kit', password: kit.created.password }, auth: ownerPhone });
  assert.equal(k.http, 200, k.error);
  assert.equal(k.account.role, 'instructor', "the phone's role was already spent");
  const list = await api('/admin/accounts', { auth: earlie });
  assert.deepEqual(list.accounts.filter((a) => a.role === 'owner').map((a) => a.username), ['earlie']);
  assert.equal(list.accounts.find((a) => a.username === 'kit').roleFrom, '');
});

test("only the master admin makes admins or touches an admin's phone; moved phones stay moved", async () => {
  const desk = device();
  await api('/join', { body: { name: 'Desk 2' }, auth: desk });
  const id = (await api('/admin/phones', { auth: earlie })).phones.find((p) => p.name === 'Desk 2').id;
  assert.equal((await api('/admin/approve', { body: { id }, auth: eli })).http, 200, 'any admin approves a plain phone');
  assert.equal((await api('/admin/role', { body: { id, admin: true }, auth: eli })).http, 403, 'an admin cannot make admins');
  assert.equal((await api('/admin/role', { body: { id, admin: true }, auth: earlie })).http, 200);
  assert.equal((await api('/admin/role', { body: { id, admin: false }, auth: eli })).http, 403);
  assert.equal((await api('/admin/remove', { body: { id }, auth: eli })).http, 403, "an admin cannot remove an admin's phone");
  assert.equal((await api('/admin/approve', { body: { id }, auth: eli })).http, 403);
  const moved = (await api('/admin/phones', { auth: earlie })).phones.find((p) => p.status === 'moved');
  const again = await api('/admin/approve', { body: { id: moved.id }, auth: earlie });
  assert.equal(again.http, 409, 'a moved phone is never approved again');
  assert.equal((await api('/admin/phones', { auth: earlie })).phones.find((p) => p.id === moved.id).status, 'moved');
  assert.equal((await api('/admin/remove', { body: { id }, auth: earlie })).http, 200, 'the master admin can');
});

test('pings: an account turns them on per phone; admins can send a test ping', async () => {
  const none = await api('/admin/accounts/ping', { body: { id: samId }, auth: eli });
  assert.equal(none.http, 409);
  const sub = { endpoint: 'https://push.invalid/abc', keys: { p256dh: 'BExample', auth: 'secret' } };
  assert.equal((await api('/push', { body: { subscription: sub }, auth: sam })).push, true);
  const list = await api('/admin/accounts', { auth: eli });
  assert.equal(list.accounts.find((a) => a.id === samId).phones[0].push, true);
  const ping = await api('/admin/accounts/ping', { body: { id: samId }, auth: eli });
  assert.equal(ping.http, 200);
  assert.equal((await api('/me', { auth: sam })).push, true);
});

test('only the master admin passes the role on, with the confirm flag', async () => {
  const list = await api('/admin/accounts', { auth: earlie });
  const eliId = list.accounts.find((a) => a.username === 'eli.w').id;
  const earlieId = list.accounts.find((a) => a.username === 'earlie').id;
  assert.equal((await api('/admin/accounts/transfer', { body: { id: earlieId, confirm: true }, auth: eli })).http, 403);
  assert.equal((await api('/admin/accounts/transfer', { body: { id: eliId }, auth: earlie })).http, 400);
  const moved = await api('/admin/accounts/transfer', { body: { id: eliId, confirm: true }, auth: earlie });
  assert.equal(moved.accounts.find((a) => a.id === eliId).role, 'owner');
  assert.equal(moved.accounts.find((a) => a.id === earlieId).role, 'admin');
  // And back, so Earlie stays master admin.
  const back = await api('/admin/accounts/transfer', { body: { id: earlieId, confirm: true }, auth: eli });
  assert.equal(back.accounts.find((a) => a.id === earlieId).role, 'owner');
  assert.equal(back.accounts.find((a) => a.id === eliId).role, 'admin');
});

test('wrong PINs sent side by side still end the session at 5', async () => {
  const ip = '198.51.100.8';
  const v = await api('/admin/accounts/create', { body: { name: 'Vic', username: 'vic' }, auth: earlie });
  const { auth } = await firstSignIn('vic', v.created.password, 'red van on baseline road', '640213', { ip });
  const replies = await Promise.all(Array.from({ length: 8 }, () => api('/auth/pin', { body: { pin: '000001' }, auth, ip })));
  assert.ok(replies.filter((r) => r.code === 'wrong').length <= 4, replies.map((r) => r.code).join(','));
  assert.equal((await api('/me', { auth })).code, 'signed-out');
});

test('20 wrong tries in an hour from one connection blocks it from signing in', async () => {
  clock += 2 * DAY; // clear of every earlier try
  const ip = '203.0.113.9';
  for (let u = 0; u < 5; u += 1) {
    for (let i = 0; i < 4; i += 1) await api('/auth/sign-in', { body: { username: `guess${u}`, password: 'wrong password' }, ip });
  }
  const blocked = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'a brand new phrase here' }, ip });
  assert.equal(blocked.code, 'blocked');
  clock += 61 * MIN;
  const ok = await api('/auth/sign-in', { body: { username: 'sam.k', password: 'a brand new phrase here' }, ip });
  assert.equal(ok.http, 200);
});

test('wrong tries from one connection sent all at once are still capped at 20 checked', async () => {
  const ip = '203.0.113.77';
  const at = clock + MIN;
  // 30 guesses at 10 usernames (3 each, so no username lockout), all at the same moment.
  const replies = await Promise.all(Array.from({ length: 30 }, (_, i) => api('/auth/sign-in', { body: { username: `burst${i % 10}`, password: 'wrong password' }, ip, at })));
  const checked = replies.filter((r) => r.code === 'wrong').length;
  assert.ok(checked <= 20, `${checked} were checked; the rest should be blocked`);
  assert.equal((await api('/auth/sign-in', { body: { username: 'sam.k', password: 'a brand new phrase here' }, ip, at })).code, 'blocked');
});

test('nobody but the master admin can make an admin, by any route', async () => {
  const at = clock + 2 * MIN;
  // Two days passed in the tests above, so each phone unlocks with its PIN first.
  for (const [auth, pin] of [[earlie, '730193'], [eli, '482915'], [sam, '271828']]) {
    assert.equal((await api('/auth/pin', { body: { pin }, auth, at })).needs, '', 'unlocked');
  }
  const list = await api('/admin/accounts', { auth: earlie, at });
  const samAcct = list.accounts.find((a) => a.username === 'sam.k');
  // An instructor account: no admin area at all.
  assert.equal((await api('/admin/accounts/role', { body: { id: samAcct.id, role: 'admin' }, auth: sam, at })).http, 403);
  assert.equal((await api('/admin/accounts/create', { body: { name: 'Nia', username: 'nia', role: 'admin' }, auth: sam, at })).http, 403);
  // A plain (non-admin) old-style phone.
  const plain = device();
  await api('/join', { body: { name: 'Plain phone' }, auth: plain, at });
  const pid = (await api('/admin/phones', { auth: earlie, at })).phones.find((p) => p.name === 'Plain phone').id;
  await api('/admin/approve', { body: { id: pid }, auth: earlie, at });
  assert.equal((await api('/admin/role', { body: { id: pid, admin: true }, auth: plain, at })).http, 403, 'a phone cannot promote itself');
  assert.equal((await api('/admin/claim', { body: { name: 'Me' }, auth: plain, at })).http, 403);
  // An admin (not master): refused on every promote route.
  assert.equal((await api('/admin/accounts/role', { body: { id: samAcct.id, role: 'admin' }, auth: eli, at })).http, 403);
  assert.equal((await api('/admin/role', { body: { id: pid, admin: true }, auth: eli, at })).http, 403);
  assert.equal((await api('/admin/accounts/transfer', { body: { id: samAcct.id, confirm: true }, auth: eli, at })).http, 403);
  const after = await api('/admin/accounts', { auth: earlie, at });
  assert.equal(after.accounts.find((a) => a.id === samAcct.id).role, 'instructor');
  assert.equal((await api('/admin/phones', { auth: earlie, at })).phones.find((p) => p.id === pid).admin, false);
  // The master admin can.
  const ok = await api('/admin/accounts/role', { body: { id: samAcct.id, role: 'admin' }, auth: earlie, at });
  assert.equal(ok.accounts.find((a) => a.id === samAcct.id).role, 'admin');
  await api('/admin/accounts/role', { body: { id: samAcct.id, role: 'instructor' }, auth: earlie, at });
});

test('the daily clean-up runs', async () => {
  const res = await fetch(`${BASE}/__scheduled?cron=17+10+*+*+*`);
  assert.equal(res.status, 200);
});
