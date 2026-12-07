// Schedule import adapters: turn an export file from the school's scheduling system (TDS) into lesson rows.
//
// THE ADAPTER INTERFACE (all an adapter has to do):
//   { id: 'short-name', label: 'Shown to admins', parse(text) -> rows }
//   text: the whole export file as text (CSV, TSV, whatever the system writes).
//   rows: [{ date: 'YYYY-MM-DD', start: 'HH:MM' (24-hour, Arizona time), instructor: 'First Last',
//            student: 'First Last', studentRef?: 'the export's own student id', line?: source line number }]
//   A row the adapter can't make sense of can still be returned as it is (or with { error: 'why' }):
//   cleanRows() below checks every field and reports the bad ones to the admin by line number instead
//   of failing the whole import. Throw ScheduleFormatError for a file that isn't this format at all.
//
// To plug in the real TDS export: write `tds` below the mock (csvRows, usDate and clockTime will
// probably do most of it), add it to ADAPTERS, and pick it in Settings > Permits > Import schedule.
// Nothing else changes: the import, the morning check and the admin list only ever see rows.

export class ScheduleFormatError extends Error {}

// ---------- helpers for adapters ----------

// RFC 4180-style CSV: quoted fields, "" inside quotes, commas and newlines inside quotes. Returns
// [{ line, cells }] with the 1-based line each record starts on; blank lines are skipped.
export function csvRows(text, sep = ',') {
  const out = [];
  let cells = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let startLine = 1;
  const s = String(text).replace(/^﻿/, ''); // Excel's byte-order mark
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i += 1; }
      else if (c === '"') quoted = false;
      else { if (c === '\n') line += 1; cell += c; }
    } else if (c === '"') quoted = true;
    else if (c === sep) { cells.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i += 1;
      cells.push(cell);
      if (cells.some((x) => x.trim())) out.push({ line: startLine, cells: cells.map((x) => x.trim()) });
      cells = [];
      cell = '';
      line += 1;
      startLine = line;
    } else cell += c;
  }
  cells.push(cell);
  if (cells.some((x) => x.trim())) out.push({ line: startLine, cells: cells.map((x) => x.trim()) });
  return out;
}

// 12/7/2026 or 12/07/2026 -> 2026-12-07 ('' if not a date like that).
export function usDate(v) {
  const m = String(v).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : '';
}

// 7:30 AM, 1:30 pm, 13:30 -> 07:30, 13:30, 13:30 ('' if not a time).
export function clockTime(v) {
  const m = String(v).trim().match(/^(\d{1,2}):(\d{2})\s*([AaPp])?\.?[Mm]?\.?$/);
  if (!m) return '';
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = m[3]?.toLowerCase();
  if (ap) {
    if (h < 1 || h > 12) return '';
    h = (h % 12) + (ap === 'p' ? 12 : 0);
  }
  if (h > 23 || min > 59) return '';
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

// "Rivera, Pat" -> "Pat Rivera"; "Pat Rivera" stays.
export function firstLast(v) {
  const s = String(v).replace(/\s+/g, ' ').trim();
  const m = s.match(/^([^,]+),\s*(.+)$/);
  return m ? `${m[2]} ${m[1]}` : s;
}

// ---------- the adapters ----------

// Mock: the made-up export in worker/mock/tds-schedule-mock.csv, shaped like a typical agenda export.
// Header: Date,Start Time,End Time,Instructor,Student,Student ID,Lesson,Vehicle (any order, matched by name).
const mock = {
  id: 'mock',
  label: 'Mock TDS export (test data)',
  parse(text) {
    const records = csvRows(text);
    if (!records.length) return [];
    const header = records[0].cells.map((h) => h.toLowerCase());
    const col = (name) => header.indexOf(name);
    const need = ['date', 'start time', 'instructor', 'student'];
    const missing = need.filter((n) => col(n) < 0);
    if (missing.length) throw new ScheduleFormatError(`This file has no ${missing.join(', ')} column. Is it the right export?`);
    return records.slice(1).map(({ line, cells }) => ({
      line,
      date: usDate(cells[col('date')] || ''),
      start: clockTime(cells[col('start time')] || ''),
      instructor: firstLast(cells[col('instructor')] || ''),
      student: firstLast(cells[col('student')] || ''),
      studentRef: col('student id') >= 0 ? cells[col('student id')] || '' : '',
    }));
  },
};

export const ADAPTERS = { mock };

// ---------- checking what an adapter gave back ----------

export const MAX_ROWS = 3000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const realDate = (d) => {
  const t = DATE.test(d) ? new Date(`${d}T00:00:00Z`) : null;
  return !!t && !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
};
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// Splits an adapter's rows into good lessons and skipped lines (with why), whatever the adapter.
export function cleanRows(rows) {
  const lessons = [];
  const skipped = [];
  for (const [i, r] of (Array.isArray(rows) ? rows : []).entries()) {
    const line = Number.isInteger(r?.line) ? r.line : i + 1;
    const row = { date: clean(r?.date, 10), start: clean(r?.start, 5), instructor: clean(r?.instructor, 80), student: clean(r?.student, 80), studentRef: clean(r?.studentRef, 40) };
    const why = r?.error ? String(r.error).slice(0, 80)
      : !realDate(row.date) ? 'no date'
        : !TIME.test(row.start) ? 'no start time'
          : row.instructor.length < 2 ? 'no instructor'
            : row.student.length < 2 ? 'no student'
              : '';
    if (why) skipped.push({ line, why });
    else lessons.push(row);
  }
  return { lessons, skipped };
}

// The one entry point: file text + adapter id -> { lessons, skipped }.
export function parseSchedule(format, text) {
  const adapter = Object.hasOwn(ADAPTERS, format) ? ADAPTERS[format] : null;
  if (!adapter) throw new ScheduleFormatError(`Unknown schedule format "${String(format).slice(0, 20)}".`);
  const { lessons, skipped } = cleanRows(adapter.parse(String(text)));
  if (lessons.length > MAX_ROWS) throw new ScheduleFormatError(`That's more than ${MAX_ROWS} lessons. Export a week or two at a time.`);
  return { lessons, skipped };
}
