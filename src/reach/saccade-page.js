// The reaching task (core.js, task.js) with saccade.js as the eye tracker (@saccadejs/core 1.0.0, MIT,
// https://github.com/jspsych/saccadejs, loaded by reach-saccade.html from jsDelivr with its integrity hash): its
// face landmarks, eye crop, eye model (it checks the model's bytes itself), 13-dot calibration grid with the
// default timing (1 s to settle, 0.5 s of frames per dot), target and ridge fit. It runs on its own thread where
// the browser allows it (saccade-tracker.js). Nothing of Fovea's own tracker runs on this page. Every camera
// frame's gaze point, the model's weight for it (low during a blink) and whether a face was found go to the task.
// The participant's data leaves the computer only as the two downloads at the end.
import { createReach } from './task.js?v=3558422ec2';
import { openTracker } from './saccade-tracker.js?v=3558422ec2';

const SAC = window.Saccade;
const VERSION = '1.0.0';
const SETTLE_MS = 1000; const CAPTURE_MS = 500;
const q = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const box = $('box'); const screenEl = $('screen'); const cal = $('cal'); const calMsg = $('calMsg'); const target = $('target');
const reachEl = $('reach'); const endNow = $('endNow'); const holder = $('holder');

function reachConfig() {
  // The dots are done once, at the start, and never again: a failed space bar check is tried once more, then the
  // gaze point measured there is taken as the zero; a failed look check is written down, not repeated.
  const c = { maxRecalibrations: 0, giveUp: false, failsBeforeRecal: 2 };
  const three = (n) => [{ name: 'baseline', feedback: 'veridical', cycles: n[0] }, { name: 'clamp', feedback: 'clamp', cycles: n[1] }, { name: 'aftereffect', feedback: 'none', cycles: n[2] }].filter((b) => b.cycles > 0);
  if (q.get('demo')) c.blocks = three([1, 3, 1]);
  const cyc = (q.get('cycles') || '').split(',').map(Number);
  if (cyc.length === 3 && cyc.every((v) => Number.isInteger(v) && v >= 0 && v <= 200) && cyc.some((v) => v > 0)) c.blocks = three(cyc);
  const cl = Number(q.get('clamp'));
  if (q.has('clamp') && Number.isFinite(cl) && Math.abs(cl) <= 90) { c.clampDeg = Math.abs(cl); c.clampSign = cl < 0 ? -1 : 1; }
  const fw = Number(q.get('window'));
  if (fw >= 0.2 && fw <= 1) c.fixWindow = fw;
  if (q.get('nofix')) c.enforce = false;
  if (q.get('fixrule') === 'toward') c.fixRule = 'toward';
  return c;
}
const config = reachConfig();
const nReaches = (config.blocks || [{ cycles: 3 }, { cycles: 20 }, { cycles: 3 }]).reduce((sum, b) => sum + b.cycles * 8, 0);

let tracker = null; let initInfo = null; let pageThreadWhy = null; let reach = null; let feeding = false; let calGeom = null; let busy = false; let done = false;
let lastFaceAt = -Infinity; let lastResizeAt = -Infinity; let lastFrameAt = -Infinity; let restarts = 0;
// The frames during the dots: how many arrive a second and saccade.js's quality score of an open eye for this
// person, camera and light. The task's blink limit and its frame counts are set from them.
let calFrames = null; let frameStats = null;
const calibrations = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- where the page sits on the screen
// saccade.js gives gaze as fractions of the window it was calibrated in. What the eyes look at is a place on the
// screen, so when the window later changes (full screen left or entered, the window resized or moved) the gaze is
// carried over through the screen: the place on the screen at calibration, minus where the page area is now.
// The page area's place on the screen: Chrome draws no side borders on a Mac and 8 px ones on Windows (as many at
// the bottom); the rest of the height difference is the tabs and the address bar above the page.
function geom() {
  const w = window.innerWidth; const h = window.innerHeight;
  const side = Math.min(8, Math.max(0, (window.outerWidth - w) / 2));
  const sx = window.screenX ?? window.screenLeft ?? 0; const sy = window.screenY ?? window.screenTop ?? 0;
  return { w, h, left: sx + side, top: sy + Math.max(0, window.outerHeight - h - side), dpr: window.devicePixelRatio || 1, sw: screen.width, sh: screen.height };
}
const sameGeom = (a, b) => Math.abs(a.w - b.w) <= 4 && Math.abs(a.h - b.h) <= 4 && Math.abs(a.left - b.left) <= 4 && Math.abs(a.top - b.top) <= 4 && a.dpr === b.dpr;
// A change of zoom or of screen is not carried over exactly (the space bar check takes up what is left); it is
// written into the data.
const otherScreen = (a, b) => a.dpr !== b.dpr || a.sw !== b.sw || a.sh !== b.sh;
const screenChanges = [];

// Full screen, asked for only once the camera is allowed (the browser's camera question cannot be answered in
// full screen). Resolves when the change is made, or at once when it is refused or not possible.
function fullScreen() {
  const d = document.documentElement;
  if (document.fullscreenElement || !d.requestFullscreen) return Promise.resolve();
  try { return Promise.race([d.requestFullscreen().catch(() => {}), sleep(2000)]); } catch { return Promise.resolve(); }
}
// Wait until the window has kept its size for half a second (at most 3 s).
async function settle() {
  const t0 = performance.now();
  await sleep(200);
  while (performance.now() - lastResizeAt < 500 && performance.now() - t0 < 3000) await sleep(100);
}

// ---- the plain screens

function el(tag, text, cls) { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; }
function page(...parts) {
  box.textContent = ''; for (const p of parts) if (p) box.appendChild(p);
  screenEl.hidden = false; cal.hidden = true;
}
function button(label, onClick) { const b = el('button', label); b.addEventListener('click', onClick); return b; }
function fail(text) { page(el('h1', 'Something went wrong'), el('p', text), el('p', 'Reload the page to try again.', 'muted')); }

function intro() {
  if (!SAC || !SAC.SaccadeTracker) { fail('The eye tracker (saccade.js) could not be loaded. Check the internet connection.'); return; }
  const minutes = Math.max(2, Math.round(nReaches * 4.4 / 60 + 3));
  page(el('h1', 'Reaching task'),
    el('p', `A reaching task with eye tracking, about ${minutes} minutes. Use a mouse or a trackpad.`),
    el('p', 'Sit as you normally do, with your whole face in view of the camera and light on your face, and keep your head still. The camera picture stays on this computer: only numbers are kept (where the eyes and the hand were).'),
    el('p', 'Use Chrome or Edge on a laptop or desktop computer.', 'muted'),
    button('Start', start));
}

async function start(e) {
  e.target.disabled = true;
  const status = el('p', 'Starting the camera. Allow the camera when the browser asks.');
  page(el('h1', 'Reaching task'), status);
  const onProgress = ({ stage, loaded, total }) => {
    if (stage === 'camera') status.textContent = 'Starting the camera. Allow the camera when the browser asks.';
    else if (stage === 'model' && total) status.textContent = `Loading the eye tracker: ${(loaded / 1e6).toFixed(0)} of ${(total / 1e6).toFixed(0)} MB`;
    else if (stage !== 'ready') status.textContent = 'Loading the eye tracker.';
  };
  try { ({ tracker, info: initInfo, why: pageThreadWhy } = await openTracker(onProgress, !q.get('noworker'))); } catch (err) { fail(`The camera or the eye tracker could not start (${err && err.message ? err.message : err}).`); return; }
  tracker.onFrame(onFrame);
  tracker.start();
  checkCamera();
}

// saccade.js on the page's thread goes on by a timer when the video stops giving pictures, reading the last one
// again and again; such a frame says nothing about the eyes.
let lastPicture = -1;
function repeated(f) {
  if (tracker.thread === 'worker' || f.time.source !== 'callback' || !tracker.video.getVideoPlaybackQuality) return false;
  const n = tracker.video.getVideoPlaybackQuality().totalVideoFrames;
  const same = n === lastPicture; lastPicture = n;
  return same;
}

function onFrame(f) {
  if (repeated(f)) return;
  lastFrameAt = performance.now();
  if (f.faceFound) lastFaceAt = performance.now();
  if (calFrames) { calFrames.n++; if (f.faceFound && typeof f.weight === 'number') calFrames.w.push(f.weight); }
  if (!feeding || !reach || !calGeom) return;
  const g = geom();
  const x = f.gaze ? f.gaze.x * calGeom.w + calGeom.left - g.left : null;
  const y = f.gaze ? f.gaze.y * calGeom.h + calGeom.top - g.top : null;
  reach.sample({ t: f.time.capture, x, y, weight: f.weight, face: f.faceFound });
}

function checkCamera() {
  const v = tracker.video; v.muted = true; v.playsInline = true;
  const face = el('p', '');
  const go = button('Continue', () => { clearInterval(timer); fullScreen(); if (tracker.hidePreview) tracker.hidePreview(); else holder.appendChild(v); calibrate('first').then(startTask); });
  go.disabled = true;
  page(el('p', 'Check the picture: your whole face should be in it, with light on your face and not behind you. Sit at a comfortable distance. From now on keep your head still.'), v, face, go);
  const timer = setInterval(() => {
    const seen = performance.now() - lastFaceAt < 600;
    face.textContent = seen ? 'Face found.' : 'No face found yet.'; face.className = seen ? '' : 'warn'; go.disabled = !seen;
  }, 200);
}

// ---- calibration, as saccade.js does it

function showTarget(t, phase) {
  if (!t) { target.className = ''; return; }
  target.style.left = `${t.x * 100}%`; target.style.top = `${t.y * 100}%`;
  target.className = '';
  void target.offsetWidth; // restart the ring's shrink for every dot
  target.className = `on ${phase}`;
}

function spaceBar() {
  return new Promise((resolve) => {
    const h = (e) => { if (e.key === ' ') { e.preventDefault(); window.removeEventListener('keydown', h); resolve(); } };
    window.addEventListener('keydown', h);
  });
}

async function calibrate(kind) {
  busy = true;
  screenEl.hidden = true; cal.hidden = false; target.className = '';
  let note = kind === 'screen' ? 'The screen or the page zoom changed, so the eye tracking has to be set up again. ' : kind === 'again' ? 'The eye tracking has to be set up again. ' : '';
  for (;;) {
    calMsg.textContent = `${note}Dots will appear one after another. Look at each dot until it disappears, and keep your head still. Press the space bar to begin.`;
    calMsg.hidden = false;
    await spaceBar();
    calMsg.hidden = true;
    await fullScreen(); await settle();
    const g0 = geom();
    tracker.clearCalibration();
    calFrames = { n: 0, w: [], t0: performance.now() };
    let points = []; let fit = null; let error = null;
    try {
      points = await SAC.runCalibration(tracker, SAC.defaultGrid13(), { settleMs: SETTLE_MS, captureMs: CAPTURE_MS }, { showTarget });
      fit = tracker.fitCalibration();
    } catch (err) { error = String(err && err.message ? err.message : err); }
    showTarget(null);
    const g1 = geom(); const changed = !sameGeom(g0, g1);
    const cf = calFrames; calFrames = null;
    const few = cf.n < 26; // two pictures a dot: fewer, and the camera has stopped
    calibrations.push({ kind, at: new Date().toISOString(), t: Math.round(performance.now()), viewport: [g1.w, g1.h], pageOnScreen: [g1.left, g1.top], fullScreen: !!document.fullscreenElement, devicePixelRatio: g1.dpr, windowChanged: changed, points: points.length, pictures: cf.n, fit, error });
    if (!error && !few && fit && points.length >= 9 && !changed) { calGeom = g1; setFrameStats(cf); break; }
    note = changed ? 'The window changed while the dots were shown, so they have to be shown again. ' : error || few ? 'The camera stopped sending pictures. Make sure no other program is using it. ' : 'Your face was not found at enough of the dots. Make sure your whole face is in view of the camera. ';
  }
  cal.hidden = true; busy = false;
}

// A blink: a quality score under half of this person's usual one during the dots (at most 0.2, the figure for an
// open eye in good light being about 0.4). The space bar check and the hold want 4 points in a second at 20 or
// more frames a second, fewer on a slower computer.
function setFrameStats(cf) {
  const w = [...cf.w].sort((a, b) => a - b);
  const median = w.length ? w[w.length >> 1] : null;
  const rate = cf.n / Math.max(0.001, (performance.now() - cf.t0) / 1000);
  frameStats = { framesPerSecond: Math.round(rate * 10) / 10, medianWeight: median === null ? null : Math.round(median * 1000) / 1000 };
  config.minWeight = median === null ? 0.2 : Math.min(0.2, 0.5 * median);
  config.minHold = rate >= 20 ? 4 : rate >= 10 ? 3 : 2;
  config.minSamples = rate >= 15 ? 3 : 2;
  frameStats.minWeight = Math.round(config.minWeight * 1000) / 1000; frameStats.minHold = config.minHold; frameStats.minSamples = config.minSamples;
}

// ---- the task

function startTask() {
  screenEl.hidden = true; reachEl.hidden = false;
  reach = createReach({
    root: reachEl, config, seed: q.has('seed') ? Number(q.get('seed')) : null, id: q.get('id') || q.get('PROLIFIC_PID') || null,
    lock: !q.get('nolock'), mute: !!q.get('mute'), showGaze: !!(q.get('showgaze') || q.get('gaze')),
    onRecalibrate: () => { again('again'); },
    onEnd: () => { finish(); },
  });
  reach.open(); feeding = true;
  // No camera frames for 2 s (the video was paused by the browser): it is started again.
  setInterval(() => {
    if (!feeding || done || performance.now() - lastFrameAt < 2000) return;
    restarts++; lastFrameAt = performance.now();
    if (tracker.thread === 'worker') return;
    try { const p = tracker.video.play(); if (p && p.catch) p.catch(() => {}); } catch { /* not playable */ }
  }, 1000);
  window.addEventListener('beforeunload', (e) => { if (!done && reach && reach.hasData()) { e.preventDefault(); e.returnValue = ''; } });
  // Paused (Escape): the mouse shows, with a button to end the task here and keep what was done.
  setInterval(() => {
    const paused = !!(reach && feeding && !done && reach.state().screen === 'paused');
    endNow.hidden = !paused; reachEl.style.cursor = paused ? 'default' : 'none';
  }, 300);
}

// Calibrate again (the task asked for it, or the zoom or the screen changed), then back to the task.
async function again(kind) {
  if (busy || done) return;
  feeding = false; endNow.hidden = true;
  reach.close(kind !== 'again');
  await calibrate(kind);
  reach.open(); feeding = true; reach.recalibrated();
}

// A window of another size (full screen left or entered, the window resized): the task is laid out again at once
// (a trial under way is put back) and the gaze is carried over through the screen, with no new dots.
let resizeTimer = 0;
window.addEventListener('resize', () => {
  lastResizeAt = performance.now();
  if (reach && feeding && !done) reach.layout();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!feeding || !calGeom || done) return;
    const g = geom();
    if (otherScreen(calGeom, g)) screenChanges.push({ t: Math.round(performance.now()), devicePixelRatio: g.dpr, screen: [g.sw, g.sh], viewport: [g.w, g.h] });
  }, 400);
});

endNow.addEventListener('click', () => finish());

function finish() {
  if (done || !reach) return;
  done = true; feeding = false; endNow.hidden = true;
  const res = reach.result();
  reach.close(false); reachEl.hidden = true;
  try { if (document.fullscreenElement) document.exitFullscreen(); } catch { /* not in full screen */ }
  res.json.tracker = {
    name: 'saccade.js', package: '@saccadejs/core', version: VERSION, executionProvider: initInfo ? initInfo.ep : null, thread: tracker.thread, pageThreadWhy,
    video: initInfo ? [initInfo.videoWidth, initInfo.videoHeight] : null, model: tracker ? tracker.getModelIdentity() : null,
    grid: 'defaultGrid13', settleMs: SETTLE_MS, captureMs: CAPTURE_MS, calibrations, frameStats, screenChanges, videoRestarts: restarts,
    note: 'Gaze points are saccade.js gaze (fractions of the window at calibration) times the window size at calibration, moved by how far the page area has moved on the screen since then, in px of the window at the time. Each gaze row ends with the frame weight; a weight under config.minWeight counts as a blink.',
  };
  // The last frame is still in the eye model: it is let finish before the model is released.
  try { tracker.stop(); } catch { /* already stopped */ }
  setTimeout(() => { try { tracker.dispose(); } catch { /* already stopped */ } }, 1500);
  const s = res.json.summary; const pr = res.json.practice; const stopped = s.attempts - s.completed;
  const name = `reach-${res.json.id ? `${String(res.json.id).replace(/[^A-Za-z0-9_-]/g, '')}-` : ''}${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}`;
  const links = el('p');
  for (const [label, text, type, ext] of [['Download everything (JSON)', JSON.stringify(res.json), 'application/json', 'json'], ['Download the trial table (CSV)', res.csv, 'text/csv', 'csv']]) {
    const a = el('a', label); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = `${name}.${ext}`; links.appendChild(a);
  }
  page(el('h1', s.ended === 'finished' ? 'Finished. Thank you.' : s.ended === 'tracking_failed' ? 'The task ended early' : 'The task was ended early'),
    el('p', `${s.completed} of ${s.planned} reaches made. ${stopped} ${stopped === 1 ? 'trial was' : 'trials were'} stopped and given again (${s.stopped.eyesMoved} because the eyes left the middle, ${s.stopped.eyesNotSeen + s.stopped.eyesClosed} because the eyes were shut or not seen, ${s.stopped.noMovement + s.stopped.noReach} because the hand did not move).`),
    s.ended === 'tracking_failed' ? el('p', 'The eye tracking did not work well enough on this computer.') : null,
    pr.look && pr.stay ? el('p', `Eye check at the start: the eyes were found on ${pr.look.seen} of ${pr.look.rows.length} targets, and stayed on the middle for ${pr.stay.held} of ${pr.stay.targets}.`) : null,
    s.lookCheckPassed === false ? el('p', 'The check was not passed: on this computer a look at the target may go unnoticed.', 'muted') : null,
    links);
}

// For tests and for looking in from the console: the task's state and the calibrations so far.
window.reachTask = { state: () => (reach ? reach.state() : null), calibrations, tracker: () => tracker, geometry: () => ({ now: geom(), cal: calGeom }), frameStats: () => frameStats };

intro();
