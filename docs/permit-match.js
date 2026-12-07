// Reading the student's name off the permit's back barcode, and matching it to the instructor's lessons.
//
// Arizona permits and licences carry an AAMVA PDF417 barcode on the back. It holds the whole card (address,
// date of birth, licence number, ...). parseAamvaNames keeps ONLY the name fields and returns nothing else;
// the caller drops the decoded text straight away, so the rest is never stored, shown or sent anywhere.
// Pure functions, no DOM: unit-tested in worker/test/permit-match.test.mjs.

// AAMVA element ids for names, by standard version:
//   v1 (2000):  DAA full name "LAST,FIRST,MIDDLE" (or "LAST,FIRST MIDDLE"), DAB last, DAC first, DAD middle
//   v2-v3:      DCS last, DCT given names ("FIRST,MIDDLE" or "FIRST MIDDLE")
//   v4 onward:  DCS last, DAC first, DAD middle (Arizona cards today)
const NAME_IDS = ['DCS', 'DAC', 'DAD', 'DCT', 'DAA', 'DAB'];
const ID_RE = NAME_IDS.join('|');
const LINE_START = new RegExp(`^(?:DL|ID)?(${ID_RE})(.*)$`);
const IN_HEADER = new RegExp(`(?:DL|ID)(${ID_RE})(.*)$`);
const EMPTY = /^(none|unavl|unavailable|unknown|n\/?a|x+)$/i;

const clean = (v) => {
  const s = String(v ?? '').replace(/[,\s]+/g, ' ').trim();
  return EMPTY.test(s) ? '' : s;
};

// Decoded barcode text -> { first, middle, last } (as printed, upper case on most cards), or null when it
// isn't an AAMVA card or has no first and last name. Nothing else from the card is returned.
export function parseAamvaNames(raw) {
  // Readers in "human readable" mode write the control characters out as <LF>, <CR>, <RS>, <GS>.
  const text = String(raw ?? '').replace(/<(LF|CR|RS|GS)>/g, '\n');
  if (!text) return null;
  const found = {};
  for (const line of text.split(/[\n\r\x1e\x1d]+/)) {
    let m = line.match(LINE_START);
    // The first element of a subfile can sit on the header line itself: "ANSI 636026...DL00410278DLDAQ..."
    if (!m && /ANSI |AAMVA/.test(line)) m = line.slice(line.search(/ANSI |AAMVA/)).match(IN_HEADER);
    if (m && !(m[1] in found)) found[m[1]] = m[2];
  }
  let last = clean(found.DCS) || clean(found.DAB);
  let first = clean(found.DAC);
  let middle = clean(found.DAD);
  if (!first && found.DCT !== undefined) {
    const parts = String(found.DCT).split(/,|\s+/).map(clean).filter(Boolean);
    first = parts.shift() || '';
    middle ||= parts.join(' ');
  }
  if ((!last || !first) && found.DAA !== undefined) {
    const parts = String(found.DAA).split(',').map((p) => p.trim());
    last ||= clean(parts[0]);
    const rest = parts.slice(1).join(' ').split(/\s+/).map(clean).filter(Boolean);
    if (!first) {
      first = rest.shift() || '';
      middle ||= rest.join(' ');
    }
  }
  if (!first || !last) return null;
  return { first, middle, last };
}

// "AVA MARIE" -> "Ava Marie", "O'BRIEN-SMITH" -> "O'Brien-Smith". Leaves mixed-case names alone.
export function titleCase(s) {
  const t = String(s ?? '').trim();
  if (t !== t.toUpperCase() && t !== t.toLowerCase()) return t;
  return t.toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
}

export const displayName = (n) => [n.first, n.middle, n.last].map(titleCase).filter(Boolean).join(' ');

// Words of a name for matching: lower case, accents and apostrophes gone, one-letter words (initials)
// dropped. A hyphenated word counts as its parts and as the joined word, so "Garcia-Lopez" matches
// "Garcia Lopez", "Garcialopez" and (partly) "Garcia".
export function nameWords(s) {
  const base = String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’`]/g, '');
  const out = new Set();
  for (const w of base.split(/[^a-z-]+/)) {
    const parts = w.split('-').filter((p) => p.length > 1);
    parts.forEach((p) => out.add(p));
    if (parts.length > 1) out.add(parts.join(''));
  }
  return out;
}

const meets = (a, b) => [...a].some((w) => b.has(w));
// Short and long forms of a first name: "Chris" / "Christopher", "Alex" / "Alexander" (3+ letters).
const prefixMeets = (a, b) => [...a].some((x) => x.length >= 3 && [...b].some((y) => y.length >= 3 && (x.startsWith(y) || y.startsWith(x))));

// How well a schedule name fits the scanned name: 3 = same name (middle names and hyphens aside),
// 2 = first and a last name agree, 1 = a last name plus a short form or the middle name, 0 = no.
export function nameScore(scanned, student) {
  const F = nameWords(scanned.first);
  const M = nameWords(scanned.middle);
  const L = nameWords(scanned.last);
  const C = nameWords(student);
  if (!meets(L, C)) return 0;
  if (meets(F, C)) {
    const pieces = [...nameWords(scanned.last.replace(/-/g, ' '))];
    const lastWhole = pieces.every((w) => C.has(w)) || C.has(pieces.join(''));
    const known = new Set([...F, ...M, ...L]);
    const extra = [...nameWords(String(student).replace(/-/g, ' '))].filter((w) => !known.has(w));
    return lastWhole && !extra.length ? 3 : 2;
  }
  return prefixMeets(F, C) || meets(M, C) ? 1 : 0;
}

// lessons: [{ id, day: 'YYYY-MM-DD', start: 'HH:MM', student }] — the signed-in instructor's own lessons,
// today and the next 7 days. Returns
//   confident: the one student that clearly fits (score 2+ and no other 2+), else null
//   matches:   students that fit at all, best first
//   pick:      the quick pick list: today's students (or, with none today, the week's), soonest first
// Each student appears once, with their soonest lesson.
export function matchStudents(scanned, lessons, today) {
  const byStudent = new Map();
  const sorted = [...(lessons || [])].sort((a, b) => (a.day + a.start).localeCompare(b.day + b.start));
  for (const l of sorted) {
    const key = [...nameWords(l.student)].sort().join(' ');
    if (key && !byStudent.has(key)) byStudent.set(key, { lessonId: l.id, student: l.student, day: l.day, start: l.start, score: 0 });
  }
  const all = [...byStudent.values()];
  if (scanned) all.forEach((c) => { c.score = nameScore(scanned, c.student); });
  const matches = all.filter((c) => c.score > 0).sort((a, b) => b.score - a.score || (a.day + a.start).localeCompare(b.day + b.start));
  const strong = matches.filter((c) => c.score >= 2);
  const todays = all.filter((c) => c.day === today);
  return {
    confident: strong.length === 1 ? strong[0] : null,
    matches,
    pick: todays.length ? todays : all,
  };
}
