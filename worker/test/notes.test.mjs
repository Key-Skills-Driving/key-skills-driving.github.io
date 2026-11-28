// The phone side of accounts: saved breakdowns are tagged with the account at sign-in and hidden, never
// deleted, from anyone else. Run from worker/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleItems, stampItems, pinDue, deviceLabel, PIN_AFTER_MS } from '../../docs/accounts.js';

const notes = [
  { id: 'a', text: 'made before accounts' },
  { id: 'b', text: 'also old' },
  { id: 'c', text: "Sam's", accountId: 'sam' },
  { id: 'd', text: "Eli's", accountId: 'eli' },
];

test('signing in tags every untagged note with the account and leaves tagged ones alone', () => {
  const changed = stampItems(notes, 'sam');
  assert.deepEqual(changed.map((i) => [i.id, i.accountId]), [['a', 'sam'], ['b', 'sam']]);
  assert.equal(changed[0].text, 'made before accounts', 'the note itself is unchanged');
  assert.equal(notes[0].accountId, undefined, 'the originals are not mutated');
  assert.deepEqual(stampItems(notes, ''), [], 'nobody signed in: nothing is tagged');
});

test("another account's notes are hidden, not removed", () => {
  const afterSam = notes.map((i) => (i.accountId ? i : { ...i, accountId: 'sam' }));
  assert.deepEqual(visibleItems(afterSam, 'sam').map((i) => i.id), ['a', 'b', 'c']);
  assert.deepEqual(visibleItems(afterSam, 'eli').map((i) => i.id), ['d']);
  assert.deepEqual(visibleItems(afterSam, null).map((i) => i.id), [], 'signed out: tagged notes wait for their owner');
  assert.equal(afterSam.length, 4, 'every note is still there');
});

test('before anyone signs in, every note shows as it always did', () => {
  const old = notes.slice(0, 2);
  assert.deepEqual(visibleItems(old, null).map((i) => i.id), ['a', 'b']);
  assert.deepEqual(visibleItems(old, 'sam').map((i) => i.id), ['a', 'b']);
});

test('the PIN is due after the app has been closed 12 hours', () => {
  const now = 1_800_000_000_000;
  assert.equal(pinDue(now - PIN_AFTER_MS + 1000, now), false);
  assert.equal(pinDue(now - PIN_AFTER_MS, now), true);
  assert.equal(pinDue(undefined, now), false, 'never recorded: no PIN asked');
});

test('phone labels for the admin list', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1';
  const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
  assert.equal(deviceLabel(iphone), 'iPhone, Safari');
  assert.equal(deviceLabel(iphone, true), 'iPhone, Home Screen app');
  assert.equal(deviceLabel(android), 'Android, Chrome');
});
