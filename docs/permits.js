// Permit photos (plans/permit-photos.md, Part 2, piece 2a).
//
// Instructors (#/permit): type the student's name, then photograph the front and the back of the permit
// with the in-app camera. Each photo is drawn to a canvas (1600 px on the long side, JPEG quality 0.8),
// which carries no location or camera details, and is sent at once as bytes to the school server. Nothing
// is written to this phone (no camera roll, no IndexedDB, no offline queue) and nothing goes to an AI.
// The name is never shown back: instructors see no student names and can't list or view permits.
//
// Admins (#/permits): search by name; photos come from the server only for a signed-in admin, are shown
// from memory, and are dropped when the screen closes. The server logs every search and view.

let deps = null; // { app, header, backLink, esc, toast, go, api, session, isAdmin }
const LONG_SIDE = 1600;
const QUALITY = 0.8;
const MAX_BYTES = 1.5 * 1024 * 1024;
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// In memory only, for the one permit being taken.
let cap = null; // { step: 'name'|'front'|'back'|'done', name, studentId, stream, blob, previewUrl, busy, error }
let adminView = null; // { q, students, busy, error, photos: { [id]: objectUrl }, miss: {...}, sched: {...} }

export function setupPermits(d) {
  deps = d;
}

export const parsePermitRoute = (p) => (p[0] === 'permits' ? { name: 'permits' } : { name: 'permit' });

// Leaving either screen drops everything: camera off, photo bytes and the typed name forgotten.
export function leavePermits(next) {
  if (next !== 'permit' && cap) {
    stopCamera();
    dropShot();
    cap = null;
  }
  if (next !== 'permits' && adminView) {
    Object.values(adminView.photos).forEach((u) => URL.revokeObjectURL(u));
    adminView = null;
  }
}

function stopCamera() {
  cap?.stream?.getTracks().forEach((t) => t.stop());
  if (cap) cap.stream = null;
}

function dropShot() {
  if (cap?.previewUrl) URL.revokeObjectURL(cap.previewUrl);
  if (cap) {
    cap.previewUrl = '';
    cap.blob = null;
  }
}

// ---------- the school server, raw ----------

async function call(path, { body, bytes, seconds = 45 } = {}) {
  const session = deps.session();
  if (!session) throw Object.assign(new Error('Sign in with your account first.'), { code: 'signed-out' });
  const headers = { Authorization: `Session ${session}` };
  if (bytes) headers['Content-Type'] = 'image/jpeg';
  else if (body) headers['Content-Type'] = 'application/json';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), seconds * 1000);
  let res;
  try {
    res = await fetch(`${deps.api}${path}`, {
      method: body || bytes ? 'POST' : 'GET', headers, body: bytes || (body ? JSON.stringify(body) : undefined), signal: controller.signal, cache: 'no-store',
    });
  } catch {
    throw new Error('No signal: take the permit photo when you\'re back in coverage. Nothing was kept on this phone.');
  } finally {
    clearTimeout(timer);
  }
  if ((res.headers.get('Content-Type') || '').startsWith('image/') && res.ok) return res.blob();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `The school server had a problem (${res.status}).`);
    err.code = data.code || '';
    if (err.code === 'signed-out' || err.code.startsWith('needs-')) deps.onAuthTrouble(err);
    throw err;
  }
  return data;
}

// ---------- instructors: take the permit ----------

export function renderPermit() {
  const { app, header, backLink, esc } = deps;
  if (!deps.session()) return deps.go('/sign-in', true);
  cap ||= { step: 'name', name: '' };
  const title = cap.step === 'done' ? 'Permit sent' : 'Permit photos'; // the step line says front or back
  let body = '';
  if (cap.step === 'name') {
    body = `<section class="card">
        <p>Take the front and back of the student's instruction permit, once per student.</p>
        <label class="field"><span class="label">Student's full name</span>
          <input id="pm-name" type="text" autocomplete="off" autocapitalize="words" spellcheck="false" maxlength="80" value="${esc(cap.name)}"></label>
        <p class="hint">The name goes only to the office's permit record. The photos are sent straight to the office and never saved on this phone or sent to an AI.</p>
        ${cap.error ? `<p class="error-line">${esc(cap.error)}</p>` : ''}
        <button class="btn btn-primary btn-block" data-action="pm-start">Open camera</button>
      </section>`;
  } else if (cap.step === 'front' || cap.step === 'back') {
    const side = cap.step;
    const n = side === 'front' ? 1 : 2;
    const steps = `<div class="pm-steps"><span><b>${side === 'front' ? 'Front' : 'Back'}</b> · ${n} of 2</span>
        <span class="pm-bars" aria-hidden="true"><i class="${n === 1 ? 'on' : 'done'}"></i><i class="${n === 2 ? 'on' : ''}"></i></span></div>`;
    // "Front saved" shows once, over the back's camera, then fades (styles.css .pm-saved).
    const saved = cap.saved && !cap.previewUrl ? `<div class="pm-saved" role="status">${CHECK}Front saved</div>` : '';
    cap.saved = '';
    body = cap.previewUrl
      ? `<section class="pm-shot">
          ${steps}
          <div class="pm-frame"><img class="pm-preview" src="${esc(cap.previewUrl)}" alt="The ${side} of the permit, as taken"></div>
          <p class="hint">Can you read every line? If not, retake it.</p>
          ${cap.error ? `<p class="error-line">${esc(cap.error)}</p>` : ''}
          <div class="two pm-actions">
            <button class="btn btn-outline" data-action="pm-retake"${cap.busy ? ' disabled' : ''}>Retake</button>
            <button class="btn btn-white" data-action="pm-send"${cap.busy ? ' disabled' : ''}>${cap.busy ? 'Sending…' : `Send ${side}`}</button>
          </div>
        </section>`
      : `<section class="pm-shot">
          ${steps}
          <div class="pm-frame"><video id="pm-video" class="pm-video" autoplay playsinline muted></video>
            <div class="pm-guide" aria-hidden="true"><i></i><i></i><i></i><i></i></div>${saved}</div>
          <p class="hint">Line the ${side} up inside the corners, flat and in good light.</p>
          ${cap.error ? `<p class="error-line">${esc(cap.error)}</p>` : ''}
          <div class="pm-controls"><button class="pm-shutter" data-action="pm-snap" aria-label="Take ${side} photo"><span></span></button></div>
        </section>`;
  } else {
    body = `<section class="card pm-sent">
        <div class="pm-sent-mark">${CHECK}</div>
        <p class="ok-line">Front and back sent to the office. Nothing was kept on this phone.</p>
        <button class="btn btn-white btn-block" data-action="pm-done">Done</button>
      </section>`;
  }
  // The camera and preview steps fill exactly one screen (styles.css .pm-cam), so the button is never below the fold.
  const fit = cap.step === 'front' || cap.step === 'back' ? ' pm-cam' : '';
  app.innerHTML = `${header({ left: backLink('/', 'Lesson'), title })}<main class="view permit${fit}">${body}</main>`;
  const video = app.querySelector('#pm-video');
  if (video && cap.stream) video.srcObject = cap.stream;
}

async function openCamera() {
  const name = (document.querySelector('#pm-name')?.value || '').replace(/\s+/g, ' ').trim();
  cap.name = name;
  if (name.length < 2) {
    cap.error = "Type the student's full name first.";
    return renderPermit();
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    cap.error = "This phone's browser can't open the camera from the app.";
    return renderPermit();
  }
  try {
    cap.stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  } catch (err) {
    cap.error = err?.name === 'NotAllowedError' ? 'The camera is blocked. Allow the camera for this app in your phone settings, then try again.' : "Couldn't open the camera. Try again.";
    return renderPermit();
  }
  cap.error = '';
  cap.step = 'front';
  renderPermit();
}

// One frame to a canvas, scaled so the long side is at most 1600 px, then JPEG. A canvas has no Exif,
// so no location or camera details. The canvas is emptied straight after.
async function snap() {
  const video = document.querySelector('#pm-video');
  if (!video?.videoWidth) {
    cap.error = 'The camera is still starting. Try again in a second.';
    return renderPermit();
  }
  const scale = Math.min(1, LONG_SIDE / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  let blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', QUALITY));
  if (blob && blob.size > MAX_BYTES) blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.6));
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) {
    cap.error = "Couldn't take the photo. Try again.";
    return renderPermit();
  }
  cap.blob = await stripMeta(blob);
  cap.previewUrl = URL.createObjectURL(blob);
  cap.error = '';
  renderPermit();
}

// iPhone Safari's canvas JPEGs carry a small Exif block of their own (no location, but the server used to
// refuse any). Cut out APP1 (Exif/XMP), APP13 (IPTC) and comments before anything is sent; the server does
// the same. A JPEG this can't read is sent as it is and the server judges it.
async function stripMeta(blob) {
  const b = new Uint8Array(await blob.arrayBuffer());
  if (b[0] !== 0xff || b[1] !== 0xd8) return blob;
  const keep = [b.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const marker = b[i + 1];
    if (marker === 0xda) {
      keep.push(b.subarray(i));
      return new Blob(keep, { type: 'image/jpeg' });
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2 || i + 2 + len > b.length) return blob;
    if (marker !== 0xe1 && marker !== 0xed && marker !== 0xfe) keep.push(b.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  return blob;
}

async function send() {
  if (cap.busy || !cap.blob) return;
  cap.busy = true;
  cap.error = '';
  renderPermit();
  try {
    // The record starts with the first photo, so a camera that never opens leaves no empty record.
    if (!cap.studentId) cap.studentId = (await call('/permits/student', { body: { name: cap.name } })).studentId;
    const bytes = await cap.blob.arrayBuffer();
    await call(`/permits/upload?student=${cap.studentId}&side=${cap.step}`, { bytes, seconds: 60 });
    dropShot();
    if (cap.step === 'front') {
      cap.step = 'back';
      cap.saved = 'front';
    } else {
      stopCamera();
      cap.name = '';
      cap.studentId = '';
      cap.step = 'done';
    }
  } catch (err) {
    // A failed photo isn't kept for later: it's dropped now, and they take it again.
    dropShot();
    cap.error = err.message;
  }
  if (cap) cap.busy = false;
  if (cap && deps.isPermitScreen()) renderPermit();
}

// ---------- admins: find and view ----------

export function renderPermitsAdmin() {
  const { app, header, backLink, esc } = deps;
  if (!deps.isAdmin()) return deps.go('/settings', true);
  if (!adminView) {
    adminView = {
      q: '', students: null, busy: false, error: '', photos: {},
      miss: { range: 'today', q: '', data: null, busy: false, error: '' },
      sched: { formats: [], format: '', busy: '', result: '', error: '' },
    };
    loadMissing();
    loadFormats();
  }
  const v = adminView;
  const when = (ms) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const completed = (s) => `<div class="pm-completed">
      <label class="field"><span class="label">Course completed</span>
        <input id="pm-done-${esc(s.id)}" type="date" value="${esc(s.completed || '')}"></label>
      <button class="btn" data-action="pm-save-done" data-id="${esc(s.id)}">Save date</button>
      <p class="hint">${s.deleteOn ? `Permit photos are kept until ${esc(dayLabel(s.deleteOn))} (3 years after completion).` : 'Kept until 3 years after the course is completed (R17-5-315).'}</p>
    </div>`;
  const photo = (p, side) => {
    if (!p) return `<p class="hint">No ${side} on file.</p>`;
    const url = v.photos[p.id];
    return url
      ? `<img class="pm-photo" src="${esc(url)}" alt="${side} of the permit">`
      : `<button class="btn" data-action="pm-view" data-id="${esc(p.id)}">View ${side}</button>`;
  };
  const results = v.students === null ? '' : v.students.length
    ? v.students.map((s) => `<section class="card pm-student">
        <h2 class="card-title">${esc(s.name)}</h2>
        <p class="hint">Taken ${esc(when(s.createdAt))}${s.by ? ` by ${esc(s.by)}` : ''}</p>
        <div class="pm-sides">${photo(s.front, 'front')}${photo(s.back, 'back')}</div>
        ${completed(s)}
      </section>`).join('')
    : '<p class="empty-note">No one by that name.</p>';
  app.innerHTML = `${header({ left: backLink('/settings', 'Settings'), title: 'Permits' })}
    <main class="view permits">
      ${missingCard(v.miss)}
      ${scheduleCard(v.sched, v.miss.data)}
      <h2 class="card-title pm-heading">Find a permit</h2>
      <section class="card">
        <label class="field"><span class="label">Student's name</span>
          <input id="pm-q" type="search" autocomplete="off" spellcheck="false" maxlength="80" value="${esc(v.q)}"></label>
        <button class="btn btn-primary btn-block" data-action="pm-search"${v.busy ? ' disabled' : ''}>${v.busy ? 'Searching…' : 'Search'}</button>
        <p class="hint">Every search and every photo you open is logged.</p>
        ${v.error ? `<p class="error-line">${esc(v.error)}</p>` : ''}
      </section>
      ${results}
    </main>`;
}

// 'YYYY-MM-DD' -> 'Mon, Dec 7, 2026' (read as a calendar day, not a moment, so no time zone shift).
function dayLabel(d, year = true) {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}) });
}

function niceTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

const SIDES = { both: 'front and back', front: 'front', back: 'back' };

// Students on today's (or this week's) schedule without both permit sides on file. Live: a student drops
// off as soon as both sides are in.
function missingCard(m) {
  const { esc } = deps;
  const chip = (range, label) => `<button class="chip${m.range === range ? ' on' : ''}" data-action="pm-range" data-range="${range}"${m.busy ? ' disabled' : ''}>${label}</button>`;
  let list = '';
  const d = m.data;
  if (d) {
    const lessonLine = (l) => {
      const told = !l.matched ? 'no account matched, not pinged' : !l.checked ? 'not checked yet' : l.pinged ? 'pinged' : 'no pings on their phone';
      return `<li>${esc(dayLabel(l.day, false))} · ${esc(niceTime(l.start))} · ${esc(l.instructor)} <span class="hint">(${esc(told)})</span></li>`;
    };
    list = !d.lessonsInRange
      ? `<p class="empty-note">No schedule imported for ${d.range === 'week' ? 'these days' : 'today'}.</p>`
      : d.students.length
        ? d.students.map((s) => `<div class="pm-miss">
            <p><strong>${esc(s.student)}</strong>${s.ref ? ` <span class="hint">${esc(s.ref)}</span>` : ''}<br>
              <span class="error-line">Missing ${esc(SIDES[s.missing])}</span></p>
            <ul class="pm-lessons">${s.lessons.map(lessonLine).join('')}</ul>
          </div>`).join('')
        : `<p class="ok-line">Everyone on the schedule${m.q ? ' by that name' : ''} has both sides on file.</p>`;
    if (d.lastImport) list += `<p class="hint">Schedule last imported ${esc(new Date(d.lastImport.at).toLocaleString())}.</p>`;
    if (d.sampleLessons) list = `<p class="pm-sample-note">Sample schedule loaded: lessons marked "(sample)" are made-up test students, not real lessons. Clear it under Lesson schedule when you're done.</p>${list}`;
  }
  return `<section class="card">
      <h2 class="card-title">Missing permit photos</h2>
      <div class="chips">${chip('today', 'Today')}${chip('week', 'Next 7 days')}</div>
      <label class="field"><span class="label">Filter by student's name</span>
        <input id="pm-missq" type="search" autocomplete="off" spellcheck="false" maxlength="80" value="${esc(m.q)}"></label>
      <button class="btn btn-block" data-action="pm-miss"${m.busy ? ' disabled' : ''}>${m.busy ? 'Loading…' : 'Show'}</button>
      ${m.error ? `<p class="error-line">${esc(m.error)}</p>` : ''}
      ${list}
    </section>`;
}

function scheduleCard(s, d) {
  const { esc } = deps;
  const hasSample = !!d?.sampleLessons;
  const options = s.formats.map((f) => `<option value="${esc(f.id)}"${f.id === s.format ? ' selected' : ''}>${esc(f.label)}</option>`).join('');
  return `<section class="card">
      <h2 class="card-title">Lesson schedule</h2>
      <p class="hint">Import the schedule export from TDS. Each morning at 3:17 am the school server checks that day's lessons and pings each instructor whose students still need permit photos (lesson times only, no names). Run today's check pings them again each time you press it.</p>
      <label class="field"><span class="label">Export format</span>
        <select id="pm-format">${options}</select></label>
      <label class="field"><span class="label">Export file</span>
        <input id="pm-file" type="file" accept=".csv,.txt,.tsv,text/csv,text/plain"></label>
      <div class="two">
        <button class="btn btn-primary" data-action="pm-import"${s.busy ? ' disabled' : ''}>${s.busy === 'import' ? 'Importing…' : 'Import'}</button>
        <button class="btn" data-action="pm-check"${s.busy ? ' disabled' : ''}>${s.busy === 'check' ? 'Checking…' : "Run today's check"}</button>
      </div>
      <h3 class="label pm-sample-title">Sample data (for trying it out)</h3>
      <p class="hint">Loads a made-up week of lessons (fake students, starting today) so you can see the missing list and the check before the real TDS export arrives. Pat Rivera's sample lessons are assigned to you, so the check can ping your own phone; nobody else is pinged. It doesn't touch imported lessons.</p>
      <div class="two">
        <button class="btn" data-action="pm-sample-load"${s.busy ? ' disabled' : ''}>${s.busy === 'sample' ? 'Loading…' : hasSample ? 'Reload sample schedule' : 'Load sample schedule'}</button>
        <button class="btn" data-action="pm-sample-clear"${s.busy || !hasSample ? ' disabled' : ''}>${s.busy === 'clear' ? 'Clearing…' : 'Clear sample schedule'}</button>
      </div>
      ${s.error ? `<p class="error-line">${esc(s.error)}</p>` : ''}
      ${s.result ? `<p class="ok-line">${esc(s.result)}</p>` : ''}
    </section>`;
}

const rerender = (v) => {
  if (adminView === v && deps.isPermitsScreen()) renderPermitsAdmin();
};

async function loadMissing() {
  const v = adminView;
  const m = v.miss;
  const box = document.querySelector('#pm-missq');
  if (box) m.q = box.value.trim();
  m.busy = true;
  m.error = '';
  rerender(v);
  try {
    m.data = await call(`/admin/permits/missing?range=${m.range}${m.q ? `&q=${encodeURIComponent(m.q)}` : ''}`);
  } catch (err) {
    m.error = err.message;
  }
  m.busy = false;
  rerender(v);
}

async function loadFormats() {
  const v = adminView;
  try {
    v.sched.formats = (await call('/admin/schedule/formats')).formats;
    v.sched.format ||= v.sched.formats[0]?.id || '';
  } catch (err) {
    v.sched.error = err.message;
  }
  rerender(v);
}

async function importSchedule() {
  const v = adminView;
  const s = v.sched;
  s.format = document.querySelector('#pm-format')?.value || s.format;
  const file = document.querySelector('#pm-file')?.files?.[0];
  s.error = '';
  s.result = '';
  if (!file) {
    s.error = 'Choose the export file first.';
    return rerender(v);
  }
  if (file.size > 1024 * 1024) {
    s.error = 'That file is too big (1 MB at most). Export a week or two at a time.';
    return rerender(v);
  }
  s.busy = 'import';
  rerender(v);
  try {
    const r = await call('/admin/schedule/import', { body: { format: s.format, text: await file.text() }, seconds: 60 });
    s.result = `Imported ${r.lessons} lessons, ${dayLabel(r.from, false)} to ${dayLabel(r.to, false)}.`
      + (r.skipped.length ? ` Skipped ${r.skipped.length} line${r.skipped.length === 1 ? '' : 's'} (${r.skipped.slice(0, 5).map((x) => `line ${x.line}: ${x.why}`).join('; ')}).` : '')
      + (r.unmatchedInstructors.length ? ` No account matches: ${r.unmatchedInstructors.join(', ')} (they won't get pings).` : '');
  } catch (err) {
    s.error = err.message;
  }
  s.busy = '';
  rerender(v);
  if (s.result) loadMissing();
}

async function runCheck() {
  const v = adminView;
  const s = v.sched;
  s.error = '';
  s.result = '';
  s.busy = 'check';
  rerender(v);
  try {
    const r = await call('/admin/schedule/check', { body: {} });
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    s.result = !r.lessons
      ? 'No lessons on the schedule for today.'
      : `${plural(r.lessons, 'lesson')} today, ${r.missing} with photos missing. `
        + `${plural(r.instructorsPinged, 'ping')} sent${r.phonesReached ? ` (${plural(r.phonesReached, 'phone')})` : ''}.`
        + `${r.instructorsNoPings ? ` ${plural(r.instructorsNoPings, 'instructor')} with pings turned off.` : ''}`
        + `${r.unmatched ? ` ${plural(r.unmatched, 'lesson')} with no matching account.` : ''}`
        + ' Each press pings again.';
  } catch (err) {
    s.error = err.message;
  }
  s.busy = '';
  rerender(v);
  if (s.result) loadMissing();
}

// The made-up sample week (admins only): load it, or clear it again. Never touches imported lessons.
async function sampleSchedule(clear) {
  const v = adminView;
  const s = v.sched;
  s.error = '';
  s.result = '';
  s.busy = clear ? 'clear' : 'sample';
  rerender(v);
  try {
    if (clear) {
      const r = await call('/admin/schedule/sample/clear', { body: {} });
      s.result = `Sample schedule cleared (${r.removed} sample lessons removed).`;
    } else {
      const r = await call('/admin/schedule/sample', { body: {} });
      s.result = `Loaded the sample schedule: ${r.lessons} made-up lessons, ${dayLabel(r.from, false)} to ${dayLabel(r.to, false)}. `
        + `${r.yours} of them (Pat Rivera's) are assigned to you for testing pings. Tap Clear sample schedule when you're done.`;
    }
  } catch (err) {
    s.error = err.message;
  }
  s.busy = '';
  rerender(v);
  loadMissing();
}

async function saveCompleted(el) {
  const v = adminView;
  const id = el.dataset.id;
  const date = document.querySelector(`#pm-done-${CSS.escape(id)}`)?.value || '';
  el.disabled = true;
  try {
    const r = await call('/admin/permits/completed', { body: { id, date } });
    const s = v.students?.find((x) => x.id === id);
    if (s) Object.assign(s, { completed: r.completed, deleteOn: r.deleteOn });
    v.error = '';
    deps.toast(r.completed ? 'Completion date saved' : 'Completion date cleared');
  } catch (err) {
    v.error = err.message;
  }
  rerender(v);
}

async function searchPermits() {
  const v = adminView;
  v.q = (document.querySelector('#pm-q')?.value || '').trim();
  v.busy = true;
  v.error = '';
  renderPermitsAdmin();
  try {
    v.students = (await call(`/admin/permits?q=${encodeURIComponent(v.q)}`)).students;
  } catch (err) {
    v.error = err.message;
  }
  v.busy = false;
  if (adminView === v && deps.isPermitsScreen()) renderPermitsAdmin();
}

async function viewPhoto(el) {
  const v = adminView;
  const id = el.dataset.id;
  el.disabled = true;
  try {
    const blob = await call(`/admin/permits/photo/${encodeURIComponent(id)}`);
    if (adminView !== v) return;
    v.photos[id] = URL.createObjectURL(blob);
  } catch (err) {
    v.error = err.message;
  }
  if (adminView === v && deps.isPermitsScreen()) renderPermitsAdmin();
}

export const permitActions = {
  'pm-start': () => openCamera(),
  'pm-snap': () => snap(),
  'pm-retake': () => {
    dropShot();
    cap.error = '';
    renderPermit();
  },
  'pm-send': () => send(),
  'pm-done': () => {
    leavePermits('');
    deps.go('/');
  },
  'pm-search': () => searchPermits(),
  'pm-view': (el) => viewPhoto(el),
  'pm-range': (el) => {
    adminView.miss.range = el.dataset.range === 'week' ? 'week' : 'today';
    loadMissing();
  },
  'pm-miss': () => loadMissing(),
  'pm-import': () => importSchedule(),
  'pm-check': () => runCheck(),
  'pm-sample-load': () => sampleSchedule(false),
  'pm-sample-clear': () => sampleSchedule(true),
  'pm-save-done': (el) => saveCompleted(el),
};

export function permitKeydown(e) {
  if (e.key !== 'Enter') return false;
  if (e.target.id === 'pm-q') searchPermits();
  else if (e.target.id === 'pm-missq') loadMissing();
  else if (e.target.id === 'pm-name') openCamera();
  else return false;
  e.preventDefault();
  return true;
}
