// Permit photos (plans/permit-photos.md, Part 2, piece 2a).
//
// An instructor types the student's name, then sends the front and the back of the permit, each as the
// raw JPEG bytes the app's in-app camera made. The photos go to the private R2 bucket ksds-permits
// (binding PERMITS) under random keys; the name goes only into D1 `students`. Instructors can upload but
// never list or view anything, not even what they sent. Admins search by name and view photos through
// this worker; every search and every view is written to access_log. Photos never go to an AI service.
// Signed-in accounts only (no old-style phone secrets).
import { Refusal, text, randomHex } from './util.js';
import { log } from './accounts.js';

export const MAX_BYTES = 1.5 * 1024 * 1024; // 1.5 MB; the app's 1600 px, quality 0.8 photos are ~0.2-0.5 MB
export const DAILY_UPLOADS = 40; // sides per account per 24 hours (20 students)
export const NEW_STUDENT_WINDOW = 24 * 60 * 60e3; // the instructor who started a record can add its sides this long
const SIDES = new Set(['front', 'back']);
const ID = /^[a-f0-9]{32}$/;

const isAdmin = (who) => who.account.role === 'admin' || who.account.role === 'owner';
const nameKey = (name) => name.toLowerCase().replace(/\s+/g, ' ').trim();

export function requireAccount(who) {
  if (who.kind !== 'account') throw new Refusal(401, 'Permit photos need your own account. Sign in with it first.', 'signed-out');
}

export function requireAdminAccount(who) {
  requireAccount(who);
  if (!isAdmin(who)) throw new Refusal(403, 'Only an admin can do that.');
}

// Admins or office accounts (the PC portal). Office accounts only ever reach portal routes (index.js).
export const isStaff = (who) => who?.kind === 'account' && (isAdmin(who) || who.account.role === 'office');
export function requireStaff(who) {
  requireAccount(who);
  if (!isStaff(who)) throw new Refusal(403, 'Only an admin or the office can do that.');
}

// Starts one student's permit record. Always a new row: whether that name is already on file is never
// told to an instructor. Returns only the random id, used for the two uploads.
// With `lessonId` (the app matched the name read off the permit's barcode, or the instructor picked from
// their own lessons), the record takes the schedule's spelling of the name, so the morning check finds it.
// `via` says how the name was got ('barcode' | 'picked' | 'typed'); it goes to access_log only.
export async function startStudent(env, who, input, now) {
  requireAccount(who);
  let name = '';
  const lessonId = typeof input.lessonId === 'string' ? input.lessonId : '';
  if (lessonId) {
    const { from, to } = weekDays(now);
    const lesson = await env.DB.prepare('SELECT student FROM lessons WHERE id = ? AND account_id = ? AND day >= ? AND day <= ?')
      .bind(lessonId, who.account.id, from, to).first();
    if (!lesson) throw new Refusal(404, "That lesson isn't on your schedule any more. Type the student's name instead.", 'no-lesson');
    name = lesson.student.replace(/\s+/g, ' ').trim().slice(0, 80);
  } else {
    name = text(input.name, 80, "student's name").replace(/\s+/g, ' ');
  }
  if (name.length < 2) throw new Refusal(400, "Type the student's full name.");
  const via = ['barcode', 'picked', 'typed', 'close'].includes(input.via) ? input.via : '';
  return { studentId: await newStudent(env, who, name, now, [via, lessonId ? 'lesson' : ''].filter(Boolean).join(', ')) };
}

// One new permit record (also used for unmatched permits, permit-names.js). Returns its random id.
export async function newStudent(env, who, name, now, details) {
  await underDailyCap(env, who, now);
  const id = randomHex(16);
  await env.DB.prepare('INSERT INTO students (id, name, name_key, created_at, created_by) VALUES (?, ?, ?, ?, ?)')
    .bind(id, name, nameKey(name), now, who.account.id).run();
  await log(env, now, who.account.id, 'permit-student', id, details);
  return id;
}

const azToday = (now, plus = 0) => new Date(now - 7 * 3600e3 + plus * 864e5).toISOString().slice(0, 10);
const weekDays = (now) => ({ from: azToday(now), to: azToday(now, 7) });

// The signed-in instructor's OWN lessons today and the next 7 days (from the imported schedule), so the
// app can match the name read off a permit's barcode, or offer a quick pick of that day's students. Only
// their own students, never anyone else's; whether a permit is already on file is not told. Logged.
export async function myLessons(env, who, now) {
  requireAccount(who);
  const { from, to } = weekDays(now);
  const { results } = await env.DB.prepare('SELECT id, day, start, student FROM lessons WHERE account_id = ? AND day >= ? AND day <= ? ORDER BY day, start LIMIT 200')
    .bind(who.account.id, from, to).all();
  await log(env, now, who.account.id, 'permit-my-lessons', '', `${results.length} lessons`);
  return { today: from, lessons: results.map((l) => ({ id: l.id, day: l.day, start: l.start, student: l.student })) };
}

async function underDailyCap(env, who, now) {
  const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM permits WHERE uploaded_by = ? AND uploaded_at > ?')
    .bind(who.account.id, now - 24 * 60 * 60e3).first()).n;
  if (n >= DAILY_UPLOADS) throw new Refusal(429, "You've sent today's limit of permit photos. Try again tomorrow, or ask your admin.");
}

// Header blocks that can carry camera, location or editing details: APP1 (Exif / XMP), APP13 (IPTC) and
// comments. They're cut out, never refused: iPhone Safari's canvas JPEGs carry a small Exif block of their
// own, so refusing them turned away real in-app photos (v3.20.1 fix). APP0 (JFIF), APP2 (colour profile)
// and APP14 (Adobe colour transform) stay, since the picture needs them to show right.
const META_MARKERS = new Set([0xe1, 0xed, 0xfe]);

// A real JPEG: starts FF D8 FF, ends FF D9, header blocks well formed up to the image data.
// Returns { problem: '' | 'not-jpeg', bytes } with any metadata blocks removed from bytes.
export function cleanJpeg(bytes) {
  const b = new Uint8Array(bytes);
  const bad = { problem: 'not-jpeg', bytes: b };
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return bad;
  // Trailing zero bytes are allowed after the end marker, nothing else.
  let end = b.length;
  while (end > 2 && b[end - 1] === 0) end -= 1;
  if (b[end - 2] !== 0xff || b[end - 1] !== 0xd9) return bad;
  // Walk the header blocks up to the start of the image data, noting the metadata ones.
  const cut = [];
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return bad;
    const marker = b[i + 1];
    if (marker === 0xda) {
      // Start of scan: header done.
      if (!cut.length) return { problem: '', bytes: b };
      const out = new Uint8Array(b.length - cut.reduce((n, [s, e]) => n + e - s, 0));
      let from = 0;
      let at = 0;
      for (const [s, e] of cut) {
        out.set(b.subarray(from, s), at);
        at += s - from;
        from = e;
      }
      out.set(b.subarray(from), at);
      return { problem: '', bytes: out };
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2 || i + 2 + len > b.length) return bad;
    if (META_MARKERS.has(marker)) cut.push([i, i + 2 + len]);
    i += 2 + len;
  }
  return bad;
}

export const jpegProblem = (bytes) => cleanJpeg(bytes).problem;

// The body is the photo itself (Content-Type image/jpeg); the student and side come in the address.
export async function upload(env, who, request, now) {
  requireAccount(who);
  if (!env.PERMITS) throw new Refusal(503, "Permit photos aren't set up on the school server yet.");
  const url = new URL(request.url);
  const studentId = url.searchParams.get('student') || '';
  const side = url.searchParams.get('side') || '';
  if (!ID.test(studentId) || !SIDES.has(side)) throw new Refusal(400, "That photo didn't come through right. Start the permit again.");
  if ((request.headers.get('Content-Type') || '').split(';')[0].trim() !== 'image/jpeg') throw new Refusal(415, 'Only JPEG photos can be sent.', 'not-jpeg');
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > MAX_BYTES) throw new Refusal(413, 'That photo is too big (1.5 MB at most).', 'too-big');
  const raw = await readCapped(request, MAX_BYTES);
  if (!raw) throw new Refusal(413, 'That photo is too big (1.5 MB at most).', 'too-big');
  const { problem, bytes } = cleanJpeg(raw);
  if (problem) throw new Refusal(415, 'That isn\'t a JPEG photo.', 'not-jpeg');
  const student = await env.DB.prepare('SELECT created_by, created_at FROM students WHERE id = ?').bind(studentId).first();
  // Only the instructor who started the record, within a day: an id alone can't add photos to anyone.
  if (!student || student.created_by !== who.account.id || now - student.created_at > NEW_STUDENT_WINDOW) {
    throw new Refusal(404, 'That permit record is closed. Start the permit again.');
  }
  await underDailyCap(env, who, now);
  const id = randomHex(16);
  const key = `p/${randomHex(16)}.jpg`;
  await env.PERMITS.put(key, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
  try {
    await env.DB.prepare('INSERT INTO permits (id, student_id, side, r2_key, bytes, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, studentId, side, key, bytes.byteLength, who.account.id, now).run();
  } catch (err) {
    await env.PERMITS.delete(key); // no orphan photos
    throw err;
  }
  await log(env, now, who.account.id, 'permit-upload', id, side);
  return { ok: true, side };
}

// Reads the body up to `max` bytes; null if there's more (a missing or false Content-Length can't sneak past).
async function readCapped(request, max) {
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}

// Admins: students whose name contains the search (2+ letters), newest first, with their photo ids.
export async function search(env, who, url, now) {
  requireStaff(who);
  const q = nameKey(String(url.searchParams.get('q') || '').slice(0, 80));
  if (q.length < 2) throw new Refusal(400, 'Type at least 2 letters of the name.');
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const { results } = await env.DB.prepare(`SELECT s.id, s.name, s.created_at, s.course_completed, s.delete_on, a.name AS by_name,
        s.name_was, s.name_fixed_at, f.name AS fixed_name
      FROM students s LEFT JOIN accounts a ON a.id = s.created_by LEFT JOIN accounts f ON f.id = s.name_fixed_by
      WHERE s.name_key LIKE ? ESCAPE '\\' ORDER BY s.created_at DESC LIMIT 50`).bind(like).all();
  const students = [];
  for (const s of results) {
    const { results: photos } = await env.DB.prepare('SELECT id, side, uploaded_at FROM permits WHERE student_id = ? ORDER BY uploaded_at DESC')
      .bind(s.id).all();
    const newest = (side) => photos.find((p) => p.side === side) || null;
    students.push({ id: s.id, name: s.name, createdAt: s.created_at, completed: s.course_completed || '', deleteOn: s.delete_on || '', by: s.by_name || '', front: newest('front'), back: newest('back'),
      nameFix: s.name_fixed_at ? { was: s.name_was || '', by: s.fixed_name || '', at: s.name_fixed_at } : null });
  }
  await log(env, now, who.account.id, 'permit-search', '', `${results.length} found`);
  return { students };
}

// R17-5-315: permit records are kept 3 years from course completion. 'YYYY-MM-DD' + 3 years; Feb 29
// becomes Mar 1, so the date never lands early.
export function deleteOnFor(completed) {
  const [y, m, d] = completed.split('-').map(Number);
  return new Date(Date.UTC(y + 3, m - 1, d)).toISOString().slice(0, 10);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (s) => {
  const t = DATE.test(s) ? new Date(`${s}T00:00:00Z`) : null;
  return !!t && !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s;
};

// Admins: record (or clear, with '') the day a student completed the course; delete_on follows from it.
// Nothing is deleted here: the monthly deletion job (not built yet) goes by delete_on.
export async function setCompleted(env, who, input, now, { via = '' } = {}) {
  requireStaff(who);
  const id = String(input.id || '');
  const date = typeof input.date === 'string' ? input.date.trim() : '';
  if (!ID.test(id)) throw new Refusal(404, 'That permit record is no longer on file.');
  if (date && !realDate(date)) throw new Refusal(400, 'Pick the completion date.');
  const today = new Date(now - 7 * 3600e3).toISOString().slice(0, 10); // Arizona
  if (date && date > today) throw new Refusal(400, "The completion date can't be in the future.");
  const row = await env.DB.prepare('SELECT course_start FROM students WHERE id = ?').bind(id).first();
  if (!row) throw new Refusal(404, 'That permit record is no longer on file.');
  if (date && row.course_start && date < row.course_start) throw new Refusal(400, 'The completion date is before the course started.');
  const deleteOn = date ? deleteOnFor(date) : null;
  // Who set it and when stays with the record (shown in the office portal); clearing it is recorded too.
  await env.DB.prepare('UPDATE students SET course_completed = ?, delete_on = ?, completed_by = ?, completed_at = ? WHERE id = ?')
    .bind(date || null, deleteOn, who.account.id, now, id).run();
  await log(env, now, who.account.id, 'permit-completed', id, `${date || 'cleared'}${via ? `, ${via}` : ''}`);
  return { id, completed: date, deleteOn: deleteOn || '', completedBy: who.account.name, completedAt: now };
}

// Admins: one photo's bytes, never cached anywhere. Every view is logged.
export async function view(env, who, id, now) {
  requireStaff(who);
  if (!env.PERMITS) throw new Refusal(503, "Permit photos aren't set up on the school server yet.");
  const row = ID.test(id) ? await env.DB.prepare('SELECT id, r2_key, student_id, side FROM permits WHERE id = ?').bind(id).first() : null;
  if (!row) throw new Refusal(404, 'That photo is no longer on file.');
  const obj = await env.PERMITS.get(row.r2_key);
  if (!obj) throw new Refusal(404, 'That photo is no longer on file.');
  await log(env, now, who.account.id, 'permit-view', row.id, `${row.side} of ${row.student_id}`);
  return new Response(obj.body, {
    status: 200,
    headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' },
  });
}
