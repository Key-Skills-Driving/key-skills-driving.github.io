// The office portal's export zip and spreadsheet (public/portal/export-zip.js), built in the browser.
// The zip is checked by unpacking it with Windows' own tar (bsdtar reads zip files).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, ZipWriter, safeName, folderNames, photoFile, csvCell, buildCsv, presetRange, CSV_HEADER } from '../public/portal/export-zip.js';

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('safe folder names: no Windows-forbidden characters, duplicates kept apart', () => {
  assert.equal(safeName('Maria  Garcia-López'), 'Maria Garcia-López');
  assert.equal(safeName('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j');
  assert.equal(safeName(' ..Bob.. '), 'Bob');
  assert.equal(safeName('CON'), 'CON_');
  assert.equal(safeName('///'), 'Student');
  assert.deepEqual(folderNames([{ name: 'Ava Nguyen' }, { name: 'ava nguyen' }, { name: 'Sam Lee' }, { name: 'Ava Nguyen' }]),
    ['Ava Nguyen', 'ava nguyen (2)', 'Sam Lee', 'Ava Nguyen (3)']);
  assert.equal(photoFile('Ava Nguyen', 'front'), 'Ava Nguyen - permit front.jpg');
});

test('spreadsheet cells: quoting and no formulas', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a, b'), '"a, b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('+1'), "'+1");
  assert.equal(csvCell('@SUM'), "'@SUM");
  assert.equal(csvCell(null), '');
});

const sample = [
  { name: 'Ava Nguyen', startedAt: Date.UTC(2026, 10, 3, 17, 5), by: 'Pat Rivera', completed: '', deleteOn: '',
    front: { id: 'f1', uploadedAt: Date.UTC(2026, 10, 3, 17, 6), by: 'Pat Rivera' }, back: null,
    lessons: [{ day: '2026-11-03', start: '09:30', instructor: 'Pat Rivera' }] },
  { name: '=cmd Person', startedAt: Date.UTC(2026, 10, 4, 20, 0), by: 'Sam', completed: '2026-11-20', deleteOn: '2029-11-20',
    front: { id: 'f2', uploadedAt: 1, by: 'Sam' }, back: { id: 'b2', uploadedAt: 1, by: 'Sam' }, lessons: [] },
];

test('the spreadsheet: BOM, header, Arizona times, Yes/No per side', () => {
  const csv = buildCsv(sample, folderNames(sample));
  assert.ok(csv.startsWith('﻿'));
  const lines = csv.slice(1).trimEnd().split('\r\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0], CSV_HEADER.join(','));
  assert.equal(lines[1], 'Ava Nguyen,Ava Nguyen,2026-11-03 10:05,Pat Rivera,Yes,2026-11-03 10:06,Pat Rivera,No,,,2026-11-03 09:30,Pat Rivera,,');
  assert.match(lines[2], /^'=cmd Person,'=cmd Person,/);
  assert.match(lines[2], /,2026-11-20,2029-11-20$/);
});

test('presets: last month, this month, last 7 days (Arizona days)', () => {
  assert.deepEqual(presetRange('last-month', '2026-12-08'), { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(presetRange('last-month', '2026-01-15'), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(presetRange('last-month', '2026-03-31'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(presetRange('this-month', '2026-12-08'), { from: '2026-12-01', to: '2026-12-08' });
  assert.deepEqual(presetRange('last-7', '2026-12-08'), { from: '2026-12-02', to: '2026-12-08' });
});

test('the zip opens with folders per student and the exact bytes', async () => {
  const chunks = [];
  const zip = new ZipWriter((c) => { chunks.push(Buffer.from(c)); }, new Date(2026, 11, 8, 18, 30));
  const folders = folderNames(sample);
  const front = new Uint8Array(5000).map((_, i) => (i * 7) % 256);
  await zip.add('students.csv', buildCsv(sample, folders));
  await zip.add(`${folders[0]}/${photoFile(folders[0], 'front')}`, front);
  await zip.add(`${folders[1]}/${photoFile(folders[1], 'back')}`, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
  await zip.add('Señora Ñ/ok.txt', 'accents');
  await zip.finish();
  const dir = mkdtempSync(join(tmpdir(), 'ksds-zip-test-'));
  try {
    const file = join(dir, 'out.zip');
    writeFileSync(file, Buffer.concat(chunks));
    const out = join(dir, 'x');
    mkdirSync(out);
    // Windows' own tar.exe (Git Bash's GNU tar can't read zips and takes C: for a host name).
    execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', out]);
    assert.deepEqual(readdirSync(out).sort(), ['=cmd Person', 'Ava Nguyen', 'Señora Ñ', 'students.csv'].sort());
    assert.deepEqual(new Uint8Array(readFileSync(join(out, 'Ava Nguyen', 'Ava Nguyen - permit front.jpg'))), front);
    assert.equal(readFileSync(join(out, '=cmd Person', '=cmd Person - permit back.jpg')).length, 4);
    assert.match(readFileSync(join(out, 'students.csv'), 'utf8'), /Ava Nguyen/);
    // Windows' own unzip (Expand-Archive) opens it too.
    const ps = join(dir, 'ps');
    execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${file}' -DestinationPath '${ps}'`]);
    assert.equal(readFileSync(join(ps, 'Ava Nguyen', 'Ava Nguyen - permit front.jpg')).length, 5000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
