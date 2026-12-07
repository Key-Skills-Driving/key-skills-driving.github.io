// Moves the mock schedule to another week, so it can be tested any day.
// From worker/:  node mock/shift-dates.mjs            (week starting this Monday, Arizona time)
//                node mock/shift-dates.mjs 2027-01-04 (week starting that day)
// Writes mock/tds-schedule-mock.week.csv (gitignored) and leaves the original alone.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, 'tds-schedule-mock.csv'), 'utf8');
const FIRST = Date.UTC(2026, 11, 7); // the Monday the mock file starts on
const DAY = 864e5;

let start;
if (process.argv[2]) {
  start = Date.parse(`${process.argv[2]}T00:00:00Z`);
  if (!Number.isFinite(start)) throw new Error('Give the start date as YYYY-MM-DD.');
} else {
  const az = new Date(Date.now() - 7 * 3600e3); // Arizona is UTC-7 all year
  const today = Date.UTC(az.getUTCFullYear(), az.getUTCMonth(), az.getUTCDate());
  start = today - ((az.getUTCDay() + 6) % 7) * DAY; // back to Monday
}
const shift = start - FIRST;
const out = src.replace(/^(\d{2})\/(\d{2})\/(\d{4})/gm, (_, m, d, y) => {
  const t = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)) + shift);
  return `${String(t.getUTCMonth() + 1).padStart(2, '0')}/${String(t.getUTCDate()).padStart(2, '0')}/${t.getUTCFullYear()}`;
});
writeFileSync(join(here, 'tds-schedule-mock.week.csv'), out);
console.log(`Wrote mock/tds-schedule-mock.week.csv starting ${new Date(start).toISOString().slice(0, 10)}`);
