// Instructor accounts (plans/permit-photos.md, Part 1).
//
// An admin creates each account and hands over a temporary password; the instructor picks their own at
// first sign-in, then a 6-digit PIN for that phone. Each signed-in phone is a session: the phone keeps a
// random token, this server keeps only its hash. A session lasts 30 days from last use, 90 days at most,
// and asks for the PIN when it hasn't been used for 12 hours. Disable, reset and "sign out" end sessions
// at once, so the phone's next request is refused.
import { Refusal, text, sha256, randomHex, b64url, fromB64url } from './util.js';
import { sendPush, notifyAdmins } from './push.js';

const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const SESSION_IDLE = 30 * DAY;
export const SESSION_MAX = 90 * DAY;
export const PIN_AFTER = 12 * HOUR;
export const TEMP_LIFE = 72 * HOUR; // a temporary password works for one sign-in within this long
// The most PBKDF2 iterations Cloudflare Workers' WebCrypto allows.
const ITERATIONS = 100000;
const LOCK_TRIES = 5; // wrong tries for one username ...
const LOCK_WINDOW = 15 * MINUTE; // ... within this long locks it
const LOCK_BASE = 15 * MINUTE; // for this long, doubling with each lockout in a day
const LOCK_MAX = DAY;
const IP_TRIES = 20; // wrong tries from one connection in an hour blocks it for an hour
const PIN_TRIES = 5; // wrong PINs end the session
const USERNAME = /^[a-z0-9][a-z0-9._-]{1,39}$/;
const WRONG = 'Wrong username or password.';

// ---------- passwords ----------

export async function hashSecret(secret, iterations = ITERATIONS) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${iterations}$${b64url(salt)}$${b64url(await derive(secret, salt, iterations))}`;
}

async function derive(secret, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
}

export async function checkSecret(secret, stored) {
  const [kind, iter, salt, hash] = String(stored || '').split('$');
  if (kind !== 'pbkdf2-sha256' || !salt || !hash) return false;
  const got = new Uint8Array(await derive(secret, fromB64url(salt), Number(iter)));
  const want = fromB64url(hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i += 1) diff |= got[i] ^ want[i];
  return diff === 0;
}

// Checked even when the username doesn't exist, so the answer takes as long either way.
let dummy = null;
const dummyHash = () => (dummy ||= hashSecret('not a real password'));

// Words that, with only digits or symbols added ("Password2026!"), make a password everyone tries first.
const COMMON_WORDS = new Set([
  'password', 'passw0rd', 'qwerty', 'qwertyuiop', 'asdfghjkl', 'letmein', 'welcome', 'iloveyou', 'admin', 'administrator',
  'abc', 'abcdef', 'abcdefg', 'abcdefgh', 'monkey', 'dragon', 'football', 'baseball', 'basketball', 'soccer', 'sunshine',
  'princess', 'trustno', 'master', 'shadow', 'superman', 'batman', 'starwars', 'whatever', 'freedom', 'computer', 'internet',
  'changeme', 'secret', 'login', 'hello', 'helloworld', 'charlie', 'michael', 'jennifer', 'jordan', 'cowboys', 'cardinals',
  'suns', 'arizona', 'phoenix', 'chandler', 'keyskills', 'keyskillsdriving', 'drivingschool', 'glovebox', 'ksglovebox', 'ksds',
  'instructor', 'student', 'driver', 'driving', 'temp', 'temporary', 'test', 'testing', 'guest', 'user', 'default',
]);

export function passwordProblem(pw, username = '') {
  if (typeof pw !== 'string' || pw.length < 10) return 'Use at least 10 characters. A short phrase is easiest, like "blue truck on ray road".';
  if (pw.length > 200) return 'That password is too long.';
  const lower = pw.toLowerCase();
  const letters = lower.replace(/[^a-z]/g, '');
  if (/^(.)\1+$/.test(pw)) return "That password is too easy to guess. Try a short phrase instead.";
  if (/^\d+$/.test(pw) && ('01234567890123456789'.includes(pw) || '98765432109876543210'.includes(pw))) return 'That password is too easy to guess. Try a short phrase instead.';
  if (COMMON_WORDS.has(letters) || COMMON_WORDS.has(lower.replace(/\s+/g, ''))) return 'That password is one of the first ones people try. Pick something else, like a short phrase.';
  if (username && lower.replace(/[^a-z0-9]/g, '').includes(username.replace(/[^a-z0-9]/g, ''))) return "Don't put your username in your password.";
  return '';
}

// Easy to read out or text: 3 groups of 4 with no look-alike letters, e.g. "k7mp-wq2x-hd9t".
export function tempPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const s = [...bytes].map((b) => chars[b % chars.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

function pinProblem(pin) {
  if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) return 'The PIN is 6 numbers.';
  if (/^(\d)\1{5}$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) return 'That PIN is too easy to guess. Pick another.';
  return '';
}

export const cleanUsername = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
export const clientIp = (request) => request.headers.get('CF-Connecting-IP') || 'local';
const minutes = (ms) => {
  const m = Math.ceil(ms / MINUTE);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  return `${h} hour${h === 1 ? '' : 's'}`;
};

export function log(env, at, actor, action, target = '', details = '') {
  return env.DB.prepare('INSERT INTO access_log (at, actor, action, target, details) VALUES (?, ?, ?, ?, ?)')
    .bind(at, String(actor), action, String(target), String(details).slice(0, 300)).run();
}

export const actorOf = (who) => (who?.kind === 'account' ? who.account.id : `phone:${who?.id || ''}`);

// ---------- login limits ----------

const lockedMessage = (ms) => `Too many wrong tries for this username. Try again in ${minutes(ms)}, or ask your admin to reset your password.`;

// Wrong tries for this username since the window opened, the last lockout ended or the last good try.
async function failsSince(env, username, now) {
  const lock = await env.DB.prepare('SELECT until FROM lockouts WHERE username = ?').bind(username).first();
  const since = Math.max(now - LOCK_WINDOW, lock?.until || 0);
  // "After the last good try" goes by row order, not time: a good try is marked ok only after the tries
  // sent alongside it were written, and those must still count.
  return (await env.DB.prepare(`SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND ok = 0 AND at > ?
    AND id > (SELECT COALESCE(MAX(id), 0) FROM login_attempts WHERE username = ? AND ok = 1)`).bind(username, since, username).first()).n;
}

// Called before any password or PIN is checked. Refuses if this connection or username is blocked, then
// writes the try down as wrong (ok = 0) straight away, so guesses sent side by side each see the others
// already counted; markOk turns it into a good try once the secret checks out. Returns the try's id.
async function guard(env, ctx, username, ip, kind, now) {
  const lock = await env.DB.prepare('SELECT until FROM lockouts WHERE username = ?').bind(username).first();
  if (lock && lock.until > now) throw new Refusal(429, lockedMessage(lock.until - now), 'locked');
  const row = await env.DB.prepare('INSERT INTO login_attempts (username, ip, at, ok, kind) VALUES (?, ?, ?, 0, ?) RETURNING id').bind(username, ip, now, kind).first();
  // Both counts include this try, hence ">" where the old check (before writing) used ">=".
  const fromIp = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND ok = 0 AND at > ?').bind(ip, now - HOUR).first();
  if (fromIp.n > IP_TRIES) throw new Refusal(429, 'Too many wrong tries from this connection. Wait an hour, then try again.', 'blocked');
  // More than 5 wrong tries counted, this one included: guesses sent side by side. Lock now, unchecked.
  if ((await failsSince(env, username, now)) > LOCK_TRIES) throw (await recordFail(env, ctx, { username, kind }, now)) || new Refusal(429, lockedMessage(LOCK_BASE), 'locked');
  return row.id;
}

function markOk(env, tryId) {
  return env.DB.prepare('UPDATE login_attempts SET ok = 1 WHERE id = ?').bind(tryId).run();
}

// After a wrong try (already written by guard): the 5th wrong one in 15 minutes locks the username, for
// 15 minutes the first time in a day, then 30, 60 ... up to 24 hours. Returns the lock refusal to throw, if it just locked.
async function recordFail(env, ctx, { username, kind }, now) {
  if ((await failsSince(env, username, now)) < LOCK_TRIES) return null;
  // Another try sent alongside this one already locked it: keep that lock, don't stack a longer one.
  const current = await env.DB.prepare('SELECT until FROM lockouts WHERE username = ?').bind(username).first();
  if (current && current.until > now) return new Refusal(429, lockedMessage(current.until - now), 'locked');
  const earlier = (await env.DB.prepare("SELECT COUNT(*) AS n FROM access_log WHERE action = 'lockout' AND target = ? AND at > ?").bind(username, now - DAY).first()).n;
  const length = Math.min(LOCK_BASE * 2 ** earlier, LOCK_MAX);
  await env.DB.prepare('INSERT INTO lockouts (username, until) VALUES (?, ?) ON CONFLICT(username) DO UPDATE SET until = excluded.until').bind(username, now + length).run();
  await log(env, now, username, 'lockout', username, `${kind}, ${minutes(length)}`);
  if (earlier + 1 === 3) ctx.waitUntil(notifyAdmins(env, { body: `${username} was locked out 3 times today. Check the Accounts list.`, url: './#/accounts', tag: 'lockout' }));
  return new Refusal(429, lockedMessage(length), 'locked');
}

// ---------- sessions ----------

const signedOut = (message) => new Refusal(401, message, 'signed-out');

// Reads "Session <id>:<token>". Throws signed-out if the session has ended for any reason.
export async function sessionFrom(env, sid, token, now) {
  const s = await loadSession(env, sid);
  if (!s || s.token_hash !== (await sha256(token))) throw signedOut('This phone was signed out. Sign in again.');
  if (s.account_status !== 'active') throw signedOut('This account is turned off. Ask your admin.');
  if (now - s.last_used > SESSION_IDLE || now - s.created_at > SESSION_MAX) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sid).run();
    throw signedOut('For safety you were signed out. Sign in again with your password.');
  }
  return whoFrom(s, now);
}

function loadSession(env, sid) {
  return env.DB.prepare(`SELECT s.*, a.username, a.name, a.role, a.status AS account_status, a.must_change
    FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?`).bind(sid).first();
}

// After a change made by this same request, read the session again (its token was already checked).
async function reload(env, sid, now) {
  const s = await loadSession(env, sid);
  if (!s) throw signedOut('This phone was signed out. Sign in again.');
  return whoFrom(s, now);
}

function whoFrom(s, now) {
  const needs = s.must_change ? 'password' : !s.pin_hash ? 'pin-set' : now - s.last_used >= PIN_AFTER ? 'pin' : '';
  const admin = s.role === 'admin' || s.role === 'owner';
  return {
    kind: 'account',
    id: s.id,
    session: s,
    account: { id: s.account_id, username: s.username, name: s.name, role: s.role },
    needs,
    // Looks like an approved phone to the code that only asks "approved? admin? owner?".
    row: { status: 'approved', name: s.name, admin: admin ? 1 : 0, owner: s.role === 'owner' ? 1 : 0, push: s.push },
  };
}

// A used session counts as recent: pushes the 30 days on and keeps the PIN away for 12 hours.
export async function touch(env, who, now) {
  if (now - who.session.last_used < MINUTE) return;
  await env.DB.batch([
    env.DB.prepare('UPDATE sessions SET last_used = ? WHERE id = ?').bind(now, who.id),
    env.DB.prepare('UPDATE accounts SET last_seen = ? WHERE id = ?').bind(now, who.account.id),
  ]);
}

export function accountMe(who) {
  return {
    status: 'approved', name: who.account.name, admin: !!who.row.admin, owner: !!who.row.owner, adminExists: true,
    push: !!who.session.push, account: who.account, needs: who.needs,
  };
}

// ---------- signing in ----------

// `phone` is the old-style phone this request came from, if any: an approved one that isn't linked yet
// is linked to the account (its daily count and pings carry over, its role once: see linkPhone) and stops working
// on its own, which is the app's cue to throw its old secret away.
export async function signIn(env, ctx, request, input, phone, now) {
  const username = cleanUsername(input.username);
  const password = typeof input.password === 'string' ? input.password : '';
  if (!username || !password) throw new Refusal(400, 'Type your username and password.');
  if (username.length > 40 || password.length > 200) throw new Refusal(401, WRONG, 'wrong');
  const ip = clientIp(request);
  const tryId = await guard(env, ctx, username, ip, 'sign-in', now);
  const acct = await env.DB.prepare('SELECT * FROM accounts WHERE username = ?').bind(username).first();
  const ok = acct ? await checkSecret(password, acct.password_hash) : (await checkSecret(password, await dummyHash()), false);
  if (!ok) {
    const locked = await recordFail(env, ctx, { username, kind: 'sign-in' }, now);
    throw locked || new Refusal(401, WRONG, 'wrong');
  }
  await markOk(env, tryId);
  if (acct.status !== 'active') throw new Refusal(403, 'This account is turned off. Ask your admin.', 'disabled');
  if (acct.must_change) {
    // A temporary password works for one sign-in, within 72 hours. Spending it is one conditional
    // update, so two sign-ins sent at once can't both get through.
    const spent = await env.DB.prepare('UPDATE accounts SET temp_expires = 0 WHERE id = ? AND must_change = 1 AND temp_expires > ?').bind(acct.id, now).run();
    if (!spent.meta.changes) {
      await log(env, now, acct.id, 'temp-refused', acct.id, acct.temp_expires ? 'expired' : 'already used');
      throw new Refusal(403, 'That temporary password has expired or was already used. Ask your admin for a new one.', 'temp-expired');
    }
  }
  const sid = randomHex(16);
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const label = text(typeof input.label === 'string' ? input.label.slice(0, 40) : '', 40);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sessions (id, account_id, token_hash, label, created_at, last_used) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(sid, acct.id, await sha256(token), label, now, now),
    env.DB.prepare('UPDATE accounts SET last_sign_in = ?, last_seen = ? WHERE id = ?').bind(now, now, acct.id),
  ]);
  await log(env, now, acct.id, 'sign-in', sid, label);
  const linked = await linkPhone(env, phone, acct, sid, now);
  const who = await reload(env, sid, now);
  return { session: `${sid}:${token}`, linked, ...accountMe(who) };
}

const RANK = { instructor: 0, admin: 1, owner: 2 };

// Role carry-over (v3.18). `phone` here is only ever the phone whose own secret came with this sign-in
// (index.js passes it from identify()), never one linked by name or from a card: a typed name proves
// nothing. The first account signed in on an approved admin phone takes its role if that's higher, and
// spends it: role_grants has one row per phone, and master admin can be taken from a phone once ever.
// Roles only go up here; nobody else's role changes.
async function linkPhone(env, phone, acct, sid, now) {
  const p = phone?.row;
  // A phone an admin linked ahead (status still 'approved') moves to whichever account signs in on it:
  // signing in there is the surest sign of whose phone it is.
  if (!p || p.status !== 'approved') return false;
  let offered = p.owner ? 'owner' : p.admin ? 'admin' : 'instructor';
  if (offered === 'owner') {
    const taken = await env.DB.prepare("SELECT EXISTS (SELECT 1 FROM role_grants WHERE role = 'owner') OR EXISTS (SELECT 1 FROM accounts WHERE role = 'owner') AS yes").first();
    if (taken.yes) offered = 'admin';
  }
  const raise = RANK[offered] > (RANK[acct.role] ?? 0);
  const today = new Date(now).toISOString().slice(0, 10);
  const carry = p.day === today ? p.day_count : 0;
  const mine = acct.day === today ? acct.day_count : 0;
  const steps = [];
  if (offered !== 'instructor') {
    // OR IGNORE: a phone already spent, or master admin already taken, leaves no row for this account,
    // and then the role step below changes nothing.
    steps.push(
      env.DB.prepare('INSERT OR IGNORE INTO role_grants (phone_id, phone_name, account_id, role, raised, at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(phone.id, p.name, acct.id, offered, raise ? 1 : 0, now),
    );
    if (raise) {
      steps.push(env.DB.prepare(`UPDATE accounts SET role = ? WHERE id = ? AND role != 'owner' AND (role = 'instructor' OR ? = 'owner')
        AND EXISTS (SELECT 1 FROM role_grants WHERE phone_id = ? AND account_id = ? AND role = ? AND raised = 1)`)
        .bind(offered, acct.id, offered, phone.id, acct.id, offered));
    }
  }
  steps.push(
    env.DB.prepare('UPDATE accounts SET day = ?, day_count = ? WHERE id = ?').bind(today, Math.max(carry, mine), acct.id),
    env.DB.prepare("UPDATE phones SET status = 'moved', account_id = ?, admin = 0, owner = 0 WHERE id = ?").bind(acct.id, phone.id),
  );
  if (p.push) steps.push(env.DB.prepare('UPDATE sessions SET push = ? WHERE id = ?').bind(p.push, sid));
  await env.DB.batch(steps);
  const after = await env.DB.prepare('SELECT role FROM accounts WHERE id = ?').bind(acct.id).first();
  await log(env, now, acct.id, 'phone-linked', `phone:${phone.id}`, `${p.name}${after.role !== acct.role ? `, role ${after.role}` : ''}`);
  return true;
}

export async function changePassword(env, ctx, request, who, input, now) {
  const s = who.session;
  const password = typeof input.password === 'string' ? input.password : '';
  const acct = await env.DB.prepare('SELECT password_hash FROM accounts WHERE id = ?').bind(who.account.id).first();
  if (!s.must_change) {
    // Changing it later needs the current one, with the same limits as signing in.
    const tryId = await guard(env, ctx, who.account.username, clientIp(request), 'password', now);
    const ok = await checkSecret(typeof input.current === 'string' ? input.current : '', acct.password_hash);
    if (!ok) throw (await recordFail(env, ctx, { username: who.account.username, kind: 'password' }, now)) || new Refusal(401, "That isn't your current password.", 'wrong');
    await markOk(env, tryId);
  }
  const problem = passwordProblem(password, who.account.username);
  if (problem) throw new Refusal(400, problem, 'weak');
  if (s.must_change && (await checkSecret(password, acct.password_hash))) throw new Refusal(400, 'Pick a new password, not the one your admin gave you.', 'weak');
  // Every password change, the first one after a temporary password included, signs out the account's
  // other phones: whoever else got in with the old (or temporary) password is out.
  await env.DB.batch([
    env.DB.prepare('UPDATE accounts SET password_hash = ?, must_change = 0, temp_expires = NULL WHERE id = ?').bind(await hashSecret(password), who.account.id),
    env.DB.prepare('DELETE FROM sessions WHERE account_id = ? AND id != ?').bind(who.account.id, who.id),
  ]);
  await log(env, now, who.account.id, 'password-change', who.account.id, s.must_change ? 'first sign-in' : '');
  return accountMe(await reload(env, who.id, now));
}

export async function setPin(env, who, input, now) {
  if (who.needs === 'password' || who.needs === 'pin') throw new Refusal(403, who.needs === 'pin' ? 'Unlock with your PIN first.' : 'Choose your password first.', `needs-${who.needs}`);
  const problem = pinProblem(input.pin);
  if (problem) throw new Refusal(400, problem, 'weak');
  await env.DB.prepare('UPDATE sessions SET pin_hash = ?, pin_fails = 0, last_used = ? WHERE id = ?').bind(await hashSecret(input.pin), now, who.id).run();
  return accountMe(await reload(env, who.id, now));
}

export async function unlock(env, ctx, request, who, input, now) {
  // The phone can lock itself before the server would (it was closed 12 hours), so the PIN is checked
  // whenever one is set, not only when the server asks for it.
  if (who.needs === 'password' || who.needs === 'pin-set') return accountMe(who);
  const username = who.account.username;
  const tryId = await guard(env, ctx, username, clientIp(request), 'pin', now);
  const pin = typeof input.pin === 'string' ? input.pin : '';
  const ok = /^\d{6}$/.test(pin) && (await checkSecret(pin, who.session.pin_hash));
  if (!ok) {
    const locked = await recordFail(env, ctx, { username, kind: 'pin' }, now);
    // Counted in the database itself, so wrong PINs sent side by side can't each see the same old count.
    const row = await env.DB.prepare('UPDATE sessions SET pin_fails = pin_fails + 1 WHERE id = ? RETURNING pin_fails').bind(who.id).first();
    const fails = row ? row.pin_fails : PIN_TRIES; // no row: the session already ended
    if (fails >= PIN_TRIES) {
      await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(who.id).run();
      if (row) await log(env, now, who.account.id, 'session-end', who.id, `wrong PIN ${PIN_TRIES} times`);
      throw signedOut(`Wrong PIN ${PIN_TRIES} times, so this phone was signed out. Sign in with your password.`);
    }
    if (locked) throw locked;
    const left = PIN_TRIES - fails;
    throw new Refusal(401, `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left before you need your password.`, 'wrong');
  }
  await markOk(env, tryId);
  await env.DB.batch([
    env.DB.prepare('UPDATE sessions SET pin_fails = 0, last_used = ? WHERE id = ?').bind(now, who.id),
    env.DB.prepare('UPDATE accounts SET last_seen = ? WHERE id = ?').bind(now, who.account.id),
  ]);
  return accountMe(await reload(env, who.id, now));
}

export async function signOut(env, who, now) {
  await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(who.id).run();
  await log(env, now, who.account.id, 'sign-out', who.id);
  return { status: 'none' };
}

// ---------- the admin area ----------

const isOwnerCaller = (who) => !!who.row?.owner;

async function target(env, id) {
  const t = await env.DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(String(id || '')).first();
  if (!t) throw new Refusal(404, 'That account is no longer on the list.');
  return t;
}

// Admins can't touch the master admin's account; only the master admin can.
function mayManage(who, t) {
  if (t.role === 'owner' && !isOwnerCaller(who)) throw new Refusal(403, "Only the master admin can change the master admin's account.");
}

// ---------- phones linked to accounts ----------
// phones.account_id says whose phone it is. It's set when someone signs in on the phone (status 'moved'),
// when an admin makes the account from the phone's card, or here: an approved phone with no account is
// linked to the one active account with the same name ("Eli (PC)" counts as "Eli"). An admin's Unlink
// stops the guessing for that phone. These links are badges only: they never give the account a role
// (that takes a real sign-in on the phone, see linkPhone).
const baseName = (s) => String(s || '').replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();

export async function autoLinkPhones(env, now) {
  const phones = (await env.DB.prepare("SELECT id, name FROM phones WHERE status = 'approved' AND account_id IS NULL AND no_auto_link = 0").all()).results;
  if (!phones.length) return;
  const accounts = (await env.DB.prepare("SELECT id, name FROM accounts WHERE status = 'active'").all()).results;
  const steps = [];
  for (const p of phones) {
    const hits = accounts.filter((a) => baseName(a.name) && baseName(a.name) === baseName(p.name));
    if (hits.length !== 1) continue;
    steps.push(
      env.DB.prepare('UPDATE phones SET account_id = ? WHERE id = ? AND account_id IS NULL').bind(hits[0].id, p.id),
      env.DB.prepare('INSERT INTO access_log (at, actor, action, target, details) VALUES (?, ?, ?, ?, ?)')
        .bind(now, 'server', 'phone-linked', `phone:${p.id}`, `${p.name}, same name as account ${hits[0].id}`.slice(0, 300)),
    );
  }
  if (steps.length) await env.DB.batch(steps);
}

// Undo a link on a phone nobody has signed in on yet (a wrong name match, or the wrong card tapped).
export async function unlinkPhone(env, who, input, now) {
  const p = await env.DB.prepare('SELECT id, name, status, account_id FROM phones WHERE id = ?').bind(String(input.id || '')).first();
  if (!p || p.status !== 'approved') throw new Refusal(404, 'That phone is no longer on the list.');
  await env.DB.prepare('UPDATE phones SET account_id = NULL, no_auto_link = 1 WHERE id = ?').bind(p.id).run();
  await log(env, now, actorOf(who), 'phone-unlinked', `phone:${p.id}`, `${p.name}, was ${p.account_id || 'none'}`);
}

export async function listAccounts(env, now) {
  await autoLinkPhones(env, now);
  const accounts = (await env.DB.prepare(`SELECT id, username, name, role, status, must_change, created_at, last_sign_in, last_seen
    FROM accounts ORDER BY role = 'owner' DESC, role = 'admin' DESC, name COLLATE NOCASE`).all()).results;
  const sessions = (await env.DB.prepare('SELECT id, account_id, label, created_at, last_used, pin_hash IS NOT NULL AS pin, push IS NOT NULL AS push FROM sessions ORDER BY last_used DESC').all()).results
    .filter((s) => now - s.last_used <= SESSION_IDLE && now - s.created_at <= SESSION_MAX);
  const locks = new Map((await env.DB.prepare('SELECT username, until FROM lockouts WHERE until > ?').bind(now).all()).results.map((l) => [l.username, l.until]));
  // Old-style approved phones whose owner hasn't signed in to an account on them yet.
  const notMoved = (await env.DB.prepare(`SELECT p.id, p.name, p.admin, p.owner, p.last_seen, a.username AS account
    FROM phones p LEFT JOIN accounts a ON a.id = p.account_id WHERE p.status = 'approved' ORDER BY p.name COLLATE NOCASE`).all()).results
    .map((p) => ({ ...p, admin: !!p.admin, owner: !!p.owner, account: p.account || '' }));
  // The old-style phones each account is linked to, signed in there ('moved') or not yet ('approved').
  const linked = (await env.DB.prepare("SELECT id, name, status, account_id FROM phones WHERE account_id IS NOT NULL AND status IN ('approved', 'moved') ORDER BY name COLLATE NOCASE").all()).results;
  // A role that came from signing in on a phone, shown while the account still has that role.
  const grants = (await env.DB.prepare('SELECT account_id, role, phone_name FROM role_grants WHERE raised = 1 ORDER BY at').all()).results;
  const roleFrom = (a) => grants.find((g) => g.account_id === a.id && g.role === a.role)?.phone_name || '';
  return {
    accounts: accounts.map((a) => ({
      ...a,
      must_change: !!a.must_change,
      roleFrom: roleFrom(a),
      locked: locks.get(a.username) || 0,
      phones: sessions.filter((s) => s.account_id === a.id).map(({ account_id: _, ...s }) => ({ ...s, pin: !!s.pin, push: !!s.push })),
      linkedPhones: linked.filter((p) => p.account_id === a.id).map((p) => ({ id: p.id, name: p.name, signedIn: p.status === 'moved' })),
    })),
    notMoved,
  };
}

export async function createAccount(env, who, input, now) {
  const name = text(input.name, 40, 'name');
  const username = cleanUsername(input.username);
  if (!USERNAME.test(username)) throw new Refusal(400, 'Usernames are 2 to 40 letters, numbers, dots, dashes or underscores, like firstname.l');
  // 'office': the PC office portal only (plans/office-portal.md), for office staff who don't teach.
  const role = ['admin', 'office'].includes(input.role) ? input.role : 'instructor';
  if (role !== 'instructor' && !isOwnerCaller(who)) throw new Refusal(403, role === 'admin' ? 'Only the master admin can make admins.' : 'Only the master admin can make office accounts.');
  if (await env.DB.prepare('SELECT 1 FROM accounts WHERE username = ?').bind(username).first()) throw new Refusal(409, 'That username is taken. Try adding a number or another letter.');
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM accounts').first();
  if (count.n >= 200) throw new Refusal(409, 'There are already 200 accounts. Turn off old ones first.');
  // Made from an approved phone's card (Phones screen): that phone is linked to the new account.
  let phone = null;
  if (input.phoneId) {
    phone = await env.DB.prepare('SELECT id, name, status, account_id FROM phones WHERE id = ?').bind(String(input.phoneId)).first();
    if (!phone || phone.status !== 'approved') throw new Refusal(404, 'That phone is no longer on the list.');
    if (phone.account_id) throw new Refusal(409, 'That phone already has an account. Unlink it on the Phones screen first.');
  }
  const id = randomHex(16);
  const password = tempPassword();
  await env.DB.prepare('INSERT INTO accounts (id, username, name, role, status, password_hash, must_change, temp_expires, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)')
    .bind(id, username, name, role, 'active', await hashSecret(password), now + TEMP_LIFE, now, actorOf(who)).run();
  if (phone) {
    await env.DB.prepare('UPDATE phones SET account_id = ? WHERE id = ?').bind(id, phone.id).run();
    await log(env, now, actorOf(who), 'phone-linked', `phone:${phone.id}`, `${phone.name}, account made from the phone`);
  }
  // A brand-new username starts with a clean slate, even if someone guessed at it before.
  await env.DB.prepare('INSERT INTO lockouts (username, until) VALUES (?, ?) ON CONFLICT(username) DO UPDATE SET until = excluded.until').bind(username, now).run();
  await log(env, now, actorOf(who), 'account-create', id, `${username}, ${role}`);
  return { ...(await listAccounts(env, now)), created: { id, username, name, password, phone: phone?.name || '' } };
}

export async function resetPassword(env, who, input, now) {
  const t = await target(env, input.id);
  mayManage(who, t);
  const password = tempPassword();
  await env.DB.batch([
    env.DB.prepare('UPDATE accounts SET password_hash = ?, must_change = 1, temp_expires = ? WHERE id = ?').bind(await hashSecret(password), now + TEMP_LIFE, t.id),
    env.DB.prepare('DELETE FROM sessions WHERE account_id = ?').bind(t.id),
    // Clears any lockout, and the wrong tries before it.
    env.DB.prepare('INSERT INTO lockouts (username, until) VALUES (?, ?) ON CONFLICT(username) DO UPDATE SET until = excluded.until').bind(t.username, now),
  ]);
  await log(env, now, actorOf(who), 'password-reset', t.id, t.username);
  return { ...(await listAccounts(env, now)), created: { id: t.id, username: t.username, name: t.name, password, reset: true } };
}

export async function setDisabled(env, who, input, disabled, now) {
  const t = await target(env, input.id);
  mayManage(who, t);
  if (disabled && who.kind === 'account' && who.account.id === t.id) throw new Refusal(400, "You can't turn off your own account.");
  if (disabled && t.role === 'owner') throw new Refusal(403, "The master admin's account can't be turned off. Pass the role on first.");
  const steps = [env.DB.prepare('UPDATE accounts SET status = ? WHERE id = ?').bind(disabled ? 'disabled' : 'active', t.id)];
  if (disabled) steps.push(env.DB.prepare('DELETE FROM sessions WHERE account_id = ?').bind(t.id));
  await env.DB.batch(steps);
  await log(env, now, actorOf(who), disabled ? 'account-disable' : 'account-enable', t.id, t.username);
  return listAccounts(env, now);
}

export async function endSession(env, who, input, now) {
  const s = await env.DB.prepare('SELECT s.id, a.id AS account_id, a.role FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?').bind(String(input.id || '')).first();
  if (!s) return listAccounts(env, now); // already gone
  mayManage(who, { role: s.role });
  await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(s.id).run();
  await log(env, now, actorOf(who), 'session-end', s.id, `account ${s.account_id}`);
  return listAccounts(env, now);
}

// Only the master admin makes or unmakes admins, as with phones.
export async function setRole(env, who, input, now) {
  if (!isOwnerCaller(who)) throw new Refusal(403, 'Only the master admin can make or remove admins.');
  const t = await target(env, input.id);
  const role = ['admin', 'office'].includes(input.role) ? input.role : 'instructor';
  if (t.role === 'owner') throw new Refusal(403, 'The master admin is always an admin. Pass the role on first.');
  await env.DB.prepare('UPDATE accounts SET role = ? WHERE id = ?').bind(role, t.id).run();
  await log(env, now, actorOf(who), 'role-change', t.id, `${t.username}: ${t.role} -> ${role}`);
  return listAccounts(env, now);
}

export async function transferOwnerToAccount(env, who, input, now) {
  if (!isOwnerCaller(who)) throw new Refusal(403, 'Only the master admin can pass it on.');
  if (input.confirm !== true) throw new Refusal(400, 'Tick the box to confirm first.');
  const t = await target(env, input.id);
  if (t.role === 'owner') throw new Refusal(400, "They're already the master admin.");
  if (t.status !== 'active') throw new Refusal(400, 'Turn that account back on first.');
  const steps = [
    env.DB.prepare("UPDATE accounts SET role = 'admin' WHERE role = 'owner'"),
    env.DB.prepare("UPDATE accounts SET role = 'owner' WHERE id = ?").bind(t.id),
  ];
  // A master admin still on an old-style phone hands over from it: that phone stays an admin.
  if (who.kind !== 'account') steps.push(env.DB.prepare('UPDATE phones SET owner = 0 WHERE id = ?').bind(who.id));
  await env.DB.batch(steps);
  await log(env, now, actorOf(who), 'owner-transfer', t.id, t.username);
  return listAccounts(env, now);
}

// A sample ping to one account's phones, so the ping path is proven before real pings exist.
export async function testPing(env, who, input, now) {
  const t = await target(env, input.id);
  const sessions = (await env.DB.prepare('SELECT id, push FROM sessions WHERE account_id = ? AND push IS NOT NULL').bind(t.id).all()).results;
  if (!sessions.length) throw new Refusal(409, `${t.name} hasn't turned on pings on any phone yet (Settings › Account).`);
  const from = who.kind === 'account' ? who.account.name : who.row?.name || 'your admin';
  const sent = await sendPush(env, sessions.map((s) => ({ table: 'sessions', id: s.id, push: s.push, accountId: t.id })),
    { body: `Test ping from ${from}. Pings are working on this phone.`, url: './', tag: 'test-ping' }, { actor: actorOf(who), action: 'ping' });
  return { sent, ...(await listAccounts(env, now)) };
}

// ---------- daily clean-up (cron) ----------

export async function cleanUp(env, now) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(now - 2 * DAY),
    env.DB.prepare('DELETE FROM sessions WHERE last_used < ? OR created_at < ?').bind(now - SESSION_IDLE, now - SESSION_MAX),
    env.DB.prepare('DELETE FROM lockouts WHERE until < ?').bind(now - DAY),
  ]);
}
