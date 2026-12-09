// Office portal: permit export and "wipe test data".
//
// Export (GET /office/export?from=&to=, staff): the permit records captured in a date range (Arizona days),
// with what the portal needs for its review table, the spreadsheet and the zip. The zip itself is built in
// the office PC's browser (public/portal/export-zip.js), which fetches each photo through the existing
// photo route: a Worker building a zip of hundreds of photos would run into the free plan's CPU time,
// memory and subrequest limits. Nothing is deleted or changed by an export; the 3-year deletion goes on as
// before (students.delete_on). Logged as portal-export (range and count, never names).
//
// Wipe (master admin only): clears every permit record, photo row, unmatched permit, spelling fix and
// missing-photo flag, then deletes the photo files in R2 1,000 at a time (the portal repeats the call until
// `done`). Accounts, phones, settings, the lesson schedule and the access log stay.
import { Refusal } from './util.js';
import { log } from './accounts.js';
import { requireStaff, requireAccount } from './permits.js';
import { matchKey } from './schedule.js';

const DAY = 864e5;
const AZ_OFFSET = 7 * 3600e3; // Arizona keeps MST (UTC-7) all year
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_RANGE_DAYS = 400;
export const MAX_EXPORT = 2000; // records per export; a longer list asks for a shorter range
export const WIPE_TABLES = ['permits', 'students', 'unmatched_permits', 'name_fixes', 'permit_alerts'];
const azDay = (ms) => new Date(ms - AZ_OFFSET).toISOString().slice(0, 10);
const dayStart = (day) => Date.parse(`${day}T00:00:00Z`) + AZ_OFFSET;
const validDay = (d) => DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

// The records in the range: started, or with a photo sent, on any day from `from` to `to` (both included).
export async function exportList(env, who, url, now, email) {
  requireStaff(who);
  const from = url.searchParams.get('from') || '';
  const to = url.searchParams.get('to') || '';
  if (!validDay(from) || !validDay(to)) throw new Refusal(400, 'Pick a start and an end date.');
  if (from > to) throw new Refusal(400, 'The start date is after the end date.');
  if ((Date.parse(to) - Date.parse(from)) / DAY >= MAX_RANGE_DAYS) throw new Refusal(400, `Pick ${MAX_RANGE_DAYS} days or fewer.`);
  const start = dayStart(from);
  const end = dayStart(to) + DAY;

  const rows = (await env.DB.prepare(`SELECT s.id, s.name, s.created_at, s.course_completed, s.delete_on, a.name AS by_name
      FROM students s LEFT JOIN accounts a ON a.id = s.created_by
      WHERE (s.created_at >= ?1 AND s.created_at < ?2)
         OR EXISTS (SELECT 1 FROM permits p WHERE p.student_id = s.id AND p.uploaded_at >= ?1 AND p.uploaded_at < ?2)
      ORDER BY s.name_key, s.created_at LIMIT ?3`).bind(start, end, MAX_EXPORT + 1).all()).results;
  const truncated = rows.length > MAX_EXPORT;
  const list = rows.slice(0, MAX_EXPORT);

  // Newest photo of each side (a retake adds a row; the newest is the one that counts, as everywhere else).
  const photos = new Map();
  if (list.length) {
    const { results } = await env.DB.prepare(`SELECT p.id, p.student_id, p.side, p.bytes, p.uploaded_at, p.verified_at, u.name AS by_name
        FROM permits p LEFT JOIN accounts u ON u.id = p.uploaded_by
        WHERE p.student_id IN (SELECT value FROM json_each(?)) ORDER BY p.uploaded_at DESC`).bind(JSON.stringify(list.map((s) => s.id))).all();
    for (const p of results) {
      const m = photos.get(p.student_id) || {};
      if (!m[p.side]) m[p.side] = { id: p.id, bytes: p.bytes, uploadedAt: p.uploaded_at, by: p.by_name || '', verified: !!p.verified_at };
      photos.set(p.student_id, m);
    }
  }

  // Lessons in the range for the same name (the schedule keeps only the last 14 days, so older ranges have none).
  const lessons = (await env.DB.prepare(`SELECT l.day, l.start, l.student, l.instructor, l.source, a.name AS account_name
      FROM lessons l LEFT JOIN accounts a ON a.id = l.account_id WHERE l.day BETWEEN ? AND ? ORDER BY l.day, l.start`).bind(from, to).all()).results;
  const byName = new Map();
  for (const l of lessons) {
    const k = matchKey(l.student);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push({ day: l.day, start: l.start, instructor: l.source === 'sample' ? l.instructor : l.account_name || l.instructor });
  }

  const students = list.map((s) => {
    const p = photos.get(s.id) || {};
    return {
      id: s.id, name: s.name, startedAt: s.created_at, startedDay: azDay(s.created_at), by: s.by_name || '',
      completed: s.course_completed || '', deleteOn: s.delete_on || '',
      front: p.front || null, back: p.back || null,
      lessons: byName.get(matchKey(s.name)) || [],
    };
  });
  const totalBytes = students.reduce((n, s) => n + (s.front?.bytes || 0) + (s.back?.bytes || 0), 0);
  await log(env, now, who.account.id, 'portal-export', `${from}..${to}`, `${students.length} records${truncated ? ' (cut short)' : ''}, ${email}`);
  return { from, to, today: azDay(now), students, truncated, max: MAX_EXPORT, totalBytes, lessonsKeptFrom: azDay(now - 14 * DAY) };
}

// ---------- wipe test data ----------

function requireMaster(who) {
  requireAccount(who);
  if (who.account.role !== 'owner') throw new Refusal(403, 'Only the master admin can wipe permit data.', 'not-master');
}

async function counts(env) {
  const out = {};
  for (const t of WIPE_TABLES) out[t] = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n;
  return out;
}

// What a wipe would remove (shown before the typed confirmation).
export async function wipeCounts(env, who) {
  requireMaster(who);
  const listed = env.PERMITS ? await env.PERMITS.list({ prefix: 'p/', limit: 1000 }) : { objects: [], truncated: false };
  return { ...(await counts(env)), files: listed.objects.length, moreFiles: !!listed.truncated };
}

// One round: the D1 rows go (the first round empties them; later rounds find nothing), then up to 1,000
// photo files. The bucket itself is listed, not D1, so files left by an interrupted wipe still go.
export async function wipe(env, who, input, now, email) {
  requireMaster(who);
  if (input.confirm !== 'WIPE') throw new Refusal(400, 'Type WIPE to confirm.', 'confirm');
  if (!env.PERMITS) throw new Refusal(503, "Permit photos aren't set up on the school server yet.");
  const before = await counts(env);
  await env.DB.batch(WIPE_TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  const listed = await env.PERMITS.list({ prefix: 'p/', limit: 1000 });
  const keys = listed.objects.map((o) => o.key);
  if (keys.length) await env.PERMITS.delete(keys);
  const done = !listed.truncated;
  const rows = Object.values(before).reduce((a, b) => a + b, 0);
  if (rows || keys.length) {
    await log(env, now, who.account.id, 'permit-wipe', done ? 'done' : 'more',
      `${WIPE_TABLES.map((t) => `${t} ${before[t]}`).join(', ')}, files ${keys.length}, ${email}`);
  }
  return { done, removed: before, files: keys.length };
}
