// The lesson schedule and the morning missing-permit-photo check.
//
// 1. An admin imports the office's schedule export (Settings > Permits > Import schedule). An adapter in
//    schedule-adapters.js turns the file into lesson rows; each row's instructor is matched to an account.
//    Importing replaces the lessons on the days the file covers. Lessons are kept 14 days, then dropped.
// 2. Each morning the cron (03:17 Arizona) runs dailyCheck: for today's lessons, any student without both a
//    front and a back permit photo on file is written to permit_alerts, and the lesson's instructor gets
//    one ping listing the lesson times (never names: pings show on lock screens). The cron pings a lesson
//    once, ever; an admin's Run today's check pings again every time it's pressed (not lessons the office
//    resolved). A student drops off as soon as both sides are on file.
// 3. Admins see the live missing list for today or the next 7 days (missingList), searchable by name.
// Student names in here are admin-only, like the permit records: instructors never get a list.
import { Refusal, sha256 } from './util.js';
import { log } from './accounts.js';
import { sendPush } from './push.js';
import { requireStaff } from './permits.js';
import { ADAPTERS, parseSchedule, ScheduleFormatError } from './schedule-adapters.js';

const DAY = 864e5;
const AZ_OFFSET = 7 * 3600e3; // Arizona keeps MST (UTC-7) all year
export const KEEP_DAYS = 14;
const MAX_TEXT = 1024 * 1024; // an export file of up to 1 MB

// 'YYYY-MM-DD' in Arizona, `plus` days on.
export const azDay = (ms, plus = 0) => new Date(ms - AZ_OFFSET + plus * DAY).toISOString().slice(0, 10);

// How names are compared between the schedule and what instructors typed on the Permit screen: lower case,
// accents and punctuation gone, one-letter words (middle initials) dropped. "Ava M. Nguyen" = "AVA NGUYEN".
export function matchKey(name) {
  return String(name ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/['’-]/g, '').replace(/[^a-z]+/g, ' ').split(' ').filter((w) => w.length > 1).join(' ');
}

const plainKey = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

// The schedule's instructor -> an active account id, or null. In order: the account's full name, its
// username, or (when the account's name is one word, like "Pat") the first name, if only one account fits.
export function matchInstructor(accounts, instructor) {
  const k = plainKey(instructor);
  const one = (list) => (list.length === 1 ? list[0].id : null);
  const byName = accounts.filter((a) => plainKey(a.name) === k);
  if (byName.length) return one(byName);
  const byUser = accounts.filter((a) => a.username === k);
  if (byUser.length) return one(byUser);
  const first = k.split(' ')[0];
  return one(accounts.filter((a) => !plainKey(a.name).includes(' ') && plainKey(a.name) === first));
}

// matchKey -> Set of sides on file ('front', 'back'), across every permit record with that name.
export async function sidesOnFile(env) {
  const { results } = await env.DB.prepare('SELECT DISTINCT s.name, p.side FROM students s JOIN permits p ON p.student_id = s.id').all();
  const map = new Map();
  for (const r of results) {
    const k = matchKey(r.name);
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(r.side);
  }
  // A spelling fixed from a permit (permit-names.js): records still under the old spelling count for the new.
  for (const [from, to] of await nameFixes(env)) {
    const old = map.get(from);
    if (!old) continue;
    const k = matchKey(to);
    if (!map.has(k)) map.set(k, new Set());
    old.forEach((side) => map.get(k).add(side));
  }
  return map;
}

// matchKey of an old spelling -> the spelling fixed from a permit ("Fix spelling on file?", permit-names.js).
export async function nameFixes(env) {
  const { results } = await env.DB.prepare('SELECT from_key, to_name FROM name_fixes').all();
  return new Map(results.map((r) => [r.from_key, r.to_name]));
}

// '' when both sides are on file, else 'front', 'back' or 'both'.
export function missingSides(onFile, student) {
  const has = onFile.get(matchKey(student)) || new Set();
  const front = !has.has('front');
  const back = !has.has('back');
  return front && back ? 'both' : front ? 'front' : back ? 'back' : '';
}

// "07:30" -> "7:30 am"
export const niceTime = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};

// The ping an instructor gets: lesson times and sides only, never a name.
export function pingText(items) {
  const sides = { both: 'front and back', front: 'front', back: 'back' };
  const parts = items.map((i) => `${niceTime(i.start)} (${sides[i.missing]})`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return `Permit photos still needed for today's ${parts.length > 1 ? 'lessons at' : 'lesson at'} ${list}. Tap Permit on the lesson screen.`;
}

// ---------- the notification hook ----------
// One ping to every phone the instructor turned pings on for. Returns how many phones it reached (0 when
// they haven't turned pings on, or the server has no push key: the alert is still recorded either way).
// Swap or extend this (email, SMS, a TDS message) without touching the check itself.
export async function notifyInstructor(env, accountId, items) {
  const sessions = (await env.DB.prepare('SELECT id, push FROM sessions WHERE account_id = ? AND push IS NOT NULL').bind(accountId).all()).results;
  if (!sessions.length) return 0;
  return sendPush(env, sessions.map((s) => ({ table: 'sessions', id: s.id, push: s.push, accountId })),
    { body: pingText(items), url: './#/permit', tag: 'permit-photos' }, { actor: 'server', action: 'permit-ping' });
}

// ---------- import ----------

export async function importSchedule(env, who, input, now) {
  requireStaff(who);
  const raw = typeof input.text === 'string' ? input.text : '';
  if (!raw.trim()) throw new Refusal(400, 'Choose the schedule export file first.');
  if (raw.length > MAX_TEXT) throw new Refusal(413, 'That file is too big (1 MB at most). Export a week or two at a time.');
  let parsed;
  try {
    parsed = parseSchedule(String(input.format || ''), raw);
  } catch (err) {
    if (err instanceof ScheduleFormatError) throw new Refusal(400, err.message);
    throw err;
  }
  const { lessons, skipped } = parsed;
  if (!lessons.length) throw new Refusal(400, `No lessons found in that file${skipped.length ? ` (${skipped.length} lines couldn't be read)` : ''}. Is it the right format?`);
  const accounts = (await env.DB.prepare("SELECT id, name, username FROM accounts WHERE status = 'active'").all()).results;
  const days = [...new Set(lessons.map((l) => l.date))].sort();
  const fixes = await nameFixes(env);
  const rows = [];
  const seen = new Set();
  for (const l of lessons) {
    // The same lesson keeps the same id when the schedule is imported again, so it isn't pinged twice
    // (from the export's own spelling, so a spelling fixed from a permit doesn't change it).
    const id = (await sha256(`${l.date}|${l.start}|${plainKey(l.instructor)}|${matchKey(l.student)}`)).slice(0, 32);
    if (seen.has(id)) continue;
    seen.add(id);
    const student = fixes.get(matchKey(l.student)) || l.student;
    rows.push({ id, day: l.date, start: l.start, instructor: l.instructor, account_id: matchInstructor(accounts, l.instructor), student, student_ref: l.studentRef || null });
  }
  const source = String(input.format);
  // Two statements in one transaction, whatever the file's size (D1's free plan allows 50 queries a request).
  await env.DB.batch([
    env.DB.prepare('DELETE FROM lessons WHERE day IN (SELECT value FROM json_each(?))').bind(JSON.stringify(days)),
    env.DB.prepare(`INSERT OR REPLACE INTO lessons (id, day, start, instructor, account_id, student, student_ref, source, imported_at, imported_by)
      SELECT json_extract(value, '$.id'), json_extract(value, '$.day'), json_extract(value, '$.start'), json_extract(value, '$.instructor'),
        json_extract(value, '$.account_id'), json_extract(value, '$.student'), json_extract(value, '$.student_ref'), ?, ?, ?
      FROM json_each(?)`).bind(source, now, who.account.id, JSON.stringify(rows)),
  ]);
  const unmatched = [...new Set(rows.filter((r) => !r.account_id).map((r) => r.instructor))].sort();
  await log(env, now, who.account.id, 'schedule-import', source, `${rows.length} lessons, ${days[0]} to ${days.at(-1)}, ${skipped.length} skipped`);
  return { lessons: rows.length, from: days[0], to: days.at(-1), days: days.length, skipped, unmatchedInstructors: unmatched };
}

export const formats = () => ({ formats: Object.values(ADAPTERS).map((a) => ({ id: a.id, label: a.label })) });

// ---------- the morning check ----------

// `notify` is the hook above; tests and other callers may pass their own.
// The cron pings each lesson once, ever. `force` (an admin pressing Run today's check) pings every
// instructor with a lesson still missing photos again, even if it was already flagged; lessons the office
// resolved by hand are never pinged.
export async function dailyCheck(env, now, { day = azDay(now), notify = notifyInstructor, force = false } = {}) {
  const lessons = (await env.DB.prepare('SELECT id, start, account_id, student FROM lessons WHERE day = ? ORDER BY start').bind(day).all()).results;
  const summary = { day, lessons: lessons.length, missing: 0, newAlerts: 0, instructorsPinged: 0, phonesReached: 0, unmatched: 0 };
  if (force) Object.assign(summary, { repeat: true, lessonsPinged: 0, instructorsNoPings: 0 });
  if (!lessons.length) return summary;
  const onFile = await sidesOnFile(env);
  const flagged = (await env.DB.prepare('SELECT lesson_id, resolved_at FROM permit_alerts WHERE day = ?').bind(day).all()).results;
  const done = new Set(flagged.map((r) => r.lesson_id));
  const resolved = new Set(flagged.filter((r) => r.resolved_at).map((r) => r.lesson_id));
  const missing = lessons.map((l) => ({ ...l, missing: missingSides(onFile, l.student) })).filter((l) => l.missing);
  summary.missing = missing.length;
  const fresh = missing.filter((l) => !done.has(l.id));
  const toPing = force ? missing.filter((l) => !resolved.has(l.id)) : fresh;
  if (!toPing.length) return summary;
  const byAccount = new Map();
  for (const l of toPing) {
    if (!l.account_id) { summary.unmatched += 1; continue; }
    if (!byAccount.has(l.account_id)) byAccount.set(l.account_id, []);
    byAccount.get(l.account_id).push(l);
  }
  const reached = new Map();
  for (const [accountId, items] of byAccount) {
    let n = 0;
    try {
      n = await notify(env, accountId, items);
    } catch (err) {
      console.error('permit ping failed:', err?.message || err); // never stops the others or the record
    }
    reached.set(accountId, n);
    summary.instructorsPinged += n > 0 ? 1 : 0;
    summary.phonesReached += n;
    if (force) {
      if (n > 0) summary.lessonsPinged += items.length;
      else summary.instructorsNoPings += 1;
    }
  }
  const rows = fresh.map((l) => ({ lesson_id: l.id, account_id: l.account_id, missing: l.missing, pinged: reached.get(l.account_id) || 0 }));
  if (rows.length) {
    await env.DB.prepare(`INSERT OR IGNORE INTO permit_alerts (lesson_id, day, account_id, missing, pinged, checked_at)
      SELECT json_extract(value, '$.lesson_id'), ?, json_extract(value, '$.account_id'), json_extract(value, '$.missing'), json_extract(value, '$.pinged'), ?
      FROM json_each(?)`).bind(day, now, JSON.stringify(rows)).run();
  }
  summary.newAlerts = rows.length;
  // A repeat ping on an already-flagged lesson: keep the flag, note the phones it reached this time.
  const repeats = toPing.filter((l) => done.has(l.id) && reached.get(l.account_id) > 0).map((l) => ({ id: l.id, n: reached.get(l.account_id) }));
  if (repeats.length) {
    await env.DB.prepare(`UPDATE permit_alerts SET pinged = MAX(pinged, (SELECT json_extract(j.value, '$.n') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = permit_alerts.lesson_id))
      WHERE lesson_id IN (SELECT json_extract(value, '$.id') FROM json_each(?1))`).bind(JSON.stringify(repeats)).run();
  }
  return summary;
}

// An admin running the same check by hand (Settings > Permits > Run today's check): pings every time.
export async function runCheckNow(env, who, now) {
  requireStaff(who);
  const summary = await dailyCheck(env, now, { force: true });
  await log(env, now, who.account.id, 'permit-check', summary.day,
    `${summary.missing} missing, ${summary.newAlerts} new, ${summary.instructorsPinged} instructors pinged, ${summary.phonesReached} phones (by hand)`);
  return summary;
}

// Daily clean-up: the schedule is a working copy, not a record.
export function cleanUpStatements(env, now) {
  const cutoff = azDay(now, -KEEP_DAYS);
  return [
    env.DB.prepare('DELETE FROM lessons WHERE day < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM permit_alerts WHERE day < ?').bind(cutoff),
    // Unmatched-permit notes the office has handled go after 90 days (open ones stay until handled).
    env.DB.prepare('DELETE FROM unmatched_permits WHERE resolved_at IS NOT NULL AND resolved_at < ?').bind(now - 90 * DAY),
  ];
}

// ---------- admins: who's missing ----------

// range 'today' or 'week' (today and the next 6 days). q: part of the student's name (optional).
export async function missingList(env, who, url, now) {
  requireStaff(who);
  const range = url.searchParams.get('range') === 'week' ? 'week' : 'today';
  const from = azDay(now);
  const to = azDay(now, range === 'week' ? 6 : 0);
  const q = plainKey(String(url.searchParams.get('q') || '').slice(0, 80));
  const mq = matchKey(q);
  const wanted = (name) => !q || plainKey(name).includes(q) || (mq && matchKey(name).includes(mq));
  const { results: lessons } = await env.DB.prepare(`SELECT l.id, l.day, l.start, l.instructor, l.account_id, l.student, l.student_ref, l.source,
      a.name AS account_name, pa.pinged, pa.checked_at
    FROM lessons l LEFT JOIN accounts a ON a.id = l.account_id LEFT JOIN permit_alerts pa ON pa.lesson_id = l.id
    WHERE l.day BETWEEN ? AND ? ORDER BY l.day, l.start`).bind(from, to).all();
  const onFile = await sidesOnFile(env);
  const byStudent = new Map();
  for (const l of lessons) {
    const missing = missingSides(onFile, l.student);
    if (!missing) continue;
    if (!wanted(l.student)) continue;
    const k = matchKey(l.student);
    if (!byStudent.has(k)) byStudent.set(k, { student: l.student, ref: l.student_ref || '', missing, lessons: [] });
    const sample = l.source === 'sample';
    byStudent.get(k).lessons.push({
      day: l.day, start: l.start, instructor: sample ? l.instructor : l.account_name || l.instructor, matched: !!l.account_id,
      checked: !!l.checked_at, pinged: l.pinged || 0, ...(sample ? { sample: true } : {}),
    });
  }
  const students = [...byStudent.values()];
  const last = await env.DB.prepare("SELECT imported_at, source FROM lessons WHERE source != 'sample' ORDER BY imported_at DESC LIMIT 1").first();
  const sampleLessons = (await env.DB.prepare("SELECT COUNT(*) AS n FROM lessons WHERE source = 'sample'").first())?.n || 0;
  await log(env, now, who.account.id, 'permit-missing', range, `${students.length} students${q ? ', searched' : ''}`);
  return { range, from, to, lessonsInRange: lessons.length, students, sampleLessons, lastImport: last ? { at: last.imported_at, source: last.source } : null };
}
