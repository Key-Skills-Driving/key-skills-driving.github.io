// The office portal (plans/office-portal.md): a wide PC version of the admin screens, served by this
// worker at /portal/ and behind Cloudflare Access. Data calls arrive as /portal/api/<route>; index.js
// strips the prefix, checks the Access token (accessEmail below) and then the account, as for phones.
//
// Who: admin, owner and office accounts (requireStaff). Student names appear only here and on the phone's
// admin screens, never in pings. Every screen that shows names and every hand confirmation is written to
// access_log with the account and the Access email.
import { Refusal, text, fromB64url } from './util.js';
import { log } from './accounts.js';
import { requireStaff, setCompleted } from './permits.js';
import { azDay, matchKey, sidesOnFile, missingSides } from './schedule.js';

const DAY = 864e5;
const ID = /^[a-f0-9]{32}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const shiftDay = (day, by) => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY).toISOString().slice(0, 10);
const weekStart = (day) => shiftDay(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7)); // Monday
const instructorLabel = (l) => (l.source === 'sample' ? l.instructor : l.account_name || l.instructor);
const actorText = (who, email) => (email ? `${who.account.name} <${email}>` : who.account.name);

// ---------- Cloudflare Access ----------
// Access puts a signed token on every request it lets through (Cf-Access-Jwt-Assertion). Checking it here
// means the portal stays shut even if the Access app were ever removed or its path changed: no valid token
// for this team and this app's AUD tag, no portal.

let certCache = { team: '', at: 0, keys: [] };

async function accessKeys(team, now) {
  if (certCache.team === team && now - certCache.at < 3600e3 && certCache.keys.length) return certCache.keys;
  const res = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  if (!res.ok) throw new Refusal(503, "Couldn't check the office sign-in just now. Try again in a minute.");
  const { keys = [] } = await res.json();
  certCache = { team, at: now, keys };
  return keys;
}

const decodePart = (s) => JSON.parse(new TextDecoder().decode(fromB64url(s)));

// Returns the signed-in email, or throws. `getKeys(team)` is swappable for tests.
export async function verifyAccessJwt(token, { team, aud, now, getKeys = (t) => accessKeys(t, now) }) {
  const shut = new Refusal(403, 'Sign in through the office sign-in page first.', 'access');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw shut;
  let head;
  let body;
  try {
    head = decodePart(parts[0]);
    body = decodePart(parts[1]);
  } catch {
    throw shut;
  }
  if (head.alg !== 'RS256' || !head.kid) throw shut;
  const jwk = (await getKeys(team)).find((k) => k.kid === head.kid);
  if (!jwk) throw shut;
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw shut;
  const auds = Array.isArray(body.aud) ? body.aud : [body.aud];
  const secs = now / 1000;
  if (!auds.includes(aud) || body.iss !== `https://${team}.cloudflareaccess.com` || !(body.exp > secs) || (body.nbf && body.nbf > secs + 60)) throw shut;
  if (typeof body.email !== 'string' || !body.email) throw shut;
  return body.email.toLowerCase();
}

// The email Access signed in, or 'local' under `wrangler dev` on this PC. On the live worker the portal
// stays shut until ACCESS_TEAM and ACCESS_AUD are set (wrangler.toml [vars]).
export async function accessEmail(request, env, local, now) {
  if (local) return 'local';
  if (!env.ACCESS_TEAM || !env.ACCESS_AUD) throw new Refusal(503, "The office portal's sign-in isn't set up yet.", 'access-off');
  const cookie = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1];
  return verifyAccessJwt(request.headers.get('Cf-Access-Jwt-Assertion') || cookie, { team: env.ACCESS_TEAM, aud: env.ACCESS_AUD, now });
}

// ---------- shared reads ----------

async function lessonsBetween(env, from, to) {
  return (await env.DB.prepare(`SELECT l.id, l.day, l.start, l.instructor, l.account_id, l.student, l.student_ref, l.source,
      a.name AS account_name, pa.missing AS flagged, pa.pinged, pa.checked_at, pa.resolved_at, pa.resolved_note, r.name AS resolved_name
    FROM lessons l LEFT JOIN accounts a ON a.id = l.account_id LEFT JOIN permit_alerts pa ON pa.lesson_id = l.id
      LEFT JOIN accounts r ON r.id = pa.resolved_by
    WHERE l.day BETWEEN ? AND ? ORDER BY l.day, l.start`).bind(from, to).all()).results;
}

function lessonView(l, onFile) {
  return {
    id: l.id, day: l.day, start: l.start, student: l.student, ref: l.student_ref || '',
    instructor: instructorLabel(l), matched: !!l.account_id, sample: l.source === 'sample',
    missing: missingSides(onFile, l.student),
    flag: l.flagged ? {
      missing: l.flagged, pinged: l.pinged || 0, checked: !!l.checked_at,
      resolved: l.resolved_at ? { by: l.resolved_name || '', at: l.resolved_at, note: l.resolved_note || '' } : null,
    } : null,
  };
}

// A flag is open while its student still lacks a side and nobody has resolved it.
const isOpen = (v) => !!v.flag && !v.flag.resolved && !!v.missing;

// Newest photo per record and side, with who sent and who verified it.
async function photosFor(env, studentIds) {
  if (!studentIds.length) return new Map();
  const { results } = await env.DB.prepare(`SELECT p.id, p.student_id, p.side, p.uploaded_at, p.verified_at, u.name AS by_name, v.name AS verified_name
      FROM permits p LEFT JOIN accounts u ON u.id = p.uploaded_by LEFT JOIN accounts v ON v.id = p.verified_by
      WHERE p.student_id IN (SELECT value FROM json_each(?)) ORDER BY p.uploaded_at DESC`).bind(JSON.stringify(studentIds)).all();
  const map = new Map();
  for (const p of results) {
    const m = map.get(p.student_id) || {};
    if (!m[p.side]) {
      m[p.side] = { id: p.id, uploadedAt: p.uploaded_at, by: p.by_name || '', verified: p.verified_at ? { by: p.verified_name || '', at: p.verified_at } : null };
      map.set(p.student_id, m);
    }
  }
  return map;
}

// ---------- Dashboard ----------

export async function overview(env, who, now, email) {
  requireStaff(who);
  const today = azDay(now);
  const weekEnd = azDay(now, 6);
  const onFile = await sidesOnFile(env);
  const students = (await env.DB.prepare('SELECT id, name, course_completed, delete_on FROM students').all()).results;
  // Coverage counts people (records with the same name add up, as in the morning check).
  const people = new Map();
  for (const s of students) people.set(matchKey(s.name), onFile.get(matchKey(s.name)) || new Set());
  const coverage = { people: people.size, both: 0, one: 0, none: 0 };
  for (const sides of people.values()) coverage[sides.size >= 2 ? 'both' : sides.size === 1 ? 'one' : 'none'] += 1;

  const photos = (await env.DB.prepare('SELECT student_id, side, verified_at FROM permits ORDER BY uploaded_at DESC').all()).results;
  const newest = new Map();
  for (const p of photos) if (!newest.has(`${p.student_id}|${p.side}`)) newest.set(`${p.student_id}|${p.side}`, p);
  const unverified = [...newest.values()].filter((p) => !p.verified_at).length;
  const in30 = shiftDay(today, 30);
  const records = {
    total: students.length,
    noCompletion: students.filter((s) => !s.course_completed).length,
    deletingSoon: students.filter((s) => s.delete_on && s.delete_on <= in30).length,
    photos: newest.size, unverified,
  };

  const week = (await lessonsBetween(env, today, weekEnd)).map((l) => lessonView(l, onFile));
  const todays = week.filter((l) => l.day === today);
  const missingNames = (list) => new Set(list.filter((l) => l.missing).map((l) => matchKey(l.student))).size;
  const lessons = {
    today: todays.length, week: week.length,
    missingToday: missingNames(todays), missingWeek: missingNames(week),
    unmatched: [...new Set(week.filter((l) => !l.matched && !l.sample).map((l) => l.instructor))].sort(),
    sample: week.some((l) => l.sample),
  };
  // Flags from the last 14 days (kept that long), open or resolved.
  const recent = (await lessonsBetween(env, azDay(now, -14), today)).map((l) => lessonView(l, onFile)).filter((l) => l.flag);
  const flags = { open: recent.filter(isOpen).length, resolved: recent.filter((l) => l.flag.resolved).length, fixed: recent.filter((l) => !l.flag.resolved && !l.missing).length };
  const accounts = (await env.DB.prepare("SELECT role, COUNT(*) AS n FROM accounts WHERE status = 'active' GROUP BY role").all()).results;
  const team = Object.fromEntries(accounts.map((a) => [a.role, a.n]));
  const last = await env.DB.prepare("SELECT imported_at, source FROM lessons WHERE source != 'sample' ORDER BY imported_at DESC LIMIT 1").first();
  const unmatchedPermits = (await env.DB.prepare('SELECT COUNT(*) AS n FROM unmatched_permits WHERE resolved_at IS NULL').first()).n;
  await log(env, now, who.account.id, 'portal-dashboard', today, email);
  return {
    today, coverage, records, lessons, flags, unmatchedPermits,
    team: { instructors: team.instructor || 0, admins: (team.admin || 0) + (team.owner || 0), office: team.office || 0 },
    lastImport: last ? { at: last.imported_at, source: last.source } : null,
    upNext: todays.slice(0, 12),
    openFlags: recent.filter(isOpen).slice(0, 12),
  };
}

// ---------- Today / Calendar ----------

export async function dayView(env, who, url, now, email) {
  requireStaff(who);
  const today = azDay(now);
  const asked = url.searchParams.get('day') || today;
  const day = DATE.test(asked) && !Number.isNaN(Date.parse(`${asked}T00:00:00Z`)) ? asked : today;
  const monday = weekStart(day);
  const sunday = shiftDay(monday, 6);
  const onFile = await sidesOnFile(env);
  const all = (await lessonsBetween(env, monday, sunday)).map((l) => lessonView(l, onFile));
  const strip = Array.from({ length: 7 }, (_, i) => {
    const d = shiftDay(monday, i);
    const list = all.filter((l) => l.day === d);
    return { day: d, lessons: list.length, missing: list.filter((l) => l.missing).length, open: list.filter(isOpen).length };
  });
  const lessons = all.filter((l) => l.day === day);
  await log(env, now, who.account.id, 'portal-day', day, email);
  return { day, today, strip, lessons, prevWeek: shiftDay(monday, -7), nextWeek: shiftDay(monday, 7) };
}

// ---------- Students and permits ----------

const FILTERS = {
  recent: { where: '1 = 1', label: 'Newest records' },
  nocompletion: { where: 's.course_completed IS NULL', label: 'No completion date' },
  deleting: { where: "s.delete_on IS NOT NULL AND s.delete_on <= ?", label: 'Deleting in the next 30 days', day: true },
  unverified: { where: `EXISTS (SELECT 1 FROM permits p WHERE p.student_id = s.id AND p.verified_at IS NULL
      AND p.uploaded_at = (SELECT MAX(uploaded_at) FROM permits q WHERE q.student_id = s.id AND q.side = p.side))`, label: 'Photos not verified' },
};

export async function studentList(env, who, url, now, email) {
  requireStaff(who);
  const q = String(url.searchParams.get('q') || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80);
  const filter = FILTERS[url.searchParams.get('filter')] ? url.searchParams.get('filter') : 'recent';
  let rows;
  const cols = `s.id, s.name, s.created_at, s.course_completed, s.delete_on, s.completed_at, a.name AS by_name, c.name AS completed_name
    FROM students s LEFT JOIN accounts a ON a.id = s.created_by LEFT JOIN accounts c ON c.id = s.completed_by`;
  if (q) {
    if (q.length < 2) throw new Refusal(400, 'Type at least 2 letters of the name.');
    const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    rows = (await env.DB.prepare(`SELECT ${cols} WHERE s.name_key LIKE ? ESCAPE '\\' ORDER BY s.name_key LIMIT 100`).bind(like).all()).results;
  } else {
    const f = FILTERS[filter];
    const stmt = env.DB.prepare(`SELECT ${cols} WHERE ${f.where} ORDER BY ${filter === 'deleting' ? 's.delete_on' : 's.created_at DESC'} LIMIT 100`);
    rows = (await (f.day ? stmt.bind(shiftDay(azDay(now), 30)) : stmt).all()).results;
  }
  const photos = await photosFor(env, rows.map((r) => r.id));
  const students = rows.map((s) => ({
    id: s.id, name: s.name, createdAt: s.created_at, by: s.by_name || '',
    completed: s.course_completed || '', deleteOn: s.delete_on || '',
    completedBy: s.completed_at ? { by: s.completed_name || '', at: s.completed_at } : null,
    front: photos.get(s.id)?.front || null, back: photos.get(s.id)?.back || null,
  }));
  await log(env, now, who.account.id, 'portal-students', q ? 'search' : filter, `${students.length} shown, ${email}`);
  return { filter: q ? '' : filter, filters: Object.entries(FILTERS).map(([id, f]) => ({ id, label: f.label })), q, students };
}

// ---------- Instructors ----------

export async function instructorList(env, who, now, email) {
  requireStaff(who);
  const today = azDay(now);
  const onFile = await sidesOnFile(env);
  const week = (await lessonsBetween(env, today, azDay(now, 6))).map((l) => ({ ...lessonView(l, onFile), account_id: l.account_id }));
  const recent = (await lessonsBetween(env, azDay(now, -14), today)).map((l) => ({ ...lessonView(l, onFile), account_id: l.account_id }));
  const uploads = new Map((await env.DB.prepare('SELECT uploaded_by, COUNT(*) AS n FROM permits WHERE uploaded_at > ? GROUP BY uploaded_by').bind(now - 30 * DAY).all()).results.map((r) => [r.uploaded_by, r.n]));
  const accounts = (await env.DB.prepare(`SELECT id, name, username, role, status, last_sign_in, last_seen FROM accounts
    ORDER BY status = 'active' DESC, role = 'owner' DESC, role = 'admin' DESC, role = 'office' DESC, name COLLATE NOCASE`).all()).results;
  const people = accounts.map((a) => {
    const mine = week.filter((l) => l.account_id === a.id && !l.sample);
    return {
      id: a.id, name: a.name, username: a.username, role: a.role, active: a.status === 'active',
      lastSignIn: a.last_sign_in || 0, lastSeen: a.last_seen || 0,
      lessonsToday: mine.filter((l) => l.day === today).length, lessonsWeek: mine.length,
      missingWeek: mine.filter((l) => l.missing).length,
      openFlags: recent.filter((l) => l.account_id === a.id && !l.sample && isOpen(l)).length,
      uploads30: uploads.get(a.id) || 0,
    };
  });
  const unmatched = new Map();
  for (const l of week) if (!l.matched && !l.sample) unmatched.set(l.instructor, (unmatched.get(l.instructor) || 0) + 1);
  await log(env, now, who.account.id, 'portal-instructors', today, email);
  return { people, unmatched: [...unmatched].map(([name, lessons]) => ({ name, lessons })).sort((a, b) => a.name.localeCompare(b.name)) };
}

// ---------- hand confirmations ----------

// Mark one permit photo as checked against the paper permit (undo: true clears it).
export async function verifyPhoto(env, who, input, now, email) {
  requireStaff(who);
  const id = String(input.id || '');
  const row = ID.test(id) ? await env.DB.prepare('SELECT id, student_id, side FROM permits WHERE id = ?').bind(id).first() : null;
  if (!row) throw new Refusal(404, 'That photo is no longer on file.');
  const undo = input.undo === true;
  await env.DB.prepare('UPDATE permits SET verified_by = ?, verified_at = ? WHERE id = ?').bind(undo ? null : who.account.id, undo ? null : now, id).run();
  await log(env, now, who.account.id, undo ? 'permit-unverify' : 'permit-verify', id, `${row.side} of ${row.student_id}, ${actorText(who, email)}`);
  return { id, verified: undo ? null : { by: who.account.name, at: now } };
}

// Resolve a missing-photo flag by hand. A lesson the morning check hasn't reached yet gets its row now,
// which also means it won't be pinged (the check pings each lesson once, ever).
export async function resolveFlag(env, who, input, now, email) {
  requireStaff(who);
  const id = String(input.lessonId || '');
  const lesson = /^[a-f0-9]{32}$/.test(id) ? await env.DB.prepare('SELECT id, day, account_id, student FROM lessons WHERE id = ?').bind(id).first() : null;
  if (!lesson) throw new Refusal(404, 'That lesson is no longer on the schedule.');
  const undo = input.undo === true;
  const note = undo ? '' : text(input.note, 200);
  if (undo) {
    // A row made by resolving ahead of the check (checked_at 0) goes, so the morning check can still ping it.
    await env.DB.batch([
      env.DB.prepare('DELETE FROM permit_alerts WHERE lesson_id = ? AND checked_at = 0').bind(id),
      env.DB.prepare('UPDATE permit_alerts SET resolved_by = NULL, resolved_at = NULL, resolved_note = NULL WHERE lesson_id = ?').bind(id),
    ]);
  } else {
    const missing = missingSides(await sidesOnFile(env), lesson.student);
    const existing = await env.DB.prepare('SELECT lesson_id FROM permit_alerts WHERE lesson_id = ?').bind(id).first();
    if (!missing && !existing) throw new Refusal(409, 'Both sides are already on file for this student: nothing to resolve.');
    await env.DB.prepare(`INSERT INTO permit_alerts (lesson_id, day, account_id, missing, pinged, checked_at, resolved_by, resolved_at, resolved_note)
      VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)
      ON CONFLICT(lesson_id) DO UPDATE SET resolved_by = excluded.resolved_by, resolved_at = excluded.resolved_at, resolved_note = excluded.resolved_note`)
      .bind(id, lesson.day, lesson.account_id, missing || 'both', who.account.id, now, note || null).run();
  }
  await log(env, now, who.account.id, undo ? 'flag-reopen' : 'flag-resolve', id, `${lesson.day}${note ? `, note: ${note}` : ''}, ${actorText(who, email)}`);
  return { lessonId: id, resolved: undo ? null : { by: who.account.name, at: now, note } };
}

export function completed(env, who, input, now, email) {
  return setCompleted(env, who, input, now, { via: `portal, ${actorText(who, email)}` });
}
