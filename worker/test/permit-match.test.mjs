// AAMVA barcode name parsing and matching to the instructor's lessons (docs/permit-match.js).
// All names, numbers and addresses below are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAamvaNames, matchStudents, nameScore, displayName, titleCase, nameWords } from '../../docs/permit-match.js';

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

test('no lessons today: pick list falls back to the week', () => {
  const later = lessons.filter((l) => l.day !== TODAY);
  const r = matchStudents(scan('RILEY', '', 'PARK'), later, TODAY);
  assert.deepEqual(r.pick.map((c) => c.lessonId), ['l3', 'l4']);
  assert.deepEqual(matchStudents(null, [], TODAY), { confident: null, matches: [], pick: [] });
});
