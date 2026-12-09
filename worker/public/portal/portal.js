// KS Glovebox office portal (plans/office-portal.md). Plain JS, no build step.
// Talks only to /portal/api/* on this same address, signed in with a Glovebox account
// ("Authorization: Session <id>:<token>", kept in this PC's localStorage). Cloudflare Access sits in front.
// Every name and every server text goes through esc().
import { ZipWriter, ZIP_LIMIT, BIG_WARNING, folderNames, photoFile, buildCsv, presetRange } from './export-zip.js';

const KEY = 'ksdsPortalSession';
const app = document.getElementById('app');
const state = { me: null, overview: null };
let installPrompt = null;

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
});

// ---------- helpers ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayDate = (d) => new Date(`${d}T12:00:00Z`);
const niceDay = (d) => { const t = dayDate(d); return `${DAYS[t.getUTCDay()]} ${MONTHS[t.getUTCMonth()]} ${t.getUTCDate()}`; };
const longDay = (d) => { const t = dayDate(d); return `${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][t.getUTCDay()]}, ${MONTHS[t.getUTCMonth()]} ${t.getUTCDate()}, ${t.getUTCFullYear()}`; };
const niceTime = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
const shiftDay = (d, by) => new Date(Date.parse(`${d}T00:00:00Z`) + by * 864e5).toISOString().slice(0, 10);
// Arizona has no daylight saving: shown in Arizona time whatever the PC's clock zone.
const when = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { timeZone: 'America/Phoenix', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const ago = (ms) => {
  if (!ms) return 'never';
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 2) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hr ago`;
  return `${Math.round(h / 24)} days ago`;
};
const SIDES = { both: 'front and back', front: 'front', back: 'back' };
const ROLE = { owner: 'Master admin', admin: 'Admin', office: 'Office', instructor: 'Instructor' };

function toast(msg, bad = false) {
  $('.toast')?.remove();
  const t = document.createElement('div');
  t.className = `toast${bad ? ' bad' : ''}`;
  t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), bad ? 6000 : 3000);
}

class ApiError extends Error {
  constructor(message, status, code) { super(message); this.status = status; this.code = code; }
}

async function api(path, body) {
  const headers = {};
  const s = localStorage.getItem(KEY);
  if (s) headers.Authorization = `Session ${s}`;
  if (body) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`/portal/api${path}`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  } catch {
    // Also what an ended Access sign-in looks like (its redirect to the sign-in page is refused here).
    throw new ApiError("Can't reach the school server. Check the internet, or reload the page if the office sign-in has ended.", 0, 'offline');
  }
  // Access sends its own sign-in page when its session has ended.
  if (res.redirected || (res.headers.get('Content-Type') || '').includes('text/html')) {
    location.reload();
    throw new ApiError('Office sign-in needed.', 403, 'access');
  }
  if ((res.headers.get('Content-Type') || '').startsWith('image/')) return res.blob();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new ApiError(data.error || `The server said ${res.status}.`, res.status, data.code || '');
    if (['signed-out'].includes(err.code)) { localStorage.removeItem(KEY); state.me = null; gate('signin', err.message); }
    else if (/^needs-/.test(err.code)) { gate(err.code.slice(6)); }
    throw err;
  }
  return data;
}

// Runs an action; shows its error as a toast unless the sign-in screens took over.
async function act(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof ApiError) || !(err.code === 'signed-out' || /^needs-/.test(err.code) || err.code === 'access')) toast(err.message, true);
    return undefined;
  }
}

// ---------- sign-in steps ----------

const GATES = {
  signin: { title: 'Office sign-in', text: 'Sign in with your Glovebox account.', fields: [['username', 'Username', 'text', 'username'], ['password', 'Password', 'password', 'current-password']], button: 'Sign in' },
  password: { title: 'Choose your password', text: 'At least 10 characters. A short phrase is easiest.', fields: [['password', 'New password', 'password', 'new-password'], ['again', 'Type it again', 'password', 'new-password']], button: 'Save password' },
  'pin-set': { title: 'Set a PIN for this PC', text: '6 numbers. You\'ll use it to unlock the portal after 12 hours away.', fields: [['pin', 'PIN', 'password', 'off']], button: 'Save PIN' },
  pin: { title: 'Unlock', text: 'Type your 6-number PIN for this PC.', fields: [['pin', 'PIN', 'password', 'off']], button: 'Unlock' },
};

function gate(kind, message = '') {
  const g = GATES[kind] || GATES.signin;
  app.className = '';
  app.innerHTML = `<div class="gate"><form class="card" novalidate>
    <h1><img src="icons/icon-192.png" alt="">${esc(g.title)}</h1><p>${esc(g.text)}</p>
    ${g.fields.map(([name, label, type, ac]) => `<label for="f-${name}">${esc(label)}</label>
      <input id="f-${name}" name="${name}" type="${type}" autocomplete="${ac}" ${name === 'pin' ? 'inputmode="numeric" maxlength="6"' : ''} required>`).join('')}
    <button class="btn primary" type="submit">${esc(g.button)}</button>
    ${kind !== 'signin' ? '<button class="link" type="button" data-out>Sign out</button>' : ''}
    <div class="err">${esc(message)}</div></form></div>`;
  const form = $('form', app);
  $('input', form).focus();
  $('[data-out]', form)?.addEventListener('click', signOut);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(form));
    const err = $('.err', form);
    err.textContent = '';
    const button = $('button[type=submit]', form);
    button.disabled = true;
    try {
      let me;
      if (kind === 'signin') {
        const r = await api('/auth/sign-in', { username: v.username, password: v.password, label: 'Office PC' });
        localStorage.setItem(KEY, r.session);
        me = r;
      } else if (kind === 'password') {
        if (v.password !== v.again) throw new ApiError("The two passwords don't match.", 400, 'local');
        me = await api('/auth/password', { password: v.password });
      } else if (kind === 'pin-set') {
        me = await api('/auth/pin-set', { pin: v.pin });
      } else {
        me = await api('/auth/pin', { pin: v.pin });
      }
      await afterSignIn(me);
    } catch (ex) {
      if (!(ex instanceof ApiError && (/^needs-/.test(ex.code) || ex.code === 'signed-out'))) err.textContent = ex.message;
      button.disabled = false;
    }
  });
}

async function afterSignIn(me) {
  if (me.needs) return gate(me.needs);
  state.me = await api('/me');
  const role = state.me.account?.role;
  if (!['admin', 'owner', 'office'].includes(role)) {
    await api('/auth/sign-out', {}).catch(() => {});
    localStorage.removeItem(KEY);
    return gate('signin', 'The office portal is for admins and office staff. Instructors use the phone app.');
  }
  route();
}

async function signOut() {
  await api('/auth/sign-out', {}).catch(() => {});
  localStorage.removeItem(KEY);
  state.me = null;
  gate('signin', 'Signed out.');
}

// ---------- shell ----------

const SECTIONS = [
  ['dashboard', 'Dashboard', '▦'],
  ['day', 'Today / Calendar', '▤'],
  ['students', 'Students and permits', '◧'],
  ['instructors', 'Instructors', '◉'],
  ['export', 'Export permits', '⇩'],
  ['settings', 'Settings', '⚙'],
];

function shell(active, title, sub = '', tools = '') {
  const a = state.me?.account || {};
  const open = state.overview?.flags?.open || 0;
  app.className = '';
  app.innerHTML = `<div class="shell">
    <aside class="side">
      <div class="brand"><img src="icons/icon-192.png" alt=""><div>KS Glovebox<small>Office portal</small></div></div>
      <button class="menu-btn" type="button" aria-expanded="false" aria-controls="drawer" aria-label="Menu"><span class="bars" aria-hidden="true"></span><span class="menu-count"></span></button>
      <div class="drawer" id="drawer">
      <nav class="nav">${SECTIONS.map(([id, label, ico]) => `<a href="#/${id}" class="${id === active ? 'on' : ''}"${id === active ? ' aria-current="page"' : ''}><span class="ico">${ico}</span>${esc(label)}${id === 'day' && open ? `<span class="count" title="Open missing-photo flags">${open}</span>` : ''}</a>`).join('')}</nav>
      <div class="side-foot"><b>${esc(a.name || '')}</b>${esc(ROLE[a.role] || '')}${state.me?.accessEmail && state.me.accessEmail !== 'local' ? `<br>${esc(state.me.accessEmail)}` : ''}</div>
      </div>
    </aside>
    <main class="main"><div class="top"><div><h1>${esc(title)}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div><div class="grow"></div>${tools}</div><div id="body"><div class="empty">Loading…</div></div></main>
  </div>`;
  // Phones: the sidebar is a top bar and the sections open from the menu button.
  const shellEl = $('.shell', app);
  const menu = $('.menu-btn', app);
  const setMenu = (on) => { shellEl.classList.toggle('menu-open', on); menu.setAttribute('aria-expanded', String(on)); };
  menu.addEventListener('click', () => setMenu(!shellEl.classList.contains('menu-open')));
  $$('.nav a', app).forEach((x) => x.addEventListener('click', () => setMenu(false)));
  shellEl.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });
  if (open) $('.menu-count', app).textContent = open;
  return $('#body');
}

function route() {
  if (!state.me) return;
  const [, section = 'dashboard', arg = ''] = location.hash.split('/');
  const go = { dashboard, day, students, instructors, export: exportView, settings }[section] || dashboard;
  go(decodeURIComponent(arg));
}
window.addEventListener('hashchange', route);

// ---------- Dashboard ----------

async function dashboard() {
  const body = shell('dashboard', 'Dashboard', 'Everything at a glance', '<button class="btn" data-refresh>Refresh</button>');
  $('[data-refresh]').addEventListener('click', () => dashboard());
  const o = await act(() => api('/office/overview'));
  if (!o) return;
  state.overview = o;
  // The sidebar's open-flags count, now that it's known.
  const dayLink = $('.nav a[href="#/day"]');
  dayLink?.querySelector('.count')?.remove();
  if (dayLink && o.flags.open) dayLink.insertAdjacentHTML('beforeend', `<span class="count" title="Open missing-photo flags">${o.flags.open}</span>`);
  const menuCount = $('.menu-count');
  if (menuCount) menuCount.textContent = o.flags.open || '';
  const c = o.coverage;
  const pct = (n) => (c.people ? Math.round((n / c.people) * 100) : 0);
  const tile = (label, big, note, { cls = '', href = '' } = {}) => `<div class="card tile ${cls} ${href ? 'go' : ''}" ${href ? `data-href="${href}"` : ''}><div class="label">${esc(label)}</div><div class="big">${esc(big)}</div><div class="note">${note}</div></div>`;
  body.innerHTML = `
    ${o.lessons.sample ? '<div class="banner">The sample schedule is loaded (fake names). Clear it in Settings once the real TDS export is imported.</div>' : ''}
    ${!o.lastImport && !o.lessons.sample ? '<div class="banner">No real schedule imported yet: lessons appear here once the TDS export is imported (Settings).</div>' : ''}
    ${o.lessons.unmatched.length ? `<div class="banner">Schedule names with no account (they get no pings): ${o.lessons.unmatched.map(esc).join(', ')}.</div>` : ''}
    <div class="grid tiles">
      <div class="card tile go" data-href="#/students"><div class="label">Permit photo coverage</div><div class="big">${pct(c.both)}%</div>
        <div class="bar"><span class="b-both" data-w="${pct(c.both)}"></span><span class="b-one" data-w="${pct(c.one)}"></span><span class="b-none" data-w="${pct(c.none)}"></span></div>
        <div class="legend"><span><i class="b-both"></i>Both ${c.both}</span><span><i class="b-one"></i>One side ${c.one}</span><span><i class="b-none"></i>None ${c.none}</span></div></div>
      ${tile('Missing photos today', o.lessons.missingToday, `${o.lessons.missingWeek} students this week`, { cls: o.lessons.missingToday ? 'warn' : 'ok', href: `#/day/${o.today}` })}
      ${tile('Open flags', o.flags.open, `${o.flags.resolved} resolved by hand · ${o.flags.fixed} fixed by a photo (14 days)`, { cls: o.flags.open ? 'warn' : 'ok', href: `#/day/${o.today}` })}
      ${tile('Lessons', o.lessons.today, `today · ${o.lessons.week} in the next 7 days`, { href: `#/day/${o.today}` })}
      ${tile('Photos to verify', o.records.unverified, `of ${o.records.photos} on file`, { cls: o.records.unverified ? '' : 'ok', href: '#/students/unverified' })}
      ${tile('No completion date', o.records.noCompletion, `of ${o.records.total} permit records`, { href: '#/students/nocompletion' })}
      ${tile('Deleting in 30 days', o.records.deletingSoon, '3 years after completion (R17-5-315)', { cls: o.records.deletingSoon ? 'warn' : '', href: '#/students/deleting' })}
      ${tile('Team', o.team.instructors, `instructors · ${o.team.admins} admins · ${o.team.office} office`, { href: '#/instructors' })}
      ${tile('Unmatched permits', o.unmatchedPermits || 0, 'scanned names on no lesson', { cls: o.unmatchedPermits ? 'warn' : 'ok', href: '#/dashboard/unmatched' })}
    </div>
    <div class="grid two">
      <div class="card"><h2>Today's lessons<span class="grow"></span><a href="#/day/${o.today}" class="small">Open the day</a></h2>${lessonTable(o.upNext, { compact: true })}</div>
      <div class="card"><h2>Open missing-photo flags<span class="grow"></span><span class="muted small">last 14 days</span></h2>${lessonTable(o.openFlags, { compact: true, showDay: true })}</div>
    </div>
    <div class="card" id="unmatched"><h2>Unmatched permits<span class="grow"></span><span class="muted small">name on the permit fit none of the instructor's lessons</span></h2><div class="empty">Loading…</div></div>
    <p class="muted small">Last schedule import: ${o.lastImport ? `${esc(when(o.lastImport.at))} (${esc(o.lastImport.source)})` : 'none yet'}.</p>`;
  $$('.bar span', body).forEach((s) => { s.style.width = `${s.dataset.w}%`; });
  $$('[data-href]', body).forEach((t) => t.addEventListener('click', () => { location.hash = t.dataset.href; }));
  $$('tr[data-day]', body).forEach((r) => r.addEventListener('click', () => { location.hash = `#/day/${r.dataset.day}`; }));
  await unmatchedCard($('#unmatched', body));
}

// Permits sent on by an instructor whose name fit none of their lessons, and spellings fixed from a permit.
async function unmatchedCard(card) {
  const head = card.querySelector('h2').outerHTML;
  const r = await act(() => api('/admin/permits/unmatched'));
  if (!r) return;
  const row = (u) => `<tr data-id="${esc(u.id)}">
      <td class="c-student">${esc(u.name)}</td>
      <td data-label="Instructor">${esc(u.instructor || '')}<div class="who">${esc(when(u.at))}</div></td>
      <td data-label="Lesson">${u.lesson ? `${esc(niceDay(u.lesson.day))} ${esc(niceTime(u.lesson.start))}<div class="who">${esc(u.lesson.student)}</div>` : '<span class="muted">no lesson that day</span>'}</td>
      <td class="c-act">${u.resolved ? `<span class="chip ok">Handled</span><div class="who">${esc(u.resolved.by)} · ${esc(when(u.resolved.at))}</div><button class="btn small" data-reopen-u>Reopen</button>` : '<button class="btn small good" data-handle>Mark handled</button>'}</td></tr>`;
  const list = [...r.open, ...r.handled];
  card.innerHTML = `${head}
    ${list.length ? `<table class="cards people"><thead><tr><th>Name on the permit</th><th>Instructor</th><th>Their nearest lesson</th><th></th></tr></thead><tbody>${list.map(row).join('')}</tbody></table>` : '<div class="empty">None.</div>'}
    ${r.fixes.length ? `<h2>Spellings fixed from a permit</h2><table class="people"><thead><tr><th>Was</th><th>Now</th><th>By</th></tr></thead><tbody>
      ${r.fixes.map((f) => `<tr><td>${esc(f.from)}</td><td>${esc(f.to)}</td><td>${esc(f.by)}<div class="who">${esc(when(f.at))}</div></td></tr>`).join('')}</tbody></table>
      <p class="muted small">Fix these in TDS too; until then each import gets the permit's spelling.</p>` : ''}`;
  $$('[data-handle], [data-reopen-u]', card).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    const id = b.closest('tr').dataset.id;
    if (await act(() => api('/admin/permits/unmatched/resolve', { id, undo: b.hasAttribute('data-reopen-u') }))) unmatchedCard(card);
    else b.disabled = false;
  }));
  if (location.hash === '#/dashboard/unmatched') card.scrollIntoView();
}

function sideChips(missing) {
  if (!missing) return '<span class="chip ok">✓ Both on file</span>';
  if (missing === 'both') return '<span class="chip bad">No photos</span>';
  return `<span class="chip ok">✓ ${missing === 'front' ? 'Back' : 'Front'}</span> <span class="chip bad">No ${esc(missing)}</span>`;
}

function flagCell(l) {
  const f = l.flag;
  if (f?.resolved) return `<span class="chip ok">Resolved</span><div class="who">${esc(f.resolved.by)} · ${esc(when(f.resolved.at))}${f.resolved.note ? `<br>“${esc(f.resolved.note)}”` : ''}</div>`;
  if (f && !l.missing) return '<span class="chip ok">Fixed by a photo</span>';
  if (f) return `<span class="chip bad">Flagged</span><div class="who">${f.checked ? (f.pinged ? `pinged ${f.pinged} phone${f.pinged === 1 ? '' : 's'}` : 'not pinged (pings off on their phones)') : ''}</div>`;
  if (l.missing) return '<span class="chip plain">Not checked yet</span>';
  return '';
}

function lessonTable(list, { compact = false, showDay = false, actions = false } = {}) {
  if (!list.length) return '<div class="empty">Nothing here.</div>';
  // On phones each row becomes a card (portal.css, "phones"): student and time first, then the photo pills.
  return `<table class="cards lessons"><thead><tr>${showDay ? '<th>Day</th>' : ''}<th>Time</th><th>Student</th><th>Instructor</th><th>Permit photos</th><th>Flag</th>${actions ? '<th></th>' : ''}</tr></thead><tbody>
    ${list.map((l) => `<tr class="${compact ? 'row-go' : ''}" data-day="${esc(l.day)}" data-id="${esc(l.id)}">
      ${showDay ? `<td class="time c-day">${esc(niceDay(l.day))}</td>` : ''}
      <td class="time c-time">${esc(niceTime(l.start))}</td>
      <td class="c-student">${esc(l.student)}${l.ref ? `<div class="who">${esc(l.ref)}</div>` : ''}</td>
      <td class="c-inst" data-label="Instructor">${esc(l.instructor)}${!l.matched && !l.sample ? '<div class="who">no account</div>' : ''}${l.sample ? '<div class="who">sample</div>' : ''}</td>
      <td class="c-photos">${sideChips(l.missing)}</td>
      <td class="c-flag${flagCell(l) ? '' : ' c-empty'}">${flagCell(l)}</td>
      ${actions ? `<td class="c-act${actionCell(l) ? '' : ' c-empty'}">${actionCell(l)}</td>` : ''}</tr>`).join('')}</tbody></table>`;
}

function actionCell(l) {
  if (l.flag?.resolved) return '<button class="btn small" data-reopen>Reopen</button>';
  if (!l.missing) return '';
  return `<button class="btn small good" data-resolve>Resolve…</button>
    <div class="resolve hidden"><input type="text" maxlength="200" placeholder="Note (e.g. paper copy in the office)"><button class="btn small primary" data-save>Save</button></div>`;
}

// ---------- Today / Calendar ----------

async function day(arg) {
  const body = shell('day', 'Today / Calendar', 'Step through each day’s lessons. ← and → keys move a day.', `<button class="btn" data-today>Today</button>`);
  const d = await act(() => api(`/office/day${/^\d{4}-\d{2}-\d{2}$/.test(arg) ? `?day=${arg}` : ''}`));
  if (!d) return;
  $('[data-today]').addEventListener('click', () => { location.hash = `#/day/${d.today}`; });
  $('.top h1').textContent = d.day === d.today ? `Today · ${longDay(d.day)}` : longDay(d.day);
  const flagged = d.lessons.filter((l) => l.missing && !l.flag?.resolved).length;
  body.innerHTML = `
    <div class="week">
      <button class="btn" data-go="${esc(d.prevWeek)}" title="Previous week">‹ Week</button>
      ${d.strip.map((s) => `<button class="day-cell ${s.day === d.day ? 'on' : ''} ${s.day === d.today ? 'today' : ''}" data-go="${esc(s.day)}">
        <div class="dname">${esc(niceDay(s.day).split(' ')[0])}</div><div class="dnum"><span class="mon">${esc(niceDay(s.day).split(' ')[1])} </span>${esc(niceDay(s.day).split(' ')[2])}</div>
        <div class="dmini" aria-hidden="true">${s.lessons || '·'}${s.missing ? '<i></i>' : ''}</div>
        <div class="dstats">${s.lessons ? `<span class="chip plain">${s.lessons} lesson${s.lessons === 1 ? '' : 's'}</span>` : '<span class="muted">No lessons</span>'}${s.missing ? `<span class="chip bad">${s.missing} missing</span>` : ''}</div></button>`).join('')}
      <button class="btn" data-go="${esc(d.nextWeek)}" title="Next week">Week ›</button>
    </div>
    <div class="card"><h2>${d.lessons.length} lesson${d.lessons.length === 1 ? '' : 's'}<span class="grow"></span>${flagged ? `<span class="chip bad">${flagged} need${flagged === 1 ? 's' : ''} photos</span>` : d.lessons.length ? '<span class="chip ok">All photos on file or resolved</span>' : ''}</h2>
      ${lessonTable(d.lessons, { actions: true })}</div>
    <p class="muted small">“Resolve” records who handled a missing photo and when (e.g. a paper copy is in the office). Resolving a lesson before the 3:17 am check also stops its ping.</p>`;
  $$('[data-go]', body).forEach((b) => b.addEventListener('click', () => { location.hash = `#/day/${b.dataset.go}`; }));
  for (const tr of $$('tr[data-id]', body)) {
    const id = tr.dataset.id;
    $('[data-resolve]', tr)?.addEventListener('click', (e) => {
      e.target.classList.add('hidden');
      const box = $('.resolve', tr);
      box.classList.remove('hidden');
      $('input', box).focus();
    });
    const save = async () => {
      const r = await act(() => api('/office/resolve', { lessonId: id, note: $('.resolve input', tr).value }));
      if (r) { toast('Resolved.'); day(d.day); }
    };
    $('[data-save]', tr)?.addEventListener('click', save);
    $('.resolve input', tr)?.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    $('[data-reopen]', tr)?.addEventListener('click', async () => {
      const r = await act(() => api('/office/resolve', { lessonId: id, undo: true }));
      if (r) { toast('Reopened.'); day(d.day); }
    });
  }
  dayKeys = (e) => {
    if (e.target.closest('input, select, textarea')) return;
    if (e.key === 'ArrowLeft') location.hash = `#/day/${shiftDay(d.day, -1)}`;
    if (e.key === 'ArrowRight') location.hash = `#/day/${shiftDay(d.day, 1)}`;
  };
}
let dayKeys = null;
document.addEventListener('keydown', (e) => { if (location.hash.startsWith('#/day') && dayKeys) dayKeys(e); });

// ---------- Students and permits ----------

async function students(arg) {
  const body = shell('students', 'Students and permits', 'Names show only here, never in pings.');
  const params = new URLSearchParams();
  const isFilter = ['recent', 'nocompletion', 'deleting', 'unverified'].includes(arg);
  if (arg && !isFilter) params.set('q', arg); else params.set('filter', arg || 'recent');
  const r = await act(() => api(`/office/students?${params}`));
  if (!r) return;
  body.innerHTML = `
    <div class="filters"><input type="search" placeholder="Search a student's name" value="${esc(r.q)}" aria-label="Search">
      ${r.filters.map((f) => `<button class="chipbtn ${r.filter === f.id ? 'on' : ''}" data-filter="${esc(f.id)}">${esc(f.label)}</button>`).join('')}</div>
    <div class="card">${r.students.length ? `<table class="cards people"><thead><tr><th>Student</th><th>Front</th><th>Back</th><th>Course completed</th></tr></thead><tbody>
      ${r.students.map((s) => `<tr data-id="${esc(s.id)}">
        <td class="c-student"><b>${esc(s.name)}</b><div class="who">Started ${esc(when(s.createdAt))}${s.by ? ` by ${esc(s.by)}` : ''}</div></td>
        ${['front', 'back'].map((side) => sideCell(s[side], side)).join('')}
        <td class="c-done" data-label="Course completed"><div class="done-cell"><input type="date" value="${esc(s.completed)}" max="${esc(new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 10))}" aria-label="Completion date">
          <button class="btn small" data-done>Save</button>${s.completed ? '<button class="link" data-clear>Clear</button>' : ''}</div>
          ${s.deleteOn ? `<div class="who">Photos delete on ${esc(niceDay(s.deleteOn))}, ${esc(s.deleteOn.slice(0, 4))}</div>` : '<div class="who">Not deleted while empty</div>'}
          ${s.completedBy ? `<div class="who">Set by ${esc(s.completedBy.by)} · ${esc(when(s.completedBy.at))}</div>` : ''}</td></tr>`).join('')}</tbody></table>` : `<div class="empty">${r.q ? 'No permit records with that name.' : 'Nothing in this list.'}</div>`}</div>`;
  const search = $('input[type=search]', body);
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = search.value.trim();
    if (q && q.length < 2) return toast('Type at least 2 letters of the name.', true);
    location.hash = q ? `#/students/${encodeURIComponent(q)}` : '#/students';
  });
  if (r.q) search.focus();
  $$('[data-filter]', body).forEach((b) => b.addEventListener('click', () => { location.hash = `#/students/${b.dataset.filter}`; }));
  for (const tr of $$('tr[data-id]', body)) {
    const id = tr.dataset.id;
    const date = $('input[type=date]', tr);
    $('[data-done]', tr).addEventListener('click', async () => {
      if (!date.value) return toast('Pick the completion date first.', true);
      const x = await act(() => api('/office/completed', { id, date: date.value }));
      if (x) { toast(`Saved. Photos delete on ${x.deleteOn}.`); students(arg); }
    });
    $('[data-clear]', tr)?.addEventListener('click', async () => {
      const x = await act(() => api('/office/completed', { id, date: '' }));
      if (x) { toast('Completion date cleared.'); students(arg); }
    });
    for (const b of $$('[data-view]', tr)) b.addEventListener('click', () => viewPhoto(b.dataset.view, `${$('b', tr).textContent}, ${b.dataset.side}`));
    for (const b of $$('[data-verify]', tr)) {
      b.addEventListener('click', async () => {
        const x = await act(() => api('/office/verify', { id: b.dataset.verify, undo: b.dataset.undo === '1' }));
        if (x) { toast(x.verified ? 'Marked verified.' : 'Verified mark removed.'); students(arg); }
      });
    }
  }
}

function sideCell(p, side) {
  const label = side === 'front' ? 'Front' : 'Back';
  if (!p) return `<td class="side-cell" data-label="${label}"><span class="chip bad">None</span></td>`;
  return `<td class="side-cell" data-label="${label}">${p.verified ? '<span class="chip ok">✓ Verified</span>' : '<span class="chip gold">On file</span>'}
    <div class="who">Sent ${esc(when(p.uploadedAt))}${p.by ? ` by ${esc(p.by)}` : ''}</div>
    ${p.verified ? `<div class="who">Verified by ${esc(p.verified.by)} · ${esc(when(p.verified.at))}</div>` : ''}
    <div class="acts"><button class="btn small" data-view="${esc(p.id)}" data-side="${side}">View</button>
      ${p.verified ? `<button class="link" data-verify="${esc(p.id)}" data-undo="1">Undo verify</button>` : `<button class="btn small good" data-verify="${esc(p.id)}">Mark verified</button>`}</div></td>`;
}

// The photo is fetched with the session and shown from a blob: address; nothing is saved on the PC.
async function viewPhoto(id, label) {
  const blob = await act(() => api(`/admin/permits/photo/${id}`));
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const v = document.createElement('div');
  v.className = 'viewer';
  v.innerHTML = `<img alt="Permit photo"><div class="vbar"><span>${esc(label)}</span><button class="btn" data-close>Close (Esc)</button></div>`;
  $('img', v).src = url;
  const close = () => { URL.revokeObjectURL(url); v.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  v.addEventListener('click', (e) => { if (e.target === v || e.target.matches('[data-close]')) close(); });
  document.addEventListener('keydown', onKey);
  document.body.append(v);
}

// ---------- Instructors ----------

async function instructors() {
  const body = shell('instructors', 'Instructors', 'Accounts, this week’s lessons and open flags. Accounts are made and reset from an admin phone (Settings › Accounts).');
  const r = await act(() => api('/office/instructors'));
  if (!r) return;
  body.innerHTML = `
    ${r.unmatched.length ? `<div class="banner">In the schedule but with no account (no pings reach them): ${r.unmatched.map((u) => `${esc(u.name)} (${u.lessons})`).join(', ')}.</div>` : ''}
    <div class="card"><table class="cards team"><thead><tr><th>Name</th><th>Role</th><th>Last sign-in</th><th>Lessons today</th><th>Next 7 days</th><th>Missing photos</th><th>Open flags</th><th>Photos sent (30 days)</th></tr></thead><tbody>
    ${r.people.map((p) => `<tr><td class="c-student"><b>${esc(p.name)}</b><div class="who">${esc(p.username)}${p.active ? '' : ' · turned off'}</div></td>
      <td data-label="Role">${esc(ROLE[p.role] || p.role)}</td><td data-label="Last sign-in">${esc(ago(p.lastSignIn))}<div class="who">last seen ${esc(ago(p.lastSeen))}</div></td>
      <td data-label="Lessons today">${p.lessonsToday}</td><td data-label="Next 7 days">${p.lessonsWeek}</td>
      <td data-label="Missing photos">${p.missingWeek ? `<span class="chip bad">${p.missingWeek}</span>` : '0'}</td>
      <td data-label="Open flags">${p.openFlags ? `<span class="chip bad">${p.openFlags}</span>` : '0'}</td><td data-label="Photos sent (30 days)">${p.uploads30}</td></tr>`).join('')}
    </tbody></table></div>`;
}

// ---------- Export permits ----------
// Pick a range, review the records, then download one zip: students.csv plus a folder per student with the
// newest front and back photo. The zip is built here, in this browser, photo by photo (export-zip.js); with
// Chrome's save picker it streams straight to a file. Nothing is changed or deleted on the server.

const azToday = () => new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 10);
const mb = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.max(0.1, n / 1024 ** 2).toFixed(1)} MB`);
let exportJob = null; // { cancel: true } while a download runs

async function exportView(arg) {
  const body = shell('export', 'Export permits', 'Review a date range, then download it as one zip: a spreadsheet plus a folder of photos per student.');
  const today = azToday();
  const m = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(arg || '');
  const range = m ? { from: m[1], to: m[2] } : presetRange('last-month', today);
  const presets = [['last-7', 'Last 7 days'], ['this-month', 'This month'], ['last-month', 'Last month']];
  const isPreset = (p) => { const r = presetRange(p, today); return r.from === range.from && r.to === range.to; };
  body.innerHTML = `
    <div class="card"><h2>Date range<span class="grow"></span><span class="muted small">records started or photographed in the range (Arizona days)</span></h2>
      <div class="filters">${presets.map(([id, label]) => `<button class="chipbtn ${isPreset(id) ? 'on' : ''}" data-preset="${id}">${esc(label)}</button>`).join('')}</div>
      <div class="range"><label>From<input type="date" data-from value="${esc(range.from)}" max="${esc(today)}"></label>
        <label>To<input type="date" data-to value="${esc(range.to)}" max="${esc(today)}"></label>
        <button class="btn primary" data-show>Show records</button></div></div>
    <div id="ex-list"><div class="empty">Loading…</div></div>`;
  $$('[data-preset]', body).forEach((b) => b.addEventListener('click', () => {
    const r = presetRange(b.dataset.preset, today);
    location.hash = `#/export/${r.from}..${r.to}`;
  }));
  $('[data-show]', body).addEventListener('click', () => {
    const from = $('[data-from]', body).value;
    const to = $('[data-to]', body).value;
    if (!from || !to) return toast('Pick both dates.', true);
    if (from > to) return toast('The start date is after the end date.', true);
    location.hash = `#/export/${from}..${to}`;
  });
  const r = await act(() => api(`/office/export?from=${range.from}&to=${range.to}`));
  const box = $('#ex-list', body);
  if (!r) { box.innerHTML = ''; return; }
  exportReview(box, r);
}

function exportReview(box, r) {
  const list = r.students;
  const folders = folderNames(list);
  const both = list.filter((s) => s.front && s.back).length;
  const photos = list.reduce((n, s) => n + (s.front ? 1 : 0) + (s.back ? 1 : 0), 0);
  const tooBig = r.totalBytes > ZIP_LIMIT;
  const side = (p, label) => `<td class="side-cell" data-label="${label}">${p ? `<span class="chip ok">✓ ${label}</span><div class="who">${esc(when(p.uploadedAt))}${p.by ? ` by ${esc(p.by)}` : ''}</div>` : `<span class="chip bad">No ${label.toLowerCase()}</span>`}</td>`;
  box.innerHTML = `
    ${r.truncated ? `<div class="banner bad">More than ${r.max} records in this range: only the first ${r.max} are shown and exported. Pick a shorter range.</div>` : ''}
    ${tooBig ? '<div class="banner bad">This range is too big for one zip (over 3.5 GB). Pick a shorter range.</div>' : ''}
    <div class="card"><h2>${list.length} record${list.length === 1 ? '' : 's'} · ${esc(niceDay(r.from))} to ${esc(niceDay(r.to))}, ${esc(r.to.slice(0, 4))}<span class="grow"></span>
      <button class="btn primary" data-zip ${list.length && !tooBig ? '' : 'disabled'}>Download zip</button></h2>
      <div class="ex-sum"><span class="chip ok">${both} with both sides</span>${list.length - both ? `<span class="chip bad">${list.length - both} missing a side</span>` : ''}
        <span class="chip plain">${photos} photo${photos === 1 ? '' : 's'}, about ${esc(mb(r.totalBytes))}</span></div>
      <div class="ex-progress hidden"><progress max="1" value="0"></progress><div class="muted small" data-status></div><button class="btn small" data-cancel>Cancel</button></div>
      ${list.length ? `<table class="cards people export"><thead><tr><th>Student</th><th>Front</th><th>Back</th><th>Lessons in range</th><th>Course completed</th></tr></thead><tbody>
      ${list.map((s, i) => `<tr><td class="c-student"><b>${esc(s.name)}</b><div class="who">Folder: ${esc(folders[i])} · started ${esc(when(s.startedAt))}${s.by ? ` by ${esc(s.by)}` : ''}</div></td>
        ${side(s.front, 'Front')}${side(s.back, 'Back')}
        <td class="c-les" data-label="Lessons in range">${s.lessons.length ? s.lessons.map((l) => `${esc(niceDay(l.day))} ${esc(niceTime(l.start))}<div class="who">${esc(l.instructor)}</div>`).join('') : '<span class="muted">—</span>'}</td>
        <td class="c-done" data-label="Course completed">${s.completed ? esc(s.completed) : '<span class="muted">not set</span>'}${s.deleteOn ? `<div class="who">photos delete on ${esc(s.deleteOn)}</div>` : ''}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">No permit records in this range.</div>'}</div>
    <p class="muted small">Lesson dates come from the schedule, which keeps only the last 14 days (from ${esc(niceDay(r.lessonsKeptFrom))}); older ranges show none.
      The zip holds students' names and ID photos: keep it on the office PC or the school's own storage, and delete it when done.
      A downloaded copy is outside Glovebox's 3-year deletion (R17-5-315), so it has to be deleted by hand.</p>`;
  const btn = $('[data-zip]', box);
  btn.addEventListener('click', async () => {
    if (exportJob) return;
    if (r.totalBytes > BIG_WARNING && btn.dataset.sure !== '1') {
      btn.dataset.sure = '1';
      btn.textContent = `Download anyway (${mb(r.totalBytes)})`;
      return toast(`That's a big zip (about ${mb(r.totalBytes)}). Press again to go ahead, or pick a shorter range.`, true);
    }
    await downloadZip(box, r, folders);
  });
}

async function downloadZip(box, r, folders) {
  const list = r.students;
  const name = `KS permits ${r.from} to ${r.to}.zip`;
  const btn = $('[data-zip]', box);
  const prog = $('.ex-progress', box);
  const bar = $('progress', prog);
  const status = $('[data-status]', prog);
  // Chrome on a PC: write straight to the chosen file. Elsewhere: build in memory, then save.
  let writable = null;
  const parts = [];
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'Zip file', accept: { 'application/zip': ['.zip'] } }] });
      writable = await handle.createWritable();
    } catch (err) {
      if (err?.name === 'AbortError') return; // closed the picker
      writable = null;
    }
  }
  exportJob = { cancel: false };
  btn.disabled = true;
  prog.classList.remove('hidden');
  $('[data-cancel]', prog).onclick = () => { if (exportJob) exportJob.cancel = true; };
  const write = writable ? (c) => writable.write(c) : (c) => { parts.push(c); };
  const zip = new ZipWriter(write);
  const jobs = [];
  list.forEach((s, i) => ['front', 'back'].forEach((sideName) => { if (s[sideName]) jobs.push({ s, i, side: sideName }); }));
  const failed = [];
  try {
    await zip.add('students.csv', buildCsv(list, folders));
    for (let n = 0; n < jobs.length; n += 1) {
      if (exportJob.cancel) throw new Error('cancelled');
      const { s, i, side } = jobs[n];
      status.textContent = `Photo ${n + 1} of ${jobs.length}: ${s.name}, ${side}`;
      bar.value = n / Math.max(jobs.length, 1);
      try {
        const blob = await api(`/admin/permits/photo/${s[side].id}`);
        if (!(blob instanceof Blob)) throw new Error('not a photo');
        await zip.add(`${folders[i]}/${photoFile(folders[i], side)}`, new Uint8Array(await blob.arrayBuffer()));
      } catch (err) {
        if (err instanceof ApiError && (err.code === 'signed-out' || /^needs-/.test(err.code) || err.code === 'access')) throw err;
        failed.push(`${folders[i]}: ${side} (${err.message || 'could not be fetched'})`);
      }
    }
    if (failed.length) await zip.add('MISSING PHOTOS.txt', `These photos are on record but couldn't be fetched:\r\n${failed.join('\r\n')}\r\n`);
    await zip.finish();
    if (writable) await writable.close();
    else {
      const url = URL.createObjectURL(new Blob(parts, { type: 'application/zip' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    bar.value = 1;
    status.textContent = `Saved ${name}: ${list.length} records, ${jobs.length - failed.length} photos${failed.length ? `, ${failed.length} couldn't be fetched (listed in MISSING PHOTOS.txt)` : ''}.`;
    toast('Zip saved.');
  } catch (err) {
    if (writable) await writable.abort().catch(() => {});
    status.textContent = err.message === 'cancelled' ? 'Cancelled. Nothing was saved.' : `Stopped: ${err.message}`;
    if (err.message !== 'cancelled') toast(err.message, true);
  } finally {
    parts.length = 0;
    exportJob = null;
    btn.disabled = false;
  }
}

// Master admin only: clears permit records, photos, unmatched permits, spelling fixes and flags.
async function wipeCard(card) {
  const c = await act(() => api('/office/wipe'));
  if (!c) { card.remove(); return; }
  const rows = c.students + c.permits + c.unmatched_permits + c.name_fixes + c.permit_alerts;
  card.innerHTML = `<h2>Wipe test data</h2>
    <p class="muted small">Deletes every permit record and photo (${c.students} records, ${c.permits} photo rows, ${c.files}${c.moreFiles ? '+' : ''} photo files),
      ${c.unmatched_permits} unmatched permits, ${c.name_fixes} spelling fixes and ${c.permit_alerts} missing-photo flags. Accounts, phones, settings and the lesson schedule stay.</p>
    <div class="banner bad">This can't be undone. Real permits are kept 3 years by law (R17-5-315): only wipe while everything on file is test data. Export first if unsure.</div>
    <div class="form-row"><input type="text" data-confirm placeholder="Type WIPE" autocomplete="off" aria-label="Type WIPE to confirm">
      <button class="btn danger" data-wipe ${rows || c.files ? '' : 'disabled'}>Wipe test data</button></div>
    <div class="muted small" data-wout>${rows || c.files ? '' : 'Nothing to wipe.'}</div>`;
  $('[data-wipe]', card).addEventListener('click', async () => {
    const confirm = $('[data-confirm]', card).value.trim();
    if (confirm !== 'WIPE') return toast('Type WIPE to confirm.', true);
    const b = $('[data-wipe]', card);
    b.disabled = true;
    const out = $('[data-wout]', card);
    let files = 0;
    let removed = null;
    for (let round = 0; round < 500; round += 1) {
      const r = await act(() => api('/office/wipe', { confirm }));
      if (!r) { b.disabled = false; return; }
      removed = removed || r.removed;
      files += r.files;
      out.textContent = `Deleting photo files… ${files} so far.`;
      if (r.done) break;
    }
    out.textContent = `Wiped: ${removed.students} records, ${removed.permits} photo rows, ${files} photo files, ${removed.unmatched_permits} unmatched permits, ${removed.name_fixes} spelling fixes, ${removed.permit_alerts} flags.`;
    toast('Test data wiped.');
    setTimeout(() => wipeCard(card), 4000);
  });
}

// ---------- Settings ----------

async function settings() {
  const body = shell('settings', 'Settings');
  const me = state.me;
  const a = me.account || {};
  const formats = await act(() => api('/admin/schedule/formats'));
  const look = window.ksTheme?.get() || 'dark';
  body.innerHTML = `<div class="grid two">
    <div class="card"><h2>Signed in</h2><dl class="kv">
      <dt>Name</dt><dd>${esc(a.name)}</dd><dt>Username</dt><dd>${esc(a.username)}</dd><dt>Role</dt><dd>${esc(ROLE[a.role] || a.role)}</dd>
      <dt>Office sign-in</dt><dd>${esc(me.accessEmail === 'local' ? 'skipped (this PC test server)' : me.accessEmail || '')}</dd></dl>
      <div class="form-row"><button class="btn" data-signout>Sign out</button>
      <button class="btn" data-install ${installPrompt ? '' : 'disabled'}>Install as an app</button></div>
      <p class="muted small">${installPrompt ? 'Installs a Glovebox Office window on this PC (Start menu and taskbar).' : 'Already installed, or use the install icon in the address bar.'}</p></div>
    <div class="card"><h2>Lesson schedule</h2>
      <p class="muted small">Import the schedule export: it replaces the lessons on the days the file covers. The real TDS format is added once Earlie sends an export. Run today's check pings every instructor whose students still need photos, each time you press it (times only, no names).</p>
      <div class="form-row"><select data-format>${(formats?.formats || []).map((f) => `<option value="${esc(f.id)}">${esc(f.label)}</option>`).join('')}</select>
        <input type="file" accept=".csv,text/csv" data-file><button class="btn primary" data-import>Import</button></div>
      <div class="form-row"><button class="btn" data-check>Run today's check</button>
        <button class="btn" data-sample>Load sample schedule</button><button class="btn" data-clear>Clear sample schedule</button></div>
      <div class="muted small" data-out></div></div>
    <div class="card"><h2>Appearance</h2>
      <div class="seg" role="group" aria-label="Appearance">${['dark', 'light'].map((m) => `<button class="btn${look === m ? ' on' : ''}" data-theme="${m}" aria-pressed="${look === m}">${m === 'dark' ? 'Dark' : 'Light'}</button>`).join('')}</div>
      <p class="muted small">Applies to this PC only. Dark is the default.</p></div>
    ${a.role === 'owner' ? '<div class="card wipe-box" id="wipe"><h2>Wipe test data</h2><div class="empty">Loading…</div></div>' : ''}
  </div>`;
  if ($('#wipe', body)) wipeCard($('#wipe', body));
  $$('[data-theme]', body).forEach((b) => b.addEventListener('click', () => {
    const now = window.ksTheme?.set(b.dataset.theme) || 'dark';
    $$('[data-theme]', body).forEach((x) => { x.classList.toggle('on', x.dataset.theme === now); x.setAttribute('aria-pressed', String(x.dataset.theme === now)); });
  }));
  const out = $('[data-out]', body);
  $('[data-signout]', body).addEventListener('click', signOut);
  $('[data-install]', body).addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    settings();
  });
  $('[data-import]', body).addEventListener('click', async () => {
    const file = $('[data-file]', body).files[0];
    if (!file) return toast('Choose the export file first.', true);
    if (file.size > 1024 * 1024) return toast('That file is too big (1 MB at most).', true);
    const r = await act(async () => api('/admin/schedule/import', { format: $('[data-format]', body).value, text: await file.text() }));
    if (r) out.innerHTML = `Imported ${r.lessons} lessons, ${esc(r.from)} to ${esc(r.to)}.${r.skipped.length ? ` ${r.skipped.length} lines skipped (lines ${r.skipped.slice(0, 10).map((s) => esc(s.line)).join(', ')}).` : ''}${r.unmatchedInstructors.length ? ` No account for: ${r.unmatchedInstructors.map(esc).join(', ')}.` : ''}`;
  });
  $('[data-check]', body).addEventListener('click', async () => {
    const r = await act(() => api('/admin/schedule/check', {}));
    const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    if (r) out.textContent = `${r.day}: ${n(r.lessons, 'lesson')}, ${r.missing} missing photos, ${n(r.newAlerts, 'new flag')}. `
      + `${n(r.instructorsPinged, 'ping')} sent (${n(r.phonesReached, 'phone')}).`
      + `${r.instructorsNoPings ? ` ${n(r.instructorsNoPings, 'instructor')} with pings turned off.` : ''}`
      + `${r.unmatched ? ` ${n(r.unmatched, 'lesson')} with no matching account.` : ''} Each press pings again.`;
    if (r) toast(`${n(r.instructorsPinged, 'ping')} sent.`);
  });
  $('[data-sample]', body).addEventListener('click', async () => {
    const r = await act(() => api('/admin/schedule/sample', {}));
    if (r) out.textContent = `Sample schedule loaded: ${r.lessons} lessons, ${r.from} to ${r.to} (fake names).`;
  });
  $('[data-clear]', body).addEventListener('click', async () => {
    const r = await act(() => api('/admin/schedule/sample/clear', {}));
    if (r) out.textContent = `Sample schedule cleared (${r.removed} lessons).`;
  });
}

// ---------- start ----------

(async () => {
  if (!localStorage.getItem(KEY)) return gate('signin');
  try {
    const me = await api('/me');
    await afterSignIn(me);
  } catch (err) {
    if (err instanceof ApiError && (err.code === 'signed-out' || /^needs-/.test(err.code) || err.code === 'access')) return;
    app.className = 'boot';
    app.textContent = err.message;
  }
})();
