// KS Glovebox school server (Cloudflare Worker).
//
// Holds the school's Gemini key and a list of phones the admin has approved, so staff can use
// Break it down without a key of their own. It only writes lesson breakdowns (the prompt is built
// here, not sent by the phone) and fetches practice routes, only answers the app's own web address,
// and stores no lesson text.
//
// Two ways in, side by side until everyone has moved over (Release A of plans/permit-photos.md):
// - Instructor accounts (accounts.js): "Authorization: Session <id>:<token>", made by an admin.
// - Old-style phones: each phone makes up an id and a secret token the first time it asks to join; this
//   server keeps only a hash of the token. The first phone to claim admin becomes the admin, and after
//   that only admins can approve, remove or promote phones.
import { systemPrompt, userMessage, modifyMessage, normalizeStyle, writeWithGemini, checkGeminiKey } from '../../docs/ai.js';
import { cleanGuide } from '../../docs/drive.js';
import { Refusal, text, sha256 } from './util.js';
import { notifyAdmins } from './push.js';
import * as acc from './accounts.js';
import * as permits from './permits.js';
import * as schedule from './schedule.js';
import * as sample from './sample-schedule.js';
import * as portal from './portal.js';
import * as names from './permit-names.js';
import * as exporter from './export.js';

const APP_ORIGIN = 'https://key-skills-driving.github.io';
const DEV_ORIGIN = 'http://localhost:5173';
// The local test page is let in only when this server itself runs locally (wrangler dev on localhost /
// 127.0.0.1), never on the live worker.
const isLocal = (request) => ['localhost', '127.0.0.1'].includes(new URL(request.url).hostname);
const allowedOrigin = (origin, request) => origin === APP_ORIGIN || (origin === DEV_ORIGIN && isLocal(request));
const MAX = { name: 40, raw: 8000, current: 8000, change: 2000, extra: 800, key: 200 };
const DAILY_LIMIT = 200; // breakdowns per phone (or account) per day, so one lost phone can't use up the school's free allowance
const MAX_WAITING = 50;
// What a signed-in phone may still ask while it owes a new password, a new PIN or the PIN.
const WHILE_LOCKED = new Set(['GET /me', 'POST /auth/password', 'POST /auth/pin-set', 'POST /auth/pin', 'POST /auth/sign-out']);
// The office portal (/portal/api/<route>, portal.js) reaches only these, plus photo views. Office accounts
// reach nothing else, anywhere.
const PORTAL_ROUTES = new Set([
  'POST /auth/sign-in', ...WHILE_LOCKED,
  'GET /office/overview', 'GET /office/day', 'GET /office/students', 'GET /office/instructors',
  'POST /office/verify', 'POST /office/resolve', 'POST /office/completed',
  'GET /office/export', 'GET /office/wipe', 'POST /office/wipe',
  'GET /admin/permits/unmatched', 'POST /admin/permits/unmatched/resolve',
  'GET /admin/schedule/formats', 'POST /admin/schedule/import', 'POST /admin/schedule/check',
  'POST /admin/schedule/sample', 'POST /admin/schedule/sample/clear',
]);
const PHOTO = '/admin/permits/photo/';
// Portal pages: same-origin scripts and styles only; photos are shown from blob: addresses.
const PORTAL_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; manifest-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export default {
  // Daily at 10:17 UTC (03:17 Arizona, before the first lessons): old sign-in tries, ended sessions and
  // old schedule rows go, then today's lessons are checked for missing permit photos (schedule.js).
  async scheduled(event, env) {
    const now = Date.now();
    await acc.cleanUp(env, now);
    await env.DB.batch(schedule.cleanUpStatements(env, now));
    const summary = await schedule.dailyCheck(env, now);
    await acc.log(env, now, 'server', 'permit-check', summary.day, `${summary.missing} missing, ${summary.newAlerts} new, ${summary.phonesReached} phones`);
  },

  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/portal' || pathname.startsWith('/portal/')) return portalFetch(request, env, ctx);
    const origin = request.headers.get('Origin') || '';
    const cors = allowedOrigin(origin, request) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400' },
      });
    }
    try {
      if (!allowedOrigin(origin, request)) throw new Refusal(403, 'This server only works from the KS Glovebox app.');
      // Tests move the clock forward (lockouts, the 12-hour PIN, 30-day sessions); only `wrangler dev
      // --var TEST_CLOCK:1` turns that on, never the live server.
      const testNow = env.TEST_CLOCK === '1' ? Number(request.headers.get('X-Test-Now')) : 0;
      const body = await handle(request, env, ctx, testNow || Date.now());
      if (body instanceof Response) { // a route, passed straight through so the server never has to parse it
        Object.entries(cors).forEach(([k, v]) => body.headers.set(k, v));
        return body;
      }
      return reply(body, 200, cors);
    } catch (err) {
      if (err instanceof Refusal) return reply(err.code ? { error: err.message, code: err.code } : { error: err.message }, err.status, cors);
      console.error('school server error:', err?.message || err); // the message only, never the request
      return reply({ error: 'Something went wrong on the school server. Try again.' }, 500, cors);
    }
  },
};

// ---------- the office portal (/portal/) ----------
// Pages come from Workers static assets (worker/public/portal/), data from /portal/api/<route>, all behind
// Cloudflare Access (checked here too, portal.accessEmail) and then the same account sign-in as phones.
async function portalFetch(request, env, ctx) {
  const url = new URL(request.url);
  const local = isLocal(request);
  const testNow = env.TEST_CLOCK === '1' ? Number(request.headers.get('X-Test-Now')) : 0;
  const now = testNow || Date.now();
  const isApi = url.pathname.startsWith('/portal/api/');
  try {
    // Same origin only: the portal's own page, never another site.
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) throw new Refusal(403, 'The office portal only works from its own page.');
    const email = await portal.accessEmail(request, env, local, now);
    if (!isApi) {
      if (url.pathname === '/portal') return Response.redirect(`${url.origin}/portal/`, 301);
      if (!env.ASSETS) throw new Refusal(404, 'Not found.');
      const res = await env.ASSETS.fetch(request);
      const out = new Response(res.body, res);
      out.headers.set('Content-Security-Policy', PORTAL_CSP);
      out.headers.set('X-Content-Type-Options', 'nosniff');
      out.headers.set('Referrer-Policy', 'no-referrer');
      out.headers.set('Cache-Control', 'no-cache');
      return out;
    }
    const body = await handle(request, env, ctx, now, { path: url.pathname.slice('/portal/api'.length), email });
    if (body instanceof Response) return body;
    return reply(body, 200, {});
  } catch (err) {
    if (err instanceof Refusal) {
      if (!isApi) return new Response(`KS Glovebox office portal: ${err.message}`, { status: err.status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
      return reply(err.code ? { error: err.message, code: err.code } : { error: err.message }, err.status, {});
    }
    console.error('portal error:', err?.message || err);
    return reply({ error: 'Something went wrong on the school server. Try again.' }, 500, {});
  }
}

function reply(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

// `office` is set for portal requests: { path: the route after /portal/api, email: the Access sign-in }.
async function handle(request, env, ctx, now, office = null) {
  const pathname = office ? office.path : new URL(request.url).pathname;
  const route = `${request.method} ${pathname}`;
  if (office && !PORTAL_ROUTES.has(route) && !(request.method === 'GET' && pathname.startsWith(PHOTO))) throw new Refusal(404, 'Not found.');
  if (!office && pathname.startsWith('/office/')) throw new Refusal(404, 'Not found.');
  // A permit photo arrives as raw JPEG bytes, read by permits.upload, not as JSON.
  const isUpload = route === 'POST /permits/upload';
  const input = request.method === 'POST' && !isUpload ? await readJson(request) : {};

  // Public: a student's link to one test route (the random id is the key), and signing in.
  if (request.method === 'GET' && pathname.startsWith('/shared/')) return sharedRoute(env, pathname.slice('/shared/'.length));
  if (route === 'POST /auth/sign-in') {
    // An old-style phone signing in for the first time is linked to the account; a stale phone secret
    // must never stop someone signing in, so any trouble with it is ignored here.
    const phone = await identify(request, env, now).catch(() => null);
    return acc.signIn(env, ctx, request, input, phone?.kind === 'phone' ? phone : null, now);
  }

  const who = await identify(request, env, now);
  if (!who) throw new Refusal(401, 'This phone needs to sign in or ask to join first.', 'signed-out');
  if (who.kind === 'account') {
    if (who.needs && !WHILE_LOCKED.has(route)) {
      const why = { password: 'Choose your own password first.', 'pin-set': 'Set a PIN for this phone first.', pin: 'Unlock with your PIN first.' }[who.needs];
      throw new Refusal(401, why, `needs-${who.needs}`);
    }
    if (!who.needs) await acc.touch(env, who, now);
    // Office accounts are for the PC portal only: no breakdowns, routes, uploads or phone admin screens.
    if (who.account.role === 'office' && !office && route !== 'POST /auth/sign-out') throw new Refusal(403, 'Office accounts work in the office portal on the PC, not in the phone app.', 'office-only');
  }
  if (office && who.kind !== 'account') throw new Refusal(401, 'Sign in with your account.', 'signed-out');
  if (office && !who.needs && !permits.isStaff(who)) throw new Refusal(403, 'The office portal is for admins and office staff.', 'not-staff');
  const phone = who;
  const url = new URL(request.url);

  // The office portal's own screens and hand confirmations (portal.js).
  if (office) {
    const email = office.email;
    switch (route) {
      case 'GET /me': return { ...acc.accountMe(who), accessEmail: email };
      case 'GET /office/overview': return portal.overview(env, who, now, email);
      case 'GET /office/day': return portal.dayView(env, who, url, now, email);
      case 'GET /office/students': return portal.studentList(env, who, url, now, email);
      case 'GET /office/instructors': return portal.instructorList(env, who, now, email);
      case 'POST /office/verify': return portal.verifyPhoto(env, who, input, now, email);
      case 'POST /office/resolve': return portal.resolveFlag(env, who, input, now, email);
      case 'POST /office/completed': return portal.completed(env, who, input, now, email);
      // Export a date range (the zip is built in the browser) and wipe test data (export.js).
      case 'GET /office/export': return exporter.exportList(env, who, url, now, email);
      case 'GET /office/wipe': return exporter.wipeCounts(env, who);
      case 'POST /office/wipe': return exporter.wipe(env, who, input, now, email);
      default: // the shared routes below (sign-in steps, photos, schedule)
    }
  }

  // Permit photos: signed-in accounts only. Instructors start a record and upload; only admins search and view.
  if (route === 'GET /admin/permits') return permits.search(env, who, new URL(request.url), now);
  if (route === 'GET /admin/permits/missing') return schedule.missingList(env, who, new URL(request.url), now);
  if (request.method === 'GET' && pathname.startsWith('/admin/permits/photo/')) return permits.view(env, who, pathname.slice('/admin/permits/photo/'.length), now);

  switch (route) {
    case 'POST /permits/student': return permits.startStudent(env, who, input, now);
    case 'GET /permits/my-lessons': return permits.myLessons(env, who, now);
    // The permit's name vs the name on file (permit-names.js): fix the spelling, or send an unmatched permit on.
    case 'POST /permits/fix-name': return names.fixName(env, who, input, now);
    case 'POST /permits/unmatched': return names.unmatched(env, who, input, now);
    case 'GET /admin/permits/unmatched': return names.unmatchedList(env, who, now, office?.email || '');
    case 'POST /admin/permits/unmatched/resolve': return names.resolveUnmatched(env, who, input, now, office?.email || '');
    case 'POST /permits/upload': return permits.upload(env, who, request, now);
    case 'POST /admin/permits/completed': return permits.setCompleted(env, who, input, now);
    // The lesson schedule (admin accounts only: it has students' names) and the morning check run by hand.
    case 'GET /admin/schedule/formats': permits.requireStaff(who); return schedule.formats();
    case 'POST /admin/schedule/import': return schedule.importSchedule(env, who, input, now);
    case 'POST /admin/schedule/check': return schedule.runCheckNow(env, who, now);
    // The sample schedule (fake names) for trying the screens; removed with Clear sample schedule.
    case 'POST /admin/schedule/sample': return sample.loadSample(env, who, now);
    case 'POST /admin/schedule/sample/clear': return sample.clearSample(env, who, now);
    case 'GET /me': return who.kind === 'account' ? acc.accountMe(who) : me(phone, env);
    case 'POST /join': return join(phone, input, env, ctx);
    case 'POST /auth/password': requireAccount(who); return acc.changePassword(env, ctx, request, who, input, now);
    case 'POST /auth/pin-set': requireAccount(who); return acc.setPin(env, who, input, now);
    case 'POST /auth/pin': requireAccount(who); return acc.unlock(env, ctx, request, who, input, now);
    case 'POST /auth/sign-out': requireAccount(who); return acc.signOut(env, who, now);
    // Pings: admins' old-style phones, and any signed-in account (for test pings now, lesson pings later).
    case 'POST /push': requireApproved(phone); return setPush(env, phone, input.subscription);
    case 'POST /admin/push': await requireAdmin(phone); return setPush(env, phone, input.subscription);
    case 'GET /admin/accounts': await requireAdmin(phone); return acc.listAccounts(env, now);
    case 'POST /admin/accounts/create': await requireAdmin(phone); return acc.createAccount(env, who, input, now);
    case 'POST /admin/accounts/reset': await requireAdmin(phone); return acc.resetPassword(env, who, input, now);
    case 'POST /admin/accounts/disable': await requireAdmin(phone); return acc.setDisabled(env, who, input, true, now);
    case 'POST /admin/accounts/enable': await requireAdmin(phone); return acc.setDisabled(env, who, input, false, now);
    case 'POST /admin/accounts/role': await requireAdmin(phone); return acc.setRole(env, who, input, now);
    case 'POST /admin/accounts/transfer': await requireAdmin(phone); return acc.transferOwnerToAccount(env, who, input, now);
    case 'POST /admin/accounts/ping': await requireAdmin(phone); return acc.testPing(env, who, input, now);
    case 'POST /admin/sessions/end': await requireAdmin(phone); return acc.endSession(env, who, input, now);
    case 'POST /breakdown': {
      await allowWriting(phone, env);
      const raw = text(input.raw, MAX.raw, 'notes');
      // normalizeStyle drops anything unknown and caps the examples, so a phone can't pad the prompt.
      return { text: await write(env, systemPrompt(text(input.extra, MAX.extra), normalizeStyle(input.style)), userMessage({ raw })) };
    }
    case 'POST /modify': {
      await allowWriting(phone, env);
      const user = modifyMessage({ raw: text(input.raw, MAX.raw), current: text(input.current, MAX.current, 'breakdown'), change: text(input.change, MAX.change, 'change') });
      return { text: await write(env, systemPrompt(text(input.extra, MAX.extra), normalizeStyle(input.style)), user) };
    }
    case 'POST /route': await allowWriting(phone, env); return drivingRoute(env, input);
    case 'POST /geocode': await allowWriting(phone, env); return findPlace(env, input);
    case 'GET /test-routes': requireApproved(phone); return listTestRoutes(env);
    case 'POST /test-routes': await requireAdmin(phone); return addTestRoute(env, phone, input);
    case 'POST /test-routes/delete': await requireAdmin(phone); return deleteTestRoute(env, input.id);
    case 'POST /admin/claim': return claimAdmin(phone, input, env);
    case 'GET /admin/phones': await requireAdmin(phone); return listPhones(env);
    case 'POST /admin/approve': await requireAdmin(phone); return setStatus(env, phone, input.id, 'approved');
    case 'POST /admin/remove': await requireAdmin(phone); return removePhone(env, phone, input.id);
    case 'POST /admin/phones/unlink': await requireAdmin(phone); await acc.unlinkPhone(env, who, input, now); return listPhones(env);
    case 'POST /admin/role': await requireAdmin(phone); requireOwner(phone, 'Only the master admin can make or remove admins.'); return setAdmin(env, phone, input.id, !!input.admin);
    case 'POST /admin/transfer': await requireAdmin(phone); return transferOwner(env, phone, input.id, input.confirm);
    case 'POST /admin/key': await requireAdmin(phone); return saveKey(env, input.key);
    default:
      throw new Refusal(404, 'Not found.');
  }
}

async function readJson(request) {
  try {
    const value = await request.json();
    return value && typeof value === 'object' ? value : {};
  } catch {
    throw new Refusal(400, "The app sent something the server couldn't read.");
  }
}

// Every request carries a signed-in session ("Session <id>:<token>") or the phone's id and secret token
// ("Device <id>:<token>"). Returns null when there's neither.
async function identify(request, env, now) {
  const auth = request.headers.get('Authorization') || '';
  const s = auth.match(/^Session ([a-f0-9]{32}):([A-Za-z0-9_-]{43})$/);
  if (s) return acc.sessionFrom(env, s[1], s[2], now);
  const m = auth.match(/^Device ([a-f0-9]{32}):([A-Za-z0-9_-]{43})$/);
  if (!m) return null;
  const [, id, token] = m;
  const hash = await sha256(token);
  const row = await env.DB.prepare('SELECT * FROM phones WHERE id = ?').bind(id).first();
  if (row && row.token_hash !== hash) throw new Refusal(401, "This phone's sign-in doesn't match. Use Wipe App in Settings and ask to join again.");
  return { kind: 'phone', id, hash, row };
}

function requireAccount(who) {
  if (who.kind !== 'account') throw new Refusal(401, 'Sign in with your account first.', 'signed-out');
}

// Counts both old-style admin phones and admin accounts.
async function adminExists(env) {
  if (await env.DB.prepare("SELECT 1 FROM phones WHERE admin = 1 AND status = 'approved' LIMIT 1").first()) return true;
  return !!(await env.DB.prepare("SELECT 1 FROM accounts WHERE role IN ('admin', 'owner') AND status = 'active' LIMIT 1").first());
}

async function me(phone, env) {
  const r = phone.row;
  // 'moved' = this phone signed in to an account; the app forgets its old secret when it sees that.
  return { status: r?.status || 'none', name: r?.name || '', admin: !!(r?.admin && r.status === 'approved'), owner: !!(r?.owner && r.status === 'approved'), adminExists: await adminExists(env), push: !!r?.push };
}

async function join(phone, input, env, ctx) {
  if (phone.kind === 'account') return acc.accountMe(phone);
  const name = text(input.name, MAX.name, 'first name');
  const now = Date.now();
  const r = phone.row;
  if (r?.status === 'approved' || r?.status === 'moved') return me(phone, env);
  if (!r) {
    const waiting = await env.DB.prepare("SELECT COUNT(*) AS n FROM phones WHERE status = 'pending'").first();
    if (waiting.n >= MAX_WAITING) throw new Refusal(429, 'Too many phones are waiting for approval. Ask your admin to clear the list.');
    await env.DB.prepare("INSERT INTO phones (id, token_hash, name, status, created_at) VALUES (?, ?, ?, 'pending', ?)").bind(phone.id, phone.hash, name, now).run();
  } else {
    await env.DB.prepare("UPDATE phones SET name = ?, status = 'pending', created_at = ? WHERE id = ?").bind(name, now, phone.id).run();
  }
  // After the reply goes out, so a slow push never delays the join.
  ctx.waitUntil(notifyAdmins(env, { body: `${name} asked to join. Tap to approve.`, url: './#/phones', tag: 'join-request' }));
  return { status: 'pending', name, admin: false, adminExists: await adminExists(env) };
}

// ---------- notifications to admins ----------

async function setPush(env, phone, subscription) {
  let value = null;
  if (subscription) {
    const s = subscription;
    const ok = typeof s?.endpoint === 'string' && s.endpoint.startsWith('https://') && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string';
    if (!ok) throw new Refusal(400, "That notification setup didn't look right. Try turning it on again.");
    value = JSON.stringify({ endpoint: s.endpoint, expirationTime: null, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } });
    if (value.length > 2000) throw new Refusal(413, 'That notification setup is too long.');
  }
  // A signed-in phone keeps its subscription on its session, so pings follow the account.
  await env.DB.prepare(`UPDATE ${phone.kind === 'account' ? 'sessions' : 'phones'} SET push = ? WHERE id = ?`).bind(value, phone.id).run();
  return { push: !!value };
}

async function allowWriting(phone, env) {
  const today = new Date().toISOString().slice(0, 10);
  if (phone.kind === 'account') {
    const a = await env.DB.prepare('SELECT day, day_count FROM accounts WHERE id = ?').bind(phone.account.id).first();
    const used = a?.day === today ? a.day_count : 0;
    if (used >= DAILY_LIMIT) throw new Refusal(429, "Your account has hit today's limit. Try again tomorrow.");
    await env.DB.prepare('UPDATE accounts SET day = ?, day_count = ? WHERE id = ?').bind(today, used + 1, phone.account.id).run();
    return;
  }
  const r = phone.row;
  if (r?.status === 'moved') throw new Refusal(401, 'This phone now signs in with an account.', 'signed-out');
  if (!r) throw new Refusal(403, "This phone hasn't joined yet. Ask to join first.");
  if (r.status === 'removed') throw new Refusal(403, 'This phone was removed. Ask to join again.');
  if (r.status !== 'approved') throw new Refusal(403, 'Still waiting for your admin to approve this phone.');
  const used = r.day === today ? r.day_count : 0;
  if (used >= DAILY_LIMIT) throw new Refusal(429, "This phone has hit today's limit. Try again tomorrow.");
  await env.DB.prepare('UPDATE phones SET day = ?, day_count = ?, last_seen = ? WHERE id = ?').bind(today, used + 1, Date.now(), phone.id).run();
}

async function schoolKey(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE name = 'gemini_key'").first();
  return row?.value || env.GEMINI_KEY || '';
}

async function write(env, system, user) {
  const apiKey = await schoolKey(env);
  if (!apiKey) throw new Refusal(503, "The school's AI isn't set up yet. Ask your admin to add the key.");
  try {
    return await writeWithGemini({ apiKey, system, user });
  } catch (err) {
    // Messages about the key are for the admin, not for whoever is dictating.
    const message = /key/i.test(err.message) ? "The school's AI key isn't working. Let your admin know." : err.message;
    throw new Refusal(502, message);
  }
}

// ---------- practice routes ----------
// The Routes tab sends the points it picked (start, practice spots, back to start) and this asks the free
// OpenRouteService for the driving route with the school's key (the ORS_KEY secret), so no phone ever
// holds it. Only coordinates go out: no names, no notes.
// api.openrouteservice.org was shut down 2026-11-24 (410 Gone); HeiGIT moved it here, same key.
const ORS_URL = 'https://api.heigit.org/openrouteservice/v2/directions/driving-car/geojson';
const MAX_POINTS = 40;

async function drivingRoute(env, input) {
  if (!env.ORS_KEY) throw new Refusal(503, "Routes aren't set up on the school server yet. Let your admin know.");
  const points = Array.isArray(input.points) ? input.points : [];
  if (points.length < 2 || points.length > MAX_POINTS) throw new Refusal(400, `A route needs 2 to ${MAX_POINTS} points.`);
  const coordinates = points.map((p) => {
    const lat = Number(p?.[0]);
    const lon = Number(p?.[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Refusal(400, 'One of the route points is off the map.');
    return [lon, lat];
  });
  // How far each point may be moved to reach a road (GPS in a driveway needs more room than a spot on a street).
  const radiuses = coordinates.map((_, i) => Math.min(Math.max(Number(input.radiuses?.[i]) || 60, 10), 1000));
  // Which way to be heading at a point ([] for any), so a left at a light is driven toward the light.
  const bearings = coordinates.map((_, i) => {
    const b = input.bearings?.[i];
    return Array.isArray(b) && b.length === 2 && b.every(Number.isFinite) ? [((b[0] % 360) + 360) % 360, Math.min(Math.max(b[1], 10), 180)] : [];
  });
  const body = { coordinates, radiuses, instructions: true, continue_straight: true, units: 'm', elevation: false };
  if (bearings.some((b) => b.length)) body.bearings = bearings;
  if (input.avoidFreeways) body.options = { avoid_features: ['highways'] };
  const res = await fetch(ORS_URL, {
    method: 'POST',
    headers: { Authorization: env.ORS_KEY, 'Content-Type': 'application/json', Accept: 'application/json, application/geo+json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return new Response(res.body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  // Read as text first so a non-JSON reply (an HTML error page, a gateway message) is still captured.
  let raw = '';
  try {
    raw = await res.text();
  } catch {
    // body unreadable; the status still goes in the message
  }
  let detail = '';
  try {
    const parsed = JSON.parse(raw);
    const e = parsed?.error;
    if (typeof e?.message === 'string' && e.message) detail = e.message;
    else if (typeof e === 'string' && e) detail = e;
  } catch {
    // not JSON; fall back to a snippet of the raw text below
  }
  if (!detail) detail = raw.replace(/\s+/g, ' ').trim().slice(0, 200) || 'no reply body';
  if (res.status === 401 || res.status === 403) throw new Refusal(502, "The school's route key isn't working. Let your admin know.");
  if (res.status === 429) throw new Refusal(429, 'The free route service is busy or used up for today. Try again in a minute.');
  // ORS names the point it couldn't reach ("coordinate 3"), which the app uses to swap that spot out;
  // the app searches the whole message, so wrapping it here keeps that working.
  throw new Refusal(422, `Couldn't find a driving route through those spots (ORS ${res.status}: ${detail})`);
}

// ---------- addresses ----------
// A route can start at an address an instructor types (a student's street, a test site). Only the typed
// text goes to the free OpenRouteService search, with the school's key; nothing is kept.
const GEOCODE_URL = 'https://api.heigit.org/pelias/v1/search';

async function findPlace(env, input) {
  if (!env.ORS_KEY) throw new Refusal(503, "Routes aren't set up on the school server yet. Let your admin know.");
  const q = text(input.text, 200, 'address');
  // The valley, nearest the office first, so "123 Main St" finds the local one.
  const params = new URLSearchParams({
    text: q, size: '5', 'boundary.country': 'USA',
    'boundary.rect.min_lat': '32.9', 'boundary.rect.max_lat': '33.9', 'boundary.rect.min_lon': '-112.8', 'boundary.rect.max_lon': '-111.2',
    'focus.point.lat': '33.31922', 'focus.point.lon': '-111.96155',
  });
  const res = await fetch(`${GEOCODE_URL}?${params}`, { headers: { Authorization: env.ORS_KEY, Accept: 'application/json' } });
  if (res.status === 401 || res.status === 403) throw new Refusal(502, "The school's route key isn't working. Let your admin know.");
  if (res.status === 429) throw new Refusal(429, 'The free address search is busy or used up for today. Drop a pin instead.');
  if (!res.ok) throw new Refusal(502, "Couldn't search for that address. Try again, or drop a pin.");
  const data = await res.json();
  const places = (data.features || [])
    .map((f) => ({ label: String(f.properties?.label || '').replace(/, (USA|United States)$/, '').slice(0, 120), lat: f.geometry?.coordinates?.[1], lon: f.geometry?.coordinates?.[0] }))
    .filter((p) => p.label && Number.isFinite(p.lat) && Number.isFinite(p.lon));
  return { places };
}

// ---------- test routes ----------
// Routes the school uses for road-test days. Admins add them from a route they built; every approved
// phone sees them; a student gets one through its link. Only what the app drew is stored: no names.
const MAX_TEST_ROUTES = 50;
const MAX_ROUTE_BYTES = 60000;
const SHARE_ID = /^[A-Za-z0-9]{12}$/;

function requireApproved(phone) {
  if (phone.row?.status !== 'approved') throw new Refusal(403, 'Still waiting for your admin to approve this phone.');
}

function shareId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return [...crypto.getRandomValues(new Uint8Array(12))].map((b) => chars[b % chars.length]).join('');
}

async function listTestRoutes(env) {
  const { results } = await env.DB.prepare('SELECT id, name, data, created_at FROM test_routes ORDER BY created_at').all();
  return { routes: results.map((r) => ({ ...JSON.parse(r.data), id: r.id, name: r.name, createdAt: r.created_at })) };
}

async function addTestRoute(env, phone, input) {
  const name = text(input.name, 80, 'route name');
  const route = input.route;
  // Built routes have up to 9 stops; one typed in as a list of turns can have up to 39.
  const ok = route && typeof route === 'object' && typeof route.line === 'string' && Array.isArray(route.stops)
    && route.stops.length <= 39 && Number.isFinite(route.start?.lat) && Number.isFinite(route.start?.lon);
  if (!ok) throw new Refusal(400, "That route didn't come through right. Build it again and retry.");
  const { line, start, startKind, minutes, level, seconds, meters, stops } = route;
  // The turn-by-turn directions Drive mode reads out, checked the same way the app checks them.
  const guide = cleanGuide(route.guide);
  // A route away from the office starts at a corner the admin typed, like "Greenfield & Baseline".
  const startName = typeof route.startName === 'string' ? route.startName.slice(0, 60) : '';
  const data = JSON.stringify({ line, start, startKind, startName, minutes, level, seconds, meters, stops, fromTurns: route.fromTurns === true, guide });
  if (data.length > MAX_ROUTE_BYTES) throw new Refusal(413, 'That route is too long to share.');
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM test_routes').first();
  if (count.n >= MAX_TEST_ROUTES) throw new Refusal(409, `There are already ${MAX_TEST_ROUTES} test routes. Delete one first.`);
  const id = shareId();
  await env.DB.prepare('INSERT INTO test_routes (id, name, data, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, name, data, phone.kind === 'account' ? phone.account.id : phone.row?.name || '', Date.now()).run();
  return { id, ...(await listTestRoutes(env)) };
}

async function deleteTestRoute(env, id) {
  await env.DB.prepare('DELETE FROM test_routes WHERE id = ?').bind(String(id)).run();
  return listTestRoutes(env);
}

async function sharedRoute(env, id) {
  const row = SHARE_ID.test(id) ? await env.DB.prepare('SELECT id, name, data FROM test_routes WHERE id = ?').bind(id).first() : null;
  if (!row) throw new Refusal(404, "This practice route isn't available any more. Ask your instructor for a new link.");
  return { ...JSON.parse(row.data), id: row.id, name: row.name };
}

async function claimAdmin(phone, input, env) {
  if (phone.kind !== 'phone' || await adminExists(env)) throw new Refusal(403, 'This school already has an admin.');
  const name = text(input.name, MAX.name) || 'Admin';
  const now = Date.now();
  const nonce = `${phone.id}:${now}:${crypto.randomUUID()}`;
  // The first admin is also the master admin, and that can happen once per database, ever. The check and
  // the claim are one batch (one transaction): the 'owner_claimed' setting is written only while no admin
  // or master admin exists or ever existed, and its primary key makes a second claim fail outright, so
  // two claims at once can't both win. The phone row is written only if this claim's nonce is the one stored.
  let res;
  try {
    res = await env.DB.batch([
      env.DB.prepare(`INSERT INTO settings (name, value) SELECT 'owner_claimed', ?
        WHERE NOT EXISTS (SELECT 1 FROM phones WHERE (admin = 1 AND status = 'approved') OR owner = 1)
          AND NOT EXISTS (SELECT 1 FROM accounts WHERE role IN ('admin', 'owner') AND status = 'active')
          AND NOT EXISTS (SELECT 1 FROM accounts WHERE role = 'owner')
          AND NOT EXISTS (SELECT 1 FROM role_grants WHERE role = 'owner')`).bind(nonce),
      env.DB.prepare(`INSERT INTO phones (id, token_hash, name, status, admin, owner, created_at, approved_at)
        SELECT ?, ?, ?, 'approved', 1, 1, ?, ? WHERE EXISTS (SELECT 1 FROM settings WHERE name = 'owner_claimed' AND value = ?)
        ON CONFLICT(id) DO UPDATE SET status = 'approved', admin = 1, owner = 1, name = excluded.name, approved_at = excluded.approved_at`)
        .bind(phone.id, phone.hash, name, now, now, nonce),
    ]);
  } catch (err) {
    if (/UNIQUE|constraint/i.test(String(err?.message))) throw new Refusal(403, 'This school already has an admin.');
    throw err;
  }
  if (!res[1].meta.changes) throw new Refusal(403, 'This school already has an admin.');
  await acc.log(env, now, `phone:${phone.id}`, 'admin-claim', `phone:${phone.id}`, name);
  return { status: 'approved', name, admin: true, owner: true, adminExists: true };
}

// Passing on master admin: only the master admin can, only to an approved phone, and only with
// the confirm flag the app sets after the tick box and the confirmation. Both rows change together.
async function transferOwner(env, phone, id, confirmed) {
  if (!phone.row?.owner) throw new Refusal(403, 'Only the master admin can pass it on.');
  if (phone.kind === 'account') throw new Refusal(400, 'Pass master admin on to an account, from the Accounts screen.');
  if (confirmed !== true) throw new Refusal(400, 'Tick the box to confirm first.');
  if (String(id) === phone.id) throw new Refusal(400, "You're already the master admin.");
  const target = await env.DB.prepare('SELECT id, status FROM phones WHERE id = ?').bind(String(id)).first();
  if (!target || target.status !== 'approved') throw new Refusal(404, 'Approve that phone first.');
  await env.DB.batch([
    env.DB.prepare('UPDATE phones SET owner = 0 WHERE id = ?').bind(phone.id),
    env.DB.prepare('UPDATE phones SET owner = 1, admin = 1 WHERE id = ?').bind(target.id),
  ]);
  return listPhones(env);
}

async function requireAdmin(phone) {
  if (!phone.row?.admin || phone.row.status !== 'approved') throw new Refusal(403, 'Only an admin can do that.');
}

// The master admin: an old-style phone with owner = 1, or the owner account (accounts.whoFrom sets row.owner).
function requireOwner(phone, message = 'Only the master admin can do that.') {
  if (!phone.row?.owner || phone.row.status !== 'approved') throw new Refusal(403, message);
}

// Phones that moved to an account are listed too, with that account, so admins see whose each phone is.
async function listPhones(env) {
  await acc.autoLinkPhones(env, Date.now());
  const { results } = await env.DB.prepare(`SELECT p.id, p.name, p.status, p.admin, p.owner, p.created_at, p.approved_at, p.last_seen,
      a.id AS account_id, a.username, a.status AS account_status, a.last_sign_in
    FROM phones p LEFT JOIN accounts a ON a.id = p.account_id
    WHERE p.status = 'pending' OR p.status = 'approved' OR (p.status = 'moved' AND a.id IS NOT NULL)
    ORDER BY p.status = 'pending' DESC, p.owner DESC, p.created_at DESC`).all();
  const phones = results.map(({ account_id, username, account_status, last_sign_in, ...p }) => ({
    ...p,
    admin: !!p.admin,
    owner: !!p.owner,
    account: account_id ? { id: account_id, username, status: account_status, last_sign_in } : null,
  }));
  return { phones, keySet: !!(await schoolKey(env)) };
}

async function isOwner(env, id) {
  return !!(await env.DB.prepare('SELECT 1 FROM phones WHERE id = ? AND owner = 1').bind(String(id)).first());
}

// A phone that moved to an account stays as it is: approving it again would bring its old secret back.
// An admin phone can only be changed by the master admin.
async function setStatus(env, phone, id, status) {
  const target = await env.DB.prepare('SELECT status, admin FROM phones WHERE id = ?').bind(String(id)).first();
  if (!target) throw new Refusal(404, 'That phone is no longer on the list.');
  if (target.status === 'moved') throw new Refusal(409, 'That phone signs in with an account now. Manage it from the Accounts screen.');
  if (target.admin) requireOwner(phone, "Only the master admin can change an admin's phone.");
  const res = await env.DB.prepare("UPDATE phones SET status = ?, approved_at = ? WHERE id = ? AND status != 'moved'").bind(status, Date.now(), String(id)).run();
  if (!res.meta.changes) throw new Refusal(404, 'That phone is no longer on the list.');
  return listPhones(env);
}

// Admin accounts count too: once admins have moved over, the last admin phone can go.
async function otherAdmins(env, id) {
  const phones = (await env.DB.prepare("SELECT COUNT(*) AS n FROM phones WHERE admin = 1 AND status = 'approved' AND id != ?").bind(String(id)).first()).n;
  const accounts = (await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts WHERE role IN ('admin', 'owner') AND status = 'active'").first()).n;
  return phones + accounts;
}

async function removePhone(env, phone, id) {
  if (await isOwner(env, id)) throw new Refusal(403, "The master admin can't be removed. They can pass the role on from their own phone.");
  const target = await env.DB.prepare('SELECT admin FROM phones WHERE id = ?').bind(String(id)).first();
  if (target?.admin) requireOwner(phone, "Only the master admin can remove an admin's phone.");
  if (target?.admin && !(await otherAdmins(env, id))) throw new Refusal(409, "You can't remove the only admin. Make someone else an admin first.");
  await env.DB.prepare("UPDATE phones SET status = 'removed', admin = 0 WHERE id = ?").bind(String(id)).run();
  return listPhones(env);
}

async function setAdmin(env, phone, id, admin) {
  if (!admin && (await isOwner(env, id))) throw new Refusal(403, 'The master admin is always an admin.');
  if (!admin && !(await otherAdmins(env, id))) throw new Refusal(409, "There has to be at least one admin.");
  const res = await env.DB.prepare("UPDATE phones SET admin = ? WHERE id = ? AND status = 'approved'").bind(admin ? 1 : 0, String(id)).run();
  if (!res.meta.changes) throw new Refusal(404, 'Approve that phone first.');
  return listPhones(env);
}

async function saveKey(env, key) {
  const value = text(key, MAX.key, 'key');
  const check = await checkGeminiKey(value);
  if (!check.ok) throw new Refusal(400, check.message);
  await env.DB.prepare("INSERT INTO settings (name, value) VALUES ('gemini_key', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").bind(value).run();
  return listPhones(env);
}
