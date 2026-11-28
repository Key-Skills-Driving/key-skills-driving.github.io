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

const ownerPhone = device();
const eliPhone = device();
const patOld = device(); // Pat's old-style phone, approved late in the run
let eliTemp;
let earlieTemp;
let eli; // Eli's session
let earlie;
let sam;
let samId;

test('old-style phones still work: claim admin, join, approve', async () => {
  const claimed = await api('/admin/claim', { body: { name: 'Earlie' }, auth: ownerPhone });
  assert.equal(claimed.owner, true);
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

test('the daily clean-up runs', async () => {
  const res = await fetch(`${BASE}/__scheduled?cron=17+10+*+*+*`);
  assert.equal(res.status, 200);
});
