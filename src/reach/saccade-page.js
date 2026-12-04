// The reaching task (core.js, task.js) with saccade.js as the eye tracker (@saccadejs/core 1.0.0, MIT,
// https://github.com/jspsych/saccadejs, loaded by reach-saccade.html from jsDelivr with its integrity hash): its
// face landmarks, eye crop, eye model (it checks the model's bytes itself), 13-dot calibration grid with the
// default timing (1 s to settle, 0.5 s of frames per dot), target and ridge fit. It runs on its own thread where
// the browser allows it (saccade-tracker.js). Nothing of Fovea's own tracker runs on this page. Every camera
// frame's gaze point, the model's weight for it (low during a blink) and whether a face was found go to the task.
// The participant's data leaves the computer only as the two downloads at the end.
// In degrees, the viewing distance is measured with the blind-spot test (blindspot.js, the virtual chinrest of Li et
// al. 2020) after the camera check and again before every planned calibration; the task is drawn for the distance
// measured. Between the tests the size of the face in the camera picture gives the distance of every trial.
import { createReach } from './task.js?v=428bf6ef78';
import { targetSet, geometry, DEFAULTS } from './core.js?v=428bf6ef78';
import { openTracker } from './saccade-tracker.js?v=428bf6ef78';
import { spotEye, spotRound, spotInBand, spotState, SPOT_DEG, SPOT_REPS, SPOT_SPEED_CM_S, SPOT_BAND } from './blindspot.js?v=428bf6ef78';

const SAC = window.Saccade;
const VERSION = '1.0.0';
// The dots: saccade.js's 13 places, the middle first and last (twice the data at the middle), the other 12 in a
// random order, and the dot glides from one place to the next so that it can be followed with the eyes (also into a
// blind field). The glide takes 0.3 to 1.2 s, by its length; the eyes then have AFTER_MS before the frames are taken.
const CAPTURE_MS = 500; const GLIDE_MIN = 300; const GLIDE_MAX = 1200; const AFTER_MS = 800; const FIRST_MS = 1000;
const CARD_CM = 8.56; const CARD_RATIO = 53.98 / 85.6; // ISO/IEC 7810 ID-1: bank cards, credit cards
const q = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const box = $('box'); const screenEl = $('screen'); const cal = $('cal'); const calMsg = $('calMsg'); const target = $('target');
const reachEl = $('reach'); const endNow = $('endNow'); const holder = $('holder');
const spot = $('spot'); const spotMsg = $('spotMsg'); const spotSq = $('spotSq'); const spotDot = $('spotDot');

// What the experimenter set in the link (setup.html writes it). Wrong values are listed, not guessed.
const linkErrors = [];
function num(key, lo, hi, what) {
  if (!q.has(key) || q.get(key) === '') return null;
  const v = Number(q.get(key));
  if (!Number.isFinite(v) || v < lo || v > hi) { linkErrors.push(`${what} (${key}=${q.get(key)}) must be a number from ${lo} to ${hi}.`); return null; }
  return v;
}
function reachConfig() {
  // The dots are done again only at the planned rests (recalEveryMs): a failed space bar check is tried once more,
  // then the gaze point measured there is taken as the zero; a failed look check is written down, not repeated.
  const c = { maxRecalibrations: 0, giveUp: false, failsBeforeRecal: 2 };
  // Only no-feedback reaching: its block is called nofeedback (otherwise aftereffect, after the clamp).
  const three = (n) => [{ name: 'baseline', feedback: 'veridical', cycles: n[0] }, { name: 'clamp', feedback: 'clamp', cycles: n[1] }, { name: n[0] || n[1] ? 'aftereffect' : 'nofeedback', feedback: 'none', cycles: n[2] }].filter((b) => b.cycles > 0);
  if (q.get('demo')) c.blocks = three([1, 3, 1]);
  const cyc = (q.get('cycles') || '').split(',').map(Number);
  if (cyc.length === 3 && cyc.every((v) => Number.isInteger(v) && v >= 0 && v <= 200) && cyc.some((v) => v > 0)) c.blocks = three(cyc);
  const cl = Number(q.get('clamp'));
  if (q.has('clamp') && Number.isFinite(cl) && Math.abs(cl) <= 90) { c.clampDeg = Math.abs(cl); c.clampSign = cl < 0 ? -1 : 1; }
  const cd = Number(q.get('clampdeg')); // the size only; the direction is drawn at random
  if (!q.has('clamp') && q.has('clampdeg') && Number.isFinite(cd) && cd >= 0 && cd <= 90) c.clampDeg = cd;
  const fw = Number(q.get('window'));
  if (fw >= 0.2 && fw <= 1) c.fixWindow = fw;
  if (q.get('nofix')) c.enforce = false;
  if (q.get('fixrule') === 'toward') c.fixRule = 'toward';
  // Blind field and degrees of visual angle.
  const field = (q.get('field') || '').toUpperCase();
  if (field) {
    if (!['RH', 'LH', 'RUQ', 'LUQ', 'RLQ', 'LLQ'].includes(field)) linkErrors.push(`The blind field (field=${q.get('field')}) must be one of RH, LH, RUQ, LUQ, RLQ, LLQ.`);
    else { const t = targetSet(field, q.get('meridian') === '1'); Object.assign(c, { field, targets: t.targets, fields: t.fields, meridian: q.get('meridian') === '1', goBeep: true, lookGlideMs: 900 }); }
  }
  const ecc = num('ecc', 1, 40, 'The target distance in degrees'); const dist = num('distcm', 20, 200, 'The viewing distance in cm');
  const size = num('size', 0.2, 10, 'The target size in degrees'); const wdeg = num('windowdeg', 0.5, 15, 'The fixation window in degrees');
  const sparing = num('sparing', 0, 30, 'The macular sparing in degrees'); const scr = num('screencm', 10, 200, 'The screen width in cm');
  const bm = num('breakmin', 0, 120, 'The minutes between rests'); const rm = num('recalmin', 0, 120, 'The minutes between calibrations');
  if (bm !== null) c.breakEveryMs = bm * 60000;
  if (rm !== null) c.recalEveryMs = rm * 60000;
  if (field && ecc === null && !linkErrors.length) linkErrors.push('With a blind field the link needs the target distance in degrees (ecc=...).');
  if (ecc !== null && dist === null && !linkErrors.length) linkErrors.push('The link needs the viewing distance in cm (distcm=...) to place the targets in degrees.');
  if (ecc !== null && sparing !== null && ecc <= sparing) linkErrors.push(`The targets (${ecc} degrees out) must be further out than the macular sparing (${sparing} degrees).`);
  if (ecc !== null && dist !== null) Object.assign(c, { eccDeg: ecc, sizeDeg: size ?? DEFAULTS.sizeDeg, windowDeg: wdeg ?? DEFAULTS.windowDeg, sparingDeg: sparing ?? 0, distCm: dist, screenCm: scr });
  return c;
}
const config = reachConfig();
const nReaches = (config.blocks || DEFAULTS.blocks).reduce((sum, b) => sum + b.cycles * (config.targets || DEFAULTS.targets).length, 0);
const inDegrees = !!config.distCm;
const useSpot = inDegrees && q.get('blindspot') !== '0';
config.distanceCheck = useSpot;
let screenScale = null; // px per cm, and how it was found
// The viewing distance: asked for in the link (distcm); measured with the blind-spot test (useSpot) or taken as asked.
// faceRef: the distance and the face size (eye corner to eye corner in the camera picture, saccade.js's
// interocularDistance) during the dots that followed a measurement; the distance of a frame is then faceRef.distCm
// times faceRef.iod over its face size.
const distance = {
  askedCm: config.distCm ?? null, method: useSpot ? `blind-spot test (virtual chinrest, Li et al. 2020): ${SPOT_DEG} degrees from the square to where the dot disappeared, the ${SPOT_REPS} presses that agree best, dot speed ${SPOT_SPEED_CM_S} cm/s, accepted within ${SPOT_BAND * 100}% of the distance asked for` : inDegrees ? 'not measured: the distance asked for in the link' : null,
  eye: useSpot ? spotEye(config.field) : null, checks: [], faceRefs: [],
};
let viewDist = config.distCm ?? null; let faceRef = null;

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

const inches = (cm) => Math.round(cm / 2.54);
function intro() {
  if (!SAC || !SAC.SaccadeTracker) { fail('The eye tracker (saccade.js) could not be loaded. Check the internet connection.'); return; }
  if (linkErrors.length) { page(el('h1', 'This link is not complete'), ...linkErrors.map((t) => el('p', t)), el('p', 'Please tell the person who sent you the link.', 'muted')); return; }
  const reachMin = nReaches * 4.4 / 60; const recal = config.recalEveryMs ?? DEFAULTS.recalEveryMs;
  const recals = recal > 0 ? Math.floor(reachMin * 60000 / recal) : 0;
  const minutes = Math.max(3, Math.round(reachMin + 3 + recals * 0.7 + (useSpot ? 0.5 * (1 + recals) : 0)));
  page(el('h1', 'Reaching task'),
    el('p', `In this task you move the mouse to targets on the screen while you keep your eyes on the middle of the screen. It takes about ${minutes} minutes, with short rests.`),
    el('p', 'The camera follows your eyes. The video is not recorded and does not leave this computer. We keep only numbers: where you looked and where you moved the mouse.'),
    inDegrees ? el('p', `You will sit ${config.distCm} cm (${inches(config.distCm)} inches) from the screen. ${useSpot ? 'A short test measures the distance.' : 'Have a tape measure or ruler ready.'}${config.screenCm ? '' : ' You will also need a bank card, or any card of the same size, to measure the screen.'}`) : null,
    el('p', 'You need a mouse or a trackpad, and Chrome or Edge on a laptop or desktop computer.', 'muted'),
    button('Start', start));
}

// The screen's px per cm: from the screen width in the link, or with a bank card held against the screen.
function measureCard() {
  return new Promise((resolve) => {
    let w = Math.round(CARD_CM * 38);
    const card = el('div', '', 'card'); const slider = document.createElement('input');
    Object.assign(slider, { type: 'range', min: 120, max: 1000, step: 1 }); slider.className = 'cardSlider';
    const set = (v) => { w = Math.max(120, Math.min(1000, Math.round(v))); card.style.width = `${w}px`; card.style.height = `${Math.round(w * CARD_RATIO)}px`; slider.value = w; };
    slider.addEventListener('input', () => set(Number(slider.value)));
    const key = (e) => { if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { set(w + 1); e.preventDefault(); } if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { set(w - 1); e.preventDefault(); } };
    window.addEventListener('keydown', key);
    const smaller = button('Smaller', () => set(w - 2)); const bigger = button('Bigger', () => set(w + 2));
    const row = el('p'); row.append(smaller, ' ', slider, ' ', bigger);
    const done = button('Done', () => { window.removeEventListener('keydown', key); resolve(w / CARD_CM); });
    set(w);
    page(el('h1', 'Measure the screen'),
      el('p', 'Hold a bank card (or any card of the same size) flat against the screen, over the box below, with one corner on the top left corner of the box.'),
      el('p', 'Make the box exactly as wide as the card with the slider, the buttons or the arrow keys. Then press Done.'),
      card, row, done);
  });
}

async function start(e) {
  e.target.disabled = true;
  if (inDegrees) {
    // Before the camera: the targets have to fit on this screen at this distance.
    screenScale = config.screenCm ? { pxPerCm: screen.width / config.screenCm, from: 'screen width in the link' } : { pxPerCm: await measureCard(), from: 'bank card' };
    const g = geometry(screen.width, screen.height, { ...config, view: { pxPerCm: screenScale.pxPerCm, distCm: config.distCm } });
    if (!g.fits) {
      const max = Math.atan(g.maxDist / screenScale.pxPerCm / config.distCm) * 180 / Math.PI;
      page(el('h1', 'The targets do not fit on this screen'), el('p', `At ${config.distCm} cm from this screen, targets ${config.eccDeg} degrees from the middle would be off the screen. The most that fits is ${Math.floor(max * 10) / 10} degrees.`), el('p', 'Please tell the person who sent you the link.', 'muted'));
      return;
    }
  }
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
  const iod = f.faceFound && f.quality && f.quality.interocularDistance > 0 ? f.quality.interocularDistance : null;
  if (calFrames) { calFrames.n++; if (f.faceFound && typeof f.weight === 'number') calFrames.w.push(f.weight); if (iod) calFrames.iod.push(iod); }
  if (!feeding || !reach || !calGeom) return;
  const g = geom();
  const x = f.gaze ? f.gaze.x * calGeom.w + calGeom.left - g.left : null;
  const y = f.gaze ? f.gaze.y * calGeom.h + calGeom.top - g.top : null;
  reach.sample({ t: f.time.capture, x, y, weight: f.weight, face: f.faceFound, dist: faceRef && iod ? faceRef.distCm * faceRef.iod / iod : null });
}

function checkCamera() {
  const v = tracker.video; v.muted = true; v.playsInline = true;
  const face = el('p', '');
  const go = button('Continue', async () => {
    clearInterval(timer); fullScreen(); if (tracker.hidePreview) tracker.hidePreview(); else holder.appendChild(v);
    if (useSpot) { busy = true; await fullScreen(); await settle(); viewDist = (await measureDistance('first')).distCm; }
    await calibrate('first', inDegrees); startTask();
  });
  go.disabled = true;
  page(el('p', 'Check the picture below. Your whole face should be in it, with light on your face (not behind you).'),
    inDegrees ? el('p', useSpot ? `Sit so that your eyes are about ${config.distCm} cm (${inches(config.distCm)} inches) from the screen, and stay there. The next step measures it.` : `Sit so that your eyes are ${config.distCm} cm (${inches(config.distCm)} inches) from the screen. Measure it, then stay there.`) : el('p', 'Sit at a comfortable distance.'),
    el('p', 'From now on, try to keep your head still.'), v, face, go);
  const timer = setInterval(() => {
    const seen = performance.now() - lastFaceAt < 600;
    face.textContent = seen ? 'Your face is found.' : 'Your face is not found yet.'; face.className = seen ? '' : 'warn'; go.disabled = !seen;
  }, 200);
}

// ---- the viewing distance: the blind-spot test (blindspot.js)

// px per cm: the bank card's, or the screen width in the link over the page's width in full screen (which follows
// the page zoom; screen.width when full screen was refused).
function pxPerCmNow() {
  if (screenScale.from === 'bank card') return screenScale;
  return document.fullscreenElement ? { pxPerCm: window.innerWidth / config.screenCm, from: 'screen width in the link, page width in full screen' } : { pxPerCm: screen.width / config.screenCm, from: 'screen width in the link, screen.width' };
}
const cmIn = (cm) => `${Math.round(cm)} cm (${inches(Math.round(cm))} inches)`;
function spotText(title, lines) {
  spotMsg.className = ''; spotMsg.replaceChildren(...(title ? [el('h1', title)] : []), ...lines.map((t) => el('p', t)));
  spot.hidden = false;
}
function spotSteps(eye) {
  const covered = eye === 'left' ? 'right' : 'left'; const side = eye === 'left' ? 'right' : 'left';
  return [`Cover your ${covered} eye with your hand, or close it. Keep it covered until this part is done.`,
    `With your ${eye} eye, look at the white square on the ${side} of the screen. Keep looking at the square, not at the dot.`,
    'A red dot will move slowly away from the square. At some point it disappears. Press the space bar as soon as it disappears.'];
}
// Rounds of the test until a distance is measured that is within SPOT_BAND of the distance asked for (and at which
// the targets fit): 3 rounds at the start, 2 later. Otherwise the distance asked for (at the start) or the last one
// (later) is used, and the data say so. Resolves with { distCm, used: 'measured' | 'asked' | 'previous' }.
async function measureDistance(kind) {
  const eye = distance.eye; const want = config.distCm; const scale = pxPerCmNow();
  const check = { kind, at: new Date().toISOString(), t: Math.round(performance.now()), pxPerCm: Math.round(scale.pxPerCm * 1000) / 1000, eye, rounds: [], distCm: null, used: null };
  distance.checks.push(check);
  const covered = eye === 'left' ? 'right' : 'left';
  let why = null;
  for (let round = 0; round < (kind === 'first' ? 3 : 2); round++) {
    const head = !why ? (kind === 'first'
      ? [`This short test measures how far your eyes are from the screen. Sit about ${cmIn(want)} from the screen, as you will for the task.`]
      : [`First, the distance check again. Sit where you sat before, about ${cmIn(want)} from the screen.`])
      : why.kind === 'near' ? [`You seem to be about ${cmIn(why.d)} from the screen. Please move back, to about ${cmIn(want)}. Then we measure again.`]
        : why.kind === 'far' ? [`You seem to be about ${cmIn(why.d)} from the screen. Please move closer, to about ${cmIn(want)}. Then we measure again.`]
          : why.kind === 'uneven' ? ['The presses were too different from each other to measure the distance. Please try once more.']
            : ['The space bar was not pressed while the dot moved. Please try once more.', `If the dot never disappears, check that your ${covered} eye is covered and that you look only at the square.`];
    spotText(round === 0 && kind === 'first' ? 'How far are you from the screen?' : null, [...head, ...spotSteps(eye), `This is done ${SPOT_REPS} times. Press the space bar to begin.`]);
    await spaceBar();
    const r = await spotRound({ root: spot, msg: spotMsg, sq: spotSq, dot: spotDot, pxPerCm: scale.pxPerCm, eye, line: 'Keep looking at the square. Press the space bar as soon as the red dot disappears.' });
    const sm = r.summary; const d = sm.distCm;
    const rec = { sweeps: r.sweeps, misses: r.misses, kept: sm.kept, rangePct: sm.rangePct, distCm: d === null ? null : Math.round(d * 10) / 10, layout: r.layout, result: null };
    check.rounds.push(rec);
    const fits = d !== null && geometry(screen.width, screen.height, { ...config, view: { pxPerCm: scale.pxPerCm, distCm: d } }).fits;
    why = r.result === 'missed' ? { kind: 'missed' } : !sm.consistent ? { kind: 'uneven' } : !spotInBand(d, want) ? { kind: d < want ? 'near' : 'far', d } : !fits ? { kind: 'far', d } : null;
    rec.result = why ? (why.kind === 'far' && spotInBand(d, want) ? 'nofit' : why.kind) : 'ok';
    if (!why) {
      check.distCm = rec.distCm; check.used = 'measured';
      spotText(null, [`You are about ${cmIn(d)} from the screen. Stay at this distance for the rest of the task.`, 'You can uncover your eye now.', 'Press the space bar to go on.']);
      await spaceBar(); spot.hidden = true;
      return { distCm: d, used: 'measured' };
    }
  }
  const d = kind === 'first' || !viewDist ? want : viewDist;
  check.distCm = Math.round(d * 10) / 10; check.used = kind === 'first' ? 'asked' : 'previous';
  spotText(null, [`We will go on without this measurement. Please sit ${kind === 'first' ? '' : 'where you sat before, '}about ${cmIn(want)} from the screen, and stay there.`, 'You can uncover your eye now.', 'Press the space bar to go on.']);
  await spaceBar(); spot.hidden = true;
  return { distCm: d, used: check.used };
}

// ---- calibration, as saccade.js does it

// The dot glides from the last place to the next in glideMs; the ring then shrinks onto it while the eyes settle.
let calAt = null;
function showTarget(t, phase, glideMs = 0, settleMs = FIRST_MS) {
  if (!t) { target.className = ''; calAt = null; return; }
  target.style.setProperty('--glide', `${calAt ? glideMs : 0}ms`); target.style.setProperty('--settle', `${Math.max(200, settleMs - glideMs)}ms`);
  target.style.transition = calAt ? '' : 'none';
  target.style.left = `${t.x * 100}%`; target.style.top = `${t.y * 100}%`;
  target.classList.remove('settle', 'capture');
  void target.offsetWidth; // restart the ring's shrink for every dot
  target.classList.add('on', phase);
  calAt = t;
}
function calSequence() {
  const all = SAC.defaultGrid13(); const mid = all.find((p) => p.x === 0.5 && p.y === 0.5);
  const rest = all.filter((p) => p !== mid);
  for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
  return [mid, ...rest, mid];
}
// saccade.js's own calibration routine, one place at a time (so each glide gets its own time); the dot stays on the
// screen between places.
async function runDots(seq) {
  const W = window.innerWidth; const H = window.innerHeight; const diag = Math.hypot(W, H);
  const points = []; const glides = [];
  for (let i = 0; i < seq.length; i++) {
    const p = seq[i]; const prev = seq[i - 1];
    const glide = i === 0 ? 0 : Math.round(Math.min(GLIDE_MAX, Math.max(GLIDE_MIN, GLIDE_MAX * Math.hypot((p.x - prev.x) * W, (p.y - prev.y) * H) / (0.9 * diag))));
    const settle = i === 0 ? FIRST_MS : glide + AFTER_MS;
    glides.push(glide);
    points.push(...await SAC.runCalibration(tracker, [p], { settleMs: settle, captureMs: CAPTURE_MS }, { showTarget: (t, phase) => { if (t) showTarget(t, phase, glide, settle); } }));
  }
  return { points, glides };
}

function spaceBar() {
  return new Promise((resolve) => {
    const h = (e) => { if (e.key === ' ') { e.preventDefault(); window.removeEventListener('keydown', h); resolve(); } };
    window.addEventListener('keydown', h);
  });
}

// newRef: the distance was just measured (or, without the test, is the one asked for); the face size during these
// dots is then the reference for the distance of later frames.
async function calibrate(kind, newRef = false) {
  busy = true;
  screenEl.hidden = true; cal.hidden = false; target.className = '';
  let note = kind === 'screen' ? 'The screen or the page zoom changed, so the eye tracking has to be set up again. ' : kind === 'again' ? 'The eye tracking has to be set up again. ' : kind === 'scheduled' ? 'Once more, to keep the eye tracking accurate. ' : '';
  for (;;) {
    calMsg.textContent = `${note}A white dot will appear in the middle of the screen. Then it moves from place to place. Follow it with your eyes and keep looking at it until it disappears (about half a minute). Keep your head still. Press the space bar to begin.`;
    calMsg.hidden = false;
    await spaceBar();
    calMsg.hidden = true;
    await fullScreen(); await settle();
    const g0 = geom();
    tracker.clearCalibration();
    calFrames = { n: 0, w: [], iod: [], t0: performance.now() };
    let points = []; let fit = null; let error = null; const seq = calSequence(); let glides = [];
    try {
      ({ points, glides } = await runDots(seq));
      fit = tracker.fitCalibration();
    } catch (err) { error = String(err && err.message ? err.message : err); }
    showTarget(null);
    const g1 = geom(); const changed = !sameGeom(g0, g1);
    const cf = calFrames; calFrames = null;
    const few = cf.n < 26; // two pictures a dot: fewer, and the camera has stopped
    calibrations.push({ kind, at: new Date().toISOString(), t: Math.round(performance.now()), viewport: [g1.w, g1.h], pageOnScreen: [g1.left, g1.top], fullScreen: !!document.fullscreenElement, devicePixelRatio: g1.dpr, windowChanged: changed, points: points.length, sequence: seq.map((p) => [p.x, p.y]), glideMs: glides, pictures: cf.n, fit, error });
    if (!error && !few && fit && points.length >= 12 && !changed) {
      calGeom = g1; setFrameStats(cf);
      if (newRef && viewDist && cf.iod.length >= 10) {
        const iods = [...cf.iod].sort((a, b) => a - b); faceRef = { distCm: viewDist, iod: iods[iods.length >> 1] };
        distance.faceRefs.push({ kind, t: Math.round(performance.now()), distCm: Math.round(viewDist * 10) / 10, faceSize: Math.round(faceRef.iod * 1e5) / 1e5, frames: iods.length });
      }
      break;
    }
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
  // In degrees: px per cm from the bank card, or from the screen width in the link and the page's width in full
  // screen (which follows the page zoom; screen.width when full screen was refused).
  if (inDegrees) {
    screenScale = pxPerCmNow();
    config.view = { pxPerCm: screenScale.pxPerCm, distCm: viewDist, from: screenScale.from, distanceFrom: useSpot ? distance.checks[0].used : 'asked' };
  }
  reach = createReach({
    root: reachEl, config, seed: q.has('seed') ? Number(q.get('seed')) : null, id: q.get('id') || q.get('PROLIFIC_PID') || null,
    lock: !q.get('nolock'), mute: !!q.get('mute'), showGaze: !!(q.get('showgaze') || q.get('gaze')),
    onRecalibrate: () => { again(reach.core().recalWhy === 'scheduled' ? 'scheduled' : 'again'); },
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
// Before a planned calibration the distance is measured again and the task drawn for it.
async function again(kind) {
  if (busy || done) return;
  busy = true; feeding = false; endNow.hidden = true;
  reach.close(kind === 'screen'); // asked by the task (failure or a planned rest): nothing to pause
  let measured = false;
  if (kind === 'scheduled' && useSpot) {
    await fullScreen(); await settle();
    const m = await measureDistance('scheduled'); measured = m.used === 'measured';
    if (m.distCm !== viewDist) { viewDist = m.distCm; config.view = { ...config.view, distCm: viewDist, distanceFrom: m.used }; reach.setView(config.view); }
  }
  await calibrate(kind, measured);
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
    grid: 'defaultGrid13, the middle first and last, the other 12 in a random order, the dot gliding between places', glideMs: [GLIDE_MIN, GLIDE_MAX], afterGlideMs: AFTER_MS, firstMs: FIRST_MS, captureMs: CAPTURE_MS, calibrations, frameStats, screenChanges, videoRestarts: restarts,
    note: 'Gaze points are saccade.js gaze (fractions of the window at calibration) times the window size at calibration, moved by how far the page area has moved on the screen since then, in px of the window at the time. Each gaze row ends with the frame weight; a weight under config.minWeight counts as a blink.',
  };
  // The last frame is still in the eye model: it is let finish before the model is released.
  try { tracker.stop(); } catch { /* already stopped */ }
  setTimeout(() => { try { tracker.dispose(); } catch { /* already stopped */ } }, 1500);
  if (inDegrees) res.json.distance = distance;
  const s = res.json.summary; const pr = res.json.practice; const stopped = s.attempts - s.completed;
  const name = `reach-${res.json.id ? `${String(res.json.id).replace(/[^A-Za-z0-9_-]/g, '')}-` : ''}${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}`;
  const links = el('p');
  for (const [label, text, type, ext] of [['Download everything (JSON)', JSON.stringify(res.json), 'application/json', 'json'], ['Download the trial table (CSV)', res.csv, 'text/csv', 'csv']]) {
    const a = el('a', label); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = `${name}.${ext}`; links.appendChild(a);
  }
  page(el('h1', s.ended === 'finished' ? 'Finished. Thank you.' : s.ended === 'tracking_failed' ? 'The task ended early' : 'The task was ended early'),
    el('p', `${s.completed} of ${s.planned} reaches made. ${stopped} ${stopped === 1 ? 'trial was' : 'trials were'} stopped and given again (${s.stopped.eyesMoved} because the eyes left the middle, ${s.stopped.eyesNotSeen + s.stopped.eyesClosed} because the eyes were shut or not seen, ${s.stopped.noMovement + s.stopped.noReach} because the hand did not move).`),
    s.ended === 'tracking_failed' ? el('p', 'The eye tracking did not work well enough on this computer.') : null,
    s.blocks.some((b) => b.byField) ? el('p', `Reaches made: ${['blind', 'seen', 'meridian'].map((f) => [f, s.blocks.reduce((n, b) => n + (b.byField && b.byField[f] ? b.byField[f].reaches : 0), 0)]).filter(([, n]) => n).map(([f, n]) => (f === 'meridian' ? `${n} on the vertical meridian` : `${n} into the ${f} field`)).join(', ')}.`) : null,
    pr.look && pr.stay ? el('p', `Eye check at the start: the eyes were found on ${pr.look.seen} of ${pr.look.rows.length} targets, and stayed on the middle for ${pr.stay.held} of ${pr.stay.targets}.`) : null,
    s.lookCheckPassed === false ? el('p', 'The check was not passed: on this computer a look at the target may go unnoticed.', 'muted') : null,
    distance.checks.length ? el('p', `Distance from the screen (blind-spot test): ${distance.checks.map((c, i) => `${c.used === 'measured' ? `${Math.round(c.distCm)} cm` : 'not measured'} ${i === 0 ? 'at the start' : `at check ${i + 1}`}`).join(', ')}.`) : null,
    links);
}

// For tests and for looking in from the console: the task's state and the calibrations so far.
window.reachTask = { state: () => (reach ? reach.state() : null), calibrations, spot: spotState, distance: () => distance, tracker: () => tracker, geometry: () => ({ now: geom(), cal: calGeom }), frameStats: () => frameStats };

intro();
