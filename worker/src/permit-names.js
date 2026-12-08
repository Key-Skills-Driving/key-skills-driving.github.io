// Permit names (v3.26.0): when the name read off a permit's barcode isn't the name on file.
//
// 1. "Fix spelling on file?" (POST /permits/fix-name): the instructor matched the permit to one of their own
//    lessons whose name is spelled differently ("Ava Ngyuen" on the schedule, NGUYEN on the permit) and chose
//    the permit's spelling. The permit record, older records under the old spelling, and the coming lessons
//    take it; the old spelling, who and when are kept (students.name_was / name_fixed_by / name_fixed_at and
//    name_fixes), and later schedule imports get the permit's spelling too until the office fixes it in TDS.
// 2. No match (POST /permits/unmatched): the permit's name fits none of their lessons, not even closely, and
//    they confirmed it. A permit record is made under the permit's name and a note for the office records the
//    name, the instructor, the time and their lesson nearest that time. Admins and the office see them
//    (GET /admin/permits/unmatched) and mark them handled.
// Only the name ever comes from the card: never the address, date of birth or licence number.
import { Refusal, text, randomHex } from './util.js';
import { log } from './accounts.js';
import { requireAccount, requireStaff, newStudent, NEW_STUDENT_WINDOW } from './permits.js';
import { azDay, matchKey } from './schedule.js';

const ID = /^[a-f0-9]{32}$/;
const nameKey = (name) => name.toLowerCase().replace(/\s+/g, ' ').trim();
const cleanName = (v) => text(v, 80, "student's name").replace(/\s+/g, ' ');
const azClock = (now) => new Date(now - 7 * 3600e3).toISOString().slice(11, 16); // 'HH:MM' in Arizona
const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// The permit record the instructor just started (theirs, within a day) gets the permit's spelling.
export async function fixName(env, who, input, now) {
  requireAccount(who);
  const studentId = String(input.studentId || '');
  const name = cleanName(input.name);
  if (name.length < 2) throw new Refusal(400, "Type the student's full name.");
  const student = ID.test(studentId) ? await env.DB.prepare('SELECT name, created_by, created_at FROM students WHERE id = ?').bind(studentId).first() : null;
  if (!student || student.created_by !== who.account.id || now - student.created_at > NEW_STUDENT_WINDOW) {
    throw new Refusal(404, 'That permit record is closed. Ask the office to fix the spelling.');
  }
  const old = student.name;
  const fromKey = matchKey(old);
  const toKey = matchKey(name);
  if (fromKey === toKey) return { name: old, lessons: 0, changed: false };
  // Only a name on the instructor's own schedule this week can be respelled, never anyone else's.
  const today = azDay(now);
  const { results: coming } = await env.DB.prepare('SELECT id, student, account_id FROM lessons WHERE day >= ? ORDER BY day LIMIT 5000').bind(today).all();
  const theirs = coming.filter((l) => matchKey(l.student) === fromKey);
  if (!theirs.some((l) => l.account_id === who.account.id && l.id)) {
    throw new Refusal(404, "That name isn't on your schedule this week. Ask the office to fix the spelling.", 'no-lesson');
  }
  await env.DB.batch([
    // This record, and any older permit record under the old spelling.
    env.DB.prepare(`UPDATE students SET name = ?, name_key = ?, name_was = COALESCE(name_was, name), name_fixed_by = ?, name_fixed_at = ?
      WHERE id = ? OR name_key = ?`).bind(name, nameKey(name), who.account.id, now, studentId, nameKey(old)),
    // The coming lessons with that name (every instructor's: it's the same student). Ids stay as they were.
    env.DB.prepare('UPDATE lessons SET student = ? WHERE id IN (SELECT value FROM json_each(?))').bind(name, JSON.stringify(theirs.map((l) => l.id))),
    // Remembered for later imports; an earlier fix that led to the old spelling now leads here.
    env.DB.prepare('UPDATE name_fixes SET to_name = ?, to_key = ? WHERE to_key = ?').bind(name, toKey, fromKey),
    env.DB.prepare(`INSERT INTO name_fixes (from_key, from_name, to_name, to_key, student_id, fixed_by, fixed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(from_key) DO UPDATE SET from_name = excluded.from_name, to_name = excluded.to_name, to_key = excluded.to_key,
        student_id = excluded.student_id, fixed_by = excluded.fixed_by, fixed_at = excluded.fixed_at`)
      .bind(fromKey, old, name, toKey, studentId, who.account.id, now),
    env.DB.prepare('DELETE FROM name_fixes WHERE from_key = to_key'),
  ]);
  await log(env, now, who.account.id, 'permit-name-fix', studentId, `${theirs.length} lessons`);
  return { name, lessons: theirs.length, changed: true };
}

// A permit whose name fits none of the instructor's lessons: a record under the permit's name, and a note
// for the office with the instructor's lesson nearest now (today), if they have one.
export async function unmatched(env, who, input, now) {
  requireAccount(who);
  const name = cleanName(input.name);
  if (name.length < 2) throw new Refusal(400, "Type the student's full name.");
  const { results } = await env.DB.prepare('SELECT id, start, student FROM lessons WHERE account_id = ? AND day = ? LIMIT 50')
    .bind(who.account.id, azDay(now)).all();
  const at = minutes(azClock(now));
  const lesson = results.sort((a, b) => Math.abs(minutes(a.start) - at) - Math.abs(minutes(b.start) - at))[0] || null;
  const studentId = await newStudent(env, who, name, now, 'unmatched');
  const id = randomHex(16);
  await env.DB.prepare(`INSERT INTO unmatched_permits (id, name, account_id, student_id, lesson_id, lesson_day, lesson_start, lesson_student, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, name, who.account.id, studentId, lesson?.id || null, lesson ? azDay(now) : null, lesson?.start || null, lesson?.student || null, now).run();
  await log(env, now, who.account.id, 'permit-unmatched', id, lesson ? 'nearest lesson today' : 'no lesson today');
  return { studentId };
}

// Admins and the office: open unmatched permits (and the last 20 handled), plus recent spelling fixes.
export async function unmatchedList(env, who, now, email = '') {
  requireStaff(who);
  const cols = `u.id, u.name, u.student_id, u.lesson_day, u.lesson_start, u.lesson_student, u.at, u.resolved_at,
      a.name AS instructor, r.name AS resolved_name`;
  const from = 'FROM unmatched_permits u LEFT JOIN accounts a ON a.id = u.account_id LEFT JOIN accounts r ON r.id = u.resolved_by';
  const open = (await env.DB.prepare(`SELECT ${cols} ${from} WHERE u.resolved_at IS NULL ORDER BY u.at DESC LIMIT 200`).all()).results;
  const done = (await env.DB.prepare(`SELECT ${cols} ${from} WHERE u.resolved_at IS NOT NULL ORDER BY u.resolved_at DESC LIMIT 20`).all()).results;
  const fixes = (await env.DB.prepare(`SELECT f.from_name, f.to_name, f.fixed_at, a.name AS by_name FROM name_fixes f
      LEFT JOIN accounts a ON a.id = f.fixed_by ORDER BY f.fixed_at DESC LIMIT 50`).all()).results;
  const view = (u) => ({
    id: u.id, name: u.name, studentId: u.student_id || '', instructor: u.instructor || '', at: u.at,
    lesson: u.lesson_day ? { day: u.lesson_day, start: u.lesson_start, student: u.lesson_student } : null,
    resolved: u.resolved_at ? { by: u.resolved_name || '', at: u.resolved_at } : null,
  });
  await log(env, now, who.account.id, 'permit-unmatched-list', '', `${open.length} open${email ? `, ${email}` : ''}`);
  return {
    open: open.map(view),
    handled: done.map(view),
    fixes: fixes.map((f) => ({ from: f.from_name, to: f.to_name, by: f.by_name || '', at: f.fixed_at })),
  };
}

// Mark one handled (or, with undo, open again). Who and when are kept.
export async function resolveUnmatched(env, who, input, now, email = '') {
  requireStaff(who);
  const id = String(input.id || '');
  const undo = !!input.undo;
  const row = ID.test(id) ? await env.DB.prepare('SELECT id FROM unmatched_permits WHERE id = ?').bind(id).first() : null;
  if (!row) throw new Refusal(404, 'That note is no longer on file.');
  await env.DB.prepare('UPDATE unmatched_permits SET resolved_by = ?, resolved_at = ? WHERE id = ?')
    .bind(undo ? null : who.account.id, undo ? null : now, id).run();
  await log(env, now, who.account.id, undo ? 'permit-unmatched-reopen' : 'permit-unmatched-resolve', id, email);
  return { id, resolved: undo ? null : { by: who.account.name, at: now } };
}
