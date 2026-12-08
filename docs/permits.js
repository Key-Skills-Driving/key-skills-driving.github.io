// Permit photos (plans/permit-photos.md, Part 2, piece 2a).
//
// Instructors (#/permit, v3.24.0, steps split in v3.25.0): 1) Scan barcode: the camera opens at once and
// reads the AAMVA PDF417 barcode on the back live, on the phone (zxing-wasm, self-hosted in vendor/zxing-wasm,
// no cloud); they may hold it close. Only the first, middle and last name are kept (permit-match.js; the rest
// of the barcode is dropped on the spot, never stored or sent) and matched to the instructor's own lessons
// today and the next 7 days (GET /permits/my-lessons). One clear match: that student is chosen at once.
// Several or none: a quick pick of that day's students, or the name typed (prefilled from the barcode). No
// read after a few seconds: "Couldn't read barcode" with Try again or Type name. 2) Photo of the whole back:
// a close-up decode frame is never saved as the permit photo. Only when the barcode was read from a picture
// that holds the whole card (barcode small in the frame, see namesIn) is that picture the back, and step 2
// is skipped. 3) The front photo.
// v3.26.0: a name that doesn't fit is offered with close spellings and nicknames ("Did you mean…?", never
// picked on its own). If the chosen lesson's name is spelled differently from the permit, the sent screen
// offers "Fix spelling on file?" (POST /permits/fix-name). A name that fits no lesson at all can be sent on
// as it is after a tap ("Not on my schedule"), which leaves the office a note (POST /permits/unmatched).
// Each photo is drawn to a canvas (1600 px on the long side, JPEG quality 0.8), which carries no location
// or camera details, and is sent at once as bytes to the school server. Nothing is written to this phone
// (no camera roll, no IndexedDB, no offline queue) and nothing goes to an AI. Instructors can't list or
// view permits; the only names they see are their own students for the lesson in hand.
//
// Admins (#/permits): search by name; photos come from the server only for a signed-in admin, are shown
// from memory, and are dropped when the screen closes. The server logs every search and view.
import { parseAamvaNames, displayName, matchStudents, spellingDiffers, permitSpelling } from './permit-match.js';

let deps = null; // { app, header, backLink, esc, toast, go, api, session, isAdmin }
const LONG_SIDE = 1600;
const QUALITY = 0.8;
const MAX_BYTES = 1.5 * 1024 * 1024;
const SCAN_MS = 6000; // no barcode read this long after the camera starts: say so, offer Try again / Type name
const SCAN_GAP_MS = 200; // pause between decode attempts
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// In memory only, for the one permit being taken.
// { step: 'scan'|'who'|'back'|'front'|'done', stream, imageCapture, camError, blob, previewUrl, busy, error,
//   scanned: {first,middle,last}|null, backBlob: whole-back photo the barcode was read from (or null),
//   manual: typing the name, scanFail, scanStart, lessons, today, lessonsP,
//   choice: { lessonId?, name, via }, studentId, saved }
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
  if (cap) {
    cap.stream = null;
    cap.imageCapture = null;
  }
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
    cap.backBlob = null;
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

// A camera frame or still into a reused canvas at full resolution (up to 4096 px on the long side): with the
// whole card in view the barcode's bars are only a pixel or two wide at 1080p, so nothing is scaled down
// before decoding (the reader tries smaller sizes itself, for close-ups).
const DECODE_MAX = 4096;
let scanCanvas = null;
function grabFrame(source, w = source.videoWidth, h = source.videoHeight) {
  scanCanvas ||= document.createElement('canvas');
  const scale = Math.min(1, DECODE_MAX / Math.max(w, h));
  scanCanvas.width = Math.round(w * scale);
  scanCanvas.height = Math.round(h * scale);
  scanCanvas.getContext('2d', { willReadFrequently: true }).drawImage(source, 0, 0, scanCanvas.width, scanCanvas.height);
  return scanCanvas;
}

// The barcode runs most of the card's width. If it covers at most this share of the picture along its long
// side, the whole card fits in the picture, so the picture can be the back photo. Bigger = a close-up.
const WHOLE_CARD = 0.72;

// { names, whole } read from the barcode in that picture, or null. The decoded text holds the whole card
// (address, date of birth, licence number); it lives only inside this function and only the names leave it.
async function namesIn(zx, canvas) {
  try {
    const image = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
    const results = await zx.readBarcodes(image, READ_OPTIONS);
    const hit = results.find((r) => r.isValid && r.text);
    const names = hit ? parseAamvaNames(hit.text) : null;
    if (!names) return null;
    const p = hit.position;
    const xs = p ? [p.topLeft.x, p.topRight.x, p.bottomLeft.x, p.bottomRight.x] : [];
    const ys = p ? [p.topLeft.y, p.topRight.y, p.bottomLeft.y, p.bottomRight.y] : [];
    const bw = p ? Math.max(...xs) - Math.min(...xs) : canvas.width;
    const bh = p ? Math.max(...ys) - Math.min(...ys) : canvas.height;
    const share = bw >= bh ? bw / canvas.width : bh / canvas.height;
    return { names, whole: share <= WHOLE_CARD };
  } catch {
    return null;
  }
}

// The best picture the phone can give right now: a full-sensor still where the browser has ImageCapture
// (Android Chrome), else the current video frame (already the highest resolution the camera offered).
// The still's own file (with its metadata) is only drawn from here, never sent or kept.
async function takeStill(c, video) {
  const track = c.stream?.getVideoTracks()[0];
  if (track && typeof ImageCapture === 'function') {
    try {
      c.imageCapture ||= new ImageCapture(track);
      const file = await Promise.race([c.imageCapture.takePhoto(), sleep(5000).then(() => null)]);
      if (file) {
        const bmp = await createImageBitmap(file);
        if (bmp.width && bmp.height) return { source: bmp, w: bmp.width, h: bmp.height, done: () => bmp.close() };
        bmp.close();
      }
    } catch { /* the video frame below */ }
  }
  return { source: video, w: video.videoWidth, h: video.videoHeight, done() {} };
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
  cap = { step: 'scan', lessons: null, today: '', scanned: null };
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

const STEPS = ['scan', 'back', 'front'];
const STEP_LABEL = { scan: 'Barcode', back: 'Whole back', front: 'Front' };
function stepLine(side) {
  const n = STEPS.indexOf(side) + 1;
  const bars = STEPS.map((_, i) => `<i class="${i + 1 === n ? 'on' : i + 1 < n ? 'done' : ''}"></i>`).join('');
  return `<div class="pm-steps"><span><b>${STEP_LABEL[side]}</b> · ${n} of 3</span>
      <span class="pm-bars" aria-hidden="true">${bars}</span></div>`;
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
  const camera = STEPS.includes(cap.step) && !cap.camError;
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
        ${fixOffer()}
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
  const reading = side === 'scan';
  if (cap.previewUrl) {
    const next = `<button class="btn btn-white" data-action="pm-send"${cap.busy ? ' disabled' : ''}>${cap.busy ? 'Sending…' : `Send ${side}`}</button>`;
    return `<section class="pm-shot">
        ${stepLine(side)}
        <div class="pm-frame"><img class="pm-preview" src="${esc(cap.previewUrl)}" alt="The ${side} of the permit, as taken"></div>
        <p class="hint">${side === 'back' ? 'Is the whole back in the picture, every line readable? If not, retake it.' : 'Can you read every line? If not, retake it.'}</p>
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
        <p><b>Couldn't read barcode</b>${cap.noReader ? "The barcode reader didn't load." : 'Hold the barcode closer, out of the glare, and keep it steady.'}</p>
        <div class="pm-ov-btns"><button class="pm-ov-btn" data-action="pm-rescan">Try again</button>
          <button class="pm-ov-btn pm-ov-main" data-action="pm-type">Type name</button></div>
      </div>`;
  } else if (reading && cap.stream) {
    over = '<div class="pm-scan" role="status"><i aria-hidden="true"></i>Reading barcode…</div>';
  }
  // "Got the name · name" (over the whole-back camera) or "Back saved · name" (over the front's) shows once,
  // then fades (styles.css .pm-saved).
  const saved = cap.saved ? `<div class="pm-saved" role="status">${CHECK}<span>${esc(cap.saved)}</span></div>` : '';
  cap.saved = '';
  const hint = !cap.stream ? 'Opening the camera…'
    : side === 'front' ? 'Now the front: fill the picture with it, flat and in good light.'
      : side === 'back' ? `<strong>${cap.manual ? 'Now photograph' : 'Got the name. Now step back and photograph'} the whole back of the card.</strong>`
        : 'Hold the barcode on the back up to the camera. Close up is fine, no glare.';
  return `<section class="pm-shot">
      ${stepLine(side)}
      <div class="pm-frame"><video id="pm-video" class="pm-video" autoplay playsinline muted></video>${over}${saved}</div>
      <p class="hint">${hint}</p>
      ${cap.error ? `<p class="error-line">${esc(cap.error)}</p>` : ''}
      <div class="pm-controls"><button class="pm-shutter" data-action="pm-snap" aria-label="${side === 'scan' ? 'Read the barcode from a photo' : `Take ${side} photo`}"${cap.busy || !cap.stream ? ' disabled' : ''}><span></span></button></div>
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
        <p class="hint">${esc(lessonWhen(cap.auto))} · ${cap.backBlob ? 'sending the back…' : 'one moment…'}</p>
      </section>`;
  }
  if (cap.busy && !cap.choice) return '<section class="card pm-who"><p class="hint">Matching the name to your lessons…</p></section>';
  const scannedName = cap.scanned ? displayName(cap.scanned) : '';
  const r = matchStudents(cap.scanned, cap.lessons || [], cap.today);
  const seen = new Set();
  // Names that fit, then close spellings ("Did you mean…?"), then that day's students.
  const options = [...r.matches.map((c) => ({ ...c, best: true })), ...r.close.map((c) => ({ ...c, close: true })), ...r.pick]
    .filter((c) => !seen.has(c.lessonId) && seen.add(c.lessonId)).slice(0, 6);
  cap.options = options;
  const fits = r.matches.length + r.close.length;
  const noMatch = !!cap.scanned && !fits;
  const lead = cap.scanned
    ? `Barcode says <strong>${esc(scannedName)}</strong>. ${r.matches.filter((c) => c.score >= 2).length > 1 ? 'More than one of your students fits: pick one.' : fits ? 'Did you mean…?' : 'No one by that name or a close spelling in your lessons this week.'}`
    : options.length ? 'Pick the student, or type their name.' : "Type the student's full name.";
  const off = cap.busy ? ' disabled' : '';
  const list = options.length
    ? `<div class="pm-pick">${options.map((c, i) => `<button class="pm-pick-btn${c.best || c.close ? ' best' : ''}" data-action="pm-pick" data-i="${i}"${off}>
          <span class="pm-pick-name">${esc(c.student)}</span><span class="pm-pick-when">${esc(lessonWhen(c))}</span></button>`).join('')}</div>`
    : '';
  // No match at all: send it on under the permit's name; the office gets a note to sort it out.
  const unmatched = noMatch
    ? `<button class="btn btn-primary btn-block" data-action="pm-unmatched"${off}>${cap.busy && cap.choice?.via === 'unmatched' ? 'Sending…' : `Not on my schedule: send as ${esc(scannedName)}`}</button>
      <p class="hint">The office gets a note with this name, your name and the time, to sort out.</p>`
    : '';
  return `<section class="card pm-who">
      <p class="pm-who-lead">${lead}</p>
      ${unmatched}
      ${list}
      <label class="field"><span class="label">${options.length ? 'Someone else' : "Student's full name"}</span>
        <input id="pm-name" type="text" autocomplete="off" autocapitalize="words" spellcheck="false" maxlength="80" value="${esc(cap.typed ?? scannedName)}"></label>
      ${cap.error ? `<p class="error-line">${esc(cap.error)}</p>` : ''}
      <div class="two">
        <button class="btn btn-outline" data-action="pm-back-again"${off}>${cap.scanned ? 'Scan again' : 'Scan barcode'}</button>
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
    // As sharp as the camera goes (4032x3024 / 3840x2160 on most phones; the browser picks the nearest it has):
    // the barcode has to be readable with the whole card in view.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 3072 } },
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
  // Where the browser tells (Android Chrome): ask for its largest size if it gave less, and keep refocusing.
  // iPhones focus on their own.
  const [track] = stream.getVideoTracks();
  try {
    const caps = track?.getCapabilities?.() || {};
    const now = track.getSettings?.() || {};
    if (caps.width?.max > (now.width || 0) && caps.height?.max) {
      await track.applyConstraints({ width: { ideal: caps.width.max }, height: { ideal: caps.height.max } });
    }
  } catch { /* fine as it is */ }
  try {
    if (track?.getCapabilities?.().focusMode?.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch { /* fine without */ }
  rerenderPermit(c);
  if (c.step === 'scan') scanLoop(c);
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
  const live = () => cap === c && c.step === 'scan' && !c.busy && c.stream;
  while (live()) {
    const video = document.querySelector('#pm-video');
    if (video?.videoWidth) {
      c.scanStart ||= Date.now();
      const read = await namesIn(zx, grabFrame(video));
      if (!live()) break;
      if (read) {
        c.scanning = false;
        // A close-up frame is never kept. One that holds the whole card is the back photo (no step 2).
        const blob = read.whole ? await photoFrom(scanCanvas, scanCanvas.width, scanCanvas.height) : null;
        return gotBarcode(c, read.names, blob);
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

// The name is read: match it. backBlob = the whole-back photo it was read from, or null (step 2 follows).
async function gotBarcode(c, names, backBlob) {
  if (cap !== c) return;
  c.backBlob = backBlob || null;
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
    return choose(c, { lessonId: confident.lessonId, name: confident.student, via: 'barcode', fixable: true });
  }
  rerenderPermit(c);
}

// Shutter: a full-resolution still. While scanning, it's read for the barcode (a whole-card picture that
// reads becomes the back photo too); on the whole-back and front steps it's the photo, shown to check.
async function snap() {
  const c = cap;
  const video = document.querySelector('#pm-video');
  if (!video?.videoWidth) {
    c.error = 'The camera is still starting. Try again in a second.';
    return renderPermit();
  }
  c.busy = true;
  c.error = '';
  // No re-render here: it would swap the video element out from under the still.
  document.querySelector('.pm-shutter')?.setAttribute('disabled', '');
  const shot = await takeStill(c, video);
  let blob = null;
  try {
    if (c.step === 'scan') {
      const zx = await decoder().catch(() => null);
      const read = zx ? await namesIn(zx, grabFrame(shot.source, shot.w, shot.h)) : null;
      if (read) {
        if (read.whole) blob = await photoFrom(shot.source, shot.w, shot.h);
        c.busy = false;
        return gotBarcode(c, read.names, blob);
      }
      c.busy = false;
      if (cap !== c) return;
      c.error = "Couldn't read the barcode in that photo. Hold it closer, or tap Type name.";
      rerenderPermit(c);
      return scanLoop(c);
    }
    blob = await photoFrom(shot.source, shot.w, shot.h);
  } finally {
    shot.done();
  }
  c.busy = false;
  if (cap !== c) return;
  if (!blob) {
    c.error = "Couldn't take the photo. Try again.";
    return rerenderPermit(c);
  }
  c.blob = blob;
  c.previewUrl = URL.createObjectURL(blob);
  rerenderPermit(c);
}

// The record is made for the chosen student (by lesson, or the typed name). If the barcode came from a
// whole-back photo, that back is sent now and the front is next; otherwise step 2, the whole back.
// If sending fails, the back stays in memory on this screen so they can tap again (never saved).
async function choose(c, choice) {
  if (c.studentId && (c.choice?.lessonId !== choice.lessonId || c.choice?.name !== choice.name)) c.studentId = '';
  c.choice = choice;
  c.busy = true;
  c.error = '';
  rerenderPermit(c);
  try {
    if (!c.studentId) {
      if (choice.via === 'unmatched') {
        c.studentId = (await call('/permits/unmatched', { body: { name: choice.name } })).studentId;
      } else {
        const body = choice.lessonId ? { lessonId: choice.lessonId, via: choice.via } : { name: choice.name, via: choice.via };
        c.studentId = (await call('/permits/student', { body })).studentId;
      }
      // Matched to a lesson whose name is spelled differently from the permit: offer the permit's spelling
      // when the permit is sent (fixOffer). Only for a name the barcode fitted, never a plain pick.
      c.fix = choice.fixable && c.scanned && spellingDiffers(c.scanned, choice.name)
        ? { studentId: c.studentId, from: choice.name, to: permitSpelling(c.scanned, choice.name), state: '' }
        : null;
    }
    if (c.backBlob) {
      await call(`/permits/upload?student=${c.studentId}&side=back`, { bytes: await c.backBlob.arrayBuffer(), seconds: 60 });
      dropShot();
      c.step = 'front';
      c.saved = `Back saved · ${choice.name}`;
    } else {
      c.step = 'back';
      c.saved = `Got the name · ${choice.name}`;
    }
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
  choose(c, { lessonId: o.lessonId, name: o.student, via: o.best ? 'barcode' : o.close ? 'close' : 'picked', fixable: !!(o.best || o.close) });
}

// The barcode's name fits no lesson, not even closely, and the instructor confirmed it: send it on under the
// permit's name (the server notes it for the office: name, instructor, time, their nearest lesson).
function sendUnmatched() {
  const c = cap;
  if (!c.scanned || c.busy) return;
  choose(c, { name: displayName(c.scanned), via: 'unmatched' });
}

// "Fix spelling on file?" on the sent screen: the permit's spelling replaces the schedule's for this student.
function fixOffer() {
  const { esc } = deps;
  const f = cap.fix;
  if (!f) return '';
  if (f.state === 'done') return `<p class="hint pm-fix">${CHECK}Spelling on file is now <strong>${esc(f.to)}</strong>.</p>`;
  return `<div class="pm-fix">
      <p class="hint">On file: <strong>${esc(f.from)}</strong> · Permit: <strong>${esc(f.to)}</strong></p>
      <button class="btn btn-outline btn-block" data-action="pm-fix"${f.state === 'busy' ? ' disabled' : ''}>${f.state === 'busy' ? 'Fixing…' : 'Fix spelling on file?'}</button>
      ${f.error ? `<p class="error-line">${esc(f.error)}</p>` : ''}
    </div>`;
}

async function fixSpelling() {
  const c = cap;
  const f = c?.fix;
  if (!f || f.state) return;
  f.state = 'busy';
  f.error = '';
  rerenderPermit(c);
  try {
    await call('/permits/fix-name', { body: { studentId: f.studentId, name: f.to } });
    f.state = 'done';
  } catch (err) {
    f.state = '';
    f.error = err.message;
  }
  rerenderPermit(c);
}

// Back to the back's camera, reading the barcode again.
function backAgain(c = cap) {
  dropShot();
  Object.assign(c, { step: 'scan', manual: false, scanFail: false, scanned: null, typed: undefined, choice: null, auto: null, fix: null, error: '', busy: false });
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

// The whole back (step 2), then the front: the record was made when the student was chosen (choose).
async function send() {
  const c = cap;
  const side = c.step;
  if (c.busy || !c.blob || !c.studentId || (side !== 'back' && side !== 'front')) return;
  c.busy = true;
  c.error = '';
  renderPermit();
  try {
    const bytes = await c.blob.arrayBuffer();
    await call(`/permits/upload?student=${c.studentId}&side=${side}`, { bytes, seconds: 60 });
    dropShot();
    if (side === 'back') {
      c.step = 'front';
      c.saved = `Back saved · ${c.choice?.name || ''}`;
    } else {
      stopCamera();
      Object.assign(c, { step: 'done', studentId: '', choice: null, scanned: null, typed: undefined, options: null });
    }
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
      odd: { data: null, error: '', showFixes: false },
    };
    loadMissing();
    loadFormats();
    loadUnmatched();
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
        ${s.nameFix ? `<p class="hint">Spelling fixed from the permit${s.nameFix.by ? ` by ${esc(s.nameFix.by)}` : ''}, ${esc(when(s.nameFix.at))} (was “${esc(s.nameFix.was)}”)</p>` : ''}
        <div class="pm-sides">${photo(s.front, 'front')}${photo(s.back, 'back')}</div>
        ${completed(s)}
      </section>`).join('')
    : '<p class="empty-note">No one by that name.</p>';
  app.innerHTML = `${header({ left: backLink('/settings', 'Settings'), title: 'Permits' })}
    <main class="view permits">
      ${missingCard(v.miss)}
      ${unmatchedCard(v.odd)}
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

// Permits whose name fit none of the instructor's lessons (sent on after they confirmed), and spellings
// instructors fixed from a permit. Admins mark the unmatched ones handled.
function unmatchedCard(o) {
  const { esc } = deps;
  const d = o.data;
  const stamp = (ms) => new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  let list = '';
  if (d) {
    list = d.open.length
      ? d.open.map((u) => `<div class="pm-miss">
          <p><strong>${esc(u.name)}</strong><br><span class="hint">${esc(u.instructor || 'Unknown instructor')} · ${esc(stamp(u.at))}${u.lesson ? ` · their ${esc(niceTime(u.lesson.start))} lesson (${esc(u.lesson.student)})` : ' · no lesson that day'}</span></p>
          <button class="btn" data-action="pm-odd-done" data-id="${esc(u.id)}">Mark handled</button>
        </div>`).join('')
      : '<p class="ok-line">None waiting.</p>';
    if (d.fixes.length) {
      list += `<button class="btn btn-block" data-action="pm-odd-fixes">${o.showFixes ? 'Hide' : 'Show'} spelling fixes (${d.fixes.length})</button>`;
      if (o.showFixes) list += `<ul class="pm-lessons">${d.fixes.map((f) => `<li>“${esc(f.from)}” → <strong>${esc(f.to)}</strong> <span class="hint">${esc(f.by)} · ${esc(stamp(f.at))}</span></li>`).join('')}</ul>`;
    }
  }
  return `<section class="card">
      <h2 class="card-title">Unmatched permits</h2>
      <p class="hint">Permits whose name matched none of that instructor's lessons. The photos are on file under the permit's name; check the student in TDS.</p>
      ${o.error ? `<p class="error-line">${esc(o.error)}</p>` : ''}
      ${list}
    </section>`;
}

async function loadUnmatched() {
  const v = adminView;
  try {
    v.odd.data = await call('/admin/permits/unmatched');
    v.odd.error = '';
  } catch (err) {
    v.odd.error = err.message;
  }
  rerender(v);
}

async function resolveUnmatched(el) {
  const v = adminView;
  el.disabled = true;
  try {
    await call('/admin/permits/unmatched/resolve', { body: { id: el.dataset.id } });
    deps.toast('Marked handled');
  } catch (err) {
    v.odd.error = err.message;
  }
  loadUnmatched();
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
  // Barcode not read: try again, or type the name (then the whole-back photo).
  'pm-rescan': () => {
    Object.assign(cap, { scanFail: false, scanStart: Date.now(), error: '' });
    renderPermit();
    scanLoop(cap);
  },
  'pm-type': () => {
    Object.assign(cap, { manual: true, step: 'who', scanned: null, backBlob: null, scanFail: false, error: '' });
    renderPermit();
  },
  'pm-pick': (el) => pick(el),
  'pm-unmatched': () => sendUnmatched(),
  'pm-fix': () => fixSpelling(),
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
  'pm-odd-done': (el) => resolveUnmatched(el),
  'pm-odd-fixes': () => {
    adminView.odd.showFixes = !adminView.odd.showFixes;
    renderPermitsAdmin();
  },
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
