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
let adminView = null; // { q, students, busy, error, photos: { [id]: objectUrl } }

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
  adminView ||= { q: '', students: null, busy: false, error: '', photos: {} };
  const v = adminView;
  const when = (ms) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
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
      </section>`).join('')
    : '<p class="empty-note">No one by that name.</p>';
  app.innerHTML = `${header({ left: backLink('/settings', 'Settings'), title: 'Permits' })}
    <main class="view permits">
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
};

export function permitKeydown(e) {
  if (e.key !== 'Enter') return false;
  if (e.target.id === 'pm-q') searchPermits();
  else if (e.target.id === 'pm-name') openCamera();
  else return false;
  e.preventDefault();
  return true;
}
