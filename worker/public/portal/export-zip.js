// Permit export: the spreadsheet and the zip, built in the office PC's browser (no build step, no library).
// Pure functions, also run by worker/test/export-zip.test.mjs.
//
// The zip is "stored" (no compression: JPEGs don't shrink), UTF-8 names (flag bit 11, which Windows
// Explorer reads), no zip64, so it stays under 4 GB (the portal refuses well before that). Each entry is
// written as soon as its photo arrives, so with a file stream (Chrome's save picker) nothing big is held.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export const ZIP_LIMIT = 3.5 * 1024 ** 3; // no zip64: stop well short of 4 GB
export const BIG_WARNING = 500 * 1024 ** 2;

// DOS date and time from a Date (local clock fields; the portal passes Arizona time).
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// Writes entries one at a time to `write(Uint8Array)` (sync or async), then the central directory.
export class ZipWriter {
  constructor(write, when = new Date()) {
    this.write = write;
    this.offset = 0;
    this.entries = [];
    this.stamp = dosTime(when);
  }

  async put(chunk) {
    await this.write(chunk);
    this.offset += chunk.length;
  }

  async add(name, data) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(bytes);
    if (this.offset + bytes.length + nameBytes.length + 30 > 0xffffffff) throw new Error('The zip would be over 4 GB. Pick a shorter range.');
    const head = new Uint8Array(30 + nameBytes.length);
    const v = new DataView(head.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true); // version needed
    v.setUint16(6, 0x0800, true); // UTF-8 names
    v.setUint16(8, 0, true); // stored
    v.setUint16(10, this.stamp.time, true);
    v.setUint16(12, this.stamp.date, true);
    v.setUint32(14, crc, true);
    v.setUint32(18, bytes.length, true);
    v.setUint32(22, bytes.length, true);
    v.setUint16(26, nameBytes.length, true);
    v.setUint16(28, 0, true);
    head.set(nameBytes, 30);
    this.entries.push({ nameBytes, crc, size: bytes.length, offset: this.offset });
    await this.put(head);
    await this.put(bytes);
  }

  async finish() {
    const start = this.offset;
    for (const e of this.entries) {
      const c = new Uint8Array(46 + e.nameBytes.length);
      const v = new DataView(c.buffer);
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, 20, true); // made by
      v.setUint16(6, 20, true); // needed
      v.setUint16(8, 0x0800, true);
      v.setUint16(10, 0, true);
      v.setUint16(12, this.stamp.time, true);
      v.setUint16(14, this.stamp.date, true);
      v.setUint32(16, e.crc, true);
      v.setUint32(20, e.size, true);
      v.setUint32(24, e.size, true);
      v.setUint16(28, e.nameBytes.length, true);
      // extra, comment, disk, internal attrs = 0; external attrs = 0
      v.setUint32(42, e.offset, true);
      c.set(e.nameBytes, 46);
      await this.put(c);
    }
    const end = new Uint8Array(22);
    const v = new DataView(end.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, this.entries.length, true);
    v.setUint16(10, this.entries.length, true);
    v.setUint32(12, this.offset - start, true);
    v.setUint32(16, start, true);
    await this.put(end);
  }
}

// A name that is safe as a Windows folder or file name: no \ / : * ? " < > | or control characters, no
// trailing dots or spaces, not a reserved device name, not too long.
export function safeName(name, fallback = 'Student') {
  let s = String(name ?? '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/[. ]+$/, '').replace(/^[. ]+/, '').slice(0, 80).trim();
  if (!s) s = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `${s}_`;
  return s;
}

// One folder per record. Two records with the same name stay apart: the second gets " (2)", and so on.
export function folderNames(students) {
  const used = new Map();
  return students.map((s) => {
    const base = safeName(s.name);
    const key = base.toLowerCase();
    const n = (used.get(key) || 0) + 1;
    used.set(key, n);
    return n === 1 ? base : `${base} (${n})`;
  });
}

export const photoFile = (folder, side) => `${folder} - permit ${side}.jpg`;

// Spreadsheet cells: quoted, and anything a spreadsheet would run as a formula starts with ' instead.
export function csvCell(value) {
  let s = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

const AZ = { timeZone: 'America/Phoenix' };
const azDateTime = (ms) => {
  if (!ms) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { ...AZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};

export const CSV_HEADER = ['Student', 'Folder', 'Record started', 'Started by', 'Front photo', 'Front sent', 'Front sent by',
  'Back photo', 'Back sent', 'Back sent by', 'Lessons in range', 'Lesson instructor', 'Course completed', 'Photos delete on'];

// The top-level spreadsheet: one row per record, opened by Excel as UTF-8 thanks to the BOM.
export function buildCsv(students, folders) {
  const rows = students.map((s, i) => {
    const insts = [...new Set(s.lessons.map((l) => l.instructor).filter(Boolean))];
    return [
      s.name, folders[i], azDateTime(s.startedAt), s.by,
      s.front ? 'Yes' : 'No', azDateTime(s.front?.uploadedAt), s.front?.by || '',
      s.back ? 'Yes' : 'No', azDateTime(s.back?.uploadedAt), s.back?.by || '',
      s.lessons.map((l) => `${l.day} ${l.start}`).join('; '), insts.join('; '),
      s.completed, s.deleteOn,
    ];
  });
  return `﻿${[CSV_HEADER, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

// "Last month", "This month" and "Last 7 days" as Arizona days, from today's Arizona day.
export function presetRange(preset, today) {
  const [y, m] = today.split('-').map(Number);
  const iso = (d) => d.toISOString().slice(0, 10);
  if (preset === 'last-month') return { from: iso(new Date(Date.UTC(y, m - 2, 1))), to: iso(new Date(Date.UTC(y, m - 1, 0))) };
  if (preset === 'this-month') return { from: iso(new Date(Date.UTC(y, m - 1, 1))), to: today };
  if (preset === 'last-7') return { from: iso(new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 864e5)), to: today };
  return null;
}
