// A sample schedule for admins to try the missing-permit-photo screens before a real TDS export exists
// (Settings > Permits > Load sample schedule). It is the mock export (worker/mock/tds-schedule-mock.csv,
// fake names) moved so its first day is today. Sample lessons are marked source = 'sample' and removed with
// Clear sample schedule; loading never touches imported lessons.
// Pings: Pat Rivera's sample lessons go to the admin who loaded the sample, so Run today's check (and the
// 3:17 am check) can ping that admin's own phone. No other sample lesson is matched to any account, so no
// real instructor is ever pinged about fake students.
import SAMPLE_CSV from '../mock/tds-schedule-mock.csv';
import { sha256 } from './util.js';
import { log } from './accounts.js';
import { requireAdminAccount } from './permits.js';
import { parseSchedule } from './schedule-adapters.js';
import { azDay, matchKey } from './schedule.js';

export const SAMPLE_SOURCE = 'sample';
const SAMPLE_FIRST_DAY = '2026-12-07'; // the mock file's first day
const YOUR_INSTRUCTOR = 'Pat Rivera'; // these lessons are assigned to the admin who loads the sample
const DAY = 864e5;

const shiftDay = (day, by) => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY).toISOString().slice(0, 10);

const clearStatements = (env) => [
  env.DB.prepare("DELETE FROM permit_alerts WHERE lesson_id IN (SELECT id FROM lessons WHERE source = 'sample')"),
  env.DB.prepare("DELETE FROM lessons WHERE source = 'sample'"),
];

export async function loadSample(env, who, now) {
  requireAdminAccount(who);
  const { lessons } = parseSchedule('mock', SAMPLE_CSV);
  const by = Math.round((Date.parse(`${azDay(now)}T00:00:00Z`) - Date.parse(`${SAMPLE_FIRST_DAY}T00:00:00Z`)) / DAY);
  const rows = [];
  for (const l of lessons) {
    const day = shiftDay(l.date, by);
    const mine = l.instructor === YOUR_INSTRUCTOR;
    rows.push({
      id: (await sha256(`sample|${day}|${l.start}|${l.instructor}|${matchKey(l.student)}`)).slice(0, 32),
      day, start: l.start, instructor: `${l.instructor} (sample)`, account_id: mine ? who.account.id : null,
      student: l.student, student_ref: l.studentRef || null,
    });
  }
  const days = [...new Set(rows.map((r) => r.day))].sort();
  await env.DB.batch([
    ...clearStatements(env),
    env.DB.prepare(`INSERT OR REPLACE INTO lessons (id, day, start, instructor, account_id, student, student_ref, source, imported_at, imported_by)
      SELECT json_extract(value, '$.id'), json_extract(value, '$.day'), json_extract(value, '$.start'), json_extract(value, '$.instructor'),
        json_extract(value, '$.account_id'), json_extract(value, '$.student'), json_extract(value, '$.student_ref'), ?, ?, ?
      FROM json_each(?)`).bind(SAMPLE_SOURCE, now, who.account.id, JSON.stringify(rows)),
  ]);
  await log(env, now, who.account.id, 'schedule-sample', 'load', `${rows.length} lessons, ${days[0]} to ${days.at(-1)}`);
  return {
    lessons: rows.length, from: days[0], to: days.at(-1),
    yours: rows.filter((r) => r.account_id).length,
  };
}

export async function clearSample(env, who, now) {
  requireAdminAccount(who);
  const res = await env.DB.batch(clearStatements(env));
  const removed = res[1]?.meta?.changes ?? 0;
  await log(env, now, who.account.id, 'schedule-sample', 'clear', `${removed} lessons removed`);
  return { removed };
}
