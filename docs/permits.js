// Permit photos (plans/permit-photos.md, Part 2, piece 2a).
//
// Instructors (#/permit, v3.24.0): the camera opens at once on the BACK of the permit. While it's in view
// the app reads the AAMVA PDF417 barcode on the phone (zxing-wasm, self-hosted in vendor/zxing-wasm, no
// cloud), keeps only the first, middle and last name (permit-match.js; the rest of the barcode is dropped
// on the spot, never stored or sent) and matches it to the instructor's own lessons today and the next 7
// days (GET /permits/my-lessons). One clear match: the back is sent for that student straight away. Several
// or none: a quick pick of that day's students, or the name typed (prefilled from the barcode). No read
// after a few seconds: "Couldn't read barcode" with Try again or Type name. Then the front photo.
// Each photo is drawn to a canvas (1600 px on the long side, JPEG quality 0.8), which carries no location
// or camera details, and is sent at once as bytes to the school server. Nothing is written to this phone
// (no camera roll, no IndexedDB, no offline queue) and nothing goes to an AI. Instructors can't list or
// view permits; the only names they see are their own students for the lesson in hand.
//
// Admins (#/permits): search by name; photos come from the server only for a signed-in admin, are shown
// from memory, and are dropped when the screen closes. The server logs every search and view.
import { parseAamvaNames, displayName, matchStudents } from './permit-match.js';

let deps = null; // { app, header, backLink, esc, toast, go, api, session, isAdmin }
const LONG_SIDE = 1600;
const QUALITY = 0.8;
const MAX_BYTES = 1.5 * 1024 * 1024;
const SCAN_MS = 6000; // no barcode read this long after the camera starts: say so, offer Try again / Type name
const SCAN_GAP_MS = 200; // pause between decode attempts
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// In memory only, for the one permit being taken.
// { step: 'back'|'who'|'front'|'done', stream, camError, blob, previewUrl, busy, error,
//   scanned: {first,middle,last}|null, manual: typing the name, scanFail, scanStart,
//   lessons, today, lessonsP, choice: { lessonId?, name, via }, studentId, saved }
let cap = null;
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
  if (scanCanvas) {
    scanCanvas.width = 0;
    scanCanvas.height = 0;
  }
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rerenderPermit = (c) => {
  if (cap === c && deps.isPermitScreen()) renderPermit();
};

// The barcode reader (zxing-wasm, ~1 MB of WebAssembly) loads the first time the camera opens, from this
// site only. Its .wasm is pointed at our own copy: the library would otherwise fetch it from a CDN.
let zxing = null;
function decoder() {
  zxing ||= import('./vendor/zxing-wasm/reader/index.js').then(async (m) => {
    const wasm = new URL('./vendor/zxing-wasm/zxing_reader.wasm', import.meta.url).href;
    await m.prepareZXingModule({ overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasm : prefix + path) }, fireImmediately: true });
    return m;
  }).catch((err) => {
    zxing = null; // try again next time
    throw err;
  });
  return zxing;
}

const READ_OPTIONS = { formats: ['PDF417'], textMode: 'Plain', tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 1 };

// One camera frame into a reused canvas (up to 1920 px on the long side, enough for the barcode's thin bars).
let scanCanvas = null;
function grabFrame(video) {
  scanCanvas ||= document.createElement('canvas');
  const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight));
  scanCanvas.width = Math.round(video.videoWidth * scale);
  scanCanvas.height = Math.round(video.videoHeight * scale);
  scanCanvas.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0, scanCanvas.width, scanCanvas.height);
  return scanCanvas;
}

// The names read from the barcode in that frame, or null. The decoded text holds the whole card (address,
// date of birth, licence number); it lives only inside this function and only the names leave it.
async function namesIn(zx, canvas) {
  try {
    const image = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
    const results = await zx.readBarcodes(image, READ_OPTIONS);
    const hit = results.find((r) => r.isValid && r.text);
    return hit ? parseAamvaNames(hit.text) : null;
  } catch {
    return null;
  }
}

// A canvas (or the video) to the photo that is sent: long side at most 1600 px, JPEG, no metadata.
async function photoFrom(source, w, h) {
  const scale = Math.min(1, LONG_SIDE / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  let blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', QUALITY));
  if (blob && blob.size > MAX_BYTES) blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.6));
  canvas.width = 0;
  canvas.height = 0;
  return blob ? stripMeta(blob) : null;
}

function startPermit() {
  cap = { step: 'back', lessons: null, today: '', scanned: null };
  const c = cap;
  // The instructor's own lessons this week, for matching the name; without them (no schedule, no signal)
  // the name is typed.
  c.lessonsP = call('/permits/my-lessons', { seconds: 15 })
    .then((r) => {
      c.lessons = r.lessons || [];
      c.today = r.today || '';
    })
    .catch(() => {
      c.lessons = [];
    });
  decoder().catch(() => {});
  openCamera(c);
}

const STEP_LABEL = { back: 'Back', front: 'Front' };
function stepLine(side) {
  const n = side === 'back' ? 1 : 2;
  return `<div class="pm-steps"><span><b>${STEP_LABEL[side]}</b> · ${n} of 2</span>
      <span class="pm-bars" aria-hidden="true"><i class="${n === 1 ? 'on' : 'done'}"></i><i class="${n === 2 ? 'on' : ''}"></i></span></div>`;
}

// 'Today 7:30 am' / 'Wed 7:30 am'
function lessonWhen(c) {
  if (c.day === cap.today) return `Today ${niceTime(c.start)}`;
  const [y, m, d] = c.day.split('-').map(Number);
  return `${new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short' })} ${niceTime(c.start)}`;
}

export function renderPermit() {
  const { app, header, backLink, esc } = deps;
  if (!deps.session()) return deps.go('/sign-in', true);
  if (!cap) startPermit();
  const title = cap.step === 'done' ? 'Permit sent' : cap.step === 'who' ? 'Which student?' : 'Permit photos';
  let body = '';
  const camera = (cap.step === 'back' || cap.step === 'front') && !cap.camError;
  if (cap.camError) {
    body = `<section class="card">
        <p class="error-line">${esc(cap.camError)}</p>
        <button class="btn btn-primary btn-block" data-action="pm-start">Try again</button>
      </section>`;
  } else if (camera) {
    body = cameraStep();
  } else if (cap.step === 'who') {
    body = whoStep();
  } else {
    body = `<section class="card pm-sent">
        <div class="pm-sent-mark">${CHECK}</div>
        <p class="ok-line">Back and front sent to the office. Nothing was kept on this phone.</p>
        <div class="two"><button class="btn btn-outline" data-action="pm-again">Next permit</button>
          <button class="btn btn-white" data-action="pm-done">Done</button></div>
      </section>`;
  }
  // The camera and preview steps fill exactly one screen (styles.css .pm-cam), so the button is never below the fold.
  app.innerHTML = `${header({ left: backLink('/', 'Lesson'), title })}<main class="view permit${camera ? ' pm-cam' : ''}">${body}</main>`;
  const video = app.querySelector('#pm-video');
  if (video && cap.stream) video.srcObject = cap.stream;
}

function cameraStep() {
  const { esc } = deps;
  const side = cap.step;
  const reading = side === 'back' && !cap.manual;
  if (cap.previewUrl) {
    const next = side === 'front'
      ? `<button class="btn btn-white" data-action="pm-send"${cap.busy ? ' disabled' : ''}>${cap.busy ? 'Sending…' : 'Send front'}</button>`
      : `<button class="btn btn-white" data-action="pm-next">${cap.manual ? 'Next' : 'Type name'}</button>`;
    return `<section class="pm-shot">
        ${stepLine(side)}
        <div class="pm-frame"><img class="pm-preview" src="${esc(cap.previewUrl)}" alt="The ${side} of the permit, as taken"></div>
        <p class="hint">${side === 'back' && !cap.manual ? 'Retake it with the barcode sharp and out of the glare, or type the name.' : 'Can you read every line? If not, retake it.'}</p>
        ${cap.error ? `<p class="error-line">${esc(cap.error)}</p>` : ''}
        <div class="two pm-actions">
          <button class="btn btn-outline" data-action="pm-retake"${cap.busy ? ' disabled' : ''}>Retake</button>
          ${next}
        </div>
      </section>`;
  }
  // Over the camera: "Reading barcode…", or after SCAN_MS "Couldn't read barcode" with Try again / Type name.
  let over = '';
  if (reading && cap.scanFail) {
    over = `<div class="pm-scan-fail" role="alert">
        <p><b>Couldn't read barcode</b>${cap.noReader ? "The barcode reader didn't load." : 'Tilt the permit out of the glare and hold it steady.'}</p>
        <div class="pm-ov-btns"><button class="pm-ov-btn" data-action="pm-rescan">Try again</button>
          <button class="pm-ov-btn pm-ov-main" data-action="pm-type">Type name</button></div>
      </div>`;
  } else if (reading && cap.stream) {
    over = '<div class="pm-scan" role="status"><i aria-hidden="true"></i>Reading barcode…</div>';
  }
  // "Back saved · name" shows once, over the front's camera, then fades (styles.css .pm-saved).
  const saved = cap.saved ? `<div class="pm-saved" role="status">${CHECK}<span>${esc(cap.saved)}</span></div>` : '';
  cap.saved = '';
  const hint = !cap.stream ? 'Opening the camera…'
    : side === 'front' ? 'Now the front: line it up inside the corners, flat and in good light.'
      : cap.manual ? 'Take a photo of the back, then type the name.'
        : 'Back of the permit inside the corners, barcode sharp, no glare.';
  return `<section class="pm-shot">
      ${stepLine(side)}
      <div class="pm-frame"><video id="pm-video" class="pm-video" autoplay playsinline muted></video>
        <div class="pm-guide" aria-hidden="true"><i></i><i></i><i></i><i></i></div>${over}${saved}</div>
      <p class="hint">${hint}</p>
      ${cap.error ? `<p class="error-line">${esc(cap.error)}</p>` : ''}
      <div class="pm-controls"><button class="pm-shutter" data-action="pm-snap" aria-label="Take ${side} photo"${cap.busy || !cap.stream ? ' disabled' : ''}><span></span></button></div>
    </section>`;
}

// Who the back belongs to: matches to the barcode first, then that day's students (or the week's), then a
// name box prefilled from the barcode. Only the instructor's own students are listed.
function whoStep() {
  const { esc } = deps;
  if (cap.auto) {
    return `<section class="card pm-who">
        <p class="pm-who-read">${CHECK}<span>Barcode read</span></p>
        <p class="pm-who-name">${esc(cap.auto.student)}</p>
        <p class="hint">${esc(lessonWhen(cap.auto))} · sending the back…</p>
      </section>`;
  }
  if (cap.busy && !cap.choice) return '<section class="card pm-who"><p class="hint">Matching the name to your lessons…</p></section>';
  const scannedName = cap.scanned ? displayName(cap.scanned) : '';
  const r = matchStudents(cap.scanned, cap.lessons || [], cap.today);
  const seen = new Set();
  const options = [...r.matches.map((c) => ({ ...c, best: true })), ...r.pick].filter((c) => !seen.has(c.lessonId) && seen.add(c.lessonId)).slice(0, 6);
  cap.options = options;
  const lead = cap.scanned
    ? `Barcode says <strong>${esc(scannedName)}</strong>. ${r.matches.length > 1 ? 'More than one of your students fits: pick one.' : r.matches.length ? 'Is this them?' : 'No one by that name in your lessons this week.'}`
    : options.length ? 'Pick the student, or type their name.' : "Type the student's full name.";
  const off = cap.busy ? ' disabled' : '';
  const list = options.length
    ? `<div class="pm-pick">${options.map((c, i) => `<button class="pm-pick-btn${c.best ? ' best' : ''}" data-action="pm-pick" data-i="${i}"${off}>
          <span class="pm-pick-name">${esc(c.student)}</span><span class="pm-pick-when">${esc(lessonWhen(c))}</span></button>`).join('')}</div>`
    : '';
  return `<section class="card pm-who">
      <p class="pm-who-lead">${lead}</p>
      ${list}
      <label class="field"><span class="label">${options.length ? 'Someone else' : "Student's full name"}</span>
        <input id="pm-name" type="text" autocomplete="off" autocapitalize="words" spellcheck="false" maxlength="80" value="${esc(cap.typed ?? scannedName)}"></label>
      ${cap.error ? `<p class="error-line">${esc(cap.error)}</p>` : ''}
      <div class="two">
        <button class="btn btn-outline" data-action="pm-back-again"${off}>Retake back</button>
        <button class="btn btn-primary" data-action="pm-use-name"${off}>${cap.busy ? 'Sending…' : 'Use this name'}</button>
      </div>
      <p class="hint">The name goes only to the office's permit record. Photos go straight to the office, never saved on this phone or sent to an AI.</p>
    </section>`;
}

async function openCamera(c = cap) {
  c.camError = '';
  if (!navigator.mediaDevices?.getUserMedia) {
    c.camError = "This phone's browser can't open the camera from the app.";
    return rerenderPermit(c);
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  } catch (err) {
    c.camError = err?.name === 'NotAllowedError' ? 'The camera is blocked. Allow the camera for this app in your phone settings, then try again.' : "Couldn't open the camera. Try again.";
    return rerenderPermit(c);
  }
  if (cap !== c) {
    stream.getTracks().forEach((t) => t.stop()); // they left while it was opening
    return;
  }
  c.stream = stream;
  // Keep refocusing where the phone allows it (Android Chrome); iPhones do this on their own.
  try {
    const [track] = stream.getVideoTracks();
    if (track?.getCapabilities?.().focusMode?.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch { /* fine without */ }
  rerenderPermit(c);
  if (c.step === 'back') scanLoop(c);
}

// Reads frames while the back is in view, until a barcode with a name is read or the step changes.
async function scanLoop(c) {
  if (c.scanning) return;
  c.scanning = true;
  c.scanStart = 0;
  let zx;
  try {
    zx = await decoder();
  } catch {
    c.scanning = false;
    c.scanFail = true;
    c.noReader = true;
    return rerenderPermit(c);
  }
  c.noReader = false;
  const live = () => cap === c && c.step === 'back' && !c.manual && !c.previewUrl && !c.busy && c.stream;
  while (live()) {
    const video = document.querySelector('#pm-video');
    if (video?.videoWidth) {
      c.scanStart ||= Date.now();
      const names = await namesIn(zx, grabFrame(video));
      if (!live()) break;
      if (names) {
        c.scanning = false;
        return gotBarcode(c, names, await photoFrom(scanCanvas, scanCanvas.width, scanCanvas.height));
      }
      if (!c.scanFail && Date.now() - c.scanStart > SCAN_MS) {
        c.scanFail = true;
        rerenderPermit(c);
      }
    }
    await sleep(SCAN_GAP_MS);
  }
  c.scanning = false;
}

// The back is taken (the frame the barcode was read from) and the name is known: match it.
async function gotBarcode(c, names, blob) {
  if (cap !== c) return;
  if (!blob) {
    c.error = "Couldn't take the photo. Try again.";
    return rerenderPermit(c);
  }
  c.blob = blob;
  c.scanned = names;
  c.typed = undefined;
  c.scanFail = false;
  c.error = '';
  c.step = 'who';
  c.busy = true;
  rerenderPermit(c);
  await Promise.race([c.lessonsP, sleep(6000)]);
  if (cap !== c) return;
  c.busy = false;
  const { confident } = matchStudents(names, c.lessons || [], c.today);
  if (confident) {
    c.auto = confident;
    return choose(c, { lessonId: confident.lessonId, name: confident.student, via: 'barcode' });
  }
  rerenderPermit(c);
}

// Shutter. On the back (while reading), the still is checked for the barcode too; if it can't be read,
// the photo is shown with Retake / Type name.
async function snap() {
  const c = cap;
  const video = document.querySelector('#pm-video');
  if (!video?.videoWidth) {
    c.error = 'The camera is still starting. Try again in a second.';
    return renderPermit();
  }
  c.busy = true;
  c.error = '';
  let blob;
  if (c.step === 'back' && !c.manual) {
    const frame = grabFrame(video);
    const zx = await decoder().catch(() => null);
    const names = zx ? await namesIn(zx, frame) : null;
    blob = await photoFrom(frame, frame.width, frame.height);
    c.busy = false;
    if (names && blob) return gotBarcode(c, names, blob);
    if (blob) c.error = "Couldn't read barcode in that photo.";
  } else {
    blob = await photoFrom(video, video.videoWidth, video.videoHeight);
    c.busy = false;
  }
  if (cap !== c) return;
  if (!blob) {
    c.error = "Couldn't take the photo. Try again.";
    rerenderPermit(c);
    if (c.step === 'back' && !c.manual) scanLoop(c);
    return;
  }
  c.blob = blob;
  c.previewUrl = URL.createObjectURL(blob);
  rerenderPermit(c);
}

// The record is made for the chosen student (by lesson, or the typed name) and the back is sent.
// If sending fails, the back stays in memory on this screen so they can tap again (never saved).
async function choose(c, choice) {
  if (!c.blob) return backAgain(c);
  if (c.studentId && (c.choice?.lessonId !== choice.lessonId || c.choice?.name !== choice.name)) c.studentId = '';
  c.choice = choice;
  c.busy = true;
  c.error = '';
  rerenderPermit(c);
  try {
    if (!c.studentId) {
      const body = choice.lessonId ? { lessonId: choice.lessonId, via: choice.via } : { name: choice.name, via: choice.via };
      c.studentId = (await call('/permits/student', { body })).studentId;
    }
    await call(`/permits/upload?student=${c.studentId}&side=back`, { bytes: await c.blob.arrayBuffer(), seconds: 60 });
    dropShot();
    c.step = 'front';
    c.saved = `Back saved · ${choice.name}`;
  } catch (err) {
    c.error = err.message;
  }
  c.auto = null;
  c.busy = false;
  rerenderPermit(c);
}

function useName() {
  const c = cap;
  const name = (document.querySelector('#pm-name')?.value || '').replace(/\s+/g, ' ').trim();
  c.typed = name;
  if (name.length < 2) {
    c.error = "Type the student's full name first.";
    return rerenderPermit(c);
  }
  choose(c, { name, via: 'typed' });
}

function pick(el) {
  const c = cap;
  const o = c.options?.[Number(el.dataset.i)];
  if (!o || c.busy) return;
  choose(c, { lessonId: o.lessonId, name: o.student, via: o.best ? 'barcode' : 'picked' });
}

// Back to the back's camera, reading the barcode again.
function backAgain(c = cap) {
  dropShot();
  Object.assign(c, { step: 'back', manual: false, scanFail: false, scanned: null, typed: undefined, choice: null, auto: null, error: '', busy: false });
  rerenderPermit(c);
  if (c.stream) scanLoop(c);
  else openCamera(c);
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

// The front, last: the record was made when the back went (choose).
async function send() {
  const c = cap;
  if (c.busy || !c.blob || !c.studentId) return;
  c.busy = true;
  c.error = '';
  renderPermit();
  try {
    const bytes = await c.blob.arrayBuffer();
    await call(`/permits/upload?student=${c.studentId}&side=front`, { bytes, seconds: 60 });
    dropShot();
    stopCamera();
    Object.assign(c, { step: 'done', studentId: '', choice: null, scanned: null, typed: undefined, options: null });
  } catch (err) {
    // A failed photo isn't kept for later: it's dropped now, and they take it again.
    dropShot();
    c.error = err.message;
  }
  c.busy = false;
  rerenderPermit(c);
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
    cap.scanFail = false;
    renderPermit();
    if (cap.step === 'back' && !cap.manual) scanLoop(cap);
  },
  'pm-send': () => send(),
  // Barcode not read: try again, or take the back as a plain photo and type the name.
  'pm-rescan': () => {
    Object.assign(cap, { scanFail: false, scanStart: Date.now(), error: '' });
    renderPermit();
    scanLoop(cap);
  },
  'pm-type': () => {
    Object.assign(cap, { manual: true, scanFail: false, error: '' });
    renderPermit();
  },
  'pm-next': () => {
    if (cap.previewUrl) URL.revokeObjectURL(cap.previewUrl);
    Object.assign(cap, { previewUrl: '', manual: true, step: 'who', scanned: null, error: '' });
    renderPermit();
  },
  'pm-pick': (el) => pick(el),
  'pm-use-name': () => useName(),
  'pm-back-again': () => backAgain(),
  'pm-again': () => {
    leavePermits('');
    renderPermit(); // starts the next permit: camera straight on
  },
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
  else if (e.target.id === 'pm-name') useName();
  else return false;
  e.preventDefault();
  return true;
}
