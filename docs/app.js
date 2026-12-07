import { db } from './db.js';
import {
  DEFAULT_MODEL, systemPrompt, userMessage, modifyMessage, copyPrompt, looksLikeOurPrompt, cleanReply,
  writeWithChatGPT, checkKey, writeWithGemini, checkGeminiKey, normalizeStyle, styleIsSet, STYLE_LIMITS, CANCELLED,
  DEFAULT_CLAUDE_MODEL, writeWithClaude, checkClaudeKey,
} from './ai.js';
import { qrSvg } from './review.js';
import { visibleItems, stampItems, pinDue, deviceLabel } from './accounts.js';
import {
  setupRoutes, parseRoutesPath, renderRoutes, renderShared, leaveRoutes, routeActions, routesInput, exportRoutes, importRoutes, forgetRoutes,
} from './routes.js';
import {
  setupPermits, parsePermitRoute, renderPermit, renderPermitsAdmin, leavePermits, permitActions, permitKeydown,
} from './permits.js';

// Bump together with CACHE in sw.js on every release.
const VERSION = '3.25.0';

const AI_APPS = {
  chatgpt: { label: 'ChatGPT', url: 'https://chatgpt.com/' },
  claude: { label: 'Claude', url: 'https://claude.ai/new' },
};
const REVIEW_DEFAULTS = {
  reviewUrl: 'https://tinyurl.com/KeySkillsReview',
  schoolName: 'Key Skills Driving School',
  reviewFooter: 'Thank you for supporting a veteran-owned business',
};

// geminiKey: free Google Gemini key. apiKey: optional paid OpenAI key.
// style: how this instructor likes breakdowns written (sign-off, examples of their writing, how much to polish, extra instructions).
const defaultSettings = () => ({
  lastBackup: null, geminiKey: '', apiKey: '', model: DEFAULT_MODEL, claudeKey: '', claudeModel: DEFAULT_CLAUDE_MODEL, extra: '', style: normalizeStyle({}), ...REVIEW_DEFAULTS,
});
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const APP_URL = new URL('./', location.href).href;
// Google issues Gemini keys in two shapes: the older AIza… and the newer AQ.… ones.
const GEMINI_KEY = /(?:AIza[\w-]{30,}|AQ\.[\w.-]{25,})/;
const findKey = (text) => text.match(GEMINI_KEY)?.[0].replace(/\.+$/, '') || '';

// The school server (worker/ in this repo). Phones an admin has approved write breakdowns through
// it with the school's Gemini key, so staff never need a key of their own.
const SCHOOL_API = location.hostname === 'localhost' ? 'http://localhost:8787' : 'https://ksds-lessons.ksds-lessons-worker.workers.dev';
// This phone's identity on the school server: made up on this phone, approved by an admin once.
// status: none | pending | approved | removed. adminExists is null until the server's been asked.
// owner = the school's one master admin: can't be removed, and only they can pass the role on.
const defaultDevice = () => ({ id: '', token: '', status: 'none', name: '', admin: false, owner: false, adminExists: null, push: false, pushEndpoint: '' });
// Signed in to an instructor account (the new way in; old phone approval still works alongside it).
// session = "<id>:<token>", the only secret kept (never the password). role: instructor | admin | owner.
// needs: '' | 'password' (pick your own) | 'pin-set' (set this phone's PIN) | 'pin' (unlock).
// Kept in meta 'account'; meta 'lastActive' is when the app was last on screen, for the 12-hour PIN.
// Public half of the school server's notification signing key (the private half lives on the server).
const VAPID_PUBLIC_KEY = 'BGtbayMvDc_DHKp20vPVqWRE64MFyZ0uPp7NOvhMYcrA1Anga8AqZSST2tMsBWoamqHDOEuQoMWOn9MTq9DGMX0';

const state = {
  items: new Map(), // saved breakdowns: the ones you write up, plus prewritten ones
  settings: defaultSettings(),
  device: defaultDevice(),
  account: null, // { session, id, username, name, role, needs } while signed in
  accounts: null, // the admin's list of accounts from the school server
  created: null, // { username, name, password, reset }: a temporary password, shown once
  phones: null, // the admin's list from the school server
  transfer: null, // { id, name }: the master admin is about to pass the role on
  openSettings: new Set(), // which Settings sections are unfolded, so a re-render doesn't fold them
  pendingCount: 0, // phones waiting for an admin's approval (admins only)
  installPrompt: null, // Android's install prompt, held until the Install button is tapped
  justInstalled: false,
  addingExample: false, // the paste-an-example box in Settings is open
  draft: { raw: '', result: '', savedId: null }, // the breakdown in progress on the first tab
  modify: null, // { id, change, result, busy }: asking the AI to change a saved breakdown
  busy: false,
  editingResult: false,
  query: '',
  lastView: '',
};

const ICON = {
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
  gear: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v1a7 7 0 0 1-14 0v-1M12 18v4M8 22h8"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
  starLine: '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12,2.5 14.25,9.2 21.3,9.2 15.6,13.3 17.7,20 12,15.9 6.3,20 8.4,13.3 2.7,9.2 9.75,9.2"/></svg>',
  route: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="5" r="2.5"/><path d="M8.5 19H16a3.5 3.5 0 0 0 0-7H8a3.5 3.5 0 0 1 0-7h7.5"/></svg>',
  star: '<svg class="star-ico" viewBox="0 0 24 24" aria-hidden="true"><polygon points="12,2 14.25,8.91 21.51,8.91 15.63,13.18 17.88,20.09 12,15.82 6.12,20.09 8.37,13.18 2.49,8.91 9.75,8.91"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  zap: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2L4 14h7l-1 8 9-12h-7z"/></svg>',
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M16 6l-4-4-4 4M12 2v13"/></svg>',
  arrowDown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M5 13l7 7 7-7"/></svg>',
};

const app = document.getElementById('app');
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---------- small helpers ----------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
const prettyUrl = (url) => String(url).replace(/^https?:\/\//, '').replace(/\/$/, '');

function whenLabel(ms) {
  const d = new Date(ms);
  const today = new Date();
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  const opts = { weekday: 'short', month: 'short', day: 'numeric' };
  if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}

function highlight(text, terms) {
  if (!terms.length) return esc(text);
  const re = new RegExp(`(${terms.map(escRe).join('|')})`, 'gi');
  return text.split(re).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join('');
}

let toastTimer;
// With an action ({ label, run }) the message stays up until the button is tapped or another
// message replaces it; otherwise it fades on its own.
function toast(message, action = null) {
  const el = $('#toast');
  el.textContent = message; // also drops any earlier button
  el.classList.toggle('with-action', !!action);
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      el.classList.remove('show');
      action.run();
    });
    el.append(btn);
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  if (!action) toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

// A tap on Retry is a fresh gesture, which is exactly what the clipboard wants.
async function retryCopy(text) {
  if (await copyText(text)) toast('Copied. Paste it anywhere.');
  else toast('Copy failed again.', { label: 'Retry', run: () => retryCopy(text) });
}

function autosize(ta) {
  ta.style.height = 'auto';
  ta.style.height = `${ta.scrollHeight + 2}px`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      Object.assign(ta.style, { position: 'fixed', top: '0', left: '0', opacity: '0' });
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

// Keeps the screen from dimming while something needs it: the review card is up, a breakdown
// is being written, or you're dictating into the notes box. iOS drops the lock whenever the
// app goes to the background, so it's taken again when the app comes back.
const awakeReasons = new Set();
let wakeLock = null;
let wakeChain = Promise.resolve();

function keepAwake(reason, on) {
  if (on) awakeReasons.add(reason);
  else awakeReasons.delete(reason);
  syncWakeLock();
}

function syncWakeLock() {
  wakeChain = wakeChain.then(async () => {
    const want = awakeReasons.size > 0 && document.visibilityState === 'visible';
    if (want && !wakeLock && navigator.wakeLock) {
      const lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
      wakeLock = lock;
    } else if (!want && wakeLock) {
      const lock = wakeLock;
      wakeLock = null;
      await lock.release();
    }
  }).catch(() => { wakeLock = null; });
}

let persistAsked = false;
function askPersist() {
  if (persistAsked) return;
  persistAsked = true;
  navigator.storage?.persist?.().catch(() => {});
}

const saveSettings = () => db.setMeta('settings', { ...state.settings }).catch(() => {});
const saveDevice = () => db.setMeta('device', { ...state.device }).catch(() => {});

// ---------- the school server ----------

function randomId() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function ensureDevice() {
  const d = state.device;
  if (!d.id || !d.token) {
    d.id = randomId();
    d.token = randomToken();
    await saveDevice();
  }
  return d;
}

// Calls the school server as this phone. Throws an Error with a message fit to show, and .status.
// Breakdowns wait longer (90 s) than the server gives Gemini (80 s), so the server's own message arrives.
async function school(path, body, { signal, seconds = 60 } = {}) {
  // A signed-in phone uses its session; otherwise the old phone secret (made now if there's none yet).
  let auth = state.account?.session ? `Session ${state.account.session}` : '';
  if (!auth) {
    const d = await ensureDevice();
    auth = `Device ${d.id}:${d.token}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), seconds * 1000);
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', () => controller.abort(), { once: true });
  let res;
  try {
    res = await fetch(`${SCHOOL_API}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: auth, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    if (signal?.aborted) throw new Error(CANCELLED);
    throw new Error(err?.name === 'AbortError' ? `No answer after ${seconds} seconds. Check your signal and try again.` : "Couldn't reach the school server. Check your signal and try again.");
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `The school server had a problem (${res.status}).`);
    err.status = res.status;
    err.code = data.code || '';
    // The session ended (disabled, reset, signed out from the admin area, too old): back to sign-in.
    // It was sent with this request, so a sign-in made meanwhile isn't thrown away.
    if (err.code === 'signed-out' && state.account && auth === `Session ${state.account.session}`) await signedOut(err.message);
    else if (err.code.startsWith('needs-') && state.account) {
      state.account.needs = err.code.slice('needs-'.length);
      saveAccount();
      render();
    }
    throw err;
  }
  return data;
}

function applyMe(me) {
  if (me.account && state.account) {
    Object.assign(state.account, { ...me.account, needs: me.needs || '' });
    saveAccount();
  }
  // This phone's old secret was moved to an account, but this app isn't signed in: forget the secret.
  if (me.status === 'moved' && !state.account) {
    state.device = { ...defaultDevice(), name: state.device.name };
    me = { ...me, status: 'none' };
  }
  Object.assign(state.device, {
    status: me.status || 'none', name: me.name || state.device.name, admin: !!me.admin, owner: !!me.owner, adminExists: me.adminExists ?? state.device.adminExists,
  });
  if (typeof me.push === 'boolean') state.device.push = me.push;
  saveDevice();
}

// ---------- instructor accounts ----------

const saveAccount = () => db.setMeta('account', state.account ? { ...state.account } : null).catch(() => {});
// When the app was last on screen (unlocked). Going to the background stamps it; coming back or opening
// the app 12 hours or more later asks for the PIN. A locked app doesn't stamp, so reopening can't skip it.
let lastActiveAt = 0;
const markActive = () => {
  if (state.account?.needs === 'pin') return;
  lastActiveAt = Date.now();
  db.setMeta('lastActive', lastActiveAt).catch(() => {});
};

// Shows the notes for whoever is signed in (see accounts.js). Nothing is deleted.
async function loadItems() {
  const all = await db.all('items');
  state.items.clear();
  visibleItems(all, state.account?.id).forEach((i) => state.items.set(i.id, i));
}

async function signIn(button) {
  const username = ($('#si-user')?.value || '').trim();
  const password = $('#si-pass')?.value || '';
  if (!username || !password) {
    toast('Type your username and password');
    return;
  }
  button.disabled = true;
  button.textContent = 'Signing in…';
  try {
    const res = await school('/auth/sign-in', { username, password, label: deviceLabel(navigator.userAgent, isInstalled()) });
    state.account = { session: res.session, ...res.account, needs: res.needs || '' };
    await saveAccount();
    // The server moved this phone's approval to the account, so the old secret is no use now.
    if (res.linked || state.device.id) state.device = { ...defaultDevice(), name: state.device.name };
    applyMe(res);
    // Every note already on this phone becomes this account's (none are moved or deleted).
    const all = await db.all('items');
    const stamped = stampItems(all, state.account.id);
    if (stamped.length) await db.putMany('items', stamped);
    await loadItems();
    markActive();
    state.phones = null;
    state.accounts = null;
    state.accountFor = null;
    go('/', true);
    if (!state.account.needs) toast(`Signed in as ${state.account.name}`);
  } catch (err) {
    toast(err.message);
    button.disabled = false;
    button.textContent = 'Sign in';
  }
}

// The server ended this phone's session, or the instructor chose to sign out. Their notes stay on the
// phone, hidden until they sign in again.
async function signedOut(message) {
  state.account = null;
  await saveAccount();
  // The old phone secret was dropped at sign-in, so this phone starts again from "not joined".
  state.device = { ...defaultDevice(), name: state.device.name, adminExists: state.device.adminExists };
  saveDevice();
  state.accounts = null;
  state.phones = null;
  state.pendingCount = 0;
  await loadItems().catch(() => {});
  if (message) toast(message);
  go('/sign-in', true);
}

async function signOutHere() {
  if (!confirm('Sign out of this phone? Your saved breakdowns stay on it, hidden until you sign in again.')) return;
  try {
    await school('/auth/sign-out', {});
  } catch { /* signed out here either way */ }
  await signedOut('Signed out');
}

async function choosePassword(button) {
  const current = $('#pw-current')?.value || '';
  const password = $('#pw-new')?.value || '';
  if (password !== ($('#pw-again')?.value || '')) {
    toast("The two passwords don't match");
    return;
  }
  button.disabled = true;
  try {
    applyMe(await school('/auth/password', state.account.needs === 'password' ? { password } : { current, password }));
    toast(state.account.needs ? 'Password saved. Now set a PIN for this phone.' : 'Password changed. Your other phones were signed out.');
    render();
  } catch (err) {
    toast(err.message);
    button.disabled = false;
  }
}

async function choosePin(button) {
  const pin = $('#pin-new')?.value || '';
  if (pin !== ($('#pin-again')?.value || '')) {
    toast("The two PINs don't match");
    return;
  }
  button.disabled = true;
  try {
    const first = state.account.needs === 'pin-set';
    applyMe(await school('/auth/pin-set', { pin }));
    markActive();
    toast(first ? `You're all set, ${state.account.name}` : 'PIN changed');
    render();
  } catch (err) {
    toast(err.message);
    button.disabled = false;
  }
}

async function unlockWithPin(button) {
  const pin = $('#pin-enter')?.value || '';
  if (!/^\d{6}$/.test(pin)) {
    toast('Type your 6-number PIN');
    return;
  }
  button.disabled = true;
  try {
    applyMe(await school('/auth/pin', { pin }));
    markActive();
    render();
    syncSchool({ force: true });
  } catch (err) {
    toast(err.message);
    if (state.account) {
      button.disabled = false;
      const input = $('#pin-enter');
      if (input) input.value = '';
    }
  }
}

// Asks the school server where this phone stands (and, for admins, who's waiting). Re-renders only
// if something visible changed and nobody's typing, so a background check never eats your words.
let lastSync = 0;
async function syncSchool({ force = false } = {}) {
  if (!force && Date.now() - lastSync < 20000) return;
  lastSync = Date.now();
  const seen = () => JSON.stringify([state.device.status, state.device.admin, state.device.adminExists, state.pendingCount, state.account?.needs, state.account?.role]);
  const before = seen();
  try {
    applyMe(await school('/me'));
    if (state.account?.needs) { // the server wants a password or PIN first: put that screen up
      if (seen() !== before) render();
      return;
    }
    if (state.device.admin) {
      state.phones = await school('/admin/phones');
      state.pendingCount = state.phones.phones.filter((p) => p.status === 'pending').length;
    }
    if (state.device.push && (state.device.admin || state.account)) resyncPush();
  } catch {
    return; // offline or server down: keep what we knew
  }
  const after = seen();
  const typing = document.activeElement?.matches?.('input, textarea');
  if (before !== after && !typing && ['write', 'settings', 'routes'].includes(parseRoute().name)) render();
}

let draftTimer;
function saveDraft(now = false) {
  clearTimeout(draftTimer);
  const write = () => db.setMeta('draft', { ...state.draft }).catch(() => {});
  if (now) write();
  else draftTimer = setTimeout(write, 400);
}

async function saveItem(item) {
  if (state.account && !item.accountId) item.accountId = state.account.id; // whose note it is (accounts.js)
  await db.put('items', item);
  state.items.set(item.id, item);
  askPersist();
}

// ---------- routing ----------

function parseRoute() {
  let p;
  try {
    p = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    p = []; // a mangled link shouldn't break the app; just show the first tab
  }
  switch (p[0]) {
    case 'saved':
      if (p[1] === 'new') return { name: 'item', id: null };
      if (p[1] && p[2] === 'modify') return { name: 'modify', id: p[1] };
      if (p[1]) return { name: 'item', id: p[1] };
      return { name: 'saved' };
    case 'review': return { name: 'review' };
    case 'routes': return parseRoutesPath(p);
    case 't': return { name: 'shared', id: p[1] || '' }; // a test route sent to a student
    case 'settings': return { name: 'settings' };
    case 'modify': return { name: 'modify', id: null }; // the fresh breakdown on the first tab
    case 'phones': return { name: 'phones' };
    case 'accounts': return { name: 'accounts' };
    case 'permit': case 'permits': return parsePermitRoute(p);
    case 'sign-in': return { name: 'sign-in' };
    default: return { name: 'write' };
  }
}

function go(path, replace = false) {
  const hash = `#${path}`;
  if (replace) {
    history.replaceState(null, '', hash);
    render();
  } else if (location.hash === hash) {
    render();
  } else {
    location.hash = hash;
  }
}

function render() {
  const r = parseRoute();
  const key = `${r.name}:${r.view ?? ''}:${r.id ?? ''}`;
  document.body.classList.remove('typing');
  keepAwake('review', r.name === 'review');
  keepAwake('dictating', false); // re-rendering replaces the notes box, so it's no longer focused
  if (r.name !== 'routes' && r.name !== 'shared') leaveRoutes(); // frees the map; phones only allow a few at once
  // Camera off, permit photo and typed name forgotten (or an admin's opened photos dropped) on leaving.
  leavePermits(state.account?.needs ? '' : r.name);
  // Signed in but owing a password or PIN: nothing else shows (a student's route link has no sign-in).
  if (state.account?.needs && r.name !== 'shared') {
    leaveRoutes();
    renderLock();
    state.lastView = 'lock';
    return;
  }
  switch (r.name) {
    case 'saved': renderSaved(); break;
    case 'item': renderItem(r.id); break;
    case 'modify': renderModify(r.id); break;
    case 'review': renderReview(); break;
    case 'routes': renderRoutes(r); break;
    case 'shared': renderShared(r.id); break;
    case 'settings': renderSettings(); break;
    case 'phones': renderPhones(); break;
    case 'accounts': renderAccounts(); break;
    case 'permit': renderPermit(); break;
    case 'permits': renderPermitsAdmin(); break;
    case 'sign-in': renderSignIn(); break;
    default: renderWrite();
  }
  if (key !== state.lastView) window.scrollTo(0, 0);
  state.lastView = key;
}

// ---------- shared pieces ----------

function header({ left = '', title = '', right = '' }) {
  return `<header class="bar"><div class="bar-inner">
    <div class="bar-side">${left}</div>
    <h1 class="bar-title">${esc(title)}</h1>
    <div class="bar-side bar-right">${right}</div>
  </div></header>`;
}

const settingsLink = `<a class="bar-btn icon-only" href="#/settings" aria-label="Settings">${ICON.gear}</a>`;
const backLink = (to, label) => `<a class="bar-btn" href="#${esc(to)}">${ICON.back}<span>${esc(label)}</span></a>`;

function tabbar(active) {
  const tab = (id, href, icon, label) => `<a class="tab${active === id ? ' on' : ''}" href="${href}"${active === id ? ' aria-current="page"' : ''}>${icon}<span>${label}</span></a>`;
  return `<nav class="tabbar" aria-label="Sections"><div class="tabbar-inner">
    ${tab('write', '#/', ICON.mic, 'Break down')}
    ${tab('saved', '#/saved', ICON.bookmark, 'Saved')}
    ${tab('routes', '#/routes', ICON.route, 'Routes')}
    ${tab('review', '#/review', ICON.starLine, 'Review')}
  </div></nav>`;
}

// ---------- getting the app onto the phone ----------

function platform() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'other';
}

const isInstalled = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

// On an iPhone, anything set up in a Safari tab stays in Safari, so install first.
const inSafariNotInstalled = () => platform() === 'ios' && !isInstalled();

// The walkthrough takes over the first tab until the app is installed or "Not now" is tapped.
let installDismissed = false;
const showInstallScreen = () => !isInstalled() && !installDismissed && platform() !== 'other';

// Android browsers hand the page an install prompt it can show on its own button.
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.installPrompt = e;
  if (parseRoute().name === 'write' && showInstallScreen()) render();
});
addEventListener('appinstalled', () => {
  state.installPrompt = null;
  state.justInstalled = true;
  if (parseRoute().name === 'write') render();
});

const SHARE_GLYPH = '<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M16 6l-4-4-4 4M12 2v13"/></svg>';
const PLUS_GLYPH = '<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8M8 12h8"/></svg>';
const DOTS_GLYPH = '<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="2" fill="currentColor" stroke="none"/></svg>';
const VDOTS_GLYPH = '<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="2" fill="currentColor" stroke="none"/></svg>';

// Where the Share button lives differs by browser, and Safari's own layout varies by
// version and setting, so the words stay general and the animation shows the icon to look for.
function shareHint() {
  const ua = navigator.userAgent;
  if (/CriOS/.test(ua)) return "In Chrome it's in the address bar.";
  if (/FxiOS/.test(ua)) return "In Firefox it's behind the ••• button at the bottom.";
  if (/EdgiOS/.test(ua)) return "In Edge it's behind the ··· button at the bottom.";
  return "In Safari it's in the bar at the bottom of the screen. If you see ••• there instead, tap that first.";
}

// A looping animation of the three taps, drawn in CSS: Share, Add to Home Screen, Add.
function installDemo(kind) {
  const android = kind === 'android';
  const trigger = android ? VDOTS_GLYPH : SHARE_GLYPH;
  const row = android ? 'Add to Home screen' : 'Add to Home Screen';
  const last = android ? 'Install' : 'Add';
  return `<div class="demo${android ? ' demo-android' : ''}" aria-hidden="true">
    <div class="demo-phone"><div class="demo-screen">
      <div class="demo-page"><i></i><i></i><i></i><i></i></div>
      <div class="demo-sheet">
        <div class="demo-row">${android ? 'New tab' : 'Copy'}</div>
        <div class="demo-row">${android ? 'Bookmarks' : 'Add to Reading List'}</div>
        <div class="demo-row hit">${row} ${PLUS_GLYPH}</div>
        <div class="demo-row">${android ? 'Desktop site' : 'Print'}</div>
      </div>
      <div class="demo-add"><span>Cancel</span><b>${row}</b><span class="hit">${last}</span></div>
      <div class="demo-home"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><span class="demo-icon"><img src="icons/icon-192.png" alt=""><b>KS Glovebox</b></span></div>
      <div class="demo-bar"><span class="demo-trigger">${trigger}</span></div>
      <div class="demo-tap"></div>
    </div></div>
    <div class="demo-caption"><span>1 · Tap ${android ? 'the menu' : 'Share'}</span><span>2 · Tap ${row}</span><span>3 · Tap ${last}</span><span>Then open it from your Home Screen</span></div>
  </div>`;
}

function installScreen() {
  const ios = platform() === 'ios';
  const icon = '<img class="install-icon" src="icons/icon-192.png" width="72" height="72" alt="">';
  let body;
  if (state.justInstalled) {
    body = `${icon}
      <h2>Installed</h2>
      <p>From now on, open <strong>KS Glovebox</strong> from the icon on your Home Screen.</p>
      <button class="btn btn-block" data-action="dismiss-install">Keep going here for now</button>`;
  } else if (ios) {
    body = `${icon}
      <h2>Add this app to your Home Screen</h2>
      <p>Three taps, then it opens like any other app.</p>
      ${installDemo('ios')}
      <ol class="install-steps">
        <li><span class="num">1</span><div><strong>Tap Share</strong>, the square with an arrow.<span class="fine">${shareHint()}</span></div><span class="key">${SHARE_GLYPH}</span></li>
        <li><span class="num">2</span><div><strong>Tap Add to Home Screen.</strong><span class="fine">It's in the list. Scroll up a little if you don't see it.</span></div><span class="key">${PLUS_GLYPH}</span></li>
        <li><span class="num">3</span><div><strong>Tap Add</strong>, top right. Then open the new <strong>KS Glovebox</strong> icon.</div></li>
      </ol>
      <button class="link-btn" data-action="dismiss-install">Not now, keep using it in the browser</button>
      <p class="fine center">Anything you set up here in the browser stays in the browser and won't carry over.</p>`;
  } else if (state.installPrompt) {
    body = `${icon}
      <h2>Install this app</h2>
      <p>Then it opens from your Home Screen like any other app. It's free and takes a few seconds.</p>
      <button class="btn btn-primary btn-block btn-tall" data-action="install-app">Install</button>
      <button class="link-btn" data-action="dismiss-install">Not now</button>`;
  } else {
    body = `${icon}
      <h2>Add this app to your Home Screen</h2>
      <p>Two taps, then it opens like any other app.</p>
      ${installDemo('android')}
      <ol class="install-steps">
        <li><span class="num">1</span><div><strong>Tap the menu</strong> at the top right of the browser.</div><span class="key">${VDOTS_GLYPH}</span></li>
        <li><span class="num">2</span><div><strong>Tap Add to Home screen</strong> (or <strong>Install app</strong>), then <strong>Install</strong>.<span class="fine">Samsung's browser: tap the ≡ menu, then <strong>Add page to</strong>, then <strong>Home screen</strong>.</span></div></li>
      </ol>
      <p class="fine">Don't see either? Tap the menu and choose <strong>Open in Chrome</strong> first, then try again.</p>
      <button class="link-btn" data-action="dismiss-install">Not now</button>`;
  }
  return `${header({ title: 'KS Glovebox' })}
    <main class="view install"><section class="card install-card">${body}</section></main>`;
}

async function installApp() {
  const p = state.installPrompt;
  if (!p) return;
  state.installPrompt = null;
  p.prompt();
  const { outcome } = await p.userChoice.catch(() => ({ outcome: 'dismissed' }));
  if (outcome !== 'accepted') render(); // they backed out: back to the instructions
}

// A reminder for anyone who tapped "Not now".
function installBanner() {
  if (isInstalled() || platform() === 'other') return '';
  const how = platform() === 'ios'
    ? 'In Safari, tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>. Anything set up here in Safari stays in Safari.'
    : 'Tap the browser menu, then <strong>Add to Home screen</strong>.';
  return `<div class="banner banner-gold"><div><strong>Add this app to your Home Screen.</strong> ${how}</div><button class="btn btn-small" data-action="show-install">Show me</button></div>`;
}

// First-run help for someone new: ask the school's admin to approve this phone, once.
function setupCard() {
  if (state.account || aiProvider() || inSafariNotInstalled()) return '';
  const d = state.device;
  const signInLine = '<p class="hint">Got a username from your admin? <a href="#/sign-in">Sign in</a> instead.</p>';
  if (d.status === 'pending') {
    return `<section class="card setup-card">
      <h2>Waiting for approval</h2>
      <p>You asked to join as <strong>${esc(d.name)}</strong>. As soon as your admin approves this phone, <strong>Break it down</strong> writes breakdowns for you. You only do this once.</p>
      <button class="btn btn-primary btn-block" data-action="check-approval">Check again</button>
      <a class="btn btn-block" href="${esc(adminTextLink(d.name))}">Text your admin</a>
      ${signInLine}
    </section>`;
  }
  if (state.settings.setupDismissed) return '';
  const firstAdmin = d.adminExists === false
    ? '<p class="hint">Setting this up for the school? <a href="#/settings">Become the admin</a> in Settings instead.</p>'
    : '';
  return `<section class="card setup-card">
    <h2>Turn on free AI</h2>
    <p>Sign in with the account your admin gave you, and <strong>Break it down</strong> writes the breakdown for you. It's free.</p>
    <a class="btn btn-primary btn-block" href="#/sign-in">Sign in</a>
    <p class="hint">No account yet? Ask to join instead: type your first name, and your admin approves this phone once.</p>
    <label class="field"><span class="label">First name</span>
      <input id="join-name" value="${esc(d.name)}" maxlength="40" autocomplete="given-name" autocapitalize="words" enterkeyhint="send"></label>
    <button class="btn btn-block" data-action="join">Ask to join</button>
    ${firstAdmin}
    <p class="hint">Have your own Gemini key? <button class="link-inline" data-action="paste-gemini-key">Paste key</button></p>
    <button class="link-btn" data-action="dismiss-setup">Not now</button>
  </section>`;
}

// An approved phone that hasn't moved to an account yet (Release A): asked on every visit.
function accountBanner() {
  if (state.account || state.device.status !== 'approved') return '';
  return `<div class="banner banner-gold"><span>Sign in with the account your admin gave you. Your saved breakdowns stay on this phone.</span><a class="btn btn-small" href="#/sign-in">Sign in</a></div>`;
}

function renderSignIn() {
  if (state.account) return go('/', true);
  app.innerHTML = `
    ${header({ left: backLink('/', 'Back'), title: 'Sign in' })}
    <main class="view auth">
      <section class="card">
        <h2 class="card-title">Sign in with the account your admin gave you</h2>
        <label class="field"><span class="label">Username</span>
          <input id="si-user" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="40" enterkeyhint="next"></label>
        <label class="field"><span class="label">Password</span>
          <input id="si-pass" type="password" autocomplete="current-password" maxlength="200" enterkeyhint="go"></label>
        <button class="btn btn-primary btn-block" data-action="sign-in">Sign in</button>
        <p class="fine">First time? Use the temporary password from your admin; you'll choose your own next, then a 6-number PIN for this phone.</p>
        <p class="fine">Your saved breakdowns stay on this phone. Signing in in this same app keeps them.</p>
      </section>
      <p class="hint center">Forgot your password? Ask your admin to reset it.</p>
    </main>`;
}

// Owing a new password, a PIN for this phone, or the PIN after 12 hours: the whole app waits behind this.
function renderLock() {
  const a = state.account;
  const pinBoxes = (id, label, auto = 'off') => `<label class="field"><span class="label">${label}</span>
    <input id="${id}" class="pin-input" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="${auto}"></label>`;
  let body = '';
  if (a.needs === 'password') {
    body = `<h2 class="card-title">Hi ${esc(a.name)}. Choose your own password</h2>
      <p>At least 10 characters. A short phrase is easiest to remember, like <em>blue truck on ray road</em>.</p>
      <label class="field"><span class="label">New password</span><input id="pw-new" type="password" autocomplete="new-password" maxlength="200"></label>
      <label class="field"><span class="label">Same again</span><input id="pw-again" type="password" autocomplete="new-password" maxlength="200"></label>
      <button class="btn btn-primary btn-block" data-action="choose-password">Save password</button>`;
  } else if (a.needs === 'pin-set') {
    body = `<h2 class="card-title">Set a PIN for this phone</h2>
      <p>6 numbers. After the app has been closed for 12 hours, it asks for the PIN instead of your password.</p>
      ${pinBoxes('pin-new', 'PIN')}${pinBoxes('pin-again', 'Same again')}
      <button class="btn btn-primary btn-block" data-action="choose-pin">Set PIN</button>`;
  } else {
    body = `<h2 class="card-title">Welcome back, ${esc(a.name)}</h2>
      <p>Enter this phone's PIN to open the app. It needs signal to check.</p>
      ${pinBoxes('pin-enter', 'PIN')}
      <button class="btn btn-primary btn-block" data-action="unlock">Unlock</button>`;
  }
  app.innerHTML = `
    ${header({ title: 'KS Glovebox' })}
    <main class="view auth">
      <section class="card">${body}</section>
      <p class="hint center">${a.needs === 'pin' ? 'Forgot your PIN? ' : 'Not you? '}<button class="link-inline" data-action="sign-out-lock">Sign in with a password</button></p>
    </main>`;
  $('input', app)?.focus();
}

function adminBanner() {
  if (!state.device.admin || !state.pendingCount) return '';
  const who = state.pendingCount === 1 ? '1 phone is' : `${state.pendingCount} phones are`;
  return `<div class="banner banner-gold"><span>${who} waiting for your approval.</span><a class="btn btn-small" href="#/phones">Review</a></div>`;
}

async function joinSchool(button) {
  const name = ($('#join-name')?.value || '').trim();
  if (!name) {
    toast('Type your first name first');
    $('#join-name')?.focus();
    return;
  }
  button.disabled = true;
  button.textContent = 'Sending…';
  try {
    applyMe(await school('/join', { name }));
    toast('Request sent. Your admin needs to approve this phone.');
  } catch (err) {
    toast(err.message);
  }
  render();
}

async function checkApproval(button) {
  button.disabled = true;
  button.textContent = 'Checking…';
  await syncSchool({ force: true });
  toast(state.device.status === 'approved' ? "You're approved. Break it down is ready." : 'Not approved yet. Try again once your admin has approved it.');
  render();
}

function backupBanner() {
  const { lastBackup } = state.settings;
  if (state.items.size < 5) return '';
  const changed = [...state.items.values()].some((i) => (i.updatedAt || 0) > (lastBackup || 0));
  const days = lastBackup ? Math.floor((Date.now() - lastBackup) / 864e5) : null;
  if (!changed || (days !== null && days < 14)) return '';
  const text = days === null ? "You haven't saved a backup yet." : `Your last backup was ${days} days ago.`;
  return `<div class="banner banner-gold"><span>${text}</span><button class="btn btn-small" data-action="backup">Back up</button></div>`;
}

// ---------- tab 1: break down a lesson ----------

function renderWrite() {
  const d = state.draft;
  if (showInstallScreen()) {
    app.innerHTML = installScreen();
    return;
  }
  app.innerHTML = `
    ${header({ title: 'Lesson Breakdown', left: state.account?.session ? `<a class="bar-btn" href="#/permit">Permit</a>` : '', right: settingsLink })}
    <main class="view with-tabs">
      ${installBanner()}
      ${accountBanner()}
      ${adminBanner()}
      ${setupCard()}
      <label class="field"><span class="label big-label">What happened in the lesson?</span>
        <textarea id="raw" class="big" rows="6" placeholder="Tap here, then tap the 🎤 on your keyboard and talk it through: what you worked on, how they did, and what needs work.">${esc(d.raw)}</textarea></label>
      <p class="hint">Talk like you would to a coworker. Rambling is fine.</p>
      <div id="write-actions" class="write-actions">${writeActions()}</div>
      <div id="result">${resultCard()}</div>
    </main>
    ${tabbar('write')}`;
  $$('textarea', app).forEach(autosize);
}

// A phone's own Gemini key wins, then the school's AI once this phone is approved, then ChatGPT.
function aiProvider() {
  if (state.settings.geminiKey) return 'gemini';
  if (state.device.status === 'approved') return 'school';
  if (state.settings.apiKey) return 'chatgpt';
  if (state.settings.claudeKey) return 'claude';
  return null;
}

const PROVIDER_NOTE = { gemini: 'Free, with Google Gemini', school: 'Free, through Key Skills', chatgpt: 'Using ChatGPT (paid)', claude: 'Using Claude (paid)' };

// Writes a breakdown (or a modified one) with whichever AI this phone uses.
// One AI request runs at a time. New lesson, Cancel or Done stops it, and a late answer from a
// stopped request is thrown away instead of landing in whatever's on screen by then.
let inflight = null;
let inflightCount = 0;

function startRequest() {
  if (inflight) {
    inflight.controller.abort();
    // Whatever was waiting on the old request must not stay "busy" forever.
    state.busy = false;
    if (state.modify) state.modify.busy = false;
  }
  inflight = { id: ++inflightCount, controller: new AbortController(), startedAt: Date.now() };
  return inflight;
}

// A running count on the button, so a slow answer looks slow rather than stuck.
const elapsedLabel = () => (inflight ? `${Math.round((Date.now() - inflight.startedAt) / 1000)}s` : '');
setInterval(() => {
  const el = $('#write-secs');
  if (el && inflight) el.textContent = elapsedLabel();
}, 1000);

const isCurrent = (run) => inflight?.id === run.id && !run.controller.signal.aborted;

function cancelWriting() {
  inflight?.controller.abort();
  inflight = null;
  state.busy = false;
  if (state.modify) state.modify.busy = false;
  keepAwake('writing', false);
}

async function askAI({ raw, current, change, signal }) {
  const { geminiKey, apiKey, model, claudeKey, claudeModel, extra, style } = state.settings;
  const modifying = current !== undefined;
  if (aiProvider() === 'school') {
    try {
      const data = await school(modifying ? '/modify' : '/breakdown', { raw, current, change, extra, style }, { signal, seconds: 90 });
      return data.text;
    } catch (err) {
      // Approval can be taken away; find out so the join card comes back.
      if (err.status === 401 || err.status === 403) await syncSchool({ force: true });
      throw err;
    }
  }
  const system = systemPrompt(extra, style);
  const user = modifying ? modifyMessage({ raw, current, change }) : userMessage({ raw });
  switch (aiProvider()) {
    case 'gemini': return writeWithGemini({ apiKey: geminiKey, system, user, signal });
    case 'claude': return writeWithClaude({ apiKey: claudeKey, model: claudeModel || DEFAULT_CLAUDE_MODEL, system, user, signal });
    default: return writeWithChatGPT({ apiKey, model: model || DEFAULT_MODEL, system, user, signal });
  }
}

function writeActions() {
  const provider = aiProvider();
  if (provider) {
    // While it's writing, the same button is the cancel.
    return `<button class="btn btn-primary btn-block btn-tall" data-action="${state.busy ? 'cancel-writing' : 'generate'}">
      ${state.busy ? `<span class="spinner" aria-hidden="true"></span> Writing… <span id="write-secs">${elapsedLabel()}</span> · tap to cancel` : `${ICON.zap} Break it down`}
    </button>
    <p class="hint center">${PROVIDER_NOTE[provider]}</p>`;
  }
  return `<div class="two">
      <button class="btn btn-primary" data-action="copy-ai" data-ai="chatgpt">Copy for ChatGPT</button>
      <button class="btn" data-action="copy-ai" data-ai="claude">Copy for Claude</button>
    </div>
    <div id="ai-next" class="ai-next" hidden></div>
    <button class="btn btn-block btn-outline" data-action="paste-reply">Paste the reply</button>
    <div id="paste-wrap" class="paste-wrap" hidden>
      <textarea id="f-paste" rows="3" placeholder="Press and hold here, then tap Paste"></textarea>
      <button class="btn btn-block" data-action="use-paste">Use this reply</button>
    </div>
    <p class="hint center">Turn on free AI above to skip the copying and pasting.</p>`;
}

function resultCard() {
  const d = state.draft;
  if (!d.result) return '';
  const body = state.editingResult
    ? `<textarea id="result-text" class="result-edit" rows="10">${esc(d.result)}</textarea>`
    : `<div class="text result-text">${esc(d.result)}</div>`;
  return `<section class="card result">
    <div class="result-head"><h2>Breakdown</h2>${d.savedId ? '<span class="pill">Saved</span>' : ''}</div>
    ${body}
    <button class="btn btn-primary btn-block btn-tall result-copy" data-action="copy-result">${ICON.copy} Copy</button>
    <div class="two">
      <button class="btn" data-action="edit-result">${state.editingResult ? 'Done editing' : 'Edit'}</button>
      <button class="btn" data-action="modify-result">${ICON.zap} Modify</button>
    </div>
    <div class="two">
      <button class="btn" data-action="save-result"${d.savedId ? ' disabled' : ''}>${d.savedId ? 'Saved ✓' : `${ICON.bookmark} Save`}</button>
      <button class="btn btn-white" data-action="start-over">New lesson</button>
    </div>
  </section>`;
}

function refreshWrite({ scrollToResult = false } = {}) {
  if (parseRoute().name !== 'write') return;
  $('#write-actions').innerHTML = writeActions();
  $('#result').innerHTML = resultCard();
  $$('#result textarea').forEach(autosize);
  if (scrollToResult) $('#result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// A fresh breakdown isn't kept unless the instructor taps Save.
function setResult(text) {
  const d = state.draft;
  d.result = text;
  d.aiText = text; // what the AI wrote, so a hand edit can be told apart later
  d.savedId = null;
  state.editingResult = false;
  saveDraft(true);
  refreshWrite({ scrollToResult: true });
}

async function saveResult() {
  const d = state.draft;
  if (!d.result.trim() || d.savedId) return;
  const now = Date.now();
  const item = { id: uid(), title: '', text: d.result, raw: d.raw, pinned: false, createdAt: now, updatedAt: now };
  try {
    await saveItem(item);
  } catch {
    toast("Couldn't save it. Try again.");
    return;
  }
  d.savedId = item.id;
  saveDraft(true);
  refreshWrite();
  toast('Saved. Find it on the Saved tab.');
}

function needRaw() {
  if (state.draft.raw.trim()) return false;
  toast('First, say or type what happened in the lesson');
  $('#raw')?.focus();
  return true;
}

async function generate() {
  if (state.busy || needRaw()) return;
  const run = startRequest();
  state.busy = true;
  // If the screen locked mid-request, iOS would pause the app and the answer could be lost.
  keepAwake('writing', true);
  refreshWrite();
  try {
    const text = await askAI({ raw: state.draft.raw, signal: run.controller.signal });
    if (!isCurrent(run)) return; // stopped meanwhile: whoever stopped it already reset the screen
    state.busy = false;
    await setResult(cleanReply(text));
    toast('Done. Tap Copy to paste it anywhere.');
  } catch (err) {
    if (!isCurrent(run) || err.message === CANCELLED) return;
    state.busy = false;
    if (aiProvider()) refreshWrite();
    else render(); // lost school approval: bring the join card back
    toast(err.message);
  } finally {
    if (isCurrent(run)) {
      inflight = null;
      keepAwake('writing', false);
    }
  }
}

async function copyForAI(which) {
  if (needRaw()) return;
  const ai = AI_APPS[which];
  const prompt = copyPrompt({ raw: state.draft.raw, extra: state.settings.extra, style: state.settings.style });
  const copied = await copyText(prompt);
  saveDraft(true);
  const box = $('#ai-next');
  box.hidden = false;
  box.innerHTML = copied
    ? `<p><strong>Copied.</strong> Open ${ai.label}, paste into a new chat and send. When it answers, copy the reply, come back here and tap <strong>Paste the reply</strong>.</p>
       <a class="btn btn-primary btn-block" href="${ai.url}" target="_blank" rel="noopener">Open ${ai.label}</a>`
    : `<p>Couldn't copy automatically. Press and hold the text below, tap <strong>Select All</strong>, then <strong>Copy</strong>.</p>
       <textarea class="prompt-box" readonly rows="6">${esc(prompt)}</textarea>
       <a class="btn btn-primary btn-block" href="${ai.url}" target="_blank" rel="noopener">Open ${ai.label}</a>`;
}

async function pasteReply() {
  let text = '';
  try {
    if (navigator.clipboard?.readText) text = await navigator.clipboard.readText();
  } catch {
    text = '';
  }
  if (text.trim()) {
    useReply(text);
    return;
  }
  $('#paste-wrap').hidden = false;
  $('#f-paste').focus();
  toast('Press and hold in the box, then tap Paste');
}

function useFallbackPaste() {
  const box = $('#f-paste');
  const text = box.value;
  if (!text.trim()) {
    toast('Paste the reply into the box first');
    box.focus();
    return;
  }
  box.value = '';
  $('#paste-wrap').hidden = true;
  useReply(text);
}

function useReply(text) {
  if (looksLikeOurPrompt(text)) {
    toast("That's still the question. Copy the AI's reply first.");
    return;
  }
  // Pasted text is saved, so check before keeping something that was on the clipboard by accident.
  if (!/covered today|how it went|next lesson/i.test(text) && !confirm("That doesn't look like a lesson breakdown. Use it anyway?")) return;
  setResult(cleanReply(text));
}

async function copyResult() {
  toast((await copyText(state.draft.result)) ? 'Copied. Paste it anywhere.' : "Couldn't copy. Press and hold the text instead.");
}

function toggleEditResult() {
  state.editingResult = !state.editingResult;
  refreshWrite();
  if (state.editingResult) $('#result-text')?.focus();
  // Finishing an edit just keeps it: no prompt to save it as a style example (Eli, 2026-12-07).
  // Examples are added only from Settings > My style.
}

// ---------- my style: examples of the instructor's own writing ----------

function addStyleExample(text, itemId = '') {
  const s = state.settings.style;
  const examples = s.examples.filter((e) => !(itemId && e.itemId === itemId) && e.text !== text.trim());
  examples.push({ text: text.trim().slice(0, STYLE_LIMITS.exampleChars), itemId, addedAt: Date.now() });
  state.settings.style = normalizeStyle({ ...s, examples }); // keeps only the newest few
  saveSettings();
}

function removeStyleExample(keep) {
  const s = state.settings.style;
  state.settings.style = normalizeStyle({ ...s, examples: s.examples.filter(keep) });
  saveSettings();
}

let resultTimer;
function onResultEdit(value) {
  const d = state.draft;
  d.result = value;
  saveDraft();
  clearTimeout(resultTimer);
  resultTimer = setTimeout(() => {
    const item = d.savedId && state.items.get(d.savedId);
    if (item) saveItem({ ...item, text: value, updatedAt: Date.now() }).catch(() => {});
  }, 500);
}

function startOver() {
  if (state.busy) cancelWriting(); // a breakdown mid-write would otherwise land in the new lesson
  state.draft = { raw: '', result: '', aiText: '', savedId: null };
  state.editingResult = false;
  saveDraft(true);
  renderWrite();
  $('#raw').focus();
}

// ---------- tab 2: saved and prewritten breakdowns ----------

function renderSaved() {
  app.innerHTML = `
    ${header({ title: 'Saved', right: '<a class="bar-btn strong" href="#/saved/new">+ New</a>' })}
    <main class="view with-tabs">
      ${backupBanner()}
      ${state.items.size ? `<div class="search"><input id="search" type="search" placeholder="Search saved breakdowns" value="${esc(state.query)}" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="search"></div>` : ''}
      <div id="results">${savedResults()}</div>
    </main>
    ${tabbar('saved')}`;
}

function savedResults() {
  if (!state.items.size) {
    return `<section class="card welcome">
      <h2>Nothing saved yet</h2>
      <p>When a breakdown is worth keeping, tap <strong>Save</strong> under it on the <strong>Break down</strong> tab.</p>
      <p>Tap <strong>+ New</strong> to add prewritten breakdowns you use a lot. Tap any of them to copy it, or <strong>Modify</strong> to have the AI tweak it.</p>
    </section>`;
  }
  const terms = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  const list = [...state.items.values()].filter((i) => {
    const hay = `${i.title} ${i.text}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
  const pinned = list.filter((i) => i.pinned).sort((a, b) => itemTitle(a).localeCompare(itemTitle(b)));
  const recent = list.filter((i) => !i.pinned).sort((a, b) => b.createdAt - a.createdAt);
  if (!pinned.length && !recent.length) return `<p class="empty-note">Nothing matches “${esc(state.query)}”.</p>`;
  let html = '<p class="hint top-hint">Tap a breakdown to copy it.</p>';
  if (pinned.length) html += `<h2 class="list-title">Prewritten</h2><div class="list">${pinned.map((i) => itemCard(i, terms)).join('')}</div>`;
  if (recent.length) html += `<h2 class="list-title">Saved</h2><div class="list">${recent.map((i) => itemCard(i, terms)).join('')}</div>`;
  return html;
}

function itemTitle(item) {
  return item.title || String(item.text).split('\n').find((l) => l.trim())?.trim() || 'Untitled';
}

function itemCard(item, terms) {
  // Written-up breakdowns have no title of their own, so they're headed by when they were written.
  // Untitled prewritten ones use their first line (and don't repeat it in the preview).
  const text = String(item.text);
  let title = item.title;
  let preview = text;
  let when = item.pinned ? '' : whenLabel(item.createdAt);
  if (!title && !item.pinned) {
    title = when;
    when = '';
  } else if (!title) {
    const lines = text.split('\n');
    const first = lines.findIndex((l) => l.trim());
    title = lines[first]?.trim() || 'Untitled';
    preview = lines.slice(first + 1).join('\n').trim();
  }
  return `<div class="card item" role="button" tabindex="0" data-action="copy-item" data-id="${esc(item.id)}">
    <div class="item-head">
      <div class="item-title">${highlight(title, terms)}</div>
      <div class="item-actions">
        <a class="mini" href="#/saved/${esc(item.id)}/modify">Modify</a>
        <a class="mini" href="#/saved/${esc(item.id)}">Edit</a>
      </div>
    </div>
    ${preview ? `<div class="item-text">${highlight(preview, terms)}</div>` : ''}
    <div class="item-foot">${when ? `<span>${esc(when)}</span>` : ''}<span class="copy-hint">${ICON.copy}<span>Tap to copy</span></span></div>
  </div>`;
}

// ---------- modify: ask the AI to tweak a breakdown ----------

// What Modify is working on: a saved breakdown, or (no id) the fresh one on the Break down tab.
function modifyTarget(id) {
  if (!id) {
    const d = state.draft;
    return d.result ? { text: d.result, raw: d.raw, back: '/', keep: 'Use this version', pending: 'Not used yet' } : null;
  }
  const item = state.items.get(id);
  return item ? { text: item.text, raw: item.raw, back: '/saved', keep: 'Save changes', pending: 'Not saved yet' } : null;
}

function renderModify(id) {
  const target = modifyTarget(id);
  if (!target) return go(id ? '/saved' : '/', true);
  if (!state.modify || state.modify.id !== id) state.modify = { id, change: '', result: '', busy: false };
  const m = state.modify;
  const byHand = id
    ? `use <a href="#/saved/${esc(id)}">Edit</a> to change it by hand`
    : 'tap Edit under the breakdown to change it by hand';
  const action = aiProvider()
    ? `<button class="btn btn-primary btn-block btn-tall" data-action="${m.busy ? 'cancel-modify' : 'run-modify'}">
        ${m.busy ? `<span class="spinner" aria-hidden="true"></span> Making changes… <span id="write-secs">${elapsedLabel()}</span> · tap to cancel` : `${ICON.zap} Modify it`}
      </button>
      <p class="hint center">Uses your original notes and only changes what you ask.</p>`
    : `<p class="hint">Modify needs one-tap AI. <a href="#/settings">Turn it on in Settings</a> (it's free), or ${byHand}.</p>`;
  app.innerHTML = `
    ${header({ left: '<button class="bar-btn" data-action="leave-modify">Done</button>', title: 'Modify' })}
    <main class="view modify">
      <section class="card result">
        <div class="result-head"><h2>${m.result ? 'New version' : 'Breakdown'}</h2>${m.result ? `<span class="pill pill-gold">${target.pending}</span>` : ''}</div>
        <div class="text result-text">${esc(m.result || target.text)}</div>
        ${m.result ? `<div class="two">
          <button class="btn btn-primary" data-action="save-modify">${target.keep}</button>
          <button class="btn" data-action="undo-modify">Undo changes</button>
        </div>` : ''}
      </section>
      <section class="step">
        <label class="field"><span class="label big-label">${m.result ? 'Anything else to change?' : 'What should change?'}</span>
          <textarea id="mod-change" rows="3" placeholder="e.g. Make it shorter. Add that the student needs to check mirrors before braking.">${esc(m.change)}</textarea></label>
        ${action}
      </section>
    </main>`;
  $$('textarea', app).forEach(autosize);
}

async function runModify() {
  const m = state.modify;
  const target = m && modifyTarget(m.id);
  if (!target || m.busy) return;
  if (!m.change.trim()) {
    toast('First, say or type what should change');
    $('#mod-change')?.focus();
    return;
  }
  const run = startRequest();
  m.busy = true;
  keepAwake('writing', true);
  render();
  try {
    const text = await askAI({ raw: target.raw, current: m.result || target.text, change: m.change, signal: run.controller.signal });
    if (!isCurrent(run)) return;
    m.result = cleanReply(text);
    m.change = '';
    toast(`Done. Tap ${target.keep} to keep and copy it.`);
  } catch (err) {
    if (!isCurrent(run) || err.message === CANCELLED) return;
    toast(err.message);
  } finally {
    if (isCurrent(run)) {
      inflight = null;
      m.busy = false;
      keepAwake('writing', false);
      if (parseRoute().name === 'modify' && state.modify === m) {
        render();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  }
}

async function saveModify() {
  const m = state.modify;
  if (!m?.result) return;
  const text = m.result;
  const copied = await copyText(text);
  const done = (what) => (copied
    ? toast(`${what} and copied. Paste it anywhere.`)
    : toast(`${what}, but the copy failed.`, { label: 'Retry', run: () => retryCopy(text) }));
  if (!m.id) {
    // The fresh breakdown takes the new version, and so does its saved copy if it has one,
    // the same as editing it by hand.
    const d = state.draft;
    const saved = d.savedId && state.items.get(d.savedId);
    if (saved) {
      try {
        await saveItem({ ...saved, text: m.result, updatedAt: Date.now() });
      } catch {
        toast("Couldn't update the saved copy. Try again.");
        return;
      }
    }
    d.result = m.result;
    d.aiText = m.result;
    saveDraft(true);
    state.modify = null;
    done('Updated');
    backToBreakdown();
    return;
  }
  const item = state.items.get(m.id);
  if (!item) return;
  try {
    await saveItem({ ...item, text: m.result, updatedAt: Date.now() });
  } catch {
    toast("Couldn't save the changes. Try again.");
    return;
  }
  if (state.draft.savedId === item.id) {
    state.draft.result = m.result;
    saveDraft(true);
  }
  state.modify = null;
  done('Saved');
  go('/saved', true);
}

function leaveModify() {
  const m = state.modify;
  if (m?.result && !confirm(m.id ? 'Leave without saving the new version?' : 'Leave without using the new version?')) return;
  if (m?.busy) cancelWriting();
  state.modify = null;
  if (m?.id) go('/saved', true);
  else backToBreakdown();
}

function backToBreakdown() {
  go('/', true);
  $('#result')?.scrollIntoView({ block: 'start' });
}

async function copyItem(el) {
  const item = state.items.get(el.dataset.id);
  if (!item) return;
  const ok = await copyText(item.text);
  toast(ok ? 'Copied. Paste it anywhere.' : "Couldn't copy");
  if (ok && el.classList.contains('item')) {
    el.classList.add('copied');
    const hint = el.querySelector('.copy-hint span');
    if (hint) hint.textContent = 'Copied';
    setTimeout(() => {
      el.classList.remove('copied');
      if (hint) hint.textContent = 'Tap to copy';
    }, 1500);
  }
}

function renderItem(id) {
  const item = id ? state.items.get(id) : null;
  if (id && !item) return go('/saved', true);
  const idAttr = item ? esc(item.id) : '';
  app.innerHTML = `
    ${header({
      left: '<a class="bar-btn" href="#/saved">Cancel</a>',
      title: item ? 'Edit' : 'New prewritten',
      right: `<button class="bar-btn strong" data-action="save-item" data-id="${idAttr}">Save</button>`,
    })}
    <main class="view">
      <label class="field"><span class="label">Title <span class="optional">optional</span></span>
        <input id="i-title" value="${esc(item?.title)}" placeholder="e.g. First lesson: the basics" autocomplete="off"></label>
      <label class="field"><span class="label">Breakdown</span>
        <textarea id="i-text" class="big" rows="10" placeholder="Type or dictate a breakdown you use often.">${esc(item?.text)}</textarea></label>
      <label class="check"><input id="i-pinned" type="checkbox"${!item || item.pinned ? ' checked' : ''}><span>Prewritten (keep it at the top)</span></label>
      <button class="btn btn-block" data-action="copy-edit">${ICON.copy} Copy</button>
      ${item ? `<button class="btn btn-block btn-danger" data-action="delete-item" data-id="${idAttr}">Delete</button>` : ''}
    </main>`;
  $$('textarea', app).forEach(autosize);
}

async function saveItemForm(id) {
  const text = $('#i-text').value.trim();
  if (!text) {
    toast('Type the breakdown first');
    $('#i-text').focus();
    return;
  }
  const existing = id ? state.items.get(id) : null;
  const now = Date.now();
  const item = {
    ...(existing || { id: uid(), raw: '', createdAt: now }),
    title: $('#i-title').value.trim(),
    text,
    pinned: $('#i-pinned').checked,
    updatedAt: now,
  };
  await saveItem(item);
  if (state.draft.savedId === item.id) {
    state.draft.result = item.text;
    saveDraft(true);
  }
  toast('Saved');
  go('/saved', true);
}

async function deleteItem(id) {
  if (!state.items.has(id) || !confirm("Delete this breakdown? This can't be undone.")) return;
  await db.del('items', id);
  state.items.delete(id);
  if (state.draft.savedId === id) {
    state.draft.savedId = null;
    saveDraft(true);
  }
  toast('Deleted');
  go('/saved', true);
}

// ---------- tab 3: review card ----------

function reviewMessage() {
  const { schoolName, reviewUrl } = state.settings;
  return `Thanks for choosing ${schoolName || 'us'}! If you have a minute, a quick review would mean a lot and helps other families find us: ${reviewUrl}`;
}

function schoolBrand(name) {
  if (!name) return '';
  const m = name.match(/^(.*\S)\s+(driving school)$/i);
  return `<div class="rv-brand">
    <div class="rv-name">${esc(m ? m[1] : name)}</div>
    <div class="rv-road" aria-hidden="true"></div>
    ${m ? `<div class="rv-school">${esc(m[2])}</div>` : ''}
  </div>`;
}

// With the school's own link, show Eli's full review card (his 2026-09-17 version, whose QR code
// scans). With any other link, fall back to a drawn card with a QR code for that link.
function renderReview() {
  const { reviewUrl } = state.settings;
  const card = reviewUrl === REVIEW_DEFAULTS.reviewUrl
    ? `<div class="rv-image-wrap">
        <img src="review-card.webp" width="1023" height="1537" alt="Please leave a review. Scan the QR code. Key Skills Driving School, a veteran-owned business.">
        <button class="rv-link-hit" data-action="copy-review" aria-label="Copy the review link"></button>
      </div>`
    : drawnReviewCard();
  app.innerHTML = `
    ${header({ title: 'Review', right: `<button class="bar-btn strong" data-action="share-review">${ICON.send}<span>Send</span></button>` })}
    <main class="view with-tabs review-view">${card}</main>
    ${tabbar('review')}`;
}

function drawnReviewCard() {
  const { reviewUrl, reviewFooter, schoolName } = state.settings;
  let qr;
  try {
    qr = qrSvg(reviewUrl);
  } catch {
    qr = '<p class="rv-error">That review link is too long for a QR code. Change it in Settings.</p>';
  }
  return `<div class="review-card">
      <h2 class="rv-title">Please leave a review</h2>
      <div class="rv-stars" aria-label="Five stars">${ICON.star.repeat(5)}</div>
      <p class="rv-sub">Help other families find a trusted school</p>
      <div class="rv-qr">${qr}</div>
      <button class="rv-link" data-action="copy-review" aria-label="Copy the review link">${esc(prettyUrl(reviewUrl))}</button>
      <p class="rv-hint">Scan with your phone's camera</p>
      ${schoolBrand(schoolName)}
      ${reviewFooter ? `<p class="rv-thanks">${esc(reviewFooter)}</p>` : ''}
    </div>`;
}

async function shareReview() {
  const text = reviewMessage();
  if (navigator.share) {
    try { await navigator.share({ text }); } catch { /* cancelled */ }
    return;
  }
  toast((await copyText(text)) ? 'Review message copied' : "Couldn't copy");
}

// ---------- settings, backup, restore ----------

function maskKey(key) {
  return key.length > 12 ? `${key.slice(0, 3)}…${key.slice(-4)}` : 'saved';
}

// Every Settings section is folded to its title until tapped. What's open survives a re-render.
function settingsSection(id, title, body, badge = '', sub = false) {
  return `<details class="${sub ? 'sub-section' : 'card settings-section'} fold" data-section="${id}"${state.openSettings.has(id) ? ' open' : ''}>
    <summary><span>${title}</span>${badge ? `<span class="pill pill-gold">${esc(badge)}</span>` : ''}</summary>
    <div class="section-body">${body}</div>
  </details>`;
}

function renderSettings() {
  const st = state.settings;
  const d = state.device;
  const last = st.lastBackup ? new Date(st.lastBackup).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'never';
  const schoolBadge = d.admin && state.pendingCount ? `${state.pendingCount} waiting` : d.status === 'pending' ? 'Waiting' : '';

  const invite = `<p>Texts them the link. An admin makes them an account to sign in with (or they ask to join from the app and an admin approves their phone).</p>
        <button class="btn btn-primary btn-block" data-action="invite">${ICON.send} Invite a coworker</button>`;

  const gemini = `${st.geminiKey
          ? `<p class="ok-line">Connected to Google Gemini (key ${esc(maskKey(st.geminiKey))}). <strong>Break it down</strong> now writes the breakdown right in the app, free.</p>
             <button class="btn btn-block" data-action="remove-gemini-key">Remove key</button>`
          : `<p>Lets <strong>Break it down</strong> write the breakdown right in the app, free, using Google's Gemini.</p>
             <ol class="steps">
               <li>Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a> and sign in with your Google account.</li>
               <li>Tap <strong>Create API key</strong> and copy it. Accept Google's terms if it asks.</li>
               <li>Paste it here.</li>
             </ol>
             <label class="field"><span class="label">Gemini API key</span>
               <input id="st-gemini-key" type="password" placeholder="AIza…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
             <button class="btn btn-primary btn-block" data-action="save-gemini-key">Save key</button>
             <button class="btn btn-block" data-action="paste-gemini-key">Paste key</button>`}
        <p class="fine"><strong>Why it's free:</strong> you never give Google a card, so it can't charge you. If you ever hit the free daily limit, it just asks you to wait. Don't turn on billing in AI Studio.</p>
        <p class="fine"><strong>Privacy:</strong> on the free tier, Google may use what you send to improve its products. Breakdowns never include names, but what you dictate is sent as you said it, so leave out last names.</p>
        <p class="fine">The key stays on this phone and isn't included in backups.</p>`;

  const chatgpt = `${st.geminiKey ? '<p class="fine">Gemini is set up, so it\'s used instead. Remove the Gemini key to use ChatGPT.</p>' : ''}
        ${st.apiKey
          ? `<p class="ok-line">ChatGPT key saved (${esc(maskKey(st.apiKey))}).</p>
             <button class="btn btn-block" data-action="remove-key">Remove ChatGPT key</button>`
          : `<p class="fine">Uses OpenAI's API, which is billed separately from a ChatGPT subscription: about a tenth of a cent per breakdown, with a $5 minimum top-up.</p>
             <ol class="steps">
               <li>Go to <a href="https://platform.openai.com/settings/organization/billing/overview" target="_blank" rel="noopener">platform.openai.com</a>, sign in, and add $5 of credit with auto-recharge off.</li>
               <li>Open <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">API keys</a>, tap <strong>Create new secret key</strong>, and copy it.</li>
               <li>Paste it here.</li>
             </ol>
             <label class="field"><span class="label">OpenAI API key</span>
               <input id="st-key" type="password" placeholder="sk-…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
             <button class="btn btn-block" data-action="save-key">Save ChatGPT key</button>`}
        <label class="field model-field"><span class="label">ChatGPT model</span>
          <input id="st-model" value="${esc(st.model || DEFAULT_MODEL)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
        <button class="btn btn-block" data-action="save-model">Save model</button>`;

  const claude = `${st.geminiKey || st.apiKey ? '<p class="fine">Gemini or ChatGPT is set up, so that\'s used instead. Remove those keys to use Claude.</p>' : ''}
        ${st.claudeKey
          ? `<p class="ok-line">Claude key saved (${esc(maskKey(st.claudeKey))}).</p>
             <button class="btn btn-block" data-action="remove-claude-key">Remove Claude key</button>`
          : `<p class="fine">Uses Anthropic's API, which is billed separately from a Claude subscription: a cent or two per breakdown with the usual model, with a $5 minimum top-up.</p>
             <ol class="steps">
               <li>Go to <a href="https://console.anthropic.com/settings/billing" target="_blank" rel="noopener">console.anthropic.com</a>, sign in, and add $5 of credit with auto-reload off.</li>
               <li>Open <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">API keys</a>, tap <strong>Create Key</strong>, and copy it.</li>
               <li>Paste it here.</li>
             </ol>
             <label class="field"><span class="label">Anthropic API key</span>
               <input id="st-claude-key" type="password" placeholder="sk-ant-…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
             <button class="btn btn-block" data-action="save-claude-key">Save Claude key</button>`}
        <label class="field model-field"><span class="label">Claude model</span>
          <input id="st-claude-model" value="${esc(st.claudeModel || DEFAULT_CLAUDE_MODEL)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
        <p class="fine">claude-opus-5 writes best. claude-sonnet-5 costs about half as much, claude-haiku-4-5 about a fifth.</p>
        <button class="btn btn-block" data-action="save-claude-model">Save model</button>`;

  const review = `<p class="fine">With the Key Skills link, the Review tab shows your full card. Change the link and it shows a simpler card with a QR code for the new link.</p>
        <label class="field"><span class="label">Review link</span>
          <input id="st-url" type="url" value="${esc(st.reviewUrl)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
        <label class="field"><span class="label">School name</span>
          <input id="st-school" value="${esc(st.schoolName)}" autocomplete="off"></label>
        <label class="field"><span class="label">Bottom line</span>
          <input id="st-footer" value="${esc(st.reviewFooter)}" autocomplete="off"></label>
        <button class="btn btn-block" data-action="save-review-settings">Save review card</button>`;

  const backup = `<p>Saved breakdowns live on this phone only. Save a backup to Files or iCloud Drive now and then.</p>
        <p class="fine">Last backup: ${esc(last)} · ${state.items.size} saved</p>
        <button class="btn btn-block" data-action="backup">Save a backup</button>
        <button class="btn btn-block" data-action="restore">Restore from a backup</button>
        <input id="restore-file" type="file" accept=".json,application/json" hidden>`;

  const privacy = `<ul class="steps">
          <li>This app can't see anything else on your phone: no contacts, photos, location or other apps. It doesn't ask for any permissions.</li>
          <li>Breakdowns, keys and settings are stored only on this phone. The only thing that leaves it is what you dictate, sent to Gemini when you tap <strong>Break it down</strong> (through the school's server if you joined).</li>
          <li>If you joined the school's AI, the school's server keeps your first name and when you last used the app, so an admin can approve or remove phones. It doesn't keep anything you dictate.</li>
          <li>Your own AI key, if you add one, is only ever sent to Google, OpenAI or Anthropic, and isn't included in backups.</li>
          <li>Backup files contain your breakdowns in plain text, so keep them private.</li>
        </ul>
        <label class="check wipe-check"><input id="wipe-ok" type="checkbox"><span>I understand <strong>Wipe App</strong> deletes this app's saved breakdowns, AI key, settings and school approval. Nothing else on my phone is touched.</span></label>
        <button id="wipe-btn" class="btn btn-block btn-danger" data-action="wipe-app" disabled>Wipe App</button>`;

  // The three key options sit under one row; the badge names whichever one is in use.
  const keyBadge = st.geminiKey ? 'Gemini on' : st.apiKey ? 'ChatGPT on' : st.claudeKey ? 'Claude on' : '';
  const keys = `<p class="fine">Not needed if this phone is approved for the school's AI. A key added here is used instead. Gemini is free; ChatGPT and Claude cost a little.</p>
    ${settingsSection('gemini', 'Google Gemini (free)', gemini, st.geminiKey ? 'On' : '', true)}
    ${settingsSection('chatgpt', 'ChatGPT (costs a little)', chatgpt, st.apiKey ? 'On' : '', true)}
    ${settingsSection('claude', 'Claude (costs a little)', claude, st.claudeKey ? 'On' : '', true)}`;

  // Dark is everyone's default; Light is kept on this phone only (theme.js, localStorage).
  const look = window.ksTheme?.get() || 'dark';
  const appearance = `<p class="fine">Applies to this phone only. Drive mode and the route maps stay dark.</p>
        <div class="chips" role="group" aria-label="Appearance">
          ${['dark', 'light'].map((m) => `<button type="button" class="chip${look === m ? ' on' : ''}" data-action="theme-pick" data-value="${m}" aria-pressed="${look === m}">${m === 'dark' ? 'Dark' : 'Light'}</button>`).join('')}
        </div>`;

  app.innerHTML = `
    ${header({ left: backLink('/', 'Back'), title: 'Settings' })}
    <main class="view settings">
      ${settingsSection('account', 'Account', accountSection(), state.account ? '' : d.status === 'approved' ? 'Sign in' : '')}
      ${settingsSection('appearance', 'Appearance', appearance, look === 'light' ? 'Light' : '')}
      ${settingsSection('invite', 'Invite a coworker', invite)}
      ${settingsSection('style', 'My style', styleSection())}
      ${settingsSection('review', 'Review card', review)}
      ${settingsSection('school', 'School AI', schoolSection(), schoolBadge)}
      ${settingsSection('backup', 'Backup', backup)}
      ${settingsSection('keys', 'Use your own AI key', keys, keyBadge)}
      ${settingsSection('privacy', 'Privacy & security', privacy)}
      <p class="fine center version">KS Glovebox ${VERSION} · <button type="button" class="link-btn" data-action="reload-app">Reload</button></p>
      <p class="fine center">Or pull down from the top of any screen, like in Safari.</p>
    </main>`;
  $$('details[open] textarea', app).forEach(autosize);
  if (state.device.adminExists === null) syncSchool({ force: true });
}

const ROLE_LABEL = { owner: 'master admin', admin: 'admin', instructor: 'instructor' };

function accountSection() {
  const a = state.account;
  if (!a) {
    return `<p>Sign in with the username and password your admin gave you. Your saved breakdowns stay on this phone.</p>
      <a class="btn btn-primary btn-block" href="#/sign-in">Sign in</a>`;
  }
  return `<p class="ok-line">Signed in as <strong>${esc(a.name)}</strong> (${esc(a.username)}), ${esc(ROLE_LABEL[a.role] || a.role)}.</p>
    ${a.role !== 'instructor' ? `<a class="btn btn-primary btn-block" href="#/accounts">Manage accounts</a>
      <a class="btn btn-block" href="#/permits">Permits</a>` : ''}
    <details class="sub-section fold"><summary><span>Change password</span></summary><div class="section-body">
      <label class="field"><span class="label">Current password</span><input id="pw-current" type="password" autocomplete="current-password" maxlength="200"></label>
      <label class="field"><span class="label">New password (10 or more characters)</span><input id="pw-new" type="password" autocomplete="new-password" maxlength="200"></label>
      <label class="field"><span class="label">Same again</span><input id="pw-again" type="password" autocomplete="new-password" maxlength="200"></label>
      <button class="btn btn-block" data-action="choose-password">Change password</button>
      <p class="fine">Your other phones are signed out when you change it.</p>
    </div></details>
    <details class="sub-section fold"><summary><span>Change this phone's PIN</span></summary><div class="section-body">
      <label class="field"><span class="label">New PIN</span><input id="pin-new" class="pin-input" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off"></label>
      <label class="field"><span class="label">Same again</span><input id="pin-again" class="pin-input" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off"></label>
      <button class="btn btn-block" data-action="choose-pin">Change PIN</button>
    </div></details>
    ${pushControls()}
    <button class="btn btn-block" data-action="sign-out">Sign out of this phone</button>
    <p class="fine">Signing out keeps your saved breakdowns on this phone, hidden until you sign in again.</p>`;
}

function schoolSection() {
  const d = state.device;
  if (state.account) {
    return `<p>You're signed in, so <strong>Break it down</strong> uses the school's free AI.</p>
      ${d.admin ? `<a class="btn btn-block" href="#/phones">Phones not on accounts yet${state.pendingCount ? ` (${state.pendingCount} waiting)` : ''}</a>` : ''}`;
  }
  const as = d.name ? ` as <strong>${esc(d.name)}</strong>` : '';
  const line = {
    approved: `This phone is approved${as}${d.owner ? ' and is the <strong>master admin</strong>' : ''}. <strong>Break it down</strong> uses the school's free AI.`,
    pending: `This phone asked to join${as} and is waiting for an admin to approve it.`,
    removed: 'This phone was removed. You can ask to join again on the Break down tab.',
    none: "This phone hasn't joined yet. Ask to join on the Break down tab.",
  }[d.status] || '';
  let actions = '';
  if (d.admin) {
    actions = `<a class="btn btn-primary btn-block" href="#/phones">Manage phones${state.pendingCount ? ` (${state.pendingCount} waiting)` : ''}</a>
      <a class="btn btn-block" href="#/accounts">Instructor accounts</a>${pushControls()}`;
  } else if (d.adminExists === false) {
    actions = `<p class="fine">Nobody manages this school's phones yet. If that's your job, tap below on your own phone. The first phone to do it becomes the admin, and the button disappears for everyone else.</p>
      <button class="btn btn-block" data-action="claim-admin">Become the admin</button>`;
  }
  return `<p>${line}</p>${actions}`;
}

// Opens Messages with the request typed out; the instructor picks who to send it to.
function adminTextLink(name) {
  const body = encodeURIComponent(`I asked to join KS Glovebox as ${name}. Can you approve my phone?`);
  return platform() === 'ios' ? `sms:&body=${body}` : `sms:?body=${body}`;
}

// ---------- notifications for admins ----------

const pushSupported = () => 'PushManager' in window && 'Notification' in window && 'serviceWorker' in navigator;

function pushControls() {
  if (!pushSupported()) return '<p class="fine">This phone can\'t show notifications from the app.</p>';
  if (!isInstalled()) return '<p class="fine">To get a notification when someone asks to join, use the app from your Home Screen. Notifications don\'t work in a browser tab.</p>';
  if (Notification.permission === 'denied') return '<p class="fine">Notifications are blocked for this app. Turn them on in your phone\'s Settings › Notifications › KS Glovebox (KSDS Lessons if you added it before the new name), then come back here.</p>';
  if (state.account) {
    return state.device.push
      ? `<p class="ok-line">Pings are on for this phone${state.device.admin ? ' (including when someone asks to join or gets locked out)' : ''}.</p><button class="btn btn-block" data-action="push-off">Turn pings off</button>`
      : '<button class="btn btn-block" data-action="push-on">Turn on pings for this phone</button>';
  }
  return state.device.push
    ? '<p class="ok-line">You\'ll get a notification when someone asks to join.</p><button class="btn btn-block" data-action="push-off">Turn notifications off</button>'
    : '<button class="btn btn-block" data-action="push-on">Notify me when someone asks to join</button>';
}

// Signed-in phones keep pings on their session (any account); old-style phones only for admins.
const pushPath = () => (state.account ? '/push' : '/admin/push');

function keyBytes(base64url) {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64url.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)).buffer;
}

async function enablePush(button) {
  button.disabled = true;
  button.textContent = 'Setting up…';
  try {
    if ((await Notification.requestPermission()) !== 'granted') {
      toast("Notifications weren't allowed.");
      return;
    }
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_PUBLIC_KEY) });
    await school(pushPath(), { subscription: sub.toJSON() });
    state.device.push = true;
    state.device.pushEndpoint = sub.endpoint;
    saveDevice();
    toast(state.account ? 'Pings are on for this phone.' : "You'll be notified when someone asks to join.");
  } catch (err) {
    toast(err.message || "Couldn't turn notifications on.");
  } finally {
    render();
  }
}

async function disablePush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    await (await reg.pushManager.getSubscription())?.unsubscribe();
    await school(pushPath(), { subscription: null });
  } catch { /* turning off locally is what matters */ }
  state.device.push = false;
  state.device.pushEndpoint = '';
  saveDevice();
  toast('Notifications off');
  render();
}

// Subscriptions can be renewed by the phone; keep the server's copy current.
async function resyncPush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) {
      state.device.push = false;
      saveDevice();
      return;
    }
    if (sub.endpoint !== state.device.pushEndpoint) {
      await school(pushPath(), { subscription: sub.toJSON() });
      state.device.pushEndpoint = sub.endpoint;
      saveDevice();
    }
  } catch { /* try again next time */ }
}

async function claimAdmin(button) {
  const name = (prompt('Your first name, as it should show on the phones list') || '').trim();
  if (!name) return;
  button.disabled = true;
  button.textContent = 'Setting up…';
  try {
    applyMe(await school('/admin/claim', { name }));
    toast("You're the admin. Add the school's key, then approve phones here.");
    go('/phones');
  } catch (err) {
    toast(err.message);
    render();
  }
}

// ---------- phones: the admin's approval list ----------

function renderPhones() {
  if (!state.device.admin) return go('/settings', true);
  app.innerHTML = `
    ${header({ left: backLink('/settings', 'Settings'), title: 'Phones' })}
    <main class="view phones"><div id="phones-body">${state.phones ? phonesBody() : '<p class="empty-note">Loading…</p>'}</div></main>`;
  loadPhones();
}

function showPhones(data) {
  state.phones = data;
  state.pendingCount = data.phones.filter((p) => p.status === 'pending').length;
  if (parseRoute().name === 'phones') $('#phones-body').innerHTML = phonesBody();
}

async function loadPhones() {
  try {
    showPhones(await school('/admin/phones'));
  } catch (err) {
    if (parseRoute().name === 'phones' && !state.phones) $('#phones-body').innerHTML = `<div class="card"><p>${esc(err.message)}</p></div>`;
  }
}

async function phoneAction(path, body, done) {
  try {
    showPhones(await school(path, body));
    toast(done);
  } catch (err) {
    toast(err.message);
  }
}

function phonesBody() {
  const { phones, keySet } = state.phones;
  const waiting = phones.filter((p) => p.status === 'pending');
  // Phones that moved to an account stay listed, with it, so admins can see whose each phone is.
  const approved = phones.filter((p) => p.status === 'approved' || p.status === 'moved');
  const me = state.device.id;
  const iAmOwner = state.device.owner;
  const tags = (p) => `${p.owner ? '<span class="pill pill-gold">Master admin</span>' : p.admin ? '<span class="pill pill-gold">Admin</span>' : ''}${p.id === me ? '<span class="pill">This phone</span>' : ''}`;
  // Only the master admin sees this, and it takes a tick box plus a confirmation to go through.
  const t = state.transfer;
  const transferCard = t ? `<section class="card transfer-card">
      <h2 class="card-title">Pass master admin to ${esc(t.name)}?</h2>
      <p>${esc(t.name)} becomes the master admin. You stay an admin, but only ${esc(t.name)} will be able to pass the role on, and no admin can remove them.</p>
      <label class="check"><input id="transfer-ok" type="checkbox"><span>I understand, and this is what I want.</span></label>
      <div class="two">
        <button id="transfer-btn" class="btn btn-primary" data-action="transfer-confirm" disabled>Pass it on</button>
        <button class="btn" data-action="transfer-cancel">Cancel</button>
      </div>
    </section>` : '';
  const waitingCard = (p) => `<div class="card phone-card">
      <div class="phone-name">${esc(p.name)}</div>
      <div class="phone-meta">Asked ${esc(whenLabel(p.created_at))}</div>
      <div class="two">
        <button class="btn btn-primary" data-action="approve-phone" data-id="${esc(p.id)}">Approve</button>
        <button class="btn" data-action="remove-phone" data-id="${esc(p.id)}" data-name="${esc(p.name)}" data-pending="1">Decline</button>
      </div>
    </div>`;
  // The phone's account (made from this card, signed in on it, or same name), or a button to make one.
  const accountPart = (p) => {
    const a = p.account;
    if (!a) return `<button class="btn btn-block btn-outline" data-action="phone-create-account" data-id="${esc(p.id)}" data-name="${esc(p.name)}">Create account</button>`;
    const signIn = a.status === 'disabled' ? 'turned off' : p.status === 'moved' ? `signed in on this phone${a.last_sign_in ? `, last sign-in ${whenLabel(a.last_sign_in)}` : ''}`
      : a.last_sign_in ? `last sign-in ${whenLabel(a.last_sign_in)}, not on this phone yet` : "hasn't signed in yet";
    return `<div class="account-badge${a.status === 'disabled' ? ' off' : ''}">Account: ${esc(a.username)}</div>
      <div class="phone-meta">${esc(signIn)}</div>
      ${p.status === 'approved' ? `<button class="link-btn" data-action="phone-unlink" data-id="${esc(p.id)}" data-name="${esc(p.name)}" data-user="${esc(a.username)}">Not their account? Unlink</button>` : ''}`;
  };
  const approvedCard = (p) => `<div class="card phone-card">
      <div class="phone-name">${esc(p.name)} ${tags(p)}</div>
      ${p.status === 'moved' ? '' : `<div class="phone-meta">${p.last_seen ? `Last used ${esc(whenLabel(p.last_seen))}` : 'Not used yet'}</div>`}
      ${accountPart(p)}
      ${p.id === me || p.owner || p.status === 'moved' ? '' : `<div class="two">
        ${iAmOwner ? `<button class="btn" data-action="toggle-admin" data-id="${esc(p.id)}" data-admin="${p.admin ? '0' : '1'}">${p.admin ? 'Remove admin' : 'Make admin'}</button>` : ''}
        ${iAmOwner || !p.admin ? `<button class="btn btn-danger-soft" data-action="remove-phone" data-id="${esc(p.id)}" data-name="${esc(p.name)}">Remove</button>` : ''}
      </div>${iAmOwner && !state.account ? `<button class="btn btn-block btn-outline" data-action="transfer-start" data-id="${esc(p.id)}" data-name="${esc(p.name)}">Make master admin</button>` : ''}`}
    </div>`;
  return `${transferCard}
    <section class="card">
      <h2 class="card-title">School AI key</h2>
      ${keySet ? '<p class="ok-line">Set. Approved phones use it.</p>' : "<p>Not set yet. Approved phones can't write breakdowns until it is.</p>"}
      ${state.settings.geminiKey ? '<button class="btn btn-block" data-action="school-key-mine">Use this phone\'s Gemini key</button>' : ''}
      <button class="btn btn-block" data-action="school-key-paste">${keySet ? 'Replace it with a key from the clipboard' : 'Paste a Gemini key'}</button>
      <p class="fine">It's kept on the school's server and never sent back to any phone.</p>
    </section>
    <h2 class="list-title">Waiting for approval</h2>
    ${waiting.length ? `<div class="list">${waiting.map(waitingCard).join('')}</div>` : '<p class="empty-note">Nobody is waiting right now.</p>'}
    <h2 class="list-title">Approved phones</h2>
    <div class="list">${approved.map(approvedCard).join('')}</div>`;
}

// ---------- accounts: the admin area ----------
// Admins create accounts and hand out the temporary password (shown once), reset passwords, turn
// accounts off and on, sign out a single phone, and see last sign-in. Only the master admin makes admins
// or passes the role on. Every action is written to the server's access log.

function renderAccounts() {
  if (!state.device.admin) return go('/settings', true);
  app.innerHTML = `
    ${header({ left: backLink('/settings', 'Settings'), title: 'Accounts' })}
    <main class="view phones accounts"><div id="accounts-body">${state.accounts ? accountsBody() : '<p class="empty-note">Loading…</p>'}</div></main>`;
  loadAccounts();
}

function showAccounts(data) {
  state.accounts = data;
  if (data.created) state.created = data.created;
  if (parseRoute().name === 'accounts') $('#accounts-body').innerHTML = accountsBody();
}

async function loadAccounts() {
  try {
    showAccounts(await school('/admin/accounts'));
  } catch (err) {
    if (parseRoute().name === 'accounts' && !state.accounts) $('#accounts-body').innerHTML = `<div class="card"><p>${esc(err.message)}</p></div>`;
  }
}

async function accountAction(path, body, done) {
  try {
    const data = await school(path, body);
    showAccounts(data);
    if (done) toast(typeof done === 'function' ? done(data) : done);
    if (data.created) window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    toast(err.message);
  }
}

// Copy and Text it both give only the temporary password, dashes kept (Eli, 2026-11-27).
const tempPassword = (c) => String(c.password).replace(/\s+/g, '');

function smsLink(body) {
  const b = encodeURIComponent(body);
  return platform() === 'ios' ? `sms:&body=${b}` : `sms:?body=${b}`;
}

function accountsBody() {
  const { accounts, notMoved } = state.accounts;
  const meId = state.account?.id;
  const iAmOwner = state.device.owner;
  const c = state.created;
  const createdCard = c ? `<section class="card created-card">
      <h2 class="card-title">${c.reset ? `New temporary password for ${esc(c.name)}` : `${esc(c.name)}'s account is ready`}</h2>
      ${c.phone ? `<p class="ok-line">Linked to the phone "${esc(c.phone)}". When they sign in there, it moves over to the account.</p>` : ''}
      <p>Give them this <strong>in person or by text</strong>. It's shown only now, works for one sign-in within 72 hours, and they choose their own when they sign in.</p>
      <p class="login-line">Username: <strong>${esc(c.username)}</strong><br>Temporary password: <strong class="mono">${esc(c.password)}</strong></p>
      <div class="two">
        <button class="btn btn-primary" data-action="copy-login">Copy</button>
        <a class="btn" href="${esc(smsLink(tempPassword(c)))}">Text it</a>
      </div>
      <button class="link-btn" data-action="dismiss-created">Done, hide it</button>
    </section>` : '';
  const t = state.transfer;
  const transferCard = t?.account ? `<section class="card transfer-card">
      <h2 class="card-title">Pass master admin to ${esc(t.name)}?</h2>
      <p>${esc(t.name)} becomes the master admin. You stay an admin, but only ${esc(t.name)} will be able to make admins or pass the role on.</p>
      <label class="check"><input id="transfer-ok" type="checkbox"><span>I understand, and this is what I want.</span></label>
      <div class="two">
        <button id="transfer-btn" class="btn btn-primary" data-action="account-transfer-confirm" disabled>Pass it on</button>
        <button class="btn" data-action="transfer-cancel">Cancel</button>
      </div>
    </section>` : '';
  const now = Date.now();
  // "Admin, from phone Eli": the role came from really signing in on that phone (never from a name match).
  const fromPhone = (a) => (a.roleFrom ? `, from phone ${esc(a.roleFrom)}` : '');
  const pills = (a) => [
    a.role === 'owner' ? `<span class="pill pill-gold">Master admin${fromPhone(a)}</span>` : a.role === 'admin' ? `<span class="pill pill-gold">Admin${fromPhone(a)}</span>` : '',
    a.status === 'disabled' ? '<span class="pill pill-red">Turned off</span>' : '',
    a.locked > now ? '<span class="pill pill-red">Locked</span>' : '',
    a.id === meId ? '<span class="pill">You</span>' : '',
  ].join('');
  const phoneLine = (a, p) => `<div class="session-line">
      <span>${esc(p.label || 'A phone')} · used ${esc(whenLabel(p.last_used))}${p.push ? ' · pings on' : ''}</span>
      ${a.role === 'owner' && !iAmOwner ? '' : `<button class="btn btn-small" data-action="end-session" data-id="${esc(p.id)}" data-name="${esc(a.name)}">Sign out</button>`}
    </div>`;
  const card = (a) => {
    const protectedOwner = a.role === 'owner' && !iAmOwner;
    const self = a.id === meId;
    const buttons = [];
    if (!protectedOwner) {
      buttons.push(`<button class="btn" data-action="account-reset" data-id="${esc(a.id)}" data-name="${esc(a.name)}">Reset password</button>`);
      if (a.status === 'disabled') buttons.push(`<button class="btn" data-action="account-enable" data-id="${esc(a.id)}" data-name="${esc(a.name)}">Turn on</button>`);
      else if (!self && a.role !== 'owner') buttons.push(`<button class="btn btn-danger-soft" data-action="account-disable" data-id="${esc(a.id)}" data-name="${esc(a.name)}">Turn off</button>`);
    }
    const ownerButtons = iAmOwner && !self && a.role !== 'owner' && a.status === 'active' ? `<div class="two">
        <button class="btn" data-action="account-role" data-id="${esc(a.id)}" data-role="${a.role === 'admin' ? 'instructor' : 'admin'}">${a.role === 'admin' ? 'Remove admin' : 'Make admin'}</button>
        <button class="btn btn-outline" data-action="account-transfer-start" data-id="${esc(a.id)}" data-name="${esc(a.name)}">Make master admin</button>
      </div>` : '';
    return `<div class="card phone-card">
      <div class="phone-name">${esc(a.name)} ${pills(a)}</div>
      <div class="phone-meta">${esc(a.username)} · ${a.last_sign_in ? `last sign-in ${esc(whenLabel(a.last_sign_in))}` : 'hasn\'t signed in yet'}${a.last_seen ? ` · last used ${esc(whenLabel(a.last_seen))}` : ''}</div>
      ${a.locked > now ? `<p class="fine">Too many wrong tries. Unlocks ${esc(whenLabel(a.locked))}, or reset the password to unlock now.</p>` : ''}
      ${a.phones.length ? a.phones.map((p) => phoneLine(a, p)).join('') : `<div class="phone-meta">${a.status === 'disabled' ? '' : 'Not signed in on any phone'}</div>`}
      ${(a.linkedPhones || []).map((p) => `<div class="phone-meta">Linked phone: <strong>${esc(p.name)}</strong> · ${p.signedIn ? 'signed in there' : 'not signed in there yet'}</div>`).join('')}
      ${buttons.length ? `<div class="two">${buttons.join('')}</div>` : ''}
      ${ownerButtons}
      ${a.phones.some((p) => p.push) ? `<button class="link-btn" data-action="account-ping" data-id="${esc(a.id)}" data-name="${esc(a.name)}">Send a test ping</button>` : ''}
    </div>`;
  };
  // Opened from a phone's "Create account" button: prefilled, and the new account is linked to that phone.
  const f = state.accountFor;
  return `${createdCard}${transferCard}
    <section class="card">
      <h2 class="card-title">${f ? `New account for the phone "${esc(f.name)}"` : 'New account'}</h2>
      ${f ? `<p class="fine">It's linked to that phone. <button class="link-btn" data-action="account-for-clear">Not for a phone</button></p>` : ''}
      <label class="field"><span class="label">Name</span><input id="ac-name" maxlength="40" autocomplete="off" autocapitalize="words" placeholder="Sam K." value="${f ? esc(f.name) : ''}"></label>
      <label class="field"><span class="label">Username</span><input id="ac-user" maxlength="40" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="firstname.l" value="${f ? esc(f.username) : ''}"></label>
      ${iAmOwner ? '<label class="check"><input id="ac-admin" type="checkbox"><span>Make them an admin</span></label>' : ''}
      <button class="btn btn-primary btn-block" data-action="account-create">Create account</button>
      <p class="fine">The app makes a temporary password and shows it once, for you to hand over.</p>
    </section>
    <h2 class="list-title">Accounts</h2>
    ${accounts.length ? `<div class="list">${accounts.map(card).join('')}</div>` : '<p class="empty-note">No accounts yet.</p>'}
    <h2 class="list-title">Phones not on an account yet</h2>
    ${notMoved.length
      ? `<p class="fine">These phones still use the old approval. Make each person an account; when they sign in on that phone, it moves over and leaves this list.</p>
         <div class="list">${notMoved.map((p) => `<div class="card phone-card"><div class="phone-name">${esc(p.name)}${p.owner ? ' <span class="pill pill-gold">Master admin</span>' : p.admin ? ' <span class="pill pill-gold">Admin</span>' : ''}</div>
           <div class="phone-meta">${p.last_seen ? `Last used ${esc(whenLabel(p.last_seen))}` : 'Not used yet'}</div>
           ${p.account ? `<div class="account-badge">Account: ${esc(p.account)}</div>` : `<button class="btn btn-block btn-outline" data-action="phone-create-account" data-id="${esc(p.id)}" data-name="${esc(p.name)}">Create account</button>`}</div>`).join('')}</div>`
      : '<p class="empty-note">Everyone has moved over.</p>'}`;
}

function createAccount() {
  const name = ($('#ac-name')?.value || '').trim();
  const username = ($('#ac-user')?.value || '').trim();
  if (!name || !username) {
    toast('Type a name and a username');
    return;
  }
  const phoneId = state.accountFor?.id;
  accountAction('/admin/accounts/create', { name, username, role: $('#ac-admin')?.checked ? 'admin' : 'instructor', ...(phoneId ? { phoneId } : {}) }, (d) => {
    state.accountFor = null;
    state.phones = null; // the Phones list reloads with the new link
    showAccounts(d);
    return 'Account made. Hand over the password below.';
  });
}

// "Pat (iPad)" -> "pat": a starting guess the admin can change.
const usernameFor = (name) => {
  const u = String(name).toLowerCase().replace(/\([^)]*\)/g, ' ').trim().replace(/\s+/g, '.').replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '');
  return u.length >= 2 ? u.slice(0, 40) : '';
};

async function pasteSchoolKey() {
  let text = '';
  try {
    text = await navigator.clipboard.readText();
  } catch {
    text = '';
  }
  const key = findKey(text);
  if (!key) {
    toast("There's no Gemini key on the clipboard. Copy one first.");
    return;
  }
  phoneAction('/admin/key', { key }, 'School key saved. Approved phones can write breakdowns now.');
}

// Checks a pasted key before keeping it, so a typo shows up now rather than after a lesson.
async function storeKey(button, { input, setting, check, success }) {
  const key = $(input).value.trim();
  if (!key) {
    toast('Paste the key first');
    $(input).focus();
    return;
  }
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Checking…';
  const result = await check(key);
  if (!result.ok) {
    button.disabled = false;
    button.textContent = label;
    toast(result.message);
    return;
  }
  state.settings[setting] = key;
  saveSettings();
  toast(result.note || success);
  render();
}

// Reads a Gemini key off the clipboard: either a key someone copied from AI Studio, or a
// coworker's whole invite message with the key in it.
async function pasteGeminiKey(button) {
  let text = '';
  try {
    text = await navigator.clipboard.readText();
  } catch {
    text = '';
  }
  const key = findKey(text);
  if (!key) {
    toast(text.trim() ? "There's no Gemini key on the clipboard. Copy the key first." : 'Copy the key first, then tap Paste key.');
    return;
  }
  button.disabled = true;
  button.textContent = 'Checking…';
  const result = await checkGeminiKey(key);
  if (!result.ok) {
    button.disabled = false;
    button.textContent = 'Paste key';
    toast(result.message);
    return;
  }
  state.settings.geminiKey = key;
  saveSettings();
  toast('Free AI is on. Break it down writes the breakdown for you now.');
  render();
}

// No key in the invite any more: new people ask to join and an admin approves their phone.
async function inviteCoworker() {
  const text = [
    "Here's KS Glovebox, our instructor app:",
    APP_URL,
    '',
    '1. Open the link in Safari.',
    '2. Tap Share, then Add to Home Screen.',
    `3. Open the app from your Home Screen, type your first name and tap Ask to join. ${state.device.admin ? "I'll approve it." : 'An admin approves it.'}`,
  ].join('\n');
  if (navigator.share) {
    try { await navigator.share({ text }); } catch { /* cancelled */ }
    return;
  }
  toast((await copyText(text)) ? 'Invite copied. Paste it into a text message.' : "Couldn't copy the invite");
}

function forgetKey(setting, question) {
  if (!confirm(question)) return;
  state.settings[setting] = '';
  saveSettings();
  toast('Key removed');
  render();
}

function saveModel() {
  state.settings.model = $('#st-model').value.trim() || DEFAULT_MODEL;
  saveSettings();
  toast('Model saved');
}

function styleSection() {
  const s = state.settings.style;
  const chip = (key, value, label) => `<button type="button" class="chip${s[key] === value ? ' on' : ''}" data-action="style-pick" data-key="${key}" data-value="${value}">${label}</button>`;
  const examples = s.examples.length
    ? `<div class="style-examples">${s.examples.map((e, i) => `<div class="style-example"><span class="snip">${esc(e.text.split('\n').find((l) => l.trim()) || '')}</span><button class="mini" data-action="style-remove-example" data-index="${i}">Remove</button></div>`).join('')}</div>`
    : '';
  let adder;
  if (state.addingExample) {
    adder = `<label class="field"><span class="label">A breakdown you wrote yourself</span>
        <textarea id="st-example" rows="6" placeholder="Paste or dictate one of your own write-ups here."></textarea></label>
      <div class="two">
        <button class="btn btn-primary" data-action="style-keep-example">Keep it</button>
        <button class="btn" data-action="style-cancel-example">Cancel</button>
      </div>`;
  } else if (s.examples.length >= STYLE_LIMITS.examples) {
    adder = `<p class="fine">That's the ${STYLE_LIMITS.examples} it uses. Remove one to add another.</p>`;
  } else {
    adder = '<button class="btn btn-block" data-action="style-add-example">Add an example</button>';
  }
  return `<p class="fine">Breakdowns are always warm, detailed and in the same format. Everything here makes them sound like you.</p>
    <label class="field"><span class="label">Sign-off <span class="optional">optional</span></span>
      <input id="st-signoff" value="${esc(s.signoff)}" maxlength="${STYLE_LIMITS.signoff}" placeholder="e.g. Coach Eli, Key Skills Driving School" autocomplete="off"></label>
    <div class="style-row"><span class="label">Examples of my writing</span>
      ${examples}
      ${adder}
      <p class="fine">Paste up to ${STYLE_LIMITS.examples} breakdowns you wrote yourself, so it can match your voice. The app also offers to keep your version whenever you fix a breakdown by hand (<strong>Edit</strong>, change it, <strong>Done editing</strong>).</p>
    </div>
    ${s.examples.length ? `<div class="style-row"><span class="label">How closely to follow them</span>
      <div class="chips">${chip('polish', 'tidy', 'Tidy me up')}${chip('polish', 'close', 'Close to how I write')}</div></div>` : ''}
    <label class="field"><span class="label">Anything else <span class="optional">optional</span></span>
      <textarea id="st-extra" rows="2" placeholder="e.g. Always mention the student's permit hours when I say them.">${esc(state.settings.extra)}</textarea></label>
    <button class="btn btn-block" data-action="save-style">Save style</button>`;
}

// The chips save themselves; this keeps the typed fields.
function saveStyleText() {
  state.settings.extra = $('#st-extra')?.value.trim() ?? state.settings.extra;
  const signoff = $('#st-signoff')?.value;
  if (signoff !== undefined) state.settings.style = normalizeStyle({ ...state.settings.style, signoff });
  saveSettings();
}

function saveReviewSettings() {
  const url = $('#st-url').value.trim();
  if (!/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(url)) {
    toast('Enter the full link, starting with https://');
    return;
  }
  state.settings.reviewUrl = url;
  state.settings.schoolName = $('#st-school').value.trim();
  state.settings.reviewFooter = $('#st-footer').value.trim();
  saveSettings();
  toast('Review card saved');
}

async function backup() {
  const data = { app: 'lesson-notes', version: 2, exportedAt: new Date().toISOString(), items: [...state.items.values()], style: state.settings.style, routes: exportRoutes() };
  const name = `ksds-breakdowns-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([JSON.stringify(data, null, 2)], name, { type: 'application/json' });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Lesson breakdowns backup' });
    } else {
      const url = URL.createObjectURL(file);
      const a = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  } catch (err) {
    if (err?.name !== 'AbortError') toast("Couldn't save the backup");
    return;
  }
  state.settings.lastBackup = Date.now();
  saveSettings();
  toast('Backup saved');
  render();
}

// For a phone that's changing hands or someone leaving the school. Only this app's data goes;
// its own files stay cached so it still opens.
function wipeWarning() {
  const lines = [
    'Wipe App?',
    '',
    'This deletes, from KS Glovebox only:',
    '• All saved and prewritten breakdowns',
    '• Saved practice routes',
    '• Your AI key',
    '• Your settings and review card changes',
    '• Any breakdown you were in the middle of',
    "• This phone's approval for the school's AI (you'd ask to join again)",
    '• Your sign-in on this phone, and breakdowns kept here for anyone else who signed in on it',
    '',
    "Nothing else on your phone is touched. This can't be undone.",
  ];
  // An admin who wipes their phone can't manage phones any more, so say so while there's time.
  if (state.device.admin && !state.device.owner) lines.push('', "You're an admin. Make sure another admin is around to approve phones.");
  return lines.join('\n');
}

async function wipeApp() {
  if (!$('#wipe-ok')?.checked) return;
  // A wiped phone can't sign in again, so the master role would be stranded. Pass it on first.
  if (state.device.owner) {
    alert("You're the master admin. Pass the role to another phone first (Settings › Manage phones › Make master admin), then wipe.");
    return;
  }
  if (!confirm(wipeWarning())) return;
  if (state.account) {
    try {
      await school('/auth/sign-out', {});
    } catch { /* the session is forgotten here either way; it lapses on the server in 30 days */ }
  }
  try {
    await db.clear('items');
    await db.clear('meta');
  } catch {
    toast("Couldn't wipe the app. Try again.");
    return;
  }
  state.items.clear();
  forgetRoutes();
  state.settings = defaultSettings();
  state.device = defaultDevice();
  state.account = null;
  state.accounts = null;
  state.created = null;
  state.phones = null;
  state.pendingCount = 0;
  state.draft = { raw: '', result: '', aiText: '', savedId: null };
  state.editingResult = false;
  state.query = '';
  toast('App wiped. Nothing else on your phone was touched.');
  go('/', true);
}

// Backups from version 1 (students and lesson notes) are turned into saved breakdowns.
function itemsFromOldBackup(data) {
  const names = new Map((data.students || []).map((s) => [s.id, s.name]));
  const sections = [['practiced', 'Practiced'], ['wentWell', 'Went well'], ['workOn', 'Work on'], ['nextTime', 'Next time'], ['notes', 'Notes']];
  return (data.lessons || []).map((l) => {
    const parts = sections.filter(([k]) => typeof l[k] === 'string' && l[k].trim()).map(([k, label]) => `${label}:\n${l[k].trim()}`);
    return {
      id: String(l.id), title: `${names.get(l.studentId) || 'Lesson'} – ${l.date}`, text: parts.join('\n\n') || String(l.raw || ''),
      raw: String(l.raw || ''), pinned: false, createdAt: Number(l.createdAt) || Date.now(), updatedAt: Number(l.updatedAt) || Date.now(),
    };
  });
}

async function restoreFrom(input) {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (file.size > MAX_BACKUP_BYTES) {
    toast("That file is too big to be a backup from this app");
    return;
  }
  let data = null;
  try {
    data = JSON.parse(await file.text());
  } catch {
    data = null;
  }
  if (data?.app !== 'lesson-notes') {
    toast("That file isn't a backup from this app");
    return;
  }
  const raw = Array.isArray(data.items) ? data.items : itemsFromOldBackup(data);
  const str = (v) => (typeof v === 'string' ? v : '');
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  // Every note stored here, including ones hidden for another account: a restore never overwrites those.
  const stored = new Map((await db.all('items')).map((i) => [i.id, i]));
  const mine = (i) => !i.accountId || i.accountId === state.account?.id;
  const items = raw
    .filter((i) => i && str(i.id) && str(i.text).trim())
    .map((i) => ({
      id: i.id, title: str(i.title), text: i.text, raw: str(i.raw), pinned: !!i.pinned,
      createdAt: num(i.createdAt), updatedAt: num(i.updatedAt), ...(state.account ? { accountId: state.account.id } : {}),
    }))
    .filter((i) => !stored.has(i.id) || (mine(stored.get(i.id)) && i.updatedAt > (stored.get(i.id).updatedAt || 0)));
  // A style only comes back if this phone hasn't set one, so a restore never overwrites yours.
  let styleRestored = false;
  if (styleIsSet(data.style) && !styleIsSet(state.settings.style)) {
    state.settings.style = normalizeStyle(data.style);
    saveSettings();
    styleRestored = true;
  }
  // Saved routes come back alongside, skipping any this phone already has.
  const routesRestored = await importRoutes(data.routes).catch(() => 0);
  if (!items.length) {
    const also = [styleRestored && 'your style', routesRestored && `${routesRestored} saved route${routesRestored === 1 ? '' : 's'}`].filter(Boolean);
    toast(also.length ? `Restored ${also.join(' and ')}. The breakdowns were already here.` : 'Everything in that backup is already here');
    return;
  }
  if (!confirm(`Restore ${items.length} breakdown${items.length === 1 ? '' : 's'} from this backup?`)) return;
  await db.putMany('items', items);
  items.forEach((i) => state.items.set(i.id, i));
  toast('Backup restored');
  go('/saved');
}

// ---------- events ----------

const actions = {
  generate: () => generate(),
  'copy-ai': (el) => copyForAI(el.dataset.ai),
  'cancel-writing': () => {
    cancelWriting();
    refreshWrite();
    toast('Stopped');
  },
  'cancel-modify': () => {
    cancelWriting();
    render();
    toast('Stopped');
  },
  'paste-reply': () => pasteReply(),
  'use-paste': () => useFallbackPaste(),
  'copy-result': () => copyResult(),
  'save-result': () => saveResult(),
  'run-modify': () => runModify(),
  'save-modify': () => saveModify(),
  'undo-modify': () => {
    if (!state.modify) return;
    state.modify.result = '';
    render();
  },
  'modify-result': () => {
    state.editingResult = false;
    state.modify = { id: null, change: '', result: '', busy: false };
    go('/modify');
  },
  'leave-modify': () => leaveModify(),
  'paste-gemini-key': (el) => pasteGeminiKey(el),
  'dismiss-setup': () => {
    state.settings.setupDismissed = true;
    saveSettings();
    render();
  },
  invite: () => inviteCoworker(),
  'install-app': () => installApp(),
  'dismiss-install': () => {
    installDismissed = true;
    state.justInstalled = false;
    render();
  },
  'show-install': () => {
    installDismissed = false;
    go('/');
  },
  join: (el) => joinSchool(el),
  'check-approval': (el) => checkApproval(el),
  'claim-admin': (el) => claimAdmin(el),
  'push-on': (el) => enablePush(el),
  'push-off': () => disablePush(),
  'approve-phone': (el) => phoneAction('/admin/approve', { id: el.dataset.id }, 'Approved. They can use it now.'),
  'transfer-start': (el) => {
    state.transfer = { id: el.dataset.id, name: el.dataset.name };
    showPhones(state.phones);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  },
  'transfer-cancel': () => {
    state.transfer = null;
    if (parseRoute().name === 'accounts') showAccounts(state.accounts);
    else showPhones(state.phones);
  },
  'sign-in': (el) => signIn(el),
  'choose-password': (el) => choosePassword(el),
  'choose-pin': (el) => choosePin(el),
  unlock: (el) => unlockWithPin(el),
  'sign-out': () => signOutHere(),
  'sign-out-lock': async () => {
    if (!confirm('Sign out, then sign in again with your username and password? Your saved breakdowns stay on this phone.')) return;
    try {
      await school('/auth/sign-out', {});
    } catch { /* signed out here either way */ }
    await signedOut('');
  },
  'account-create': () => createAccount(),
  'phone-create-account': (el) => {
    state.accountFor = { id: el.dataset.id, name: el.dataset.name, username: usernameFor(el.dataset.name) };
    if (parseRoute().name === 'accounts') showAccounts(state.accounts);
    else go('/accounts');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  },
  'account-for-clear': () => {
    state.accountFor = null;
    showAccounts(state.accounts);
  },
  'phone-unlink': (el) => {
    if (confirm(`Unlink ${el.dataset.user} from the phone "${el.dataset.name}"? The account and the phone both keep working; you can make or link the right account after.`)) {
      phoneAction('/admin/phones/unlink', { id: el.dataset.id }, 'Unlinked');
    }
  },
  'account-reset': (el) => {
    if (confirm(`Reset ${el.dataset.name}'s password? Every phone they're signed in on is signed out, and you get a new temporary password to give them.`)) {
      accountAction('/admin/accounts/reset', { id: el.dataset.id }, 'New temporary password made');
    }
  },
  'account-disable': (el) => {
    if (confirm(`Turn off ${el.dataset.name}'s account? Every phone they're signed in on is signed out at once. Their notes stay on their phone.`)) {
      accountAction('/admin/accounts/disable', { id: el.dataset.id }, `${el.dataset.name}'s account is off`);
    }
  },
  'account-enable': (el) => accountAction('/admin/accounts/enable', { id: el.dataset.id }, `${el.dataset.name}'s account is on again. They sign in again.`),
  'account-role': (el) => {
    const admin = el.dataset.role === 'admin';
    accountAction('/admin/accounts/role', { id: el.dataset.id, role: el.dataset.role }, admin ? "They're an admin now" : 'No longer an admin');
  },
  'end-session': (el) => {
    if (confirm(`Sign ${el.dataset.name} out of that phone? They can sign in again with their password.`)) {
      accountAction('/admin/sessions/end', { id: el.dataset.id }, 'That phone is signed out');
    }
  },
  'account-ping': (el) => accountAction('/admin/accounts/ping', { id: el.dataset.id }, (d) => (d.sent ? `Test ping sent to ${el.dataset.name}` : `Couldn't deliver a ping to ${el.dataset.name}'s phone. They can turn pings off and on again.`)),
  'account-transfer-start': (el) => {
    state.transfer = { id: el.dataset.id, name: el.dataset.name, account: true };
    showAccounts(state.accounts);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  },
  'account-transfer-confirm': async () => {
    const t = state.transfer;
    if (!t || !$('#transfer-ok')?.checked) return;
    if (!confirm(`Pass master admin to ${t.name}?\n\nAfter this, only ${t.name} can make admins or pass it on. You can't take it back yourself.`)) return;
    state.transfer = null;
    await accountAction('/admin/accounts/transfer', { id: t.id, confirm: true }, `${t.name} is the master admin now`);
    syncSchool({ force: true });
  },
  'copy-login': async () => toast((state.created && await copyText(tempPassword(state.created))) ?'Temporary password copied.' : "Couldn't copy"),
  'dismiss-created': () => {
    state.created = null;
    showAccounts(state.accounts);
  },
  'transfer-confirm': async () => {
    const t = state.transfer;
    if (!t || !$('#transfer-ok')?.checked) return;
    if (!confirm(`Pass master admin to ${t.name}?\n\nAfter this, only ${t.name} can pass it on. You can't take it back yourself.`)) return;
    try {
      showPhones(await school('/admin/transfer', { id: t.id, confirm: true }));
      state.device.owner = false;
      saveDevice();
      state.transfer = null;
      showPhones(state.phones);
      toast(`${t.name} is the master admin now`);
    } catch (err) {
      toast(err.message);
    }
  },
  'remove-phone': (el) => {
    const pending = !!el.dataset.pending;
    const question = pending ? `Decline ${el.dataset.name}'s request?` : `Remove ${el.dataset.name}'s phone? They'll have to ask to join again.`;
    if (confirm(question)) phoneAction('/admin/remove', { id: el.dataset.id }, pending ? 'Request declined' : 'Phone removed');
  },
  'toggle-admin': (el) => {
    const admin = el.dataset.admin === '1';
    phoneAction('/admin/role', { id: el.dataset.id, admin }, admin ? "They're an admin now" : 'No longer an admin');
  },
  'school-key-mine': () => phoneAction('/admin/key', { key: state.settings.geminiKey }, 'School key saved. Approved phones can write breakdowns now.'),
  'school-key-paste': () => pasteSchoolKey(),
  'edit-result': () => toggleEditResult(),
  'start-over': () => startOver(),
  'copy-item': (el) => copyItem(el),
  'copy-edit': async () => toast((await copyText($('#i-text').value)) ? 'Copied' : "Couldn't copy"),
  'save-item': (el) => saveItemForm(el.dataset.id || null),
  'delete-item': (el) => deleteItem(el.dataset.id),
  'share-review': () => shareReview(),
  'copy-review': async () => toast((await copyText(state.settings.reviewUrl)) ? 'Review link copied' : "Couldn't copy"),
  'save-gemini-key': (el) => storeKey(el, {
    input: '#st-gemini-key', setting: 'geminiKey', check: checkGeminiKey, success: 'Connected to Gemini. Break it down is free now.',
  }),
  'remove-gemini-key': () => forgetKey('geminiKey', 'Remove your Gemini key from this phone? You can still use Copy for ChatGPT.'),
  'save-key': (el) => storeKey(el, {
    input: '#st-key', setting: 'apiKey', check: (key) => checkKey(key, state.settings.model || DEFAULT_MODEL), success: 'ChatGPT key saved',
  }),
  'remove-key': () => forgetKey('apiKey', 'Remove your OpenAI key from this phone?'),
  'save-claude-key': (el) => storeKey(el, {
    input: '#st-claude-key', setting: 'claudeKey', check: (key) => checkClaudeKey(key, state.settings.claudeModel || DEFAULT_CLAUDE_MODEL), success: 'Claude key saved',
  }),
  'remove-claude-key': () => forgetKey('claudeKey', 'Remove your Claude key from this phone?'),
  'save-claude-model': () => {
    state.settings.claudeModel = $('#st-claude-model').value.trim() || DEFAULT_CLAUDE_MODEL;
    saveSettings();
    toast('Model saved');
  },
  'save-model': () => saveModel(),
  'save-style': () => {
    saveStyleText();
    toast('Style saved');
  },
  'style-pick': (el) => {
    state.settings.style = normalizeStyle({ ...state.settings.style, [el.dataset.key]: el.dataset.value });
    saveSettings();
    $$('.chip', el.parentElement).forEach((c) => c.classList.toggle('on', c === el));
  },
  'reload-app': () => reloadApp(),
  'theme-pick': (el) => {
    window.ksTheme?.set(el.dataset.value);
    renderSettings();
  },
  'style-add-example': () => {
    saveStyleText();
    state.addingExample = true;
    render();
    $('#st-example')?.focus();
  },
  'style-cancel-example': () => {
    saveStyleText();
    state.addingExample = false;
    render();
  },
  'style-keep-example': () => {
    const text = ($('#st-example')?.value || '').trim();
    if (!text) {
      toast('Paste or type the example first');
      $('#st-example')?.focus();
      return;
    }
    saveStyleText();
    addStyleExample(text);
    state.addingExample = false;
    render();
    toast('Kept as a style example');
  },
  'style-remove-example': (el) => {
    saveStyleText(); // don't lose what's typed in the boxes when the section redraws
    const index = Number(el.dataset.index);
    removeStyleExample((_, i) => i !== index);
    render();
  },
  'save-review-settings': () => saveReviewSettings(),
  ...routeActions,
  ...permitActions,
  backup: () => backup(),
  restore: () => $('#restore-file').click(),
  'wipe-app': () => wipeApp(),
};

document.addEventListener('click', (e) => {
  // A link inside a tappable card (like Edit) wins over the card itself.
  const el = e.target.closest('[data-action], a[href]');
  if (!el || !el.dataset.action || !actions[el.dataset.action]) return;
  e.preventDefault();
  actions[el.dataset.action](el, e);
});

document.addEventListener('keydown', (e) => {
  if (permitKeydown(e)) return;
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.item[data-action]')) {
    e.preventDefault();
    copyItem(e.target);
  }
  if (e.key === 'Enter' && e.target.id === 'rt-address') {
    e.preventDefault();
    actions['rt-geocode']();
  }
  if (e.key === 'Enter' && e.target.id === 'si-pass') {
    e.preventDefault();
    signIn($('[data-action=sign-in]'));
  }
  if (e.key === 'Enter' && e.target.id === 'pin-enter') {
    e.preventDefault();
    unlockWithPin($('[data-action=unlock]'));
  }
  if (e.key === 'Enter' && e.target.id === 'join-name') {
    e.preventDefault();
    joinSchool($('[data-action=join]'));
  }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.tagName === 'TEXTAREA') autosize(t);
  if (t.id === 'raw') {
    state.draft.raw = t.value;
    saveDraft();
  } else if (t.id === 'result-text') {
    onResultEdit(t.value);
  } else if (t.id === 'mod-change' && state.modify) {
    state.modify.change = t.value;
  } else if (t.id === 'search') {
    state.query = t.value;
    $('#results').innerHTML = savedResults();
  } else if (t.id === 'f-paste' && e.inputType === 'insertFromPaste') {
    useFallbackPaste();
  } else {
    routesInput(t);
  }
});

// Remember which Settings sections are unfolded (toggle doesn't bubble, so listen in capture).
document.addEventListener('toggle', (e) => {
  const details = e.target;
  if (!details.matches?.('details[data-section]')) return;
  if (details.open) {
    state.openSettings.add(details.dataset.section);
    $$('textarea', details).forEach(autosize); // sized now that it's visible
  } else {
    state.openSettings.delete(details.dataset.section);
  }
}, true);

document.addEventListener('change', (e) => {
  if (e.target.id === 'restore-file') restoreFrom(e.target);
  // Wipe App and Pass it on stay greyed out until their box is ticked.
  if (e.target.id === 'wipe-ok') $('#wipe-btn').disabled = !e.target.checked;
  if (e.target.id === 'transfer-ok') $('#transfer-btn').disabled = !e.target.checked;
});

// Hide the tab bar while the keyboard is up so it doesn't float over what you're typing.
const TYPING = 'textarea, select, input:not([type=checkbox]):not([type=file])';
const DICTATION_BOXES = new Set(['raw', 'mod-change', 'st-example', 'rt-turns']);
document.addEventListener('focusin', (e) => {
  if (e.target.matches?.(TYPING)) document.body.classList.add('typing');
  // Dictating is hands-off, so without this the screen can lock mid-sentence.
  if (DICTATION_BOXES.has(e.target.id)) keepAwake('dictating', true);
});
document.addEventListener('focusout', (e) => {
  if (DICTATION_BOXES.has(e.target.id)) keepAwake('dictating', false);
  setTimeout(() => {
    if (!document.activeElement?.matches?.(TYPING)) document.body.classList.remove('typing');
  }, 60);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    saveDraft(true);
    markActive();
  } else if (state.account && !state.account.needs && pinDue(lastActiveAt)) {
    // Back after 12 hours or more in the background: same as opening it, the PIN first.
    state.account.needs = 'pin';
    saveAccount();
    render();
  } else if (state.account || state.device.status === 'pending' || state.device.admin) {
    // Coming back to the app: see whether this phone was approved, or who's waiting for an admin.
    syncSchool();
  }
  syncWakeLock();
});
addEventListener('pagehide', () => {
  saveDraft(true);
  markActive();
});

// ---------- pull down to reload ----------
// The installed app has no browser bar, so dragging down from the top of any screen reloads it
// (like Safari) and picks up a new version if one is out. Settings has a Reload button too.

let ptr = null; // the indicator, created once and kept outside #app so re-renders leave it alone
let reloading = false;

function ptrEl() {
  if (ptr) return ptr;
  ptr = document.createElement('div');
  ptr.className = 'ptr';
  ptr.setAttribute('aria-hidden', 'true');
  ptr.innerHTML = `<div class="ptr-pill">${ICON.arrowDown}<span class="ptr-text"></span></div>`;
  document.body.append(ptr);
  return ptr;
}

function ptrHide() {
  if (!ptr) return;
  ptr.classList.remove('pulling', 'ready');
  ptr.style.transform = '';
  ptr.style.opacity = '';
}

async function reloadApp() {
  if (reloading) return;
  reloading = true;
  cancelWriting();
  const el = ptrEl();
  el.classList.remove('pulling', 'ready');
  el.classList.add('loading');
  el.style.transform = 'translateY(8px)';
  el.style.opacity = '1';
  el.querySelector('svg')?.replaceWith(Object.assign(document.createElement('span'), { className: 'spinner' }));
  el.querySelector('.ptr-text').textContent = 'Reloading…';
  saveDraft(true);
  // Look for a new version first, so one pull is enough to get it.
  let fresh = false;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) {
      const found = new Promise((resolve) => reg.addEventListener('updatefound', () => resolve(true), { once: true }));
      await reg.update();
      fresh = !!(reg.installing || reg.waiting)
        || await Promise.race([found, new Promise((resolve) => setTimeout(() => resolve(false), 500))]);
    }
  } catch {
    // offline or no worker: a plain reload still comes from the cache
  }
  // A new version installs and takes over, and controllerchange reloads the page. If that never comes, reload anyway.
  setTimeout(() => location.reload(), fresh ? 8000 : 0);
}

function setupPullToReload() {
  const THRESHOLD = 64;
  let startX = 0;
  let startY = 0;
  let armed = false;
  let pulling = false;
  let dist = 0;
  const atTop = () => (document.scrollingElement || document.documentElement).scrollTop <= 0;

  document.addEventListener('touchstart', (e) => {
    armed = false;
    pulling = false;
    if (reloading || e.touches.length !== 1 || state.busy || state.modify?.busy || !atTop()) return;
    if (e.target.closest?.('textarea, input, select')) return; // scrolling or selecting inside a box
    if (e.target.closest?.('.rt-map, .rt-pick, .dv')) return; // dragging a map around, or driving
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    armed = true;
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!armed) return;
    const t = e.touches[0];
    const dy = t.clientY - startY;
    const dx = t.clientX - startX;
    if (!pulling) {
      if (dy < 0 || Math.abs(dx) > Math.abs(dy)) { armed = false; return; } // scrolling up or sideways
      if (dy < 6) return;
      if (!atTop()) { armed = false; return; }
      pulling = true;
    }
    if (e.cancelable) e.preventDefault(); // keeps the page from rubber-banding under the indicator
    dist = Math.min(dy * 0.6, 100);
    const el = ptrEl();
    el.classList.add('pulling');
    el.classList.toggle('ready', dist >= THRESHOLD);
    el.style.transform = `translateY(${Math.round(dist - 70)}px)`;
    el.style.opacity = String(Math.min(1, dist / 40));
    el.querySelector('.ptr-text').textContent = dist >= THRESHOLD ? 'Release to reload' : 'Pull to reload';
  }, { passive: false });

  const end = () => {
    const fire = pulling && dist >= THRESHOLD;
    armed = false;
    pulling = false;
    if (fire) reloadApp();
    else ptrHide();
  };
  document.addEventListener('touchend', end);
  document.addEventListener('touchcancel', end);
}

// ---------- start ----------

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  // A new version took over: reload so it's in use, unless ChatGPT is mid-answer.
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !state.busy) location.reload();
  });
}

async function start() {
  // Refuse to run inside another website's frame, where taps could be tricked or spied on.
  if (window.top !== window.self) {
    app.innerHTML = '<main class="view"><div class="card"><h2>Open this app directly</h2><p>For your security it only runs on its own page: key-skills-driving.github.io</p></div></main>';
    return;
  }
  try {
    const [settings, draft, device, account, lastActive] = await Promise.all([db.getMeta('settings'), db.getMeta('draft'), db.getMeta('device'), db.getMeta('account'), db.getMeta('lastActive')]);
    Object.assign(state.settings, settings || {});
    state.settings.style = normalizeStyle(state.settings.style); // phones from before styles existed
    Object.assign(state.device, device || {});
    if (account?.session) {
      state.account = account;
      // Closed for 12 hours or more: the PIN before anything shows.
      lastActiveAt = Number(lastActive) || 0;
      if (!account.needs && pinDue(lastActiveAt)) state.account.needs = 'pin';
      // Shown as signed in straight away, before the server answers (it can be offline).
      Object.assign(state.device, { status: 'approved', name: account.name, admin: account.role !== 'instructor', owner: account.role === 'owner' });
    }
    await loadItems(); // the signed-in account's notes (accounts.js); everything else stays stored
    markActive();
    if (draft && typeof draft.raw === 'string') state.draft = { raw: draft.raw, result: draft.result || '', aiText: draft.aiText || '', savedId: draft.savedId || null };
  } catch (err) {
    app.innerHTML = `<main class="view"><div class="card"><h2>Couldn't open your saved breakdowns</h2>
      <p>${esc(err?.message || err)}</p><p>Close the app completely and open it again.</p></div></main>`;
    return;
  }
  setupRoutes({
    app, header, backLink, tabbar, esc, toast, copyText, school, db, go, platform, device: () => state.device, appUrl: APP_URL, keepAwake,
  });
  setupPermits({
    app, header, backLink, esc, toast, go, api: SCHOOL_API,
    session: () => state.account?.session || '',
    isAdmin: () => !!state.account && ['admin', 'owner'].includes(state.account.role),
    isPermitScreen: () => parseRoute().name === 'permit',
    isPermitsScreen: () => parseRoute().name === 'permits',
    // The same reactions as school(): back to sign-in, or to the PIN / password screen.
    onAuthTrouble: async (err) => {
      if (!state.account) return;
      if (err.code === 'signed-out') await signedOut(err.message);
      else {
        state.account.needs = err.code.slice('needs-'.length);
        saveAccount();
        render();
      }
    },
  });
  addEventListener('hashchange', render);
  render();
  registerServiceWorker();
  setupPullToReload();
  syncSchool({ force: true });
}

start();
