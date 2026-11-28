// Instructor accounts on the phone: which saved breakdowns show for who's signed in, and when the PIN
// is asked. Notes never leave the phone and are never deleted here: a note made by another account is
// only hidden until that account signs in on this phone again.

// The server asks too (12 hours since the session was last used); this covers an app that was closed.
export const PIN_AFTER_MS = 12 * 60 * 60 * 1000;

// Signed in: your notes, plus any made before an account was used here. Signed out: only those.
export function visibleItems(items, accountId) {
  return items.filter((i) => !i.accountId || (accountId && i.accountId === accountId));
}

// At sign-in, every note that belongs to nobody yet becomes this account's. Returns only the changed ones.
export function stampItems(items, accountId) {
  if (!accountId) return [];
  return items.filter((i) => !i.accountId).map((i) => ({ ...i, accountId }));
}

export function pinDue(lastActive, now = Date.now()) {
  return Number.isFinite(lastActive) && lastActive > 0 && now - lastActive >= PIN_AFTER_MS;
}

// "iPhone, Safari": shown in the admin's list of signed-in phones, so they know which to sign out.
export function deviceLabel(ua = '', installed = false) {
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : 'Phone';
  const browser = installed ? 'Home Screen app' : /EdgA?\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return `${device}, ${browser}`;
}
