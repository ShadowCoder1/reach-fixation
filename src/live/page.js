// The live page (app/live.html): camera on, a saved calibration with a short
// touch-up or a calibration from scratch, then the gaze point on the screen.
//
// Nothing is recorded here. The pipeline worker reads the camera and runs the
// face model as it does for the recorder, and hands each frame's landmarks to
// this page (options.landmarks). The estimator, the touch-up correction and
// the output filter run here, in LiveTracker (tracker.js), which is the code
// the Node tests run on recorded sessions.
//
// Address options, joined with & after ?:
//   estimator=<name>   the estimator module: saccade (the default, see DEFAULT_LIVE_ESTIMATOR in profile.js), landmark2, baseline or unigaze
//   profile=<name>     use this saved calibration and no other. It is still refused when it was
//                      fitted on another camera, camera frame size or screen
//   netprovider=wasm   the eye model on the processor even if WebGPU is there (tests)
//   force=1            with profile=: use it all the same, with a warning in the live view (tests)
//   video=<url>        a video file in place of the camera (tests)
//   auto=1             no clicks and no key presses (tests): camera on, then
//                      the saved calibration with a touch-up, or calibrate=1
//   touchup=0, check=0, live=<seconds>, until=end     what an automatic run does
//   nofullscreen=1     stay in the window (tests)
//   timeScale=<x>      run the targets faster (tests)
//   dump=<name>        write every frame's answers to out/test/<name>.json when the page leaves the live view
//   id=<name>          prefix of the result files in data/live, and the name of the test report
//   distance=<cm>, diagonal=<inches>, camera=, size=, fps= as on the recording page
//
// States: 'setup' (the page with the buttons), 'starting', 'stimulus' (targets
// are shown: a touch-up, a check or a calibration), 'live' (the gaze point).

import { readOptions, listCameras, pickDefaultCamera, openCamera, openVideoFile, attachSource, cameraPermissionState, Pipeline, hasWebGL2, NO_WEBGL2_TEXT } from '../capture.js?v=bb73259a83';
import { screenInfo, settleGeometry, cameraErrorText, fillCameraSelect, drawCameraOverlay, setLines, positionHints, pageHints, fillTable } from '../page-common.js?v=bb73259a83';
import { Stimulus, readDisplayGeometry } from '../stimulus.js?v=bb73259a83';
import { LiveTracker, ASSUMED_DISTANCE_CM, ASSUMED_PX_PER_CM } from './tracker.js?v=bb73259a83';
import { touchupFromRows, sigmaFromProfile } from './touchup.js?v=bb73259a83';
import { scoreRun, describeRun } from './check.js?v=bb73259a83';
import { buildProfile, profileMismatch, pxPerCm, pxPerDegree, ESTIMATOR_NAME_RE, DEFAULT_LIVE_ESTIMATOR } from './profile.js?v=bb73259a83';
import { LiveView } from './view.js?v=bb73259a83';
import { NetMerge } from '../gaze/net-merge.js?v=bb73259a83';

const opts = readOptions();
const q0 = new URLSearchParams(location.search);
// The page as people meet it shows the camera and a Start button and goes from the dots straight to the
// typing board. Everything else (methods, camera figures, the live dot, results) is the detailed page:
// live.html?details=1, and any address that names a method, a saved calibration or an automatic run.
const SIMPLE = !(q0.has('details') || q0.has('auto') || q0.has('profile') || q0.has('estimator'));
document.body.classList.toggle('simple', SIMPLE);
const $ = (id) => document.getElementById(id);
const video = $('cam');
const clock = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A copy on a plain web host (tools/build-reach-site.sh sets this): there is no Fovea server, so nothing is
// sent anywhere and nothing is saved but the participant's own downloads.
const STATIC = !!window.FOVEA_STATIC;
// live.html?task=reach (reach.html): after the dots the page runs the centre-out reaching task with
// enforced fixation (app/src/reach) instead of the typing board.
const TASK = q0.get('task') === 'reach' ? 'reach' : null;
function reachConfig() {
  const c = {};
  const three = (n) => [{ name: 'baseline', feedback: 'veridical', cycles: n[0] }, { name: 'clamp', feedback: 'clamp', cycles: n[1] }, { name: 'aftereffect', feedback: 'none', cycles: n[2] }].filter((b) => b.cycles > 0);
  if (q0.get('demo')) c.blocks = three([1, 3, 1]);
  const cyc = (q0.get('cycles') || '').split(',').map(Number);
  if (cyc.length === 3 && cyc.every((v) => Number.isInteger(v) && v >= 0 && v <= 200) && cyc.some((v) => v > 0)) c.blocks = three(cyc);
  const cl = Number(q0.get('clamp'));
  if (q0.has('clamp') && Number.isFinite(cl) && Math.abs(cl) <= 90) { c.clampDeg = Math.abs(cl); c.clampSign = cl < 0 ? -1 : 1; }
  const fw = Number(q0.get('window'));
  if (fw >= 0.2 && fw <= 1) c.fixWindow = fw;
  if (q0.get('nofix')) c.enforce = false;
  if (q0.get('fixrule') === 'any') c.fixRule = 'any';
  return c;
}
if (TASK === 'reach') {
  const cfg = reachConfig(); const n = (cfg.blocks || [{ cycles: 3 }, { cycles: 20 }, { cycles: 3 }]).reduce((sum, b) => sum + b.cycles * 8, 0);
  document.title = 'Reaching task'; document.querySelector('h1').textContent = 'Reaching task';
  $('simpleIntro').textContent = `A reaching task with eye tracking, about ${Math.max(2, Math.round(n * 3.3 / 60 + 1.5))} minutes. Use a mouse or a trackpad. Sit as you normally do, with your whole face in the picture and light on your face, and keep your head still. Turn the camera on and press Start. First look at each dot until it moves. The camera picture stays on this computer: only numbers are kept (where the eyes and the hand were).`;
}

const EST = opts.estimator || DEFAULT_LIVE_ESTIMATOR;
// What each estimator is, in the words the page shows. Neither of the two is
// Fovea's method and the page must say so wherever a number appears: short
// names it, caveat is the sentence that follows the name.
const METHODS = {
  baseline: {
    short: 'baseline, the standard landmark method',
    caveat: 'It is the number Fovea aims to beat, not Fovea\'s own method.',
    long: 'Method running: baseline. This is the standard landmark method: MediaPipe iris and eye-corner landmarks plus head pose, fed to a ridge regression. It is the number Fovea aims to beat. It is not Fovea\'s own method, which is not built yet.',
  },
  landmark2: {
    short: 'landmark2, a landmark method',
    caveat: 'It is not Fovea\'s own method, which is not built yet.',
    long: 'Method running: landmark2. It reads MediaPipe\'s iris, eye-corner and eyelid landmarks and the head rotation, and feeds them to a ridge regression. It is a landmark method like the standard one (the baseline), put together after the first recorded session, where its error on the held-out targets was about half the baseline\'s (one person, one session). It is not Fovea\'s own method, which is not built yet. To run the baseline, open live.html?estimator=baseline.',
  },
};
METHODS.saccade = {
  short: 'eye model (saccade.js, MIT licence) with a ridge regression',
  caveat: 'It is saccade.js\'s model, not Fovea\'s own method.',
  long: 'Method running: the eye model of saccade.js (MIT licence). A small neural network reads a picture of both eyes and gives 128 numbers; a ridge regression fitted on 9 calibration dots (about 15 seconds) maps them to the screen. It needs no screen size and no distance: without them, errors are given in pixels and as a percentage of the screen width. It runs on the graphics chip (WebGPU) when the browser has one and on the processor otherwise, and the status line says which. On the two recorded sessions it was 63 px (mean error, 35 held-out targets) and 48 px (one person each, the same camera and screen, computed offline with a 19-dot calibration; 9 dots were within a few px of that), against 96 px for the landmark method on the first session. It is not Fovea\'s own method. The other methods are below.',
};
METHODS.unigaze = {
  short: 'gaze network (UniGaze-B, research licence) with a personal offset and gain',
  caveat: 'The network\'s weights are under a research, non-commercial licence: a reference, not Fovea\'s own method.',
  long: 'Method running: the gaze network. A neural network (UniGaze-B) reads the picture of your face and gives a gaze direction; the ray from your face along it meets the screen, and a personal offset and gain per axis are fitted on the calibration targets. It runs on the graphics chip: on a MacBook with an M3 it answers about 20 times a second, about 100 ms after capture. It needs Chrome with WebGPU and the model file (models/README.md). On the one recorded session it was more accurate than the landmark method (43.6 px against 96.3 px mean error on 35 held-out targets, one person, one session, computed offline). Its weights are under a research, non-commercial licence: it is a reference, not Fovea\'s own method, and not something to ship. To go back, choose Landmarks (fast) below.',
};
const methodOf = (name, description) => METHODS[name] || { short: name, caveat: 'It is not Fovea\'s own method.', long: `Method running: ${name}${description ? ` (${description})` : ''}. It is not Fovea's own method.` };

const NO_FRAMES_SETUP_MS = 6000;
const NO_FRAMES_RUNNING_MS = 3000;
const FORCED_PROFILE = q0.get('profile');
const FORCE = q0.get('force') === '1';
// A frame older than this in the live view is drawn as held, not as the present.
const STALE_DRAW_MS = 400;
// The live view says so when the head has left the range of head rotation the
// calibration covered by more than this many fitted SDs. On the head-movement
// frames of the first owner session (landmark2, saved profile) the median
// error was 108 px with the head inside the range, about 200 px from half an
// SD to three SDs outside, and 431 px beyond three. One SD was 3.6 degrees.
const HEAD_OUTSIDE_SD = 1;
const NET_MODE = EST === 'unigaze' || EST === 'saccade';
const NET_NAME = EST === 'saccade' ? 'eye model' : 'gaze network';
const CAL_PROTOCOL = EST === 'saccade' ? (TASK === 'reach' ? 'calibrate-reach-v1' : 'calibrate-saccade-v1') : 'calibrate-v1';
const AUTO = { calibrate: q0.get('calibrate') === '1', touchup: q0.get('touchup') !== '0', check: q0.get('check') !== '0', liveS: Number(q0.get('live')) > 0 ? Number(q0.get('live')) : 4, untilEnd: q0.get('until') === 'end' };

const S = {
  mode: 'setup', source: null, pipeline: null, cams: [], quality: null, lastCap: null, lastCapAt: 0, camOnAt: 0, noFramesSaid: false,
  frameClock: null, faceFailed: null, info: null, mod: null, method: methodOf(EST, null),
  profiles: [], unreadable: [], matching: [], chosen: null, profileCache: new Map(), loaded: new Map(), bad: new Map(), mismatch: [],
  tracker: null, profile: null, display: null, screen: null, ppcm: null, distanceCm: null, diagonalIn: null,
  view: null, stim: null, lastOut: null, results: [], lastTouchup: null, lastCheck: null, lastCalibration: null,
  netMerge: null, netStatus: null, netTimes: [], netDump: [],
  wake: null, delays: [], frameTimes: [], drawnI: -1, lastOutAt: 0, flash: null, flashUntil: 0, dump: [], errors: [], logN: 0, sourceEnded: false, leaving: false,
  // Tests only (hook=1): per frame, when it was captured, read, handed to the page, answered and first drawn.
  timing: q0.has('hook') ? [] : null,
};
if (q0.has('hook')) window.foveaLive = S;

function status(text, isError = false) {
  const el = $('status'); el.textContent = text; el.className = isError ? 'err' : '';
  if (isError) { S.errors.push(text); remoteLog(`ERROR ${text}`); }
}
function remoteLog(text) {
  if (!opts.auto) return;
  if (STATIC) return;
  fetch('/api/log', { method: 'POST', body: String(text).slice(0, 4000) }).catch(() => {});
}
// Automated runs are watched by a script that waits for this file.
async function reportAuto(result) {
  if (!opts.auto && !q0.has('report')) return;
  const name = `live-${opts.id || 'unnamed'}`;
  if (STATIC) return;
  try { await fetch(`/api/test/${name}`, { method: 'POST', body: JSON.stringify(result) }); } catch { /* server gone */ }
}
function noteEvent(ev) {
  if (ev.type === 'error') { S.errors.push(`${ev.where}: ${ev.message}`); remoteLog(`event error: ${ev.where}: ${ev.message}`); }
  if (ev.type === 'frame_clock') S.frameClock = ev;
  if (ev.type === 'face_model_failed' && !S.faceFailed) {
    S.faceFailed = ev.message || 'unknown error';
    if (S.mode === 'setup') status(`The face model stopped working (${S.faceFailed}). Reload the page. If it happens again, restart Chrome.`, true);
    else leave('face_model');
  }
}

// ---------------------------------------------------------------------------
// Camera and pipeline (the recorder's sequence, without a recording)

async function turnCameraOn(deviceId = null) {
  $('btnCam').disabled = true;
  let pipeline = null;
  try {
    if (S.pipeline) { const old = S.pipeline; S.pipeline = null; try { await old.stop(); } catch { old.kill(); } }
    if (S.source) { S.source.stop(); S.source = null; }
    S.lastCap = null; S.quality = null; S.lastCapAt = 0; S.camOnAt = 0; S.noFramesSaid = false; S.frameClock = null; S.faceFailed = null; S.sourceEnded = false;
    if (NET_MODE) { S.netStatus = { state: 'loading', text: `Loading the ${NET_NAME}.` }; S.netMerge = new NetMerge({ emit: onNetFrame }); S.netTimes = []; }
    $('camNote').className = 'muted';
    if (opts.video) {
      S.source = openVideoFile(opts.video, { loop: opts.loop });
      $('camNote').textContent = `Playing ${opts.video} in place of a camera.`;
    } else {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This browser gives the page no camera access. Open the page through the Fovea server (npm start) in Chrome.');
      status('Asking for the camera. If Chrome shows a question about the camera, choose Allow.');
      S.cams = await listCameras({ askPermission: true });
      if (!S.cams.length) throw Object.assign(new Error('No camera found.'), { name: 'NotFoundError' });
      const pick = deviceId ? S.cams.find((c) => c.deviceId === deviceId) : pickDefaultCamera(S.cams, opts.camera);
      fillCameraSelect($('selCam'), S.cams, pick);
      status(opts.size ? `Opening ${pick.label || 'the camera'} at ${opts.size.w} x ${opts.size.h}.` : `Opening ${pick.label || 'the camera'} at the largest size it offers.`);
      S.source = await openCamera(pick.deviceId, { size: opts.size, fps: opts.fps });
      const tried = `Sizes asked for: ${S.source.attempts.map((a) => `${a.rung} ${a.ok ? 'yes' : 'no'}`).join(', ')}. Frame rate asked for: ${S.source.fpsAsked}.`;
      $('camNote').textContent = S.source.virtual ? `This is a virtual camera. Pick the real one. ${tried}` : tried;
      S.source.track.addEventListener('ended', () => {
        if (S.mode !== 'setup') leave('camera_ended');
        else status('The camera stopped. It was unplugged, or another program took it. Click "Turn camera on" to try again.', true);
      });
    }
    status('Loading the face model.');
    const usesBand = S.mod && S.mod.default && probeUsesBand();
    pipeline = new Pipeline({
      video, options: { ...opts, estimator: null, landmarks: usesBand ? 'band' : true, gazeNet: NET_MODE ? { kind: EST, provider: q0.get('netprovider') || null } : null },
      onCap: (cap) => { S.lastCap = cap; S.lastCapAt = clock(); },
      onFrameData: NET_MODE ? onCapFrame : onFrame,
      onNet: (m) => { if (S.netMerge) S.netMerge.result(m); },
      onNetStatus: noteNetStatus,
      onQuality: (m) => { S.quality = m; },
      onEvent: noteEvent,
      // The last frames of a file are still in the face model when it ends.
      onEnded: () => { S.sourceEnded = true; setTimeout(() => { if (S.mode !== 'setup') leave('source_ended'); }, 800); },
      onDead: (what) => {
        if (S.mode !== 'setup') leave('worker_failed');
        else if (S.pipeline === pipeline) status(`The part of the page that reads the camera stopped working (${what}). Click "Restart camera", or reload the page.`, true);
      },
    });
    // Anything that fails in here is the face model or its worker, not the camera.
    try { await pipeline.init(); } catch (err) { throw Object.assign(new Error(String(err && err.message || err)), { name: 'FaceModelError' }); }
    S.camOnAt = clock();
    status('Waiting for the first picture from the camera.');
    await attachSource(video, S.source);
    S.pipeline = pipeline;
    pipeline.start(S.source);
    if (S.source.kind === 'file') {
      if (Number(q0.get('rate')) > 0) video.playbackRate = Number(q0.get('rate'));
      // A file does not wait for the model like a person at the camera does: hold it until the network has loaded
      // (or failed), so that its first seconds are not lost.
      if (NET_MODE) { const t1 = clock(); while (clock() - t1 < 120000 && (!S.netStatus || S.netStatus.state === 'loading')) await sleep(100); }
      await video.play();
    }
    status('The camera is on. Sit as you will while you use the tracker and read the notes beside the picture.');
  } catch (err) {
    const extra = err.attempts ? `\nSizes tried: ${err.attempts.map((a) => `${a.rung} ${a.ok ? 'ok' : a.error}`).join('; ')}` : '';
    status(`${cameraErrorText(err, { size: opts.size, cannot: 'the tracker cannot run' })}${extra}`, true);
    if (pipeline) pipeline.kill();
    S.pipeline = null; S.camOnAt = 0;
    if (S.source) { S.source.stop(); S.source = null; }
    video.srcObject = null;
    $('btnCam').disabled = false;
    updateButtons();
    throw err;
  }
  $('btnCam').disabled = false; $('btnCam').textContent = 'Restart camera';
}

// Does the estimator read the eye band? (An estimator says so with usesBand.)
function probeUsesBand() {
  try { return S.mod.default({ screen: null, camera: null, participant: null }).usesBand !== false; } catch { return false; }
}

// ---------------------------------------------------------------------------
// Frames

// Gaze network mode: records wait here for the network's answer (gaze/net-merge.js) and go on to the tracker in order.
function onCapFrame(f) { if (S.netMerge) S.netMerge.push(f); }
function onNetFrame(f) {
  if (f.net) {
    S.netTimes.push(clock()); if (S.netTimes.length > 90) S.netTimes.shift();
    if (q0.get('dump') && (S.mode === 'live' || S.mode === 'stimulus')) {
      const r6 = (v) => Math.round(v * 1e6) / 1e6;
      if (f.net.emb) S.netDump.push([f.i, f.t, f.srcTs ?? null, f.mediaTime ?? null, r6(f.net.w), Math.round(f.net.prepMs * 10) / 10, Math.round(f.net.inferMs * 10) / 10, Math.round(clock() * 10) / 10, ...Array.from(f.net.emb, r6)]);
      else S.netDump.push([f.i, f.t, f.srcTs ?? null, f.mediaTime ?? null, r6(f.net.pitch), r6(f.net.yaw), r6(f.net.fc[0]), r6(f.net.fc[1]), r6(f.net.fc[2]), Math.round(f.net.prepMs * 10) / 10, Math.round(f.net.inferMs * 10) / 10, Math.round(clock() * 10) / 10]);
    }
  }
  onFrame(f);
}
function noteNetStatus(m) {
  S.netStatus = { state: m.state, text: m.text, info: m.info };
  if (m.state === 'failed') {
    S.errors.push(`${NET_NAME}: ${m.text}`); remoteLog(`${NET_NAME} failed: ${m.text}`);
    if (S.mode === 'setup') status(`The ${NET_NAME} cannot run: ${m.text} Choose Landmarks (fast) below to use the landmark method.`, true);
    else leave('error', `the ${NET_NAME} stopped: ${m.text}`);
  } else if (m.state === 'ready' && S.mode === 'setup' && !$('status').classList.contains('err')) {
    status(`The ${NET_NAME} is loaded. Sit as you will while you use the tracker and read the notes beside the picture.`);
  }
  updateButtons();
}
setInterval(() => { if (S.netMerge) S.netMerge.tick(); }, 250);

function onFrame(f) {
  // The typing board reads winks and closed eyes from the face model's own eyelid figures.
  if (S.speakOn && f.blend && S.mode === 'live') S.speak.eyes(f.blend.eyeBlinkLeft, f.blend.eyeBlinkRight, clock());
  const tr = S.tracker;
  if (!tr || S.mode === 'setup') return;
  const arrived = clock();
  tr.frame(f).then((out) => {
    if (S.tracker !== tr) return;
    S.lastOut = out; S.lastOutAt = clock();
    // The reaching task takes the unfiltered point of every answered picture and does its own blink handling.
    if (S.reachOn && !S.reachFeedOff && S.mode === 'live' && !out.noFaceRun && S.view) { const g = out.corrected || out.raw; const c = g ? S.view.toCanvas(g) : null; S.reach.sample({ t: out.t, x: c ? c.x : null, y: c ? c.y : null, blink: out.blink, face: !!out.face }); }
    S.frameTimes.push(S.lastOutAt); if (S.frameTimes.length > 90) S.frameTimes.shift();
    if (S.timing && S.mode === 'live' && S.timing.length < 4000) S.timing.push({ i: f.i, t: f.t, srcTs: f.srcTs ?? null, tNow: f.tNow ?? null, tCap: f.tCap ?? null, arrived, answered: S.lastOutAt, drawn: null, faceRun: out.noFaceRun ? 0 : 1 });
    if (S.dump && q0.get('dump') && (S.mode === 'live' || S.mode === 'stimulus')) {
      const r2 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
      S.dump.push([f.i, f.t, f.mediaTime ?? null, f.srcTs ?? null, out.raw ? r2(out.raw.x) : null, out.raw ? r2(out.raw.y) : null, out.corrected ? r2(out.corrected.x) : null, out.corrected ? r2(out.corrected.y) : null,
        out.filtered ? r2(out.filtered.x) : null, out.filtered ? r2(out.filtered.y) : null, out.state, r2(out.sigma.x), r2(out.sigma.y), f.face ? 1 : 0, f.drop || 0]);
    }
  }, (err) => {
    if (S.tracker !== tr || S.estimatorFailed) return;
    S.estimatorFailed = String(err && err.message || err);
    leave('estimator_error');
  });
}

// ---------------------------------------------------------------------------
// Setup screen

function refreshQuality() {
  if (S.mode !== 'setup') return;
  const hintLines = pageHints(S.source);
  if (!S.pipeline) { setLines($('hints'), hintLines); updateButtons(); return; }
  const m = S.quality; const cap = S.lastCap;
  if (!m || !cap) {
    const waited = clock() - S.camOnAt;
    setLines($('quality'), [{ text: 'Waiting for the first frames.', level: 'note' }]);
    if (S.camOnAt && waited > NO_FRAMES_SETUP_MS && !S.noFramesSaid) {
      S.noFramesSaid = true;
      status('The camera is on but no picture arrives. Another program may be holding it, or the lid camera is covered by a system setting. Close other programs that use the camera and click "Restart camera".', true);
    }
    updateButtons(); return;
  }
  if (clock() - S.lastCapAt > NO_FRAMES_SETUP_MS && !S.noFramesSaid && !S.sourceEnded) {
    S.noFramesSaid = true;
    status('The camera stopped delivering pictures. Click "Restart camera".', true);
  }
  const tierLine = m.lines.find((l) => l.key === 'tier');
  const tierEl = $('tier'); tierEl.textContent = '';
  if (tierLine) {
    const head = /^Camera tier [^.]+\./.exec(tierLine.text);
    const b = document.createElement('b'); b.textContent = head ? head[0] : '';
    tierEl.appendChild(b); tierEl.appendChild(document.createTextNode(head ? tierLine.text.slice(head[0].length) : tierLine.text));
  }
  const lines = m.lines.filter((l) => l.key !== 'tier');
  if (m.timing.face.median !== null) lines.push({ text: `Work per frame on this computer: face model ${m.timing.face.median.toFixed(1)} ms.`, level: 'note' });
  const held = S.source && S.source.heldBack;
  if (held) lines.unshift({ text: `The camera says it can deliver ${held.reportedMax[0]} x ${held.reportedMax[1]} but refused ${held.refused[0]} x ${held.refused[1]} and gave ${held.given[0]} x ${held.given[1]}. Another tab or window in Chrome probably has this camera open at that size. Close it, then click "Restart camera".`, level: 'warn' });
  if (S.frameClock && S.frameClock.offsetSource !== 'captureTime pairs') lines.push({ text: 'The browser gave no usable capture times for this camera. Frame times are taken from the moment each frame was read, which is late by a small unknown amount. Click "Restart camera" to try again.', level: 'warn' });
  if (S.pipeline.skipped > 0) lines.push({ text: `${S.pipeline.skipped} frames were skipped because this computer could not keep up.`, level: 'warn' });
  setLines($('quality'), lines);
  setLines($('hints'), [...positionHints(cap), ...hintLines]);
  refreshProfiles();
  updateButtons();
}

// The set-up in front of the camera now, as far as it is known.
function setupNow() {
  const cap = S.lastCap;
  return {
    estimator: EST,
    cameraLabel: S.source ? S.source.label : null,
    cameraWidth: cap ? cap.w : null, cameraHeight: cap ? cap.h : null,
    screenWidth: screen.width, screenHeight: screen.height,
  };
}

// The two optional numbers of step 2: the value typed, or null when the box is
// empty or holds something that cannot be true (the limits the boxes state).
// A slip of the finger must not set the filter's scale or the degrees.
const LIMITS = { inDist: [20, 200, 'distance', 'cm'], inDiag: [5, 100, 'screen diagonal', 'inches'] };
function typedNumber(id) { const v = Number($(id).value); const [lo, hi] = LIMITS[id]; return v >= lo && v <= hi ? v : null; }
function typedOutOfRange() {
  return Object.keys(LIMITS).filter((id) => $(id).value.trim() !== '' && typedNumber(id) === null)
    .map((id) => `The ${LIMITS[id][2]} typed is not between ${LIMITS[id][0]} and ${LIMITS[id][1]} ${LIMITS[id][3]} and is not used.`).join(' ');
}

const when = (iso) => { try { return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); } catch { return iso || ''; } };
const f0 = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? 'n/a' : Number(v).toFixed(0));
const f1 = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? 'n/a' : Number(v).toFixed(1));
const f2 = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? 'n/a' : Number(v).toFixed(2));

function describeProfile(p) {
  const src = p.source && p.source.kind === 'session' ? `from the recorded session ${p.source.session}${p.source.protocol ? ` (${p.source.protocol.name})` : ''}` : 'by a calibration on this page';
  let s = `${p.name}: fitted ${when(p.createdIso)} ${src}`;
  if (p.fit && p.fit.targets) s += `, ${p.fit.targets} targets`;
  if (p.validation && p.validation.accuracyPx) s += `. On the ${p.validation.targets} targets it never saw there, its error was ${f0(p.validation.accuracyPx.mean)} px mean and ${f0(p.validation.accuracyPx.median)} px median`;
  return `${s}.`;
}

// Which saved calibrations fit this camera and this screen, and what the page
// says about it.
function refreshProfiles() {
  const now = setupNow();
  const canImport = !!S.canImport;
  // A saved calibration whose file or model turned out unusable is not offered again.
  const mine = NET_MODE && !FORCED_PROFILE ? [] : S.profiles.filter((p) => p.estimator === EST && !S.bad.has(p.name));
  const others = S.profiles.filter((p) => p.estimator !== EST);
  S.matching = S.source && S.lastCap ? mine.filter((p) => profileMismatch(p, now).length === 0) : [];
  const note = $('profNote'); const pick = $('profPick'); const sel = $('selProf');
  let chosen = null; let text;
  const scratch = 'Calibrate from scratch.';
  if (EST === 'saccade' && !FORCED_PROFILE) {
    text = 'The calibration takes about 15 seconds, as long as a touch-up would, so a saved one is not offered. It is saved as numbers all the same (data/profiles).';
  } else if (NET_MODE && !FORCED_PROFILE) {
    text = 'The gaze network has no saved calibration to offer yet (none is fitted from a recorded session). Calibrate from scratch.';
  } else if (!canImport && S.mod) {
    text = `The estimator "${EST}" cannot load a saved model, so there is no saved calibration to use. ${scratch}`;
  } else if (FORCED_PROFILE) {
    const p = S.profiles.find((q) => q.name === FORCED_PROFILE);
    if (!p) text = `No saved calibration named ${FORCED_PROFILE} (asked for in the address). ${scratch}`;
    else if (S.bad.has(p.name)) text = `The saved calibration ${p.name} (asked for in the address) cannot be used: ${S.bad.get(p.name)}. ${scratch}`;
    else if (p.estimator !== EST) text = `The saved calibration ${p.name} (asked for in the address) belongs to the estimator "${p.estimator}", and this page runs "${EST}". ${scratch}`;
    else if (!S.source || !S.lastCap) text = `Saved calibration named in the address: ${describeProfile(p)} Turn the camera on to see whether it fits this camera and this screen.`;
    else {
      const mm = profileMismatch(p, now);
      if (!mm.length) { chosen = p; text = `Saved calibration (named in the address) ${describeProfile(p)} It fits this camera (${now.cameraLabel}, ${now.cameraWidth} x ${now.cameraHeight}) and this screen (${now.screenWidth} x ${now.screenHeight}).`; }
      else if (FORCE) { chosen = p; text = `Saved calibration (named in the address, used although it does not fit) ${describeProfile(p)} Warning: ${mm.join('; ')}. Its answers may be wrong for that reason.`; }
      else text = `The saved calibration ${p.name} (asked for in the address) does not fit what is in front of the camera now: ${mm.join('; ')}. A model fitted on another camera or screen gives wrong answers here, so calibrate from scratch.`;
    }
  } else if (!mine.length) {
    text = others.length
      ? `No saved calibration for the method this page runs (${EST}). ${others.length === 1 ? 'One exists' : `${others.length} exist`} for another method (${[...new Set(others.map((p) => p.estimator))].join(', ')}). Calibrate from scratch, or fit one from a recorded session: node tools/make-profile.mjs <session id> ${EST}`
      : 'No saved calibration yet. Calibrate from scratch, or record a session on the recording page and use the link on its end screen.';
  } else if (!S.source || !S.lastCap) {
    text = `${mine.length === 1 ? 'One saved calibration' : `${mine.length} saved calibrations`} on this computer. Turn the camera on to see whether ${mine.length === 1 ? 'it fits' : 'one fits'} this camera and this screen.`;
  } else if (!S.matching.length) {
    const p = mine[0];
    text = `${mine.length === 1 ? 'A saved calibration exists' : `${mine.length} saved calibrations exist`} but ${mine.length === 1 ? 'it does' : 'none does'} not fit what is in front of the camera now. ${p.name}: ${profileMismatch(p, now).join('; ')}. A model fitted on another camera or screen gives wrong answers here, so calibrate from scratch.`;
  } else {
    chosen = S.matching.find((p) => p.name === sel.value) || S.matching[0];
    text = `Saved calibration ${describeProfile(chosen)} It fits this camera (${now.cameraLabel}, ${now.cameraWidth} x ${now.cameraHeight}) and this screen (${now.screenWidth} x ${now.screenHeight}).`;
  }
  if (S.matching.length > 1 && !FORCED_PROFILE) {
    const want = S.matching.map((p) => p.name).join('|');
    if (sel.dataset.names !== want) {
      sel.innerHTML = ''; sel.dataset.names = want;
      for (const p of S.matching) { const o = document.createElement('option'); o.value = p.name; o.textContent = `${p.name} (${when(p.createdIso)})`; sel.appendChild(o); }
      sel.value = chosen.name;
    }
    pick.style.display = '';
  } else pick.style.display = 'none';
  // Files in data/profiles that are not usable, so that a calibration that has gone missing is explained.
  const dropped = [...[...S.bad].filter(([n]) => n !== FORCED_PROFILE).map(([n, why]) => `${n} (${why})`), ...S.unreadable.map((u) => `${u.name} (${u.why})`)];
  if (dropped.length) text += ` Not usable and left out: ${dropped.join('; ')}.`;
  note.textContent = text;
  S.chosen = chosen;
  if (chosen && !S.loaded.has(chosen.name)) loadProfile(chosen.name).catch(() => {});
}

// Why a profile file cannot be used by this page's estimator, or null. The
// model is loaded into a spare estimator: importModel checks every number.
function modelProblem(profile) {
  if (!profile || typeof profile !== 'object' || profile.format !== 'fovea-profile') return 'the file is not a Fovea profile';
  if (profile.estimator !== EST) return `it belongs to the estimator "${profile.estimator}"`;
  try {
    S.mod.default({ screen: null, camera: null, participant: null }).importModel(profile.model);
    return null;
  } catch (err) { return `its model cannot be loaded (${String(err && err.message || err)})`; }
}

// Read a saved calibration and check it. A profile that fails is remembered
// in S.bad with the reason and is not offered again on this visit.
function loadProfile(name) {
  if (!S.profileCache.has(name)) {
    const p = fetch(`/profiles/${encodeURIComponent(name)}.json`).then(async (r) => {
      if (!r.ok) throw new Error(`the file could not be read (the server answered ${r.status})`);
      let profile;
      try { profile = await r.json(); } catch { throw new Error('the file is damaged (it is not valid JSON)'); }
      const why = modelProblem(profile);
      if (why) throw new Error(why);
      S.loaded.set(name, profile);
      return profile;
    });
    S.profileCache.set(name, p);
    p.catch((err) => {
      const msg = String(err && err.message || err);
      // A server that did not answer is not the file's fault: try again later.
      if (/Failed to fetch|NetworkError/i.test(msg)) S.profileCache.delete(name); else S.bad.set(name, msg);
    });
  }
  return S.profileCache.get(name);
}

// The buttons say why they cannot be pressed.
function updateButtons() {
  if (SIMPLE) { $('btnCal').textContent = 'Start'; $('btnResume').textContent = TASK === 'reach' ? 'Continue the task' : 'Continue typing'; }
  if (S.mode !== 'setup') return null;
  const q = S.quality && S.quality.summary;
  let why = null;
  if (!S.mod) why = S.modError || 'Loading the estimator.';
  else if (!S.pipeline) why = 'Turn the camera on first.';
  else if (NET_MODE && S.netStatus && S.netStatus.state === 'failed') why = `The ${NET_NAME} cannot run: ${S.netStatus.text}`;
  else if (NET_MODE && (!S.netStatus || S.netStatus.state !== 'ready')) why = `Loading the ${NET_NAME} (a few seconds).`;
  else if (!S.lastCap || !q) why = 'Waiting for the camera.';
  else if (S.sourceEnded) why = 'The video file that stands in for the camera has ended. Reload the page.';
  else if (clock() - S.lastCapAt > NO_FRAMES_SETUP_MS) why = 'The camera is not delivering pictures.';
  else if (S.faceFailed) why = 'The face model stopped working. Reload the page.';
  else if (!(q.faceSeen > 0.5)) why = 'No face is in the picture.';
  const use = $('btnUse'); const cal = $('btnCal'); const res = $('btnResume');
  use.style.display = S.chosen && S.canImport ? '' : 'none';
  // The saved calibration must have been read and checked before it can be used.
  const reading = !!S.chosen && !S.loaded.has(S.chosen.name);
  use.disabled = !!why || !S.chosen || reading;
  cal.disabled = !!why;
  cal.className = S.chosen && S.canImport ? '' : 'primary';
  res.style.display = S.tracker && S.tracker.ready ? '' : 'none';
  res.disabled = !!why;
  const note = $('startNote');
  if (why) note.textContent = why;
  else if (reading) note.textContent = 'Reading the saved calibration.';
  else {
    const dist = typedNumber('inDist') !== null; const diag = typedNumber('inDiag') !== null; const odd = typedOutOfRange();
    note.textContent = EST === 'saccade' ? `Ready.${odd ? ` ${odd}` : ''}` : `${dist && diag ? 'Ready.' : diag ? 'Ready. Without the distance, errors are given in pixels and centimetres, and in degrees only as "if your eyes were at 50, 60 or 70 cm".' : 'Ready. Without the screen diagonal, errors are given in pixels only.'}${odd ? ` ${odd}` : ''}`;
  }
  return why;
}

// ---------------------------------------------------------------------------
// Going full screen and coming back

function abortWords(reason) {
  return {
    escape: 'You pressed Escape.',
    fullscreen_exit: 'The page left full screen (Escape, or a switch to another window). The live view runs full screen so that screen positions are right.',
    hidden: 'The page was hidden (another tab, window or desktop came in front).',
    camera_ended: 'The camera stopped (unplugged, or taken by another program). Click "Turn camera on" to start again.',
    source_ended: 'The video file that stood in for the camera reached its end.',
    no_frames: 'The camera stopped delivering pictures. Click "Restart camera".',
    worker_failed: 'The part of the page that reads the camera stopped working. Click "Restart camera", or reload the page.',
    face_model: `The face model stopped working${S.faceFailed ? ` (${S.faceFailed})` : ''}. Reload the page. If it happens again, restart Chrome.`,
    estimator_error: `The estimator "${EST}" failed on a frame${S.estimatorFailed ? ` (${S.estimatorFailed})` : ''}. Reload the page.`,
    pinch: 'The page was magnified by a pinch on the trackpad, so the point would no longer be drawn where the tracker puts it. Pinch back with two fingers, or reload the page.',
    auto: 'The automatic run is over.',
    reach_done: 'The task is over.',
    api: 'The page stopped the targets.',
    error: 'The target program hit an error.',
  }[reason] || `Reason: ${reason}.`;
}
const ERROR_REASONS = new Set(['camera_ended', 'no_frames', 'worker_failed', 'face_model', 'estimator_error', 'pinch', 'error']);

async function enterFullscreen() {
  let settle = null;
  if (!opts.nofullscreen) {
    // Must happen first: the request needs the click that brought us here.
    try { await document.documentElement.requestFullscreen({ navigationUI: 'hide' }); } catch (err) {
      throw new Error(`the browser refused full screen (${err.message || err.name}). Click the button again. The live view runs full screen so that screen positions are right.`);
    }
    document.body.classList.add('running', 'stim');
    settle = await settleGeometry();
    if (!document.fullscreenElement) throw new Error('the page left full screen before the targets began. Click the button again and leave the keyboard alone until the first text screen.');
    // In full screen at 100% zoom the page is exactly as wide as the screen.
    if (Math.abs(window.innerWidth - screen.width) > 2 && !q0.has('allowzoom')) {
      throw new Error(`the page is ${window.innerWidth} px wide in full screen but the screen is ${screen.width} px wide. The browser zoom is not 100%. Press Cmd and 0, then click the button again. (If the zoom is already 100%, this check is wrong for your display: open live.html?allowzoom=1 to go on anyway.)`);
    }
  }
  if (window.visualViewport && Math.abs(window.visualViewport.scale - 1) > 0.001) {
    throw new Error(`the page is magnified (${window.visualViewport.scale.toFixed(2)} times) by a pinch on the trackpad, so targets would not be where the page thinks they are. Pinch back with two fingers until the page stops shrinking, or reload the page, then click the button again.`);
  }
  document.body.classList.add('running', 'stim');
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  try { if (navigator.wakeLock) S.wake = await navigator.wakeLock.request('screen'); } catch { S.wake = null; }
  return settle;
}

function showCanvas(which) {
  document.body.classList.toggle('stim', which === 'stim');
  document.body.classList.toggle('live', which === 'live');
}

// Back to the setup screen, whatever was going on. Safe to call twice.
async function leave(reason, message = null) {
  closeSpeak(); closeReach();
  if (S.mode === 'setup' || S.leaving) return;
  S.leaving = true;
  const was = S.mode;
  S.mode = 'setup';
  if (S.stim) { try { S.stim.abort(reason === 'escape' ? 'api' : reason); } catch { /* already over */ } S.stim = null; }
  if (S.tracker) S.tracker.stopCollect();
  if (S.wake) { S.wake.release().catch(() => {}); S.wake = null; }
  document.body.classList.remove('running', 'stim', 'live');
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  const isError = !!message || ERROR_REASONS.has(reason);
  const cameraGone = ['camera_ended', 'worker_failed', 'no_frames', 'face_model'].includes(reason);
  if (cameraGone) {
    if (S.pipeline) { S.pipeline.kill(); S.pipeline = null; }
    if (S.source) { S.source.stop(); S.source = null; }
    video.srcObject = null; video.removeAttribute('src');
    S.lastCap = null; S.quality = null; S.camOnAt = 0;
    $('btnCam').textContent = 'Turn camera on';
    setLines($('quality'), [{ text: 'The camera is off.', level: 'note' }]); $('tier').textContent = '';
  }
  const said = message || abortWords(reason);
  const tail = was === 'stimulus' && reason !== 'auto' ? ' The targets that were running were not finished and their result is not kept.' : '';
  status(isError ? `${message ? `Could not go on: ${said}` : said}${tail}` : `${said}${tail}${S.results.length ? ' The results are below.' : ''}`, isError);
  showResults();
  showReachResult();
  S.leaving = false;
  updateButtons();
  await finishDump();
  await reportAuto({ ok: !isError, reason, message: message || null, results: S.results, errors: S.errors.slice(-20), frames: S.tracker ? S.tracker.frames : 0, dumped: S.dumped || 0 });
}

// ---------------------------------------------------------------------------
// Targets: touch-up, check, calibration

const protocolCache = new Map();
function loadProtocol(name) {
  if (!protocolCache.has(name)) {
    protocolCache.set(name, fetch(new URL(`../../protocols/live/${name}.json`, import.meta.url)).then((res) => {
      if (!res.ok) throw new Error(`could not load the protocol ${name} (${res.status})`);
      return res.json();
    }));
  }
  return protocolCache.get(name);
}

// Show a protocol and gather the tracker's rows while it runs. Rejects with
// {reason} when the targets are stopped early.
async function runStimulus(protocol, kind) {
  // The page may have left (a camera failure, a hidden tab) while the caller was waiting for something.
  if (S.mode !== 'starting' && S.mode !== 'live') throw Object.assign(new Error('stopped'), { reason: 'api' });
  S.mode = 'stimulus'; showCanvas('stim');
  const tr = S.tracker;
  tr.collect(kind);
  const events = [];
  S.stim = new Stimulus({
    canvas: $('stage'), protocol, clock,
    onLog: (rec) => tr.stim(rec),
    onEvent: (ev) => { events.push(ev); },
    timeScale: opts.timeScale, autoAdvance: opts.auto,
  });
  const stim = S.stim;
  let summary;
  try { summary = await stim.run(); } catch (err) {
    if (S.stim === stim) S.stim = null;
    throw Object.assign(new Error(String(err && err.message || err)), { reason: String(err && err.reason || 'error'), cause: err });
  }
  if (S.stim === stim) S.stim = null;
  // Frames taken during the last hold are still on their way through the
  // face model: wait for them before the rows are closed.
  await sleep(250);
  await tr.chain;
  if (S.mode !== 'stimulus') throw Object.assign(new Error('stopped'), { reason: 'api' });
  const geometry = (events.find((e) => e.type === 'block_start') || {}).geometry || null;
  return { rows: tr.stopCollect(), seed: summary.seed, elapsedMs: summary.elapsedMs, geometry };
}

function stamp() {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
const clockTime = () => new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

// What every result file says about the set-up. Numbers and names only.
function logBase(kind, run) {
  const q = S.quality && S.quality.summary;
  const tr = S.tracker;
  const id = `${opts.id ? `${opts.id}-` : ''}${stamp()}-${kind}-${String(++S.logN).padStart(2, '0')}`;
  return {
    kind, id, whenIso: new Date().toISOString(), time: clockTime(), page: 'live.html', commit: S.info ? S.info.commit : null,
    estimator: EST, method: S.method.short,
    net: NET_MODE && S.netMerge ? { ...S.netMerge.stats(), status: S.netStatus ? S.netStatus.info || S.netStatus.state : null } : undefined,
    profile: S.profile ? { name: S.profile.name, createdIso: S.profile.createdIso, source: S.profile.source ? { kind: S.profile.source.kind, session: S.profile.source.session ?? null } : null } : null,
    protocol: run ? { name: run.protocol.name, version: run.protocol.version, seed: run.seed, timeScale: opts.timeScale, autoAdvance: opts.auto, elapsedMs: Math.round(run.elapsedMs) } : null,
    camera: {
      kind: S.source ? S.source.kind : null, label: S.source ? S.source.label : null,
      width: q ? q.width : null, height: q ? q.height : null, fps: q ? (q.camera ? q.camera.fps : (q.rate ? q.rate.fps : null)) : null, irisPx: q ? q.irisPx : null,
    },
    screen: { ...screenInfo(), diagonalIn: S.diagonalIn, distanceCm: S.distanceCm, pxPerCm: S.ppcm, stimulusArea: S.display ? { width: S.display.cssW, height: S.display.cssH, originX: S.display.originX, originY: S.display.originY, rule: S.display.originRule } : null },
    filter: tr ? { ...tr.filterInfo(), distanceUsedCm: S.distanceCm || ASSUMED_DISTANCE_CM, distanceAssumed: !S.distanceCm, pxPerCmAssumed: !S.ppcm } : null,
    test: !!(opts.auto || opts.video || opts.timeScale !== 1) || undefined,
  };
}

async function saveLog(res) {
  try {
    if (STATIC) return;
    const r = await fetch(`/api/live/${encodeURIComponent(res.id)}`, { method: 'POST', body: JSON.stringify(res) });
    res.savedAs = r.ok ? (await r.json()).path : null;
    if (!r.ok) res.saveError = `the server refused it (${r.status})`;
  } catch { res.savedAs = null; res.saveError = 'the server did not answer'; }
}

async function runTouchup({ intro }) {
  const proto = await loadProtocol('touchup-v1');
  const protocol = intro ? proto : { ...proto, blocks: proto.blocks.filter((b) => b.kind !== 'instruction') };
  const run = await runStimulus(protocol, 'touchup');
  const c = touchupFromRows(run.rows, { sigmaPx: sigmaFromProfile(S.profile), pxPerCm: S.ppcm, screen: { width: S.display.cssW, height: S.display.cssH } });
  const had = !!S.tracker.correction;
  if (c.ok) S.tracker.setCorrection(c);
  const res = { ...logBase('touchup', { ...run, protocol }), ok: c.ok, reason: c.reason, kept: c.ok ? null : (had ? 'the correction of the touch-up before this one stays in use' : 'no correction is in use'), correction: c };
  S.results.push(res); S.lastTouchup = res;
  if (c.ok) S.lastCheck = null; // an earlier check measured the correction that was in use then
  await saveLog(res);
  return res;
}

async function runCheck() {
  const protocol = await loadProtocol('check-v1');
  const run = await runStimulus(protocol, 'check');
  const score = scoreRun(run.rows, S.scoreScreen, 'validation');
  const c = S.tracker.correction;
  const res = {
    ...logBase('check', { ...run, protocol }), ok: score.ok, reason: score.reason,
    correctionInUse: c ? { x: { offset: c.x.offset, gain: c.x.gain, pivot: c.x.pivot }, y: { offset: c.y.offset, gain: c.y.gain, pivot: c.y.pivot } } : null,
    score, words: describeRun(score),
  };
  S.results.push(res); S.lastCheck = res;
  await saveLog(res);
  return res;
}

async function runCalibration() {
  const protocol = await loadProtocol(CAL_PROTOCOL);
  S.tracker.beginCalibration();
  const run = await runStimulus(protocol, 'calibration');
  const fits = await S.tracker.endCalibration();
  const last = fits[fits.length - 1];
  const info = last ? last.info : null;
  if (!last || !info || info.ok === false) {
    const why = info && info.reason ? info.reason : 'no calibration sample was gathered';
    throw Object.assign(new Error(`the calibration could not be fitted (${why}${info && info.samples !== undefined ? `: ${info.samples} settled samples on ${info.targets} targets` : ''}). Your face must be in the picture and your eyes open while the targets are shown.`), { reason: 'error' });
  }
  // The 9-dot calibration has no held-out targets (every second counts): V measures the error.
  const held = protocol.blocks.some((b) => b.role === 'validation');
  const score = held ? scoreRun(run.rows, S.scoreScreen, 'validation') : { ok: false, reason: 'this calibration has no held-out targets; its own leave-one-dot-out figure is above, and V measures the error', targets: [] };
  const q = S.quality && S.quality.summary;
  let profile = null; let saveError = null;
  try {
    profile = buildProfile({
      name: `${opts.id ? `${opts.id}-` : ''}live-${stamp()}-${EST}`, estimatorName: EST, est: S.tracker.est, fit: info,
      source: { kind: 'live', session: null, protocol: { name: protocol.name, version: protocol.version }, samples: last.samples, note: 'fitted on the live page from the calibration-role blocks of this protocol. No sample of its validation block was used.' },
      screen: { width: screen.width, height: screen.height, innerWidth: S.display.cssW, innerHeight: S.display.cssH, originX: S.display.originX, originY: S.display.originY, devicePixelRatio: window.devicePixelRatio, diagonalIn: S.diagonalIn, distanceCm: S.distanceCm },
      camera: { label: S.source ? S.source.label : null, width: q ? q.width : null, height: q ? q.height : null, fps: q ? (q.camera ? q.camera.fps : (q.rate ? q.rate.fps : null)) : null },
      validation: score.ok ? { targets: score.targetsShown, targetsScored: score.targetsScored, lossFraction: score.lossFraction, accuracyPx: { mean: score.px.mean, median: score.px.median }, accuracyXPx: score.px.horizontal, accuracyYPx: score.px.vertical, sdPx: score.px.sdRaw, rmsS2SPx: score.px.s2sRaw, blocks: [] } : null,
    });
    const r = STATIC ? { ok: false, status: 'static' } : await fetch(`/api/profiles/${encodeURIComponent(profile.name)}`, { method: 'POST', body: JSON.stringify(profile) });
    if (STATIC) { /* nothing is kept between visits */ } else if (r.ok) { profile.name = (await r.json()).name; S.profileCache.set(profile.name, Promise.resolve(profile)); refreshProfileList(); } else saveError = `the server refused the profile (${r.status})`;
  } catch (err) { saveError = String(err && err.message || err); }
  S.profile = profile; S.tracker.profile = profile;
  const res = { ...logBase('calibration', { ...run, protocol }), ok: true, fit: { ...info, features: undefined }, fits: fits.length, score, words: held ? describeRun(score) : `Fitted on ${info.samples} settled samples of ${info.targets} dots; leaving each dot out in turn, the mean error on the dot was ${info.crossValidatedErrorPx} px.`, profileSaved: profile && !saveError ? profile.name : null, profileError: saveError };
  S.results.push(res); S.lastCalibration = res; S.lastTouchup = null; S.lastCheck = null;
  await saveLog(res);
  return res;
}

// ---------------------------------------------------------------------------
// The live view

function median(a) { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; }

function typicalError() {
  if (S.lastCheck && S.lastCheck.ok) return { px: S.lastCheck.score.px.median, what: 'the median of the last check' };
  if (S.lastTouchup && S.lastTouchup.ok && S.lastTouchup.correction.residual.looPx) return { px: S.lastTouchup.correction.residual.looPx.median, what: 'the touch-up\'s leave-one-out median; V measures it properly' };
  if (S.lastCalibration && S.lastCalibration.score.ok) return { px: S.lastCalibration.score.px.median, what: 'the median on the calibration\'s five held-out targets; V measures it on nine' };
  if (S.lastCalibration && S.lastCalibration.fit && S.lastCalibration.fit.crossValidatedErrorPx > 0 && !S.lastCalibration.score.ok) return { px: S.lastCalibration.fit.crossValidatedErrorPx, what: 'the calibration\'s leave-one-dot-out mean; V measures it properly' };
  if (S.profile && S.profile.validation && S.profile.validation.accuracyPx) return { px: S.profile.validation.accuracyPx.median, what: 'the saved calibration\'s own held-out median when it was fitted; V measures it now' };
  return null;
}

function touchupWords(t, bare = false) {
  const c = t.correction;
  const head = bare ? '' : `Touch-up at ${t.time}: `;
  const cap = (text) => (bare ? text.charAt(0).toUpperCase() + text.slice(1) : text);
  if (!t.ok) return `${head}${cap('no correction was made')}: ${t.reason}; ${t.kept}.`;
  const ax = (a, word) => (a.model === 'none' ? null : `${f0(Math.abs(a.offset))} px ${a.offset < 0 ? word[0] : word[1]}${a.model === 'gain' ? ` with a gain of ${f2(a.gain)}` : ''}`);
  const parts = [ax(c.x, ['to the left', 'to the right']), ax(c.y, ['up', 'down'])].filter(Boolean);
  const r = c.residual;
  const rej = c.targets.filter((q) => q.rejected).length;
  const used = `${c.targetsUsed} of ${c.targets.length} targets used${rej ? ` (${rej} left out)` : ''}`;
  if (!parts.length) return `${head}${cap('nothing to correct')}. The calibration predicted the targets no worse without a correction (${f0(r.beforePx.mean)} px mean error on them); ${used}.`;
  return `${head}${cap('answers moved')} ${parts.join(' and ')}. On its own targets the mean error was ${f0(r.beforePx.mean)} px before and ${f0(r.afterPx.mean)} px after, and ${f0(r.looPx ? r.looPx.mean : null)} px when each target is corrected by the others (the honest figure); ${used}.`;
}

// A result in one short line for the live view (the full sentences are in the
// table on the setup screen).
function shortRun(res) {
  const sc = res.score;
  if (!sc.ok) return `no result (${sc.reason})`;
  const p = sc.px;
  let t = `mean error ${f0(p.mean)} px, median ${f0(p.median)} px`;
  if (sc.cm) t += ` (${f1(sc.cm.mean)} and ${f1(sc.cm.median)} cm`;
  if (sc.deg) t += `; ${f1(sc.deg.mean)} and ${f1(sc.deg.median)} degrees at ${sc.distanceCm} cm)`;
  else if (sc.degIf) t += `; median ${sc.degIf.map((d) => f1(d.median)).join(' / ')} degrees if at ${sc.degIf.map((d) => d.distanceCm).join(' / ')} cm)`;
  else if (sc.cm) t += ')';
  return `${t}. Steadiness in a fixation (SD) ${f0(p.sdRaw)} px unfiltered, ${f0(p.sdFiltered)} px filtered. ${sc.targetsScored} of ${sc.targetsShown} targets.`;
}

function shortTouchup(t) {
  const c = t.correction;
  if (!t.ok) return `Touch-up ${t.time}: no correction (${t.reason}).`;
  const ax = (a, word) => (a.model === 'none' ? null : `${f0(Math.abs(a.offset))} px ${a.offset < 0 ? word[0] : word[1]}${a.model === 'gain' ? `, gain ${f2(a.gain)}` : ''}`);
  const parts = [ax(c.x, ['left', 'right']), ax(c.y, ['up', 'down'])].filter(Boolean);
  const r = c.residual;
  if (!parts.length) return `Touch-up ${t.time}: nothing to correct (${f0(r.beforePx.mean)} px mean error on its ${c.targetsUsed} targets, no better with a correction).`;
  return `Touch-up ${t.time}: answers moved ${parts.join(' and ')}. Mean error on its ${c.targetsUsed} targets: ${f0(r.beforePx.mean)} px before, ${f0(r.looPx ? r.looPx.mean : null)} px leave-one-out.`;
}

function infoLines() {
  const lines = [`Method: ${S.method.short}. ${S.method.caveat}`];
  if (S.mismatch.length) lines.push(`Warning: this calibration does not fit the set-up in front of the camera (${S.mismatch.join('; ')}). Its answers may be wrong.`);
  let cal = S.profile ? `Calibration: ${S.profile.name}${S.lastCalibration ? ' (fitted on this page just now)' : ' (saved)'}.` : '';
  if (S.lastCalibration && S.lastCalibration.score.ok) cal += ` On its five held-out targets: ${shortRun(S.lastCalibration)}`;
  else if (S.lastCalibration && S.lastCalibration.fit.crossValidatedErrorPx > 0) cal += ` Leaving each of its ${S.lastCalibration.fit.targets} dots out in turn, the mean error on the dot was ${f0(S.lastCalibration.fit.crossValidatedErrorPx)} px${S.ppcm ? ` (${f1(S.lastCalibration.fit.crossValidatedErrorPx / S.ppcm)} cm)` : ''}, ${f1(100 * S.lastCalibration.fit.crossValidatedErrorPx / screen.width)}% of the screen width.`;
  if (S.lastTouchup) cal += ` ${shortTouchup(S.lastTouchup)}`;
  if (cal) lines.push(cal.trim());
  if (S.lastCheck) lines.push(`Check ${S.lastCheck.time}, nine held-out targets: ${shortRun(S.lastCheck)}`);
  const te = typicalError();
  lines.push(`Ring: the filtered point, sized by the filter's 1-sigma noise uncertainty (not calibration error).${te ? ` Dashed circle: typical error, ${f0(te.px)} px (${te.what}).` : ''} White dot: the unfiltered point.`);
  const out = S.lastOut;
  if (out && out.outside && out.outside.worst > HEAD_OUTSIDE_SD) lines.push(`Your head is outside the range the calibration covered (${out.outside.name}). Expect a larger error until you sit as you did then, or press C.`);
  return lines;
}

function statusLine() {
  const out = S.lastOut;
  const ft = S.frameTimes;
  const fps = ft.length > 5 ? 1000 * (ft.length - 1) / (ft[ft.length - 1] - ft[0]) : null;
  const delay = median(S.delays);
  const state = !out ? 'waiting for the first frame' : out.state === 'lost' ? (out.face ? 'lost (no answer)' : 'lost (no face)') : out.state;
  const src = S.source && S.source.kind === 'file' ? 'frame to draw' : 'capture to draw';
  if (NET_MODE) {
    const nt = S.netTimes;
    const aps = nt.length > 5 ? 1000 * (nt.length - 1) / (nt[nt.length - 1] - nt[0]) : null;
    const st = S.netMerge ? S.netMerge.stats() : null;
    const prov = EST === 'saccade' && S.netStatus && S.netStatus.info && S.netStatus.info.provider ? ` on ${S.netStatus.info.provider === 'webgpu' ? 'WebGPU' : 'WASM'}` : '';
    return `${aps ? aps.toFixed(1) : 'n/a'} answers per second   ${src} ${delay !== null ? `${delay.toFixed(0)} ms` : 'n/a'}   ${state}   ${NET_NAME}${prov}${st ? `   ${st.skippedBusy + st.replaced} frames skipped` : ''}`;
  }
  return `${fps ? fps.toFixed(1) : 'n/a'} frames per second   ${src} ${delay !== null ? `${delay.toFixed(0)} ms` : 'n/a'}   ${state}   ${EST}`;
}

function drawLoop() {
  if (S.mode === 'live' && S.view) {
    const out = S.lastOut; const now = clock();
    if (out && out.i !== S.drawnI && !out.noFaceRun) { S.drawnI = out.i; S.delays.push(now - out.t); if (S.delays.length > 60) S.delays.shift(); }
    if (S.timing && out) { const q = S.timing[S.timing.length - 1]; if (q && q.i === out.i && q.drawn === null) q.drawn = now; }
    // No answer for a while (the camera or the face model has stalled): the point on the screen is old.
    const sinceMs = out && S.lastOutAt ? now - S.lastOutAt : 0;
    const te = typicalError();
    const shown = {
      out, staleMs: sinceMs > STALE_DRAW_MS ? sinceMs : 0, typicalErrorPx: te ? te.px : 0, info: infoLines(), status: statusLine(),
      keys: 'T type with your eyes    V accuracy check (20 s)    C touch-up (15 s)    R unfiltered point    Esc leave',
      flash: now < S.flashUntil ? S.flash : null,
    };
    if (!S.reachOn) S.view.draw(shown); // the task covers the live view
    S.lastDraw = shown; // what is on the screen, for the tests
    // The eye typing board lies over the live view and gets the same filtered point.
    if (S.speakOn && out && out.filtered && sinceMs < 400) { const p = S.view.toCanvas(out.filtered); S.speak.gaze(p.x, p.y, now); }
  }
  requestAnimationFrame(drawLoop);
}

function enterLive() {
  // Full screen can end in the moment between the last target and the live
  // view (Escape pressed just then). The live view never runs outside it.
  if (!opts.nofullscreen && !document.fullscreenElement) { leave('fullscreen_exit'); return; }
  S.mode = 'live';
  showCanvas('live'); // the canvas must be laid out before it can be measured
  S.view.layout();
  S.drawnI = -1; S.delays = [];
  if (TASK === 'reach') openReach(); else if (SIMPLE) openSpeak();
}

// The eye typing board (app/src/speak) over the live view. On the detailed page key T opens and closes it;
// on the plain page it opens by itself after the dots and stays.
async function openSpeak() {
  if (S.mode !== 'live' || S.speakOn) return;
  if (!S.speak) {
    const [{ createBoard }, lexicon] = await Promise.all([import('../speak/board.js?v=bb73259a83'), fetch(new URL('../speak/lexicon.json', import.meta.url)).then((r) => r.json())]);
    if (!S.speak) S.speak = createBoard({ root: $('speak'), lexicon, voice: !q0.get('mute'), leaveHint: SIMPLE ? 'Press Escape to stop.' : 'Press T to leave.' });
  }
  if (S.mode !== 'live') return;
  $('speak').hidden = false; S.speak.layout(); S.speakOn = true;
}
async function toggleSpeak() {
  if (S.mode !== 'live' || S.busy || SIMPLE) return;
  if (S.speakOn) closeSpeak(); else await openSpeak();
}
function closeSpeak() { S.speakOn = false; const el = $('speak'); if (el) el.hidden = true; }

// The reaching task (app/src/reach) over the live view. It asks for a new calibration itself when its
// own checks say the tracker has slipped, and hands back its data when it is over.
async function openReach() {
  if (S.mode !== 'live' || S.reachOn) return;
  if (!S.reach) {
    const { createReach } = await import('../reach/task.js?v=bb73259a83');
    if (!S.reach) {
      S.reach = createReach({
        root: $('reach'), config: reachConfig(), seed: q0.has('seed') ? Number(q0.get('seed')) : null, id: q0.get('id') || q0.get('PROLIFIC_PID') || null,
        lock: !q0.get('nolock'), mute: !!q0.get('mute'), showGaze: !!(q0.get('showgaze') || q0.get('gaze')),
        onRecalibrate: () => { S.reachOn = false; S.reach.close(false); S.reachRecal = true; fromLive(runCalibration); },
        onEnd: () => { leave('reach_done'); },
      });
    }
  }
  if (S.mode !== 'live') return;
  S.reach.open(); S.reachOn = true;
  if (S.reachRecal) { S.reachRecal = false; S.reach.recalibrated(); }
}
function closeReach() { S.reachOn = false; if (S.reach) S.reach.close(); }
// Back on the page: what was done, and the data to keep. With the local server the numbers are also written to data/bench.
async function showReachResult() {
  const box = $('reachOut');
  if (!box || !S.reach || !S.reach.core()) return;
  const res = S.reach.result(); const s = res.json.summary;
  if (!res.json.trials.length && !res.json.lookCheck) return;
  const name = `reach-${res.json.id ? `${String(res.json.id).replace(/[^A-Za-z0-9_-]/g, '')}-` : ''}${stamp()}`;
  const stopped = s.attempts - s.completed;
  const lines = [`${s.ended === 'finished' ? 'The task is finished' : s.ended === 'tracking_failed' ? 'The task ended early because the eye tracking did not work well enough' : 'The task was left before the end'}: ${s.completed} of ${s.planned} reaches made.`,
    `${stopped} ${stopped === 1 ? 'trial was' : 'trials were'} stopped and given again (${s.stopped.eyesMoved} because the eyes left the middle, ${s.stopped.eyesNotSeen + s.stopped.eyesClosed} because the eyes were shut or not seen, ${s.stopped.noMovement + s.stopped.noReach} because the hand did not move).`];
  if (s.lookCheckPassed === false) lines.push('The check at the start (looking at four dots) was not passed: on this computer a look at the target may go unnoticed.');
  box.textContent = '';
  const h = document.createElement('h2'); h.textContent = 'Your data'; box.appendChild(h);
  for (const l of lines) { const p = document.createElement('p'); p.textContent = l; box.appendChild(p); }
  const p = document.createElement('p');
  for (const [label, text, type, ext] of [['Download everything (JSON)', JSON.stringify(res.json), 'application/json', 'json'], ['Download the trial table (CSV)', res.csv, 'text/csv', 'csv']]) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = `${name}.${ext}`; a.textContent = label; a.style.marginRight = '18px'; p.appendChild(a);
  }
  box.appendChild(p); box.style.display = 'block';
  if (STATIC) return;
  S.reachSaved = S.reachSaved || new Set();
  if (S.reachSaved.has(res.json.trials.length)) return;
  S.reachSaved.add(res.json.trials.length);
  try {
    const r = await fetch(`/api/bench/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'bench', ...res.json }) });
    if (r.ok) { const q = document.createElement('p'); q.className = 'muted'; q.textContent = `Also saved on this computer as data/bench/${name}.json.`; box.appendChild(q); }
  } catch { /* no local server: the downloads are the copy */ }
}

// A key in the live view started a run of targets.
async function fromLive(fn) {
  if (S.mode !== 'live' || S.busy) return;
  S.busy = true;
  try {
    await fn();
    if (S.mode === 'stimulus') enterLive();
  } catch (err) {
    if (err && err.reason && err.reason !== 'error') await leave(err.reason);
    else await leave('error', String(err && err.message || err));
  } finally { S.busy = false; }
}

// The buttons. kind: 'touchup' (saved calibration, then a touch-up),
// 'profile' (saved calibration as it is: automatic runs only), 'calibrate',
// 'resume'.
async function start(kind) {
  if (S.mode !== 'setup' || updateButtons()) return;
  S.mode = 'starting';
  for (const id of ['btnUse', 'btnCal', 'btnResume']) $(id).disabled = true;
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  // The page can leave while this function waits (the camera stops, the tab is
  // hidden). It must then not carry on into the targets.
  const gone = () => { if (S.mode !== 'starting') throw Object.assign(new Error('stopped'), { reason: 'api' }); };
  try {
    await enterFullscreen();
    gone();
    S.distanceCm = opts.distanceCm ?? typedNumber('inDist');
    S.diagonalIn = opts.diagonalIn ?? typedNumber('inDiag');
    try {
      if (S.diagonalIn) localStorage.setItem('fovea.diagonalIn', String(S.diagonalIn));
      if (S.distanceCm) localStorage.setItem('fovea.distanceCm', String(S.distanceCm)); else localStorage.removeItem('fovea.distanceCm');
    } catch { /* storage is off */ }
    S.display = readDisplayGeometry($('stage'));
    S.scoreScreen = { width: screen.width, height: screen.height, diagonalIn: S.diagonalIn, distanceCm: S.distanceCm };
    S.ppcm = pxPerCm(S.scoreScreen);
    const ppd = pxPerDegree(S.ppcm || ASSUMED_PX_PER_CM, S.distanceCm || ASSUMED_DISTANCE_CM);
    S.view = S.view || new LiveView($('view'));
    S.estimatorFailed = null;
    if (kind !== 'resume') {
      const q = S.quality && S.quality.summary;
      const est = S.mod.default({
        screen: { ...screenInfo(), distanceCm: S.distanceCm, diagonalIn: S.diagonalIn },
        camera: { kind: S.source.kind, label: S.source.label, settings: S.source.settings, delivered: q ? { width: q.width, height: q.height } : null },
        participant: { vision: null, distanceCm: S.distanceCm, screenDiagonalIn: S.diagonalIn },
      });
      S.tracker = new LiveTracker({ estimator: est, estimatorName: EST, features: S.mod.features || null, screen: { ...screenInfo(), distanceCm: S.distanceCm, diagonalIn: S.diagonalIn }, pxPerDegree: ppd });
      S.lastOut = null; S.lastTouchup = null; S.lastCheck = null; S.lastCalibration = null; S.profile = null; S.mismatch = [];
    } else {
      S.tracker.setPxPerDegree(ppd);
      // The camera may have been changed on the setup screen since the calibration was put to use.
      S.mismatch = S.profile ? profileMismatch(S.profile, setupNow()) : [];
    }
    if (kind === 'touchup' || kind === 'profile') {
      if (!S.chosen) throw new Error('there is no saved calibration to use');
      const name = S.chosen.name;
      let profile = S.loaded.get(name);
      if (!profile) {
        try { profile = await loadProfile(name); } catch (err) { throw new Error(`the saved calibration ${name} cannot be used: ${String(err && err.message || err)}`); }
        gone();
      }
      S.tracker.useProfile(profile); S.profile = profile;
      // A calibration forced in the address (force=1) can differ from the set-up: the live view then says so.
      S.mismatch = profileMismatch(profile, setupNow());
      if (kind === 'touchup') await runTouchup({ intro: true });
    } else if (kind === 'calibrate') {
      await runCalibration();
    }
    // The page may have left while a result was being saved (the camera stopped, a pinch): it has said why.
    if (S.mode !== 'starting' && S.mode !== 'stimulus') return;
    enterLive();
    if (opts.auto && S.mode === 'live') autoLive();
  } catch (err) {
    const reason = err && err.reason;
    if (S.mode === 'starting' || S.mode === 'stimulus') {
      if (reason && reason !== 'error') await leave(reason);
      else await leave('error', String(err && err.message || err));
    } else if (S.mode === 'setup') {
      // The page had already left and said why. Nothing of this start may stay on the screen.
      document.body.classList.remove('running', 'stim', 'live');
      if (S.wake) { S.wake.release().catch(() => {}); S.wake = null; }
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      updateButtons();
    }
  }
}

// An automatic run (tests): a few seconds of live view, a check, and out.
async function autoLive() {
  if (AUTO.untilEnd) return; // the end of the video file ends the run
  await sleep(AUTO.liveS * 1000);
  if (S.mode !== 'live') return;
  if (AUTO.check) { await fromLive(runCheck); await sleep(1500); }
  if (S.mode === 'live') await leave('auto');
}

async function finishDump() {
  if (STATIC) return;
  const name = q0.get('dump');
  if (name && S.netDump.length) {
    const nb = {
      what: EST === 'saccade' ? 'the eye model\'s answer per frame, as the page got it (usability weight, then the 128 numbers)' : 'the gaze network\'s answer per frame, as the page got it (radians, camera frame; face centre in mm)',
      columns: EST === 'saccade' ? ['i', 't', 'srcTs', 'mediaTime', 'w', 'prepMs', 'inferMs', 'handedOnAt', ...Array.from({ length: 128 }, (_, k) => `e${k}`)] : ['i', 't', 'srcTs', 'mediaTime', 'pitch', 'yaw', 'fcX', 'fcY', 'fcZ', 'prepMs', 'inferMs', 'handedOnAt'],
      stats: S.netMerge ? S.netMerge.stats() : null, status: S.netStatus, rows: S.netDump,
    };
    S.netDump = [];
    try { await fetch(`/api/test/${encodeURIComponent(name)}-net`, { method: 'POST', body: JSON.stringify(nb) }); } catch { /* server gone */ }
  }
  if (!name || !S.dump.length) return;
  const body = {
    what: 'answers of the live page per frame', columns: ['i', 't', 'mediaTime', 'srcTs', 'rawX', 'rawY', 'correctedX', 'correctedY', 'filteredX', 'filteredY', 'state', 'sigmaX', 'sigmaY', 'face', 'drop'],
    estimator: EST, profile: S.profile ? S.profile.name : null, source: S.source ? S.source.label : (opts.video ? `file:${opts.video}` : null),
    filter: S.tracker ? S.tracker.filterInfo() : null, skippedByPage: S.pipeline ? S.pipeline.skipped : null, rows: S.dump,
  };
  S.dumped = (S.dumped || 0) + S.dump.length;
  S.dump = [];
  try { await fetch(`/api/test/${encodeURIComponent(name)}`, { method: 'POST', body: JSON.stringify(body) }); } catch { /* server gone */ }
}

// ---------------------------------------------------------------------------
// Results on the setup screen

function showResults() {
  const box = $('resultList'); box.innerHTML = '';
  $('results').style.display = S.results.length ? '' : 'none';
  const px = (v) => `${f0(v)} px${S.ppcm && v !== null && v !== undefined ? ` (${f1(v / S.ppcm)} cm)` : ''}`;
  for (const r of [...S.results].reverse()) {
    const h = document.createElement('h3');
    h.textContent = `${{ check: 'Accuracy check', touchup: 'Touch-up', calibration: 'Calibration from scratch' }[r.kind]} at ${r.time}`;
    box.appendChild(h);
    const t = document.createElement('table'); const rows = [];
    rows.push(['Method', `${S.method.short}. ${S.method.caveat}`]);
    if (r.profile) rows.push(['Calibration', r.profile.name]);
    if (r.kind === 'check' || r.kind === 'calibration') {
      const s = r.score;
      if (r.kind === 'calibration') {
        rows.push(['Fitted on', `${r.fit.samples} settled samples on ${r.fit.targets} targets`]);
        rows.push(['Its own cross-validated error', px(r.fit.crossValidatedErrorPx)]);
        rows.push(['Saved as', r.profileSaved ? `data/profiles/${r.profileSaved}.json` : `not saved: ${r.profileError || 'the estimator cannot save its model'}`]);
      }
      if (!s.ok) rows.push([r.kind === 'check' ? 'Result' : 'Held-out targets', `none: ${s.reason}`]);
      else {
        const label = r.kind === 'check' ? 'nine held-out targets' : 'five held-out targets';
        rows.push([`Error on ${label}, mean`, px(s.px.mean)]);
        rows.push([`Error on ${label}, median`, px(s.px.median)]);
        if (s.pctWidth) rows.push(['As a percentage of the screen width', `mean ${f2(s.pctWidth.mean)}%, median ${f2(s.pctWidth.median)}%`]);
        rows.push(['Horizontal and vertical part', `${f0(s.px.horizontal)} px and ${f0(s.px.vertical)} px`]);
        if (s.deg) rows.push([`In degrees at ${s.distanceCm} cm`, `mean ${f2(s.deg.mean)}, median ${f2(s.deg.median)}`]);
        else if (s.degIf) rows.push(['In degrees, if your eyes were at', s.degIf.map((d) => `${d.distanceCm} cm: mean ${f2(d.mean)}, median ${f2(d.median)}`).join('; ')]);
        else rows.push(['In degrees', 'not given: the screen diagonal is not known']);
        rows.push(['Steadiness within a fixation (SD)', `${px(s.px.sdRaw)} unfiltered, ${px(s.px.sdFiltered)} filtered`]);
        rows.push(['Sample to sample change (RMS)', `${f0(s.px.s2sRaw)} px unfiltered, ${f0(s.px.s2sFiltered)} px filtered`]);
        rows.push(['Targets scored', `${s.targetsScored} of ${s.targetsShown}`]);
        rows.push(['Samples with no answer (blinks, no face)', `${f1(100 * s.lossFraction)}%`]);
        if (r.kind === 'check' && r.correctionInUse && s.uncorrectedPx) rows.push(['Same check without the touch-up correction', `mean ${f0(s.uncorrectedPx.mean)} px, median ${f0(s.uncorrectedPx.median)} px`]);
      }
    } else {
      const c = r.correction;
      rows.push(['Outcome', touchupWords(r, true)]);
      const ax = (a) => (a.model === 'none' ? 'no correction' : `offset ${f0(a.offset)} px${a.model === 'gain' ? `, gain ${f2(a.gain)}` : ''}`);
      if (c.ok) {
        rows.push(['Applied, horizontal', `${ax(c.x)} (leave-one-out error on this axis: ${f0(c.x.looPx.none)} px with no correction, ${f0(c.x.looPx.offset)} px with an offset, ${c.x.looPx.gain === null ? 'gain not tried' : `${f0(c.x.looPx.gain)} px with offset and gain`})`]);
        rows.push(['Applied, vertical', `${ax(c.y)} (leave-one-out error on this axis: ${f0(c.y.looPx.none)} px with no correction, ${f0(c.y.looPx.offset)} px with an offset, ${c.y.looPx.gain === null ? 'gain not tried' : `${f0(c.y.looPx.gain)} px with offset and gain`})`]);
        rows.push(['Mean error on the touch-up targets', `${px(c.residual.beforePx.mean)} before, ${px(c.residual.afterPx.mean)} after (the same targets, so flattering), ${c.residual.looPx ? px(c.residual.looPx.mean) : 'n/a'} leave-one-out`]);
      }
      const rej = c.targets.filter((q) => q.rejected);
      rows.push(['Targets', `${c.targetsUsed} of ${c.targets.length} used${rej.length ? `. Left out: ${rej.map((q) => `${q.id} (${q.rejected})`).join('; ')}` : ''}`]);
      rows.push(['Priors', `offset 0 with SD ${f0(c.prior.offsetSdPx)} px, gain 1 with SD ${c.prior.gainSd}, one target trusted to ${f0(c.prior.targetNoiseSdPx)} px per axis`]);
    }
    if (r.test) rows.push(['Note', 'This was a test run (automatic, a video file, or speeded up): these numbers are not accuracy.']);
    rows.push(['Numbers saved as', r.savedAs || `not saved: ${r.saveError || 'unknown'}`]);
    fillTable(t, rows);
    box.appendChild(t);
  }
}

// ---------------------------------------------------------------------------
// Things the page notices

document.addEventListener('fullscreenchange', () => {
  // Chrome leaves full screen on Escape and may not send the key to the page.
  // While targets are up the stimulus engine sees it. This covers the live
  // view and the moment after the last target, when the engine has finished.
  if (!document.fullscreenElement && !opts.nofullscreen && (S.mode === 'live' || (S.mode === 'stimulus' && !S.stim))) leave('fullscreen_exit');
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && S.mode === 'live') leave('hidden'); });
window.addEventListener('resize', () => { if (S.mode === 'live' && S.view) S.view.layout(); if (S.reachOn) S.reach.layout(); });
// A two-finger pinch on the trackpad magnifies the page: the point would then
// be drawn where the tracker does not put it. While running the gesture is
// refused, and if the viewport changes anyway the live view stops.
window.addEventListener('wheel', (e) => { if (S.mode !== 'setup') e.preventDefault(); }, { passive: false });
for (const type of ['gesturestart', 'gesturechange']) window.addEventListener(type, (e) => { if (S.mode !== 'setup') e.preventDefault(); }, { passive: false });
if (window.visualViewport) {
  // (While the page is still going full screen, enterFullscreen makes this check itself.)
  window.visualViewport.addEventListener('resize', () => { if ((S.mode === 'live' || S.mode === 'stimulus') && Math.abs(window.visualViewport.scale - 1) > 0.001) leave('pinch'); });
}
window.addEventListener('error', (e) => { S.errors.push(`page: ${e.message}`); remoteLog(`page error: ${e.message}`); });
window.addEventListener('unhandledrejection', (e) => { S.errors.push(`promise: ${String(e.reason && e.reason.message || e.reason)}`); remoteLog(`promise: ${String(e.reason && e.reason.message || e.reason)}`); });

window.addEventListener('keydown', (e) => {
  if (S.mode !== 'live' || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (S.reachOn && k !== 'Escape') return; // the task reads its own keys
  if (k === 't') { e.preventDefault(); toggleSpeak(); return; }
  if (S.speakOn && k !== 'Escape') return; // the typing board is up: the other keys wait
  if (k === 'v') { e.preventDefault(); fromLive(runCheck); }
  else if (k === 'c') { e.preventDefault(); fromLive(() => runTouchup({ intro: false })); }
  else if (k === 'r') { e.preventDefault(); S.view.showRaw = !S.view.showRaw; S.flash = S.view.showRaw ? 'Unfiltered point shown' : 'Unfiltered point hidden'; S.flashUntil = clock() + 900; }
  else if (k === 'Escape') { e.preventDefault(); leave('escape'); }
});

// A camera that goes quiet must end the live view with a message, not hang it.
setInterval(() => {
  if ((S.mode === 'live' || S.mode === 'stimulus') && S.lastCapAt && clock() - S.lastCapAt > NO_FRAMES_RUNNING_MS && !S.sourceEnded) leave('no_frames');
}, 500);

$('btnCam').addEventListener('click', () => turnCameraOn().catch(() => {}));
$('selCam').addEventListener('change', (e) => turnCameraOn(e.target.value).catch(() => {}));
$('selProf').addEventListener('change', () => refreshProfiles());
$('btnUse').addEventListener('click', () => start('touchup'));
$('btnCal').addEventListener('click', () => start('calibrate'));
$('btnResume').addEventListener('click', () => start('resume'));
for (const el of document.querySelectorAll('input')) el.addEventListener('input', updateButtons);
setInterval(refreshQuality, 500);
(function overlayLoop() { if (S.mode === 'setup') drawCameraOverlay($('overlay'), S.lastCap); requestAnimationFrame(overlayLoop); }());
requestAnimationFrame(drawLoop);

// ---------------------------------------------------------------------------
// Start

// The choice of method on the setup screen. The page is opened again with the other estimator in the address
// (the camera is turned on again, the distance and diagonal typed are kept in the address).
function wireMethodChoice() {
  const radios = [...document.querySelectorAll('input[name=method]')];
  for (const r of radios) r.checked = r.value === EST;
  for (const r of radios) {
    r.addEventListener('change', () => {
      const u = new URL(location.href);
      if (r.value === DEFAULT_LIVE_ESTIMATOR) u.searchParams.delete('estimator'); else u.searchParams.set('estimator', r.value);
      const d = typedNumber('inDist'); const g = typedNumber('inDiag');
      if (d) u.searchParams.set('distance', String(d));
      if (g) u.searchParams.set('diagonal', String(g));
      u.searchParams.delete('profile'); u.searchParams.delete('force');
      location.href = u.toString();
    });
  }
}

async function refreshProfileList() {
  if (STATIC) { S.profiles = []; S.unreadable = []; return; }
  try { const j = await (await fetch('/api/profiles')).json(); S.profiles = j.profiles || []; S.unreadable = j.unreadable || []; } catch { /* the server is gone: the next action will say so */ }
}

(async () => {
  try {
    $('method').textContent = S.method.long;
    wireMethodChoice();
    // With the eye model nothing is asked: the screen size and the distance sit in a closed disclosure.
    if (EST !== 'saccade') $('optional').open = true;
    if (EST === 'saccade') { $('btnCal').textContent = 'Calibrate (about 15 seconds)'; $('calHelp').textContent = 'Nine dots, one after another. Look at the centre of each one until it moves, and keep your head as it is.'; }
    try {
      const d = localStorage.getItem('fovea.diagonalIn'); if (d && !$('inDiag').value) $('inDiag').value = d;
      const c = localStorage.getItem('fovea.distanceCm'); if (c && !$('inDist').value) $('inDist').value = c;
    } catch { /* storage is off */ }
    if (opts.distanceCm) $('inDist').value = opts.distanceCm;
    if (opts.diagonalIn) $('inDiag').value = opts.diagonalIn;
    let res;
    if (STATIC) S.info = { static: true };
    else {
      try { res = await fetch('/api/info'); } catch { throw new Error('The Fovea server does not answer. Start it with "npm start" in the fovea folder and reload this page.'); }
      S.info = await res.json();
    }
    if (!ESTIMATOR_NAME_RE.test(EST)) throw new Error(`"${EST}" is not an estimator name.`);
    try { S.mod = await import(`../estimators/${EST}.js`); } catch (err) {
      S.modError = `No estimator named ${EST} could be loaded from app/src/estimators (${String(err && err.message || err)}).`;
      throw new Error(S.modError);
    }
    const probe = S.mod.default({ screen: null, camera: null, participant: null });
    S.canImport = typeof probe.importModel === 'function';
    S.method = methodOf(EST, probe.description || null);
    $('method').textContent = S.method.long;
    await refreshProfileList();
    refreshProfiles();
    for (const name of ['touchup-v1', 'check-v1', CAL_PROTOCOL]) loadProtocol(name).catch(() => { protocolCache.delete(name); });
    if (!self.crossOriginIsolated && !STATIC) status('This page is not cross-origin isolated. Open it through the Fovea server: run "npm start" in the fovea folder and use the address it prints.', true);
    else if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype) || typeof VideoFrame === 'undefined') status('This browser lacks requestVideoFrameCallback or VideoFrame. Use a current Google Chrome.', true);
    else if (!hasWebGL2()) { status(NO_WEBGL2_TEXT.replace('nothing can be recorded', 'the tracker cannot run'), true); $('btnCam').disabled = true; }
    else status('Ready. Step 1: turn the camera on.');
    updateButtons();
    if (opts.auto) {
      // Automated run: no clicks. Used with a video file or Chrome's fake camera.
      await turnCameraOn();
      const t0 = clock();
      while (clock() - t0 < 10000) {
        const q = S.quality && S.quality.summary;
        if (q && q.rate && q.rate.n >= 30 && q.faceSeen > 0.5) break;
        await sleep(50);
      }
      if (NET_MODE) { const t1 = clock(); while (clock() - t1 < 120000 && (!S.netStatus || S.netStatus.state === 'loading')) await sleep(100); }
      refreshQuality();
      const why = updateButtons();
      if (why) throw new Error(`the automatic run cannot start: ${why}`);
      if (AUTO.calibrate) await start('calibrate');
      else if (!S.chosen) throw new Error(`the automatic run has no saved calibration to use: ${$('profNote').textContent}`);
      else await start(AUTO.touchup ? 'touchup' : 'profile');
    } else if (opts.camOn || opts.video) {
      await turnCameraOn();
    } else if ((await cameraPermissionState()) === 'granted') {
      // Permission was given on an earlier visit: list the cameras, open nothing.
      S.cams = await listCameras(); fillCameraSelect($('selCam'), S.cams, pickDefaultCamera(S.cams, opts.camera));
    }
  } catch (err) {
    if (!$('status').classList.contains('err')) status(String(err.message || err), true);
    updateButtons();
    await reportAuto({ ok: false, error: String(err && err.stack || err), errors: S.errors.slice(-20) });
  }
})();
