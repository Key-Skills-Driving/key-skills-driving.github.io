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

// ---------- close matches ("Did you mean…?") ----------
// For a scanned name that fits no lesson as above: misspellings either side (a typo in the schedule or a
// misread), nicknames, and a student who goes by the middle name. These are never picked on their own:
// they're offered for the instructor to tap.

// Common nickname groups (English and Spanish). Each word in a group is a name for the same person.
const NICK_GROUPS = [
  'alexander alex alec xander', 'alexandra alex alexa lexi sasha', 'andrew andy drew', 'anthony tony',
  'benjamin ben benny', 'catherine katherine kathryn kate katie cathy kathy kat', 'christopher chris topher',
  'christina christine chris tina', 'daniel dan danny', 'david dave davey', 'deborah debra deb debbie',
  'dominic dom', 'edward ed eddie ted ned', 'elizabeth liz lizzie beth betty eliza libby', 'emily em emmy',
  'francisco frank paco pancho', 'gabriel gabe', 'gabriela gabriella gabby gaby', 'gregory greg',
  'isabella isabel isabelle bella izzy', 'jacob jake', 'james jim jimmy jamie', 'jennifer jen jenny',
  'jessica jess jessie', 'jonathan jon jonny', 'john johnny jack', 'jose pepe', 'joseph joe joey',
  'joshua josh', 'katherine kate katie kat', 'kimberly kim', 'lawrence larry', 'margaret maggie meg peggy',
  'matthew matt', 'michael mike mikey mick', 'nicholas nick nicky', 'nathaniel nathan nate', 'patricia pat patty trish',
  'patrick pat', 'rebecca becca becky', 'richard rick ricky rich dick', 'robert rob bob bobby robbie bert',
  'ronald ron ronnie', 'samantha sam sammy', 'samuel sam sammy', 'stephanie steph', 'steven stephen steve',
  'susan sue suzy', 'theodore theo ted teddy', 'thomas tom tommy', 'timothy tim timmy', 'victoria vicky tori',
  'william will bill billy liam', 'zachary zach zack', 'guadalupe lupe', 'jesus chuy', 'alejandro alex',
  'eduardo lalo eddie', 'enrique kike', 'guillermo memo', 'ignacio nacho', 'roberto beto', 'alberto beto',
];
const NICKS = new Map();
for (const g of NICK_GROUPS) {
  const words = g.split(' ');
  for (const w of words) {
    if (!NICKS.has(w)) NICKS.set(w, new Set());
    words.forEach((x) => NICKS.get(w).add(x));
  }
}

// Edits between two words, a swap of two letters side by side counting as one ("Ngyuen" / "Nguyen").
export function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

// How far apart two name words are: 0 = same, 1 = nickname or short form, 1-2 = a small misspelling
// (1 edit for words of 4+ letters, 2 for 8+), Infinity = different names.
function wordGap(x, y) {
  if (x === y) return 0;
  if (NICKS.get(x)?.has(y)) return 1;
  if (x.length >= 3 && y.length >= 3 && (x.startsWith(y) || y.startsWith(x))) return 1;
  const short = Math.min(x.length, y.length);
  // Three-letter names only get a letter added or dropped ("Ava" / "Avva"), never changed ("Sam" / "Sal").
  const allowed = short >= 8 ? 2 : short >= 4 || (short === 3 && Math.max(x.length, y.length) === 4) ? 1 : 0;
  const e = allowed ? editDistance(x, y) : Infinity;
  return e <= allowed ? e : Infinity;
}

// The closest word of `want` to any word of `have` that isn't used yet: [gap, word] or [Infinity].
function closest(want, have, used) {
  let best = [Infinity, ''];
  for (const x of want) {
    for (const y of have) {
      if (used.has(y)) continue;
      const g = wordGap(x, y);
      if (g < best[0]) best = [g, y];
    }
  }
  return best;
}

// A close match: the last name and the first (or middle) name each come near a different word of the
// schedule's name. Returns the total gap (smaller = closer), or Infinity when it isn't close.
export function closeness(scanned, student) {
  const C = [...nameWords(student)];
  const used = new Set();
  const [lg, lw] = closest(nameWords(scanned.last), C, used);
  if (lg === Infinity) return Infinity;
  used.add(lw);
  // A hyphenated last name also adds its joined form; don't let that count as the first name.
  nameWords(scanned.last).forEach((w) => { if (C.includes(w)) used.add(w); });
  const [fg] = closest(nameWords(scanned.first), C, used);
  const [mg] = closest(nameWords(scanned.middle), C, used);
  const other = Math.min(fg, mg + 1); // going by the middle name is a little less likely
  return other === Infinity ? Infinity : lg + other;
}

// The name as it's spelled on the permit, in the shape the schedule uses: first and last, plus the
// middle name only if the schedule's name had one. "Ava Ngyuen" on file + permit AVA MARIE NGUYEN -> "Ava Nguyen".
export function permitSpelling(scanned, student) {
  const words = String(student ?? '').trim().split(/\s+/).filter((w) => w.replace(/\./g, '').length > 1);
  const withMiddle = words.length > 2 && scanned.middle;
  return [scanned.first, withMiddle ? scanned.middle : '', scanned.last].map(titleCase).filter(Boolean).join(' ');
}

// True when the name on file is spelled differently from the permit (middle names, case, accents and
// punctuation aside): then "Fix spelling on file?" is offered.
export function spellingDiffers(scanned, student) {
  if (!scanned || !student) return false;
  const key = (s) => [...nameWords(String(s).replace(/-/g, ' '))].sort().join(' ');
  return key(permitSpelling(scanned, student)) !== key(student);
}

// lessons: [{ id, day: 'YYYY-MM-DD', start: 'HH:MM', student }] — the signed-in instructor's own lessons,
// today and the next 7 days. Returns
//   confident: the one student that clearly fits (score 2+ and no other 2+), else null
//   matches:   students that fit at all, best first
//   close:     students that don't fit as above but come close (misspelling, nickname, middle name), for
//              "Did you mean…?", closest first; never picked on their own
//   pick:      the quick pick list: today's students (or, with none today, the week's), soonest first
// Each student appears once, with their soonest lesson. No matches and no close ones = no match at all.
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
  const close = scanned
    ? all.filter((c) => !c.score).map((c) => ({ ...c, gap: closeness(scanned, c.student) })).filter((c) => c.gap < Infinity)
      .sort((a, b) => a.gap - b.gap || (a.day + a.start).localeCompare(b.day + b.start))
    : [];
  return {
    confident: strong.length === 1 ? strong[0] : null,
    matches,
    close,
    pick: todays.length ? todays : all,
  };
}
