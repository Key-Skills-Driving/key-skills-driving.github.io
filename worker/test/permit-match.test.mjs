// AAMVA barcode name parsing and matching to the instructor's lessons (docs/permit-match.js).
// All names, numbers and addresses below are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAamvaNames, matchStudents, nameScore, displayName, titleCase, nameWords,
  editDistance, closeness, permitSpelling, spellingDiffers,
} from '../../docs/permit-match.js';

const LF = '\n';
const RS = '\x1e';
const CR = '\r';

// A v9/v10 style Arizona card (IIN 636026): the first element shares the header line.
const AZ_V10 = `@${LF}${RS}${CR}ANSI 636026100102DL00410290ZA03310007DLDAQD12345678${LF}DCSNGUYEN${LF}DDEN${LF}DACAVA${LF}DDFN${LF}DADMARIE${LF}DDGN${LF}DCAD${LF}DCBNONE${LF}DCDNONE${LF}DBD12072026${LF}DBB01022009${LF}DBA01022027${LF}DBC2${LF}DAU064 IN${LF}DAYBRO${LF}DAG123 FAKE ST${LF}DAIMESA${LF}DAJAZ${LF}DAK852100000  ${LF}DCF0000000000${LF}DCGUSA${LF}DAW120${LF}DCK0000000000000${LF}DDB02142014${LF}DDK1${CR}ZAZAAN${CR}`;

test('v10 Arizona card: first, middle and last only', () => {
  assert.deepEqual(parseAamvaNames(AZ_V10), { first: 'AVA', middle: 'MARIE', last: 'NGUYEN' });
});

test('control characters written out as <LF>/<RS>/<CR> (a reader\'s human-readable mode)', () => {
  const hri = AZ_V10.replace(/\n/g, '<LF>').replace(/\x1e/g, '<RS>').replace(/\r/g, '<CR>');
  assert.deepEqual(parseAamvaNames(hri), { first: 'AVA', middle: 'MARIE', last: 'NGUYEN' });
});

test('nothing else from the card comes back', () => {
  const out = parseAamvaNames(AZ_V10);
  assert.deepEqual(Object.keys(out).sort(), ['first', 'last', 'middle']);
  const all = JSON.stringify(out);
  for (const leak of ['D12345678', 'FAKE ST', 'MESA', '01022009', '852100000']) assert.ok(!all.includes(leak), leak);
});

test('name on the header line (DCS first) and CRLF line ends', () => {
  const t = `@\r\n\x1e\r\nANSI 636026090102DL00410250ZA02910010DLDCSSMITH-JONES\r\nDACJORDAN\r\nDADNONE\r\nDAQD00000001\r\n`;
  assert.deepEqual(parseAamvaNames(t), { first: 'JORDAN', middle: '', last: 'SMITH-JONES' });
});

test('ID card subfile and padded values', () => {
  const t = `@\n\x1e\rANSI 636026080102ID00410200ZA02410010IDDAQ000\nDCSLEE       \nDACSAM   \nDADUNAVL\n`;
  assert.deepEqual(parseAamvaNames(t), { first: 'SAM', middle: '', last: 'LEE' });
});

test('version 2-3: DCT given names', () => {
  const t = `@\n\x1e\rANSI 636026030102DL00290180DLDAQ1\nDCSRIVERA\nDCTPAT,QUINN\n`;
  assert.deepEqual(parseAamvaNames(t), { first: 'PAT', middle: 'QUINN', last: 'RIVERA' });
  const t2 = `@\n\x1e\rANSI 636026030102DL00290180DLDAQ1\nDCSRIVERA\nDCTPAT QUINN ANN\n`;
  assert.deepEqual(parseAamvaNames(t2), { first: 'PAT', middle: 'QUINN ANN', last: 'RIVERA' });
});

test('version 1: DAA full name', () => {
  assert.deepEqual(parseAamvaNames('@\n\x1e\rANSI 6360260101DL00290180DLDAQ1\nDAABROOKS,DANA,LEE\nDAG1 ST\n'), { first: 'DANA', middle: 'LEE', last: 'BROOKS' });
  assert.deepEqual(parseAamvaNames('@\n\x1e\rAAMVA6360260101DL00290180DLDAABROOKS,DANA LEE\n'), { first: 'DANA', middle: 'LEE', last: 'BROOKS' });
});

test('not a licence barcode: null', () => {
  assert.equal(parseAamvaNames(''), null);
  assert.equal(parseAamvaNames('https://example.com/ticket/123'), null);
  assert.equal(parseAamvaNames('@\n\x1e\rANSI 636026100102DL00410290DLDAQD1\nDCSNGUYEN\n'), null); // no first name
  // "ID" or "DL" inside an address line doesn't start a name
  assert.equal(parseAamvaNames('@\n\x1e\rANSI 636026100102DL00410290DLDAQD1\nDAG12 MIDDCS RD\nDACAVA\n'), null);
});

test('display name is title case', () => {
  assert.equal(displayName({ first: 'AVA', middle: 'MARIE', last: "O'BRIEN-SMITH" }), "Ava Marie O'Brien-Smith");
  assert.equal(displayName({ first: 'JORDAN', middle: '', last: 'LEE' }), 'Jordan Lee');
  assert.equal(titleCase('McDonald'), 'McDonald');
});

test('name words: case, accents, apostrophes, hyphens, initials', () => {
  assert.deepEqual([...nameWords("José O'Brien-Smith J.")].sort(), ['jose', 'obrien', 'obriensmith', 'smith']);
});

const scan = (first, middle, last) => ({ first, middle, last });

test('scores: middle names, case, hyphens, order', () => {
  const s = scan('AVA', 'MARIE', 'NGUYEN');
  assert.equal(nameScore(s, 'Ava Nguyen'), 3);
  assert.equal(nameScore(s, 'ava marie nguyen'), 3);
  assert.equal(nameScore(s, 'Nguyen, Ava M.'), 3);
  assert.equal(nameScore(s, 'Ava Tran'), 0);
  assert.equal(nameScore(s, 'Ben Nguyen'), 0);
  const h = scan('MARIA', '', 'GARCIA-LOPEZ');
  assert.equal(nameScore(h, 'Maria Garcia-Lopez'), 3);
  assert.equal(nameScore(h, 'Maria Garcia Lopez'), 3);
  assert.equal(nameScore(h, 'Maria Garcialopez'), 3);
  assert.equal(nameScore(h, 'Maria Garcia'), 2); // schedule left off the second surname
  assert.equal(nameScore(scan('CHRISTOPHER', '', 'HALE'), 'Chris Hale'), 1); // short form
  assert.equal(nameScore(scan('JOHN', 'ROBERT', 'SMITH'), 'Robert Smith'), 1); // goes by the middle name
  assert.equal(nameScore(s, 'Ava Nguyen Tran'), 2); // an extra word: not certain
});

const TODAY = '2026-12-07';
const lessons = [
  { id: 'l1', day: TODAY, start: '07:30', student: 'Ava Nguyen' },
  { id: 'l2', day: TODAY, start: '10:30', student: 'Jordan Smith-Jones' },
  { id: 'l3', day: '2026-12-09', start: '07:30', student: 'Ava Nguyen' },
  { id: 'l4', day: '2026-12-10', start: '13:00', student: 'Maria Garcia' },
  { id: 'l5', day: TODAY, start: '13:30', student: 'Sam Lee' },
];

test('confident single match picks the soonest lesson', () => {
  const r = matchStudents(scan('AVA', 'MARIE', 'NGUYEN'), lessons, TODAY);
  assert.equal(r.confident.lessonId, 'l1');
  assert.equal(r.confident.student, 'Ava Nguyen');
  assert.equal(r.matches.length, 1);
});

test('a later day in the week matches too', () => {
  const r = matchStudents(scan('MARIA', 'ELENA', 'GARCIA-LOPEZ'), lessons, TODAY);
  assert.equal(r.confident.lessonId, 'l4');
});

test('no match: no confident pick, pick list is today\'s students soonest first', () => {
  const r = matchStudents(scan('RILEY', '', 'PARK'), lessons, TODAY);
  assert.equal(r.confident, null);
  assert.deepEqual(r.matches, []);
  assert.deepEqual(r.pick.map((c) => c.lessonId), ['l1', 'l2', 'l5']);
});

test('two strong matches: not confident, both offered', () => {
  const two = [...lessons, { id: 'l6', day: TODAY, start: '15:00', student: 'Ava Nguyen-Tran' }];
  const r = matchStudents(scan('AVA', '', 'NGUYEN'), two, TODAY);
  assert.equal(r.confident, null);
  assert.deepEqual(r.matches.map((c) => c.lessonId), ['l1', 'l6']);
});

test('weak match only (short form) asks instead of attaching', () => {
  const r = matchStudents(scan('SAMUEL', '', 'LEE'), lessons, TODAY);
  assert.equal(r.confident, null);
  assert.deepEqual(r.matches.map((c) => c.lessonId), ['l5']);
});

// The three paths of a scan, end to end through the pure code permits.js runs (namesIn -> gotBarcode):
// decoded text -> parseAamvaNames -> matchStudents -> confident pick (auto) or the pick list + name box.
const scanFlow = (decoded) => {
  const names = parseAamvaNames(decoded);
  const r = matchStudents(names, lessons, TODAY);
  return { names, auto: r.confident, offered: r.pick.map((c) => c.lessonId) };
};

test('scan path: successful read picks today\'s student automatically', () => {
  const f = scanFlow(AZ_V10);
  assert.deepEqual(f.names, { first: 'AVA', middle: 'MARIE', last: 'NGUYEN' });
  assert.equal(f.auto.lessonId, 'l1');
  assert.equal(f.auto.student, 'Ava Nguyen'); // the schedule's spelling is what gets sent
});

test('scan path: unreadable barcode falls back to typed-name entry', () => {
  for (const decoded of ['', null, 'garbled \x00\x1d PDF417 noise', 'https://example.com/qr']) {
    const f = scanFlow(decoded);
    assert.equal(f.names, null);
    assert.equal(f.auto, null); // nothing attached on its own
    assert.deepEqual(f.offered, ['l1', 'l2', 'l5']); // pick list + the name box, as before
  }
});

test('scan path: a name matching no lesson falls back to typed-name entry', () => {
  const card = AZ_V10.replace('DCSNGUYEN', 'DCSPARK').replace('DACAVA', 'DACRILEY').replace('DADMARIE', 'DADNONE');
  const f = scanFlow(card);
  assert.deepEqual(f.names, { first: 'RILEY', middle: '', last: 'PARK' });
  assert.equal(f.auto, null);
  assert.deepEqual(f.offered, ['l1', 'l2', 'l5']);
});

test('no lessons today: pick list falls back to the week', () => {
  const later = lessons.filter((l) => l.day !== TODAY);
  const r = matchStudents(scan('RILEY', '', 'PARK'), later, TODAY);
  assert.deepEqual(r.pick.map((c) => c.lessonId), ['l3', 'l4']);
  assert.deepEqual(matchStudents(null, [], TODAY), { confident: null, matches: [], close: [], pick: [] });
});

// ---------- close matches: "Did you mean…?" ----------

test('edit distance counts a swap of neighbours as one', () => {
  assert.equal(editDistance('nguyen', 'ngyuen'), 1);
  assert.equal(editDistance('garcia', 'garcai'), 1);
  assert.equal(editDistance('smith', 'smyth'), 1);
  assert.equal(editDistance('lee', 'lee'), 0);
});

test('closeness: misspellings, nicknames, middle names, order', () => {
  const s = scan('AVA', 'MARIE', 'NGUYEN');
  assert.ok(closeness(s, 'Ava Ngyuen') < Infinity); // schedule typo
  assert.ok(closeness(s, 'Avva Nguyen') < Infinity);
  assert.ok(closeness(s, 'Nguen, Ava') < Infinity); // swapped order and a missing letter
  assert.ok(closeness(s, 'Marie Nguyen') < Infinity); // goes by the middle name
  assert.ok(closeness(scan('MICHAEL', '', 'RODRIGUEZ'), 'Mike Rodriguez') < Infinity); // nickname
  assert.ok(closeness(scan('MICHAEL', '', 'RODRIGUEZ'), 'Mike Rodriquez') < Infinity); // nickname + typo
  assert.ok(closeness(scan('ELIZABETH', 'ANN', 'BROOKS'), 'Liz Brooks') < Infinity);
  assert.ok(closeness(scan('KATHERINE', '', 'OCONNOR'), "Catherine O'Conner") < Infinity); // 2 edits in a long word
  // Not close: different people
  assert.equal(closeness(s, 'Ben Nguyen'), Infinity); // sibling: same last name only
  assert.equal(closeness(s, 'Ava Tran'), Infinity);
  assert.equal(closeness(scan('SAM', '', 'LEE'), 'Sal Lee'), Infinity); // 3-letter names need to be exact
  assert.equal(closeness(scan('RILEY', '', 'PARK'), 'Jordan Smith-Jones'), Infinity);
  // One schedule word can't stand for both the first and the last name
  assert.equal(closeness(scan('LEE', '', 'LEE'), 'Lee Park'), Infinity);
});

test('closer misspellings come first in "Did you mean"', () => {
  const week = [
    { id: 'a', day: TODAY, start: '09:00', student: 'Marie Nguyen' }, // middle name: gap 1 + 1
    { id: 'b', day: TODAY, start: '11:00', student: 'Ava Ngyuen' }, // one swap: gap 1
  ];
  const r = matchStudents(scan('AVA', 'MARIE', 'NGUYEN'), week, TODAY);
  assert.equal(r.confident, null);
  assert.deepEqual(r.matches.map((c) => c.lessonId), ['a']); // middle name is already a weak match
  assert.deepEqual(r.close.map((c) => c.lessonId), ['b']);
});

test('a misspelled schedule name is offered, never picked on its own', () => {
  const typo = [...lessons.filter((l) => l.student !== 'Ava Nguyen'), { id: 'l7', day: TODAY, start: '07:30', student: 'Ava Ngyuen' }];
  const r = matchStudents(scan('AVA', 'MARIE', 'NGUYEN'), typo, TODAY);
  assert.equal(r.confident, null);
  assert.deepEqual(r.matches, []);
  assert.deepEqual(r.close.map((c) => c.lessonId), ['l7']);
});

test('no match at all, even fuzzily: no matches and no close ones', () => {
  const r = matchStudents(scan('RILEY', '', 'PARK'), lessons, TODAY);
  assert.deepEqual(r.matches, []);
  assert.deepEqual(r.close, []);
});

test('permit spelling and "Fix spelling on file?"', () => {
  const s = scan('AVA', 'MARIE', 'NGUYEN');
  assert.equal(permitSpelling(s, 'Ava Ngyuen'), 'Ava Nguyen');
  assert.equal(permitSpelling(s, 'Ava Maria Ngyuen'), 'Ava Marie Nguyen'); // keeps a middle name only if the schedule had one
  assert.equal(spellingDiffers(s, 'Ava Ngyuen'), true);
  assert.equal(spellingDiffers(s, 'Ava Nguyen'), false); // middle name left off: not a misspelling
  assert.equal(spellingDiffers(s, 'Nguyen, Ava M.'), false);
  assert.equal(spellingDiffers(s, 'AVA NGUYEN'), false); // case only
  assert.equal(spellingDiffers(scan('MICHAEL', '', 'RODRIGUEZ'), 'Mike Rodriguez'), true); // nickname: their call
  assert.equal(spellingDiffers(scan('MARIA', '', 'GARCIA-LOPEZ'), 'Maria Garcia-Lopez'), false);
  assert.equal(spellingDiffers(null, 'Ava Nguyen'), false);
});
