// Capture: camera ladder, source abstraction (camera or video file), the frame
// loop, and the page's side of the per-frame pipeline.
//
// One clock. Every time is performance.now() milliseconds of the page, the
// same clock the stimulus engine uses. A frame's time "t" is its capture time
// as the browser reports it for camera frames, and the callback time when the
// source has none (video files). The raw times are logged beside it.
//
// Two ways frames arrive, one pipeline behind both:
//  - Camera: frames are read straight from the camera track in the worker
//    (MediaStreamTrackProcessor). They do not pass through the compositor.
//    While the pipeline is busy a few frames wait in the track's buffer:
//    about 5 in Chrome 157 whatever maxBufferSize asks for, and every frame
//    still open in the pipeline counts against the same few. A stall longer
//    than that loses frames at the camera. They are counted (gaps in the
//    timestamps, and the page's own count of presented frames).
//  - Video file, or a browser without that interface: one VideoFrame is
//    grabbed per requestVideoFrameCallback callback and handed to the worker.
//    presentedFrames counts the frames the page never saw.
//
// Same-frame rule. Each frame exists as one VideoFrame. That one object goes
// to the face model, to the band crop and to the video encoder
// (pipeline-core.js), and is then closed.

// ---------------------------------------------------------------------------
// URL options

export function readOptions(search = globalThis.location ? globalThis.location.search : '') {
  const q = new URLSearchParams(search);
  const num = (k, d) => (q.has(k) && q.get(k) !== '' && Number.isFinite(Number(q.get(k))) ? Number(q.get(k)) : d);
  const flag = (k) => q.has(k) && q.get(k) !== '0' && q.get(k) !== 'false';
  let band = null;
  if (q.get('band')) {
    const [x, y, w, h] = q.get('band').split(',').map(Number);
    if ([x, y, w, h].every(Number.isFinite)) band = { x, y, w, h };
  }
  return {
    video: q.get('video') || null,          // play this file instead of a camera
    loop: flag('loop'),                     // loop the video file
    protocol: q.get('protocol') || null,
    timeScale: num('timeScale', 1),
    auto: flag('auto'),                     // no clicks: start, record, finish
    camOn: flag('camon'),                   // turn the camera on at load (no recording)
    nofullscreen: flag('nofullscreen'),
    camera: q.get('camera') || null,        // part of a camera label, or a device id
    size: (() => { const m = /^(\d+)x(\d+)$/.exec(q.get('size') || ''); return m ? { w: Number(m[1]), h: Number(m[2]) } : null; })(), // only this camera size, for example 1920x1080
    fps: num('fps', 30),                    // camera frame rate to ask for (30 unless set)
    capture: q.get('capture') || null,      // test: 'tab' films this tab in place of a camera (see openTabCapture)
    band,                                   // pin the eye band: x,y,w,h in frame pixels
    faces: num('faces', 2),                 // MediaPipe numFaces (1 turns its smoothing on)
    faceStride: num('facestride', 0),       // run the face model every n-th frame (0: decide from measured speed)
    faceDelayMs: num('facedelay', 0),       // test: make every face model run this many ms slower
    faceMode: (q.get('facemode') || 'VIDEO').toUpperCase(),
    delegate: (q.get('delegate') || 'GPU').toUpperCase(),
    maxSeconds: num('maxSeconds', 0),       // stop recording after this long (0: protocol decides)
    estimator: q.get('estimator') || null,
    encoder: q.get('encoder') || 'webcodecs', // or 'mediarecorder', 'none'
    id: q.get('id') || null,                // session id (tests)
    glasses: q.get('glasses') || null,      // glasses | contacts | none
    distanceCm: num('distance', null),
    diagonalIn: num('diagonal', null),
    hideVideo: q.get('hidevideo') || null,  // test: 'none' sets display:none on the video element
    worker: !(q.get('worker') === '0'),     // 0: run the pipeline on the main thread (comparison only)
    frameSource: q.get('source') || 'auto', // 'rvfc' forces the frame-callback loop for cameras too
    buffer: num('buffer', 30),              // maxBufferSize asked of the camera stream (Chrome 157 kept about 5 frames whatever was asked)
  };
}

// ---------------------------------------------------------------------------
// Browser checks

// The face model needs WebGL2 (see face.js). Chrome has none when graphics
// acceleration is switched off or the GPU is blocked. Works on the page and in
// a worker.
export function hasWebGL2() {
  try {
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) return false;
    const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
    return true;
  } catch { return false; }
}

export const NO_WEBGL2_TEXT = 'This browser has no WebGL2, so the face model cannot run and nothing can be recorded. In Chrome open Settings, System, switch on "Use graphics acceleration when available", restart Chrome and come back to this page.';

// ---------------------------------------------------------------------------
// Cameras

const VIRTUAL_RE = /virtual|\bobs\b|snap ?camera|mmhmm|camo\b|epoccam|iriun|droidcam|\bndi\b|manycam|xsplit|splitcam|animaze|chromacam/i;
const BUILTIN_RE = /facetime|built-?in|integrated|macbook/i;

export function isVirtualCamera(label) { return VIRTUAL_RE.test(label || ''); }

export async function cameraPermissionState() {
  try { return (await navigator.permissions.query({ name: 'camera' })).state; } catch { return 'unknown'; }
}

// List video inputs. Labels are empty until the user has granted the camera
// permission once; askPermission opens a stream briefly to get them.
export async function listCameras({ askPermission = false } = {}) {
  let devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  if (askPermission && devs.length && devs.every((d) => !d.label)) {
    const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    s.getTracks().forEach((t) => t.stop());
    devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  }
  return devs.map((d) => ({ deviceId: d.deviceId, label: d.label, virtual: isVirtualCamera(d.label) }));
}

// The default is never a virtual camera when a real one exists. A built-in
// camera is preferred because the stimulus must be on the screen it sits on.
export function pickDefaultCamera(cams, want = null) {
  if (want) {
    const w = want.toLowerCase();
    const hit = cams.find((c) => c.deviceId === want || (c.label || '').toLowerCase().includes(w));
    if (hit) return hit;
  }
  const real = cams.filter((c) => !c.virtual);
  return real.find((c) => BUILTIN_RE.test(c.label)) || real[0] || cams[0] || null;
}

export const LADDER = [[3840, 2160], [1920, 1080], [1280, 720]];

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Ask for the largest stream first. Each rung asks for an exact native size
// (resizeMode none, so Chrome may not rescale another mode to fit). If no rung
// exists the native mode closest to 4K is taken. The frame rate asked for is
// 30 unless the caller says otherwise (the tracker is designed for 30 and a
// 60 per second mode halves the longest exposure). size: {w, h} asks for that
// size only.
//
// Chrome holds a camera that is already open to the format in use. Two things
// follow. The step up to a larger size the camera reports closes the stream
// first and reopens. And when another tab or window has the camera open, every
// larger size is refused here although the camera has it: heldBack then says
// which size was refused and what was given, and the page warns.
// Nothing reported here is trusted: the pipeline measures size and rate.
export async function openCamera(deviceId, { onAttempt = null, size = null, fps = 30 } = {}) {
  const attempts = [];
  const base = deviceId ? { deviceId: { exact: deviceId } } : {};
  const rate = { ideal: fps > 0 ? fps : 30 };
  const tryOpen = async (label, video, asked = null) => {
    const a = { rung: label, size: asked, constraints: video, ok: false };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
      a.ok = true; a.settings = stream.getVideoTracks()[0].getSettings();
      attempts.push(a); if (onAttempt) onAttempt(a);
      return stream;
    } catch (err) {
      a.error = `${err.name}${err.constraint ? ` (${err.constraint})` : ''}${err.message ? `: ${err.message}` : ''}`;
      attempts.push(a); if (onAttempt) onAttempt(a);
      if (err.name === 'NotAllowedError' || err.name === 'NotFoundError' || err.name === 'NotReadableError') throw Object.assign(err, { attempts });
      return null;
    }
  };
  const exact = (w, h) => ({ ...base, width: { exact: w }, height: { exact: h }, frameRate: rate, resizeMode: { exact: 'none' } });

  let stream = null;
  if (size) {
    stream = await tryOpen(`${size.w}x${size.h} (asked for in the address)`, exact(size.w, size.h), [size.w, size.h]);
    if (!stream) throw Object.assign(new Error(`The camera has no ${size.w} x ${size.h} mode (asked for with size= in the address).`), { name: 'OverconstrainedError', attempts });
    return finishCamera(stream, attempts, rate.ideal);
  }
  for (const [w, h] of LADDER) {
    stream = await tryOpen(`${w}x${h}`, exact(w, h), [w, h]);
    attempts[attempts.length - 1].standard = true;
    if (stream) break;
  }
  // Not a standard size (or a fake device): the native mode nearest to 4K.
  if (!stream) stream = await tryOpen('largest native', { ...base, width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: rate, resizeMode: { ideal: 'none' } });
  if (!stream) throw Object.assign(new Error('The camera refused every size that was asked for.'), { attempts });

  // A larger native size than the one we got (for example 2560x1440)?
  let capabilities = null;
  try { capabilities = stream.getVideoTracks()[0].getCapabilities(); } catch { capabilities = null; }
  if (capabilities && capabilities.width && capabilities.height) {
    const s = stream.getVideoTracks()[0].getSettings();
    const cw = capabilities.width.max; const ch = capabilities.height.max;
    if (cw * ch > s.width * s.height && !LADDER.some(([w, h]) => w === cw && h === ch)) {
      // The open stream would hold the camera at its size: close it first.
      const back = attempts[attempts.length - 1];
      stream.getTracks().forEach((t) => t.stop());
      await pause(200);
      stream = await tryOpen(`${cw}x${ch} (reported maximum)`, exact(cw, ch), [cw, ch]);
      if (!stream) { await pause(100); stream = await tryOpen(`${back.rung} (again)`, back.constraints); }
      if (!stream) throw Object.assign(new Error('The camera did not open again after a larger size was tried.'), { name: 'NotReadableError', attempts });
    }
  }
  return finishCamera(stream, attempts, rate.ideal);
}

function finishCamera(stream, attempts, fpsAsked) {
  const track = stream.getVideoTracks()[0];
  let capabilities = null;
  try { capabilities = track.getCapabilities(); } catch { capabilities = null; }
  const last = attempts.filter((a) => a.ok).pop();
  const settings = track.getSettings();
  // A standard size the camera says it has was refused and a smaller one was
  // given: the sign of a camera held by another tab or window (see
  // openCamera). Only the standard sizes count. The reported maximum is two
  // separate limits, widest and tallest, and need not be a size the camera has
  // (a camera with a landscape and a portrait mode reports a square).
  let heldBack = null;
  if (capabilities && capabilities.width && capabilities.height) {
    for (const a of attempts) {
      if (a.ok || !a.standard || !/^OverconstrainedError/.test(a.error || '')) continue;
      if (capabilities.width.max >= a.size[0] && capabilities.height.max >= a.size[1] && a.size[0] * a.size[1] > settings.width * settings.height) {
        heldBack = { refused: a.size, given: [settings.width, settings.height], reportedMax: [capabilities.width.max, capabilities.height.max] };
        break;
      }
    }
  }
  return {
    kind: 'camera', stream, track,
    label: track.label,
    virtual: isVirtualCamera(track.label),
    requested: last ? last.constraints : null,
    fpsAsked,
    settings,
    capabilities,
    attempts,
    heldBack,
    stop() { stream.getTracks().forEach((t) => t.stop()); },
  };
}

// Test source: this browser tab, filmed by the browser, in place of a camera.
// The frames then show the stimulus itself, so a change on the screen can be
// found in the frames and its time compared with the stimulus log. That is a
// check of the one clock with no camera and no person. Frames go the camera's
// way (the track, the worker, the same clock offset). Chrome must be started
// with --auto-accept-this-tab-capture, or a person must pick the tab.
export async function openTabCapture() {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false, preferCurrentTab: true });
  const track = stream.getVideoTracks()[0];
  return {
    kind: 'camera', stream, track,
    label: 'this tab, filmed by the browser (clock test)', virtual: true,
    requested: { displayMedia: true }, settings: track.getSettings(), capabilities: null, attempts: [],
    stop() { stream.getTracks().forEach((t) => t.stop()); },
  };
}

// A video file as the source. The same frame loop runs on it.
export function openVideoFile(url, { loop = false } = {}) {
  return {
    kind: 'file', url, loop,
    label: `file:${url}`, virtual: false,
    requested: null, settings: null, capabilities: null, attempts: [],
    stop() {},
  };
}

// Attach a source to a video element and start it. Resolves once the first
// frame's size is known. A camera that opens and then delivers no picture
// within timeoutMs is an error named NoPictureError, not an endless wait.
export async function attachSource(video, source, { timeoutMs = 6000 } = {}) {
  video.muted = true; video.playsInline = true;
  if (source.kind === 'camera') video.srcObject = source.stream;
  else { video.srcObject = null; video.src = source.url; video.loop = !!source.loop; video.preload = 'auto'; }
  if (video.readyState < 2) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error(`${source.label || 'The camera'} opened but delivered no picture in ${timeoutMs / 1000} s`), { name: 'NoPictureError' })), timeoutMs);
      video.addEventListener('loadeddata', () => { clearTimeout(timer); resolve(); }, { once: true });
      video.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`Could not load ${source.label}`)); }, { once: true });
    });
  }
  if (source.kind === 'camera') await video.play();
  return { width: video.videoWidth, height: video.videoHeight };
}

// ---------------------------------------------------------------------------
// Frame loop

// Calls onFrame(videoFrame, rec) once per delivered frame. The handler owns
// the VideoFrame and must close it (or transfer it). rec:
//   i       our frame id, counting from 0, no gaps
//   t       frame time (ms): captureTime if the browser gives one, else tNow
//   tNow    performance.now() at the callback
//   tRvfc   the callback's own "now" argument
//   tCap    metadata.captureTime (camera only) or null
//   tRecv   metadata.receiveTime or null
//   mediaTime, edt (expectedDisplayTime), tPres (presentationTime), pf (presentedFrames)
//   drop    frames presented since the last callback that the page never saw
//   skip    frames the page saw but did not take because the pipeline was behind
//   srcTs   the VideoFrame's own timestamp (microseconds, source clock). For a
//           frame grabbed in step with its metadata it equals mediaTime.
//   w, h    coded size of the grabbed frame
//   rec     true when this frame belongs to the recording
// accept(): return false to skip a frame (it is counted in the next rec.skip).
// Times are kept to the microsecond, which is how they are stored, so a live
// consumer and a replay see the same numbers.
const us = (v) => Math.round(v * 1000) / 1000;

export class FrameLoop {
  constructor(video, onFrame, { onError = null, onEnded = null, accept = null } = {}) {
    this.video = video; this.onFrame = onFrame; this.onError = onError; this.onEnded = onEnded; this.accept = accept;
    this.running = false; this.i = 0; this.lastPf = null; this.lastT = -Infinity; this.handle = null;
    this.recording = false; this.pendingSkip = 0; this.pendingDrop = 0;
    this._cb = this._cb.bind(this);
    this._ended = () => { if (this.running && this.onEnded) this.onEnded(); };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.video.addEventListener('ended', this._ended);
    this.handle = this.video.requestVideoFrameCallback(this._cb);
  }

  stop() {
    this.running = false;
    this.video.removeEventListener('ended', this._ended);
    if (this.handle !== null) { try { this.video.cancelVideoFrameCallback(this.handle); } catch { /* gone */ } }
    this.handle = null;
  }

  // Start numbering frames from 0 and flag them for the recording.
  beginRecording() { this.i = 0; this.pendingSkip = 0; this.pendingDrop = 0; this.recording = true; }

  endRecording() { this.recording = false; }

  _cb(now, md) {
    if (!this.running) return;
    // Re-arm first, so nothing below can make us miss the next frame.
    this.handle = this.video.requestVideoFrameCallback(this._cb);
    const tNow = us(performance.now());
    const pf = md.presentedFrames;
    const drop = (this.lastPf === null ? 0 : Math.max(0, pf - this.lastPf - 1)) + this.pendingDrop;
    this.lastPf = pf;
    if (this.accept && !this.accept()) { this.pendingSkip += 1; this.pendingDrop = drop; return; }
    this.pendingDrop = 0;
    let frame;
    try { frame = new VideoFrame(this.video); } catch (err) { this.pendingDrop = drop + 1; if (this.onError) this.onError(err); return; }
    const tCap = typeof md.captureTime === 'number' ? us(md.captureTime) : null;
    let t = tCap !== null ? tCap : tNow;
    let tFix = false;
    if (t <= this.lastT) { t = this.lastT + 0.001; tFix = true; } // keep strictly increasing, and say so
    this.lastT = t;
    const rec = {
      i: this.i++, t, tNow, tRvfc: us(now), tCap,
      tRecv: typeof md.receiveTime === 'number' ? us(md.receiveTime) : null,
      mediaTime: md.mediaTime, edt: us(md.expectedDisplayTime), tPres: typeof md.presentationTime === 'number' ? us(md.presentationTime) : null,
      pf, drop, skip: this.pendingSkip, srcTs: frame.timestamp, w: frame.codedWidth, h: frame.codedHeight,
      proc: md.processingDuration ?? null, tFix, rec: this.recording,
    };
    this.pendingSkip = 0;
    try { this.onFrame(frame, rec); } catch (err) {
      try { frame.close(); } catch { /* closed */ }
      if (this.onError) this.onError(err);
    }
  }
}

// ---------------------------------------------------------------------------
// Pipeline: the page's side. It grabs frames with FrameLoop and hands each one
// to the pipeline core, which runs in a dedicated worker.
//
//   onCap(cap)        a light record per processed frame: {i, t, w, h, rec,
//                     face, faces, band: [x, y, w, h], pts, q, ms}
//   onFrameData(f)    only with options.landmarks: the frame record an
//                     estimator needs (landmarks, matrix, blendshapes, times;
//                     see pipeline-core.js), for a page that runs one itself
//   onPred(msg)       when an estimator runs live: {i, t, pred} per recorded frame
//   onQuality(msg)    a few times a second: {summary, lines, timing, writer}
//   onEvent(ev)       events raised by the pipeline (they are already written
//                     to the session when one is being recorded)
//   onRecordError(message)   a write failed: the recording must stop
//   onEnded()         the video file reached its end
//   onDead(what)      the pipeline worker failed: nothing more will come from it

const MAX_IN_FLIGHT = 8;
const CALL_LIMIT_MS = { init: 60000, record_start: 30000, record_stop: 120000, drain: 20000 };

export class Pipeline {
  constructor({ video, options = {}, onCap = null, onQuality = null, onEvent = null, onRecordError = null, onEnded = null, onPred = null, onDead = null, onFrameData = null, onNet = null, onNetStatus = null }) {
    this.video = video; this.options = options;
    this.onCap = onCap; this.onQuality = onQuality; this.onEvent = onEvent || (() => {}); this.onRecordError = onRecordError; this.onPred = onPred;
    this.onFrameData = onFrameData; this.onNet = onNet; this.onNetStatus = onNetStatus;
    this.onDead = onDead; this.dead = null;
    this.worker = null; this.core = null; this.inFlight = 0; this.maxInFlight = 0; this.skipped = 0;
    this.calls = new Map(); this.callId = 0; this.faceConfig = null; this.lastQuality = null; this.lastCap = null;
    this.frameSource = 'requestVideoFrameCallback'; this.streamMode = false; this.metaPf = null;
    this.loop = new FrameLoop(video, (f, r) => this._send(f, r), {
      onError: (err) => this.onEvent({ type: 'error', t: performance.now(), where: 'frame loop', message: String(err && err.message || err) }),
      onEnded,
      accept: () => { if (this.inFlight < MAX_IN_FLIGHT) return true; this.skipped += 1; return false; },
    });
  }

  get usesWorker() { return !!this.worker; }

  async init() {
    if (this.options.worker === false) {
      const { PipelineCore } = await import('./pipeline-core.js?v=bb73259a83');
      this.core = new PipelineCore({ options: this.options, post: (m) => this._message(m), nowMain: () => performance.now() });
      this.faceConfig = await this.core.init();
    } else {
      // A classic worker: MediaPipe's loader needs importScripts.
      this.worker = new Worker(new URL('./pipeline-worker.js?v=bb73259a83', import.meta.url));
      this.worker.onmessage = (e) => this._message(e.data);
      // A worker that dies takes every pending answer with it: fail them, so
      // that nothing on the page waits for ever.
      const died = (what) => {
        this.dead = what;
        this.onEvent({ type: 'error', t: performance.now(), where: 'pipeline worker', message: what });
        for (const c of this.calls.values()) c.reject(new Error(`the pipeline worker failed: ${what}`));
        this.calls.clear();
        if (this.onDead) this.onDead(what);
      };
      this.worker.onerror = (e) => died(String(e.message || 'error in the worker'));
      this.worker.onmessageerror = () => died('a message could not be read');
      // The worker's clock is tied to the page's before it reads a frame.
      this.clockAtInit = await this.syncClock(60);
      this.faceConfig = await this._call('init', { options: this.options, timeOrigin: performance.timeOrigin });
    }
    return this.faceConfig;
  }

  _call(type, payload = {}) {
    if (this.core) {
      const c = this.core;
      if (type === 'record_start') return c.recordStart(payload);
      if (type === 'record_stop') return c.recordStop(payload.summary);
      if (type === 'drain') return c.drain();
      if (type === 'state') return Promise.resolve(c.state());
      if (type === 'clock') return Promise.resolve({ raw: performance.now(), offset: 0 });
      return Promise.reject(new Error(`unknown call ${type}`));
    }
    if (!this.worker || this.dead) return Promise.reject(new Error(`the pipeline worker is not running${this.dead ? ` (${this.dead})` : ''}`));
    const id = ++this.callId;
    // No answer within the limit is an error. The limits are generous: loading
    // the face model and closing a long session are the slow ones.
    const limit = CALL_LIMIT_MS[type] || 8000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.calls.delete(id)) return;
        reject(new Error(`the pipeline worker did not answer "${type}" within ${limit / 1000} s`));
      }, limit);
      this.calls.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.worker.postMessage({ type, id, ...payload });
    });
  }

  _message(m) {
    if (m.type === 'cap') {
      this.inFlight -= 1; this.lastCap = m.cap;
      if (this.onCap) this.onCap(m.cap);
      if (m.full && this.onFrameData) this.onFrameData(m.full);
    } else if (m.type === 'quality') {
      this.lastQuality = m; if (this.onQuality) this.onQuality(m);
    } else if (m.type === 'event') {
      this.onEvent(m.ev);
    } else if (m.type === 'net') {
      if (this.onNet) this.onNet(m);
    } else if (m.type === 'net_status') {
      if (this.onNetStatus) this.onNetStatus(m);
    } else if (m.type === 'pred') {
      if (this.onPred) this.onPred(m);
    } else if (m.type === 'record_error') {
      if (this.onRecordError) this.onRecordError(m.message);
    } else if (m.type === 'reply') {
      const c = this.calls.get(m.id); this.calls.delete(m.id);
      if (c) { if (m.error) c.reject(new Error(m.error)); else c.resolve(m.result); }
    }
  }

  // Camera frames can be read straight from the track in the worker
  // (MediaStreamTrackProcessor). Measured against the frame-callback loop on
  // the same stream: frames arrive about 0.3 ms after capture instead of about
  // 8 ms and do not pass through the compositor. A few frames can wait while
  // the pipeline is busy (see the header). The video element then only shows
  // the preview and supplies callback metadata: the capture times for the
  // clock constant, and the camera's own frame interval.
  useStream(source) {
    const can = this.worker && source.kind === 'camera' && this.options.frameSource !== 'rvfc' && typeof MediaStreamTrackProcessor !== 'undefined';
    if (!can) { this.frameSource = 'requestVideoFrameCallback'; return false; }
    const proc = new MediaStreamTrackProcessor({ track: source.track, maxBufferSize: Math.max(1, this.options.buffer || 30) });
    this.worker.postMessage({ type: 'stream', readable: proc.readable }, [proc.readable]);
    this.frameSource = 'MediaStreamTrackProcessor';
    this.streamMode = true;
    // Metadata only: no frame is grabbed here.
    const video = this.video;
    this.metaPf = { first: null, last: null };
    const cb = (now, md) => {
      if (!this.streamMode || !this.worker) return;
      video.requestVideoFrameCallback(cb);
      this.metaPf.last = md.presentedFrames;
      this.worker.postMessage({ type: 'rvfc', meta: { captureTime: md.captureTime, mediaTime: md.mediaTime, pf: md.presentedFrames } });
    };
    video.requestVideoFrameCallback(cb);
    return true;
  }

  _send(frame, rec) {
    this.inFlight += 1; this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    if (this.core) this.core.frame(frame, rec);
    else if (this.worker) this.worker.postMessage({ type: 'frame', frame, rec }, [frame]);
    else frame.close();
  }

  // source: what openCamera or openVideoFile returned, already attached.
  start(source = null) { if (!(source && this.useStream(source))) this.loop.start(); }

  // Stop taking frames and wait until every frame already taken is finished.
  async stop() {
    this.loop.stop(); this.streamMode = false;
    try { await this._call('drain'); } finally {
      if (this.worker) { this.worker.terminate(); this.worker = null; }
    }
  }

  // Stop at once, without waiting for the worker (it may be the thing that failed).
  kill() {
    this.loop.stop(); this.streamMode = false;
    if (this.worker) { this.worker.terminate(); this.worker = null; }
    for (const c of this.calls.values()) c.reject(new Error('the pipeline was stopped'));
    this.calls.clear();
  }

  state() { return this._call('state'); }

  // payload: {meta, video: {width, height, fps, kind}, estimator, screen}
  recordStart(payload) { return this._call('record_start', payload); }

  // From this call on, frames are numbered from 0 and written to the session.
  recordOn(ev) {
    this.loop.beginRecording();
    if (this.streamMode) this.metaPf.first = this.metaPf.last;
    if (this.core) this.core.recordOn(ev); else if (this.worker) this.worker.postMessage({ type: 'record_on', ev, streamMode: !!this.streamMode });
  }

  async recordStop(summary) {
    this.loop.endRecording();
    if (this.streamMode) summary = { ...summary, presentedFramesDuringRecording: this.metaPf.last - this.metaPf.first };
    return this._call('record_stop', { summary });
  }

  // A worker that has failed is gone (this.worker is null after kill): the
  // messages below are then dropped, and the calls that need an answer fail.
  setVideoInfo(info) { if (this.core) this.core.setVideoInfo(info); else if (this.worker) this.worker.postMessage({ type: 'video_info', info }); }

  stim(rec) { if (this.core) this.core.stim(rec); else if (this.worker) this.worker.postMessage({ type: 'stim', rec }); }

  // Tell the pipeline how far the page clock has got. Called once per display
  // frame while recording, so a live estimator knows when the stimulus log
  // covers a camera frame's time.
  tick(t) { if (this.core) this.core.tick(t); else if (this.worker) this.worker.postMessage({ type: 'tick', t }); }

  // One clock, measured. The worker reads frames and stamps the time it read
  // them, so it needs the page's clock. Its own performance.now() runs at the
  // same rate with another zero. The page finds the difference with round
  // trips: it notes its clock, asks the worker for the worker's clock, and
  // notes its clock again. The worker's reading was taken between the two, so
  // the middle of the tightest bracket gives the offset to half that bracket
  // (5 to 15 microseconds in practice). The time origins are not used: they
  // disagree by a millisecond or more for a worker made minutes after the page.
  async _measureClock(n) {
    let best = null;
    for (let k = 0; k < n; k++) {
      const t0 = performance.now();
      const r = await this._call('clock');
      const t1 = performance.now();
      if (!best || t1 - t0 < best.bracketMs) best = { bracketMs: t1 - t0, offsetMs: (t0 + t1) / 2 - r.raw, inUseMs: r.offset };
    }
    return best;
  }

  // Measure the offset and hand it to the worker. A measurement with a wide
  // bracket (a busy worker) does not replace a tighter earlier one.
  // Returns {n, tightestMs, offsetMs, changeMs, adopted}. changeMs is how far
  // this measurement is from the offset that was in use (null the first time).
  async syncClock(n = 40) {
    if (!this.worker) return { n: 0, sameThread: true, tightestMs: 0, offsetMs: 0, changeMs: 0, adopted: false };
    const m = await this._measureClock(n);
    const first = this.clockBracketMs === undefined;
    const adopted = first || m.bracketMs <= Math.max(0.05, this.clockBracketMs);
    if (adopted) { this.worker.postMessage({ type: 'clock_set', offset: m.offsetMs }); this.clockBracketMs = m.bracketMs; }
    const r = (v) => Math.round(v * 1000) / 1000;
    return { n, tightestMs: r(m.bracketMs), offsetMs: r(m.offsetMs), changeMs: first ? null : r(m.offsetMs - m.inUseMs), adopted };
  }

  // Measure only: how far the offset in use is from a fresh measurement.
  async clockCheck(n = 20) {
    if (!this.worker) return { n: 0, sameThread: true, tightestMs: 0, offsetMs: 0, changeMs: 0, adopted: false };
    const m = await this._measureClock(n);
    const r = (v) => Math.round(v * 1000) / 1000;
    return { n, tightestMs: r(m.bracketMs), offsetMs: r(m.offsetMs), changeMs: r(m.offsetMs - m.inUseMs), adopted: false };
  }

  pageEvent(ev) { if (this.core) this.core.pageEvent(ev); else if (this.worker) this.worker.postMessage({ type: 'page_event', ev }); }
}
