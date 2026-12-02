// Per-frame pipeline: face stage, eye band, quality and the session writer. It
// runs in a dedicated worker (pipeline-worker.js) so that none of this work
// delays the stimulus on the main thread. With ?worker=0 the same class runs
// on the main thread, for comparison. An estimator that runs while recording
// gets a worker of its own (live-worker.js): this thread only hands it each
// frame after the frame has been written.
//
// The page grabs one VideoFrame per camera frame and hands it over with its
// record (see FrameLoop in capture.js). Here that one object goes to the face
// model, to the band crop and to the video encoder, and is then closed.
//
// Times. Every time written to a session comes from the page's
// performance.now() clock: frame times arrive in the frame record, stimulus
// and page event times arrive with their records. The worker's own clock is
// used only for durations.

import { createFaceStage } from './face.js?v=bb73259a83';
import { BandTracker, readBand, lumaStatsOfRect } from './band.js?v=bb73259a83';
import { irisDiameterPx, bandStats, QualityMonitor } from './quality.js?v=bb73259a83';
import { Recorder } from './recorder.js?v=bb73259a83';
import { roundArray, roundObject } from './bundle.js?v=bb73259a83';
import { LM } from './landmarks.js?v=bb73259a83';
import { NetFeed } from './gaze/net-feed.js?v=bb73259a83';

const OVERLAY_POINTS = [LM.R_OUTER, LM.R_INNER, LM.L_INNER, LM.L_OUTER, LM.R_IRIS, LM.L_IRIS];
const CLOCK_FRAMES = 30;      // frames used to tie the stream's clock to the page's
const CLOCK_FRAMES_MAX = 90;  // give up waiting for callback metadata after this many
const CLOCK_PAIRS_MIN = 8;    // callbacks that must agree on the constant
const LIVE_MAX_BEHIND = 300;  // frames the live estimator may lag before it is switched off

function pushCap(a, v, cap = 3000) { a.push(v); if (a.length > cap) a.shift(); }
const medianOf = (a) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
// The typical interval of a list of frame intervals: the mean of those within
// 40% of the median. The median alone is biased when the jitter is lopsided
// (a 30.0 per second test camera read as 30.3), and the plain mean is thrown
// by a missing frame.
function typicalInterval(a) {
  const med = medianOf(a);
  if (med === null) return null;
  let sum = 0; let n = 0;
  for (const v of a) if (Math.abs(v - med) <= 0.4 * med) { sum += v; n += 1; }
  return n ? sum / n : med;
}

// Running record of the frame clock self-check (see streamFrame).
function newClockCheck() { return { n: 0, min: Infinity, max: -Infinity, over500: 0, unpaired: 0, values: [] }; }

// Bounding box of all landmarks, as {x, y, w, h}.
function faceBox(lm, W, H) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (let i = 0; i < lm.length; i += 3) {
    const x = lm[i]; const y = lm[i + 1];
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W, x1); y1 = Math.min(H, y1);
  return { x: x0, y: y0, w: Math.max(2, x1 - x0), h: Math.max(2, y1 - y0) };
}

export class PipelineCore {
  // options: from readOptions(). post(msg): send a message to the page.
  // nowMain(): the current time on the page's performance.now() clock.
  constructor({ options = {}, post, nowMain }) {
    this.options = options; this.post = post; this.nowMain = nowMain;
    this.face = null;
    this.band = new BandTracker({ fixed: options.band || null });
    this.quality = new QualityMonitor();
    this.chain = Promise.resolve();
    this.pending = 0; this.maxPending = 0;
    this.cs = null; this.csAssumed = null; this.bandMethod = null; this.bandFormat = null;
    this.frameFormat = null; this.colorSpace = null; this.colorSpaceKey = null; this.lastSize = null;
    this.stageMs = { face: [], band: [], sync: [], total: [] };
    this.faceEvery = 15;
    this.recorder = null; this.recording = false;
    // Live estimator (optional), in its own worker: see liveStart.
    this.live = null;
    this.frames = 0;
    // Stream mode (frames read from MediaStreamTrackProcessor, see streamFrame).
    this.stream = {
      i: 0, rec: false, lastTs: null, lastT: -Infinity, frames: 0,
      recent: [],          // the last frames read: [timestamp ms, recorded frame id or -1, paired]
      metas: [],           // captureTimes whose frame has not been read yet
      calTs: [], calCaps: [], // calibration: frame timestamps (ms) and callback captureTimes
      coarse: null, offset: null, locked: false, source: null,
      pairs: 0, pairSpreadUs: null, pairToleranceMs: null, calIntervalMs: null,
      check: newClockCheck(),
      // The camera's own frame interval (see cameraInterval).
      lastMeta: null, metaDt: [], fixedInterval: null,
    };
    // The gaze network stage (options.gazeNet, live page with estimator=unigaze): see gaze/net-feed.js.
    this.net = null;
    this.faceStride = 1; this.setupStride = 1; this.lastFace = false;
    this.maxEncodeQueue = 0; this.faceSkippedToCatchUp = 0;
  }

  async init() {
    const o = this.options;
    this.face = await createFaceStage({ numFaces: o.faces ?? 2, delegate: o.delegate || 'GPU', runningMode: o.faceMode || 'VIDEO' });
    this.face.warmUp();
    if (this.options.gazeNet) { this.net = new NetFeed({ post: this.post, options: this.options }); this.net.start(); }
    return this.faceConfig();
  }

  faceConfig() {
    const f = this.face;
    return f ? { library: '@mediapipe/tasks-vision 1.2.2', model: 'face_landmarker.task float16 v1', runningMode: f.runningMode, numFaces: f.numFaces, delegate: f.delegate, requestedDelegate: f.requestedDelegate, fallbackReason: f.fallbackReason } : null;
  }

  // Events go to the session while recording and always to the page.
  emit(ev) {
    if (this.recorder && this.recording) this.recorder.event(ev);
    this.post({ type: 'event', ev });
  }

  // An event that came from the page (stimulus engine, fullscreen, ...).
  pageEvent(ev) { if (this.recorder && this.recording) this.recorder.event(ev); }

  stim(rec) {
    if (this.recorder && this.recording) this.recorder.stim(rec);
    if (this.live && this.live.worker) this.live.worker.postMessage({ type: 'stim', rec });
  }

  // The page's clock has reached t and every stimulus record up to t has been
  // sent. The page calls this once per display frame while recording. The live
  // estimator waits for it before it labels a frame.
  tick(t) { if (this.live && this.live.worker) this.live.worker.postMessage({ type: 'tick', t }); }

  state() {
    return {
      frameFormat: this.frameFormat, colorSpace: this.colorSpace,
      cs: this.cs, csAssumed: this.csAssumed, bandMethod: this.bandMethod, bandFormat: this.bandFormat,
      bandRect: this.band.rect, bandChanges: this.band.changes,
      widthIpd: this.band.widthIpd, heightIpd: this.band.heightIpd,
      quality: this.quality.summary(), timing: this.timing(),
    };
  }

  // --- recording -----------------------------------------------------------

  async recordStart({ meta, video, estimator, screen }) {
    const recorder = new Recorder({ now: this.nowMain, onError: (err) => this.post({ type: 'record_error', message: String(err.message || err) }) });
    const st = this.state();
    meta.band = {
      ...meta.band, format: st.bandFormat, initial: st.bandRect,
      // The colour code is the frame's own declaration (matrix and range). It
      // was not verified against the pixels. csAssumed: the frame declared no
      // matrix and one was chosen from its size.
      cs: st.cs, csAssumed: st.csAssumed, method: st.bandMethod, widthIpd: st.widthIpd, heightIpd: st.heightIpd,
    };
    // The face model must keep up with the camera. If one run takes longer
    // than the camera's frame interval allows, it runs on every second (or
    // third) frame. Band pixels and video are still recorded for every frame.
    const cam = this.cameraInterval();
    this.stream.fixedInterval = cam ? { ...cam, fixed: true } : null;
    const want = this.options.faceStride;
    if (want > 0) this.faceStride = Math.round(want);
    else this.faceStride = this.strideFor(st.timing.face.median);
    meta.face = { ...this.faceConfig(), stride: this.faceStride, strideRule: want > 0 ? 'set by option' : 'face model time times 1.15 over the camera\'s frame interval, rounded up', faceMsAtStart: st.timing.face.median };
    meta.camera = {
      ...meta.camera, frameFormat: st.frameFormat, colorSpace: st.colorSpace,
      // The camera's own interval, used for the whole recording to count missing frames.
      interval: cam ? { ms: cam.ms, fps: 1000 / cam.ms, source: cam.source } : null,
    };
    this.maxPending = 0; this.maxEncodeQueue = 0; this.faceSkippedToCatchUp = 0;
    const id = await recorder.start(meta);
    const videoInfo = await recorder.startVideo(video);
    this.live = null;
    if (estimator) await this.liveStart(estimator, screen || null, meta, recorder);
    this.recorder = recorder;
    return { id, video: videoInfo, commit: recorder.commit };
  }

  // --- live estimator ----------------------------------------------------------
  //
  // The estimator runs in live-worker.js. This thread reads the camera and
  // must not wait for it, so everything here is a message: frames go out after
  // they are written, answers come back as lines for live.jsonl. If the
  // estimator fails, throws or falls far behind it is switched off and the
  // recording goes on.

  async liveStart(estimator, screen, meta, recorder) {
    const l = {
      name: estimator, description: null, usesBand: true, error: null, worker: null,
      sent: 0, done: 0, calibrations: [], calls: new Map(), callId: 0, summary: null,
    };
    this.live = l;
    const fail = (message, at = {}) => {
      if (l.error) return;
      l.error = message;
      this.emit({ type: 'live_estimator_error', t: at.t ?? this.nowMain(), i: at.i ?? null, estimator, message });
    };
    l.fail = fail;
    try {
      if (typeof Worker === 'undefined') throw new Error('no Worker in this context');
      l.worker = new Worker(new URL('./live-worker.js?v=bb73259a83', import.meta.url), { type: 'module' });
      l.worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'row') { l.done += 1; recorder.live(m.line); this.post({ type: 'pred', i: m.i, t: m.t, pred: m.pred }); }
        else if (m.type === 'calibration') { l.calibrations.push(m.c); recorder.event({ type: 'live_calibration', ...m.c }); }
        else if (m.type === 'live_error') fail(m.message, m);
        else if (m.type === 'reply') { const c = l.calls.get(m.id); l.calls.delete(m.id); if (c) { if (m.error) c.reject(new Error(m.error)); else c.resolve(m.result); } }
      };
      l.worker.onerror = (e) => { fail(`live worker: ${e.message || 'error'}`); for (const c of l.calls.values()) c.reject(new Error('live worker failed')); l.calls.clear(); };
      // The estimator is told about the set-up, never about the protocol: the
      // protocol holds the validation targets. JSON, so that live and replay
      // hand it the same values.
      const info = JSON.parse(JSON.stringify({ camera: meta.camera || null, participant: meta.participant || null }));
      const r = await this.liveCall('init', { estimator, screen, info }, 15000);
      l.description = r.description; l.usesBand = r.usesBand;
    } catch (err) {
      fail(`could not start: ${String(err && err.message || err)}`);
      if (l.worker) { l.worker.terminate(); l.worker = null; }
    }
  }

  liveCall(type, payload, timeoutMs) {
    const l = this.live;
    const id = ++l.callId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { l.calls.delete(id); reject(new Error(`the live estimator did not answer "${type}" within ${timeoutMs / 1000} s`)); }, timeoutMs);
      l.calls.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      l.worker.postMessage({ type, id, ...payload });
    });
  }

  // One recorded frame for the live estimator, after it has been written.
  liveFrame(cap) {
    const l = this.live;
    if (!l || !l.worker || l.error) return;
    if (l.sent - l.done > LIVE_MAX_BEHIND) { l.fail(`fell more than ${LIVE_MAX_BEHIND} frames behind the camera and was switched off`, cap); return; }
    const b = cap.band;
    // An estimator that does not read the band gets no pixels, as in replay.
    const band = l.usesBand ? b : { x: b.x, y: b.y, w: b.w, h: b.h, format: b.format, data: null, cs: b.cs };
    l.sent += 1;
    l.worker.postMessage({
      type: 'frame',
      cap: { i: cap.i, t: cap.t, tNow: cap.tNow, tCap: cap.tCap, mediaTime: cap.mediaTime, w: cap.w, h: cap.h, face: cap.face, faceRun: cap.faceRun, faces: cap.faces, lm: cap.lm, mat: cap.mat, blend: cap.blend, q: cap.q, band },
    });
  }

  // Ask the live worker to finish every frame it holds and score itself.
  async liveStop() {
    const l = this.live;
    if (!l) return null;
    if (!l.summary) {
      let r = null;
      if (l.worker) {
        try { r = await this.liveCall('stop', {}, 60000); } catch (err) { l.fail(String(err && err.message || err)); }
        l.worker.terminate(); l.worker = null;
      }
      l.summary = r ? { ...r, error: l.error || r.error } : {
        estimator: l.name, description: l.description, frames: l.done, predictions: null, calibrations: l.calibrations.length, lateLabels: null, error: l.error, score: null,
      };
    }
    return l.summary;
  }

  // The page calls this at the moment it starts flagging frames for recording.
  // In stream mode the frames are numbered and flagged here.
  recordOn(ev, streamMode = false) {
    this.recording = true;
    if (streamMode) {
      const st = this.stream;
      st.i = 0; st.rec = true; st.check = newClockCheck();
      for (const fr of st.recent) fr[1] = -1; // frames read before this moment are not in the recording
      ev = { ...ev, clock: this.clockInfo() };
    }
    this.recorder.event({ ...ev, faceStride: this.faceStride });
  }

  setVideoInfo(info) { if (this.recorder) this.recorder.video = info; }

  // On every how-many-th frame the face model can run and still keep up.
  strideFor(faceMs) {
    const I = this.cameraIntervalMs();
    return I && faceMs ? Math.min(4, Math.max(1, Math.ceil(faceMs * 1.15 / I))) : 1;
  }

  async recordStop(summary) {
    this.stream.rec = false;
    await this.chain; // every frame already handed over is written first
    const live = await this.liveStop(); // and answered by the live estimator
    this.recording = false;
    const clock = this.clockInfo();
    if (clock) summary = { ...summary, frameClock: clock };
    const st = this.state();
    const result = await this.recorder.finish({
      ...summary,
      qualityAtEnd: { irisPx: st.quality.irisPx, tier: st.quality.tier, rate: st.quality.rate, camera: st.quality.camera, sharp: st.quality.sharp, bandLum: st.quality.bandLum, face: st.quality.face },
      timingMs: st.timing,
      // Every open frame holds one of the camera's few buffers (about 5 in
      // Chrome 157, whatever maxBufferSize asks for). Frames wait open for the
      // band copy and inside the video encoder.
      // faceSkippedToCatchUp: frames on which the face model was left out
      // because the pipeline had fallen behind (see streamFrame).
      pipelineLoad: { maxFramesOpen: this.maxPending, maxEncodeQueue: this.maxEncodeQueue, faceSkippedToCatchUp: this.faceSkippedToCatchUp },
      bandChanges: st.bandChanges,
      liveCalibrations: this.live ? this.live.calibrations : null,
      live,
    });
    const out = {
      id: this.recorder.id, dir: result.dir, files: result.files, totalBytes: result.totalBytes, freeBytes: result.freeBytes,
      counts: result.counts, failed: result.failed ? String(result.failed.message) : null, video: this.recorder.video,
      videoError: this.recorder.videoError || null,
      timingMs: st.timing, quality: st.quality, frameClock: clock, live,
    };
    this.recorder = null; this.live = null;
    this.stream.fixedInterval = null;
    return out;
  }

  async drain() { await this.chain; }

  // --- frames straight from the camera track -----------------------------------
  //
  // A camera frame read from MediaStreamTrackProcessor carries its capture time
  // as VideoFrame.timestamp, in microseconds on the browser's monotonic clock.
  // That is the same instant requestVideoFrameCallback reports as captureTime
  // on the page's clock, only with another zero. The constant between the two
  // is measured once, on the first frames of the stream, and every frame time
  // is then the frame's own timestamp plus that one constant.
  //
  // Measuring the constant. The first frames are only timed, not processed.
  // The page sends the captureTime of every frame its callback saw. Which
  // captureTime belongs to which frame is not given (the callback carries no
  // frame timestamp), so every captureTime is compared with every frame
  // timestamp. The true pairs all give the same difference and stand out as a
  // tight cluster. Frames come one interval apart, so the same cluster repeats
  // one interval higher and lower: the copy to use is the one that agrees with
  // the time the frames were read (a frame is read just after its capture, so
  // the smallest read delay bounds the constant from above). The worker's
  // clock enters only there, with half a frame interval of room, and it is
  // itself measured by round trips. If fewer than CLOCK_PAIRS_MIN callbacks
  // agree, the read time alone is used and the session says so loudly.
  //
  // Checking it. After the lock every further captureTime is paired with the
  // frame nearest to it (within half a frame interval) and the difference from
  // the constant is kept: its smallest, median and largest value, however
  // large, go to meta.frameClock, and each pair of a recorded frame goes to
  // clock.jsonl. A captureTime that finds no frame is counted as unpaired: the
  // page saw a frame the worker never read.

  // The camera's own frame interval: {ms, source}, or null before anything is
  // known. It must not come from the frames this pipeline managed to read: a
  // slow pipeline loses frames at the camera, and the gaps between the frames
  // it did read then look like a slow camera. Two sources carry no pipeline
  // load. The page's frame callback reports the media time of every frame the
  // compositor presented, whatever this worker is doing, and the calibration
  // frames at the start of the stream are only timed, not processed. While a
  // recording runs the interval is fixed at the value it had at the start.
  cameraInterval() {
    const st = this.stream;
    if (st.fixedInterval) return st.fixedInterval;
    if (st.metaDt.length >= 20) return { ms: typicalInterval(st.metaDt), source: 'media time of consecutive frames in the page\'s frame callback' };
    if (st.calIntervalMs) return { ms: st.calIntervalMs, source: 'timestamps of the clock calibration frames' };
    const r = this.quality.rate.stats();
    return r ? { ms: r.intervalMs, source: 'frames as they were read' } : null;
  }

  cameraIntervalMs() { const c = this.cameraInterval(); return c ? c.ms : null; }

  // Metadata of one frame from the page's frame callback: {captureTime, mediaTime, pf}.
  rvfcMeta(m) {
    const st = this.stream;
    const last = st.lastMeta;
    if (last && typeof m.mediaTime === 'number' && typeof last.mediaTime === 'number' && m.pf === last.pf + 1) {
      st.metaDt.push((m.mediaTime - last.mediaTime) * 1000); if (st.metaDt.length > 150) st.metaDt.shift();
    }
    st.lastMeta = m;
    if (typeof m.captureTime !== 'number') return;
    if (!st.locked) { st.calCaps.push(m.captureTime); if (st.calCaps.length > 4 * CLOCK_FRAMES_MAX) st.calCaps.shift(); return; }
    if (this._pairCapture(m.captureTime, null)) return;
    // Its frame has not been read yet: keep it for streamFrame to match.
    st.metas.push(m.captureTime);
    if (st.metas.length > 240) { st.metas.shift(); this._unpaired(); }
  }

  // Pair a captureTime with the frame nearest to it. only: look at this one
  // entry of st.recent (the frame just read), or null for all of them.
  _pairCapture(cap, only) {
    const st = this.stream;
    const half = 0.5 * (this.cameraIntervalMs() || 33.4);
    let best = null; let bestD = half;
    if (only) { const d = Math.abs(only[0] + st.offset - cap); if (d < bestD && !only[2]) best = only; }
    else {
      for (let k = st.recent.length - 1; k >= 0; k--) {
        const fr = st.recent[k];
        const d = Math.abs(fr[0] + st.offset - cap);
        if (d < bestD && !fr[2]) { bestD = d; best = fr; }
        if (fr[0] + st.offset < cap - half) break; // older frames are farther still
      }
    }
    if (!best) return false;
    best[2] = true;
    const diff = cap - best[0] - st.offset; // ms: what the constant would be off by on this frame
    if (best[1] >= 0 && this.recording && this.recorder) {
      const c = st.check;
      c.n += 1; if (diff < c.min) c.min = diff; if (diff > c.max) c.max = diff;
      if (Math.abs(diff) > 0.5) c.over500 += 1;
      if (c.values.length < 40000) c.values.push(diff);
      this.recorder.clock(best[1], cap);
    }
    return true;
  }

  // A captureTime whose frame never turned up among the frames read.
  _unpaired() {
    const st = this.stream;
    if (!this.recording) return;
    st.check.unpaired += 1;
    if (st.check.unpaired <= 20) this.emit({ type: 'callback_without_frame', t: this.nowMain(), count: st.check.unpaired, note: 'the page saw a camera frame that the pipeline never read' });
  }

  // Fix the constant from the calibration frames (see above).
  _lockClock(tNow) {
    const st = this.stream;
    const dts = []; for (let k = 1; k < st.calTs.length; k++) dts.push(st.calTs[k] - st.calTs[k - 1]);
    const I = typicalInterval(dts) || 33.4;
    st.calIntervalMs = I;
    const lo = st.coarse - 0.75 * I; const hi = st.coarse + 0.25 * I;
    const d = [];
    for (const c of st.calCaps) for (const t of st.calTs) { const v = c - t; if (v > lo && v <= hi) d.push(v); }
    d.sort((x, y) => x - y);
    let cluster = null; let tolUsed = null;
    for (const tol of [0.05, 0.5, 4]) {
      let j = 0; let bn = 0; let bi = 0;
      for (let i = 0; i < d.length; i++) { while (d[i] - d[j] > tol) j++; if (i - j + 1 > bn) { bn = i - j + 1; bi = j; } }
      if (bn >= CLOCK_PAIRS_MIN) { cluster = d.slice(bi, bi + bn); tolUsed = tol; break; }
    }
    if (cluster) {
      st.offset = cluster[cluster.length >> 1]; st.source = 'captureTime pairs';
      st.pairs = cluster.length; st.pairSpreadUs = Math.round((cluster[cluster.length - 1] - cluster[0]) * 1000); st.pairToleranceMs = tolUsed;
    } else {
      st.offset = st.coarse; st.source = 'read time (coarse)'; st.pairs = 0; st.pairSpreadUs = null; st.pairToleranceMs = null;
    }
    st.calFrames = st.calTs.length; st.calCallbacks = st.calCaps.length;
    st.locked = true; st.calTs = []; st.calCaps = []; st.metas = [];
    this.emit({ type: 'frame_clock', t: tNow, ...this.clockInfo() });
  }

  clockInfo() {
    const st = this.stream;
    if (st.offset === null) return null;
    const c = st.check;
    const sorted = [...c.values].sort((a, b) => a - b);
    const us = (v) => (Number.isFinite(v) ? Math.round(v * 1000) : null);
    return {
      frameTime: 'VideoFrame.timestamp / 1000 + offsetMs',
      offsetMs: st.offset, offsetSource: st.source,
      // How the constant was found: callbacks that agreed on it, how far apart
      // they were, the cluster width that was needed (0.05 ms when the two
      // clocks really differ by a constant), and the read-time bound.
      pairs: st.pairs, pairSpreadUs: st.pairSpreadUs, pairToleranceMs: st.pairToleranceMs,
      calibrationFrames: st.calFrames, calibrationCallbacks: st.calCallbacks,
      coarseOffsetMs: st.coarse, cameraIntervalMs: st.calIntervalMs,
      // The constant is fixed once per stream. Afterwards it is only checked:
      // captureTime minus frame timestamp minus the constant, per paired frame.
      checksDuringRecording: c.n,
      checkMinUs: c.n ? us(c.min) : null, checkMedianUs: sorted.length ? us(sorted[sorted.length >> 1]) : null, checkMaxUs: c.n ? us(c.max) : null,
      checkWorstUs: c.n ? us(Math.max(Math.abs(c.min), Math.abs(c.max))) : null,
      checksOver500Us: c.over500,
      // captureTimes that matched no frame within half a frame interval.
      unpairedCallbacks: c.unpaired,
    };
  }

  // One frame from the track. The frame is used here and closed by frame().
  streamFrame(frame) {
    const st = this.stream;
    const tNow = Math.round(this.nowMain() * 1000) / 1000;
    const tsMs = frame.timestamp / 1000;
    st.frames += 1;
    if (!st.locked) {
      // Clock calibration: these frames are only timed, so they are read
      // within a fraction of a millisecond of capture.
      frame.close();
      st.calTs.push(tsMs);
      if (st.coarse === null || tNow - tsMs < st.coarse) st.coarse = tNow - tsMs;
      if (st.frames >= CLOCK_FRAMES && (st.calCaps.length >= CLOCK_FRAMES - 6 || st.frames >= CLOCK_FRAMES_MAX)) this._lockClock(tNow);
      return;
    }
    const entry = [tsMs, st.rec ? st.i : -1, false];
    st.recent.push(entry); if (st.recent.length > 240) st.recent.shift();
    // Callbacks that came before their frame was read.
    if (st.metas.length) {
      const half = 0.5 * (this.cameraIntervalMs() || 33.4);
      const keep = [];
      for (const cap of st.metas) {
        if (this._pairCapture(cap, entry)) continue;
        if (cap < tsMs + st.offset - 3 * half) this._unpaired(); else keep.push(cap); // the stream has passed it
      }
      st.metas = keep;
    }
    const tRaw = Math.round((tsMs + st.offset) * 1000) / 1000;
    let t = tRaw;
    let tFix = false;
    if (t <= st.lastT) { t = Math.round((st.lastT + 0.001) * 1000) / 1000; tFix = true; }
    // Missing frames show as a gap in the capture timestamps: a gap of more
    // than 1.7 of the camera's own frame intervals counts as
    // round(gap / interval) - 1 frames. This is the count made on the spot. A
    // frame that is merely stamped late can trip it; check-session recounts
    // from the whole timeline, where the next frame settles such a case.
    let drop = 0;
    const I = this.cameraIntervalMs();
    if (st.lastTs !== null && I) {
      const dt = tsMs - st.lastTs;
      if (dt > 1.7 * I) drop = Math.max(0, Math.round(dt / I) - 1);
    }
    st.lastTs = tsMs; st.lastT = t;
    // A frame read more than 2.5 intervals after its capture means this thread
    // has fallen behind and frames are piling up in the camera's small buffer.
    // The face model is then left out for this frame (it is the slow step), so
    // that the frames still waiting are read before the camera has to throw
    // one away. The frame keeps its pixels and its video frame. It has no
    // landmarks and says so (faceRun 0).
    const catchUp = st.rec && I > 0 && tNow - tRaw > 2.5 * I;
    this.frame(frame, {
      i: st.i++, t, tNow, tRvfc: null, tCap: tRaw, tRecv: null, mediaTime: null, edt: null, tPres: null,
      pf: null, drop, skip: 0, srcTs: frame.timestamp, w: frame.codedWidth, h: frame.codedHeight,
      proc: null, tFix, rec: st.rec, catchUp,
    });
  }

  // --- one frame -------------------------------------------------------------

  frame(frame, rec) {
    const t0 = performance.now();
    const W = rec.w; const H = rec.h;
    this.frames += 1;
    if (this.lastSize && (this.lastSize[0] !== W || this.lastSize[1] !== H)) {
      this.emit({ type: 'frame_size_change', t: rec.t, i: rec.i, from: this.lastSize, to: [W, H] });
    }
    this.lastSize = [W, H];
    // The pixel format and the colour space the frame declares. Both are
    // written to meta.json when a recording starts, and a change during a
    // recording is an event.
    const cs = frame.colorSpace;
    const csKey = cs ? `${cs.primaries}|${cs.transfer}|${cs.matrix}|${cs.fullRange}` : 'none';
    if (this.frameFormat !== frame.format || this.colorSpaceKey !== csKey) {
      this.colorSpace = cs ? cs.toJSON() : null;
      this.emit({ type: 'frame_format', t: rec.t, i: rec.i, format: frame.format, colorSpace: this.colorSpace });
      this.frameFormat = frame.format; this.colorSpaceKey = csKey;
    }
    if (rec.drop > 0) this.emit({ type: 'dropped_frames', t: rec.t, i: rec.i, count: rec.drop, pf: rec.pf });
    if (rec.skip > 0) this.emit({ type: 'skipped_frames', t: rec.t, i: rec.i, count: rec.skip, why: 'the pipeline was more than a few frames behind' });
    if (rec.tFix) this.emit({ type: 'time_not_increasing', t: rec.t, i: rec.i });

    // Face model, on this frame (every frame unless a stride was needed).
    // Before a recording the stride follows the measured speed, so that a slow
    // machine shows on the setup screen what it will be able to record.
    if (!rec.rec && this.frames % 30 === 0) this.setupStride = this.options.faceStride > 0 ? Math.round(this.options.faceStride) : this.strideFor(this.timing().face.median);
    const stride = rec.rec ? this.faceStride : this.setupStride;
    if (rec.catchUp) this.faceSkippedToCatchUp += 1;
    const faceRun = !rec.catchUp && (stride <= 1 || (rec.rec ? rec.i : this.frames) % stride === 0);
    let res = { present: false, faces: 0, lm: null, mat: null, blend: null, ms: 0 };
    if (faceRun) {
      try { res = this.face.detect(frame, W, H, rec.tNow); this.faceErrors = 0; } catch (err) {
        // The first few failures are events. Ten in a row means the face model
        // is gone: one more event says so, the page shows it, and no further
        // event is written per frame.
        this.faceErrors = (this.faceErrors || 0) + 1;
        const message = String(err && err.message || err);
        if (this.faceErrors <= 3) this.emit({ type: 'error', t: rec.t, i: rec.i, where: 'face stage', message });
        if (this.faceErrors === 10) this.emit({ type: 'face_model_failed', t: rec.t, i: rec.i, message });
      }
      this.lastFace = res.present;
      // Test only (?facedelay=ms): a face model that is this much slower.
      if (this.options.faceDelayMs > 0) { const end = performance.now() + this.options.faceDelayMs; while (performance.now() < end) { /* busy */ } }
    }
    // Round at the source, exactly as the session stores it, so a live
    // estimator and a replayed one see the same numbers.
    roundArray(res.lm, 100); roundArray(res.mat, 10000);
    // Gaze network stage: this frame's pixels and landmarks go to the gaze worker (or are skipped, latest wins).
    const netOffer = this.net && res.present && res.lm ? this.net.offer(frame, W, H, res.lm, rec) : null;
    const t1 = performance.now();

    // Band rectangle, from this frame's landmarks.
    const b = this.band.update(res.lm, W, H);
    if (b.changed) this.emit({ type: 'band_recentre', t: rec.t, i: rec.i, reason: b.reason, from: b.from ? [b.from.x, b.from.y, b.from.w, b.from.h] : null, to: [b.rect.x, b.rect.y, b.rect.w, b.rect.h] });

    // Video encoder, the same frame object.
    let vts = null;
    if (rec.rec && this.recorder) {
      try { vts = this.recorder.encodeFrame(frame, rec) ?? null; } catch (err) {
        this.emit({ type: 'error', t: rec.t, i: rec.i, where: 'video encoder', message: String(err && err.message || err) });
      }
      const eq = this.recorder.encodeQueue(); if (eq > this.maxEncodeQueue) this.maxEncodeQueue = eq;
    }
    const t2 = performance.now();

    // Band pixels, from this frame. copyTo is asynchronous, so the frame stays
    // open until it resolves. Records are finished in frame order.
    const rect = b.rect;
    const bandPromise = readBand(frame, rect);
    const facePromise = res.lm && rec.i % this.faceEvery === 0 ? lumaStatsOfRect(frame, faceBox(res.lm, W, H)).catch(() => null) : null;
    this.pending += 1; this.maxPending = Math.max(this.maxPending, this.pending);
    const syncMs = t2 - t0;
    this.chain = this.chain.then(async () => {
      let band = null; let faceStats = null;
      try {
        band = await bandPromise;
        if (facePromise) faceStats = await facePromise;
        if (netOffer) await netOffer.done;
      } catch (err) {
        this.emit({ type: 'error', t: rec.t, i: rec.i, where: 'band read', message: String(err && err.message || err) });
      } finally {
        try { frame.close(); } catch { /* closed */ }
      }
      const t3 = performance.now();
      if (band) {
        if (this.cs !== band.cs || this.bandMethod !== band.method) {
          this.emit({ type: 'band_colour', t: rec.t, i: rec.i, cs: band.cs, assumed: band.assumed, format: band.format, method: band.method });
          this.cs = band.cs; this.bandMethod = band.method; this.bandFormat = band.format; this.csAssumed = band.assumed;
        }
      } else {
        band = { x: rect.x, y: rect.y, w: 0, h: 0, format: this.bandFormat || 'i420', data: new Uint8Array(0), cs: this.cs, method: 'failed' };
      }
      const iris = irisDiameterPx(res.lm);
      const q = band.w ? bandStats(band, res.lm) : {};
      if (iris) { q.iris = iris.mean; q.irisR = iris.r; q.irisL = iris.l; }
      if (faceStats) { q.faceLum = faceStats.mean; q.faceClipHi = faceStats.clipHi; q.faceClipLo = faceStats.clipLo; this.quality.setFaceStats(faceStats); }
      roundObject(q, 10000);
      this.quality.push(rec, q, faceRun ? res.present : this.lastFace);
      this.quality.setCamera(this.stream.locked ? this.cameraInterval() : null);
      const t4 = performance.now();
      const ms = { face: t1 - t0, sync: syncMs, band: t3 - t2, stats: t4 - t3, lag: this.nowMain() - rec.tNow };
      if (faceRun) pushCap(this.stageMs.face, ms.face);
      pushCap(this.stageMs.sync, ms.sync); pushCap(this.stageMs.band, ms.band); pushCap(this.stageMs.total, ms.lag);
      this.pending -= 1;

      const cap = {
        ...rec, face: res.present, faceRun, faces: res.faces, lm: res.lm, mat: res.mat,
        blend: this.face.eyeBlend(res.blend), band, q, ms,
      };
      if (rec.rec && this.recorder) {
        try { this.recorder.frame(cap, vts); } catch (err) {
          this.emit({ type: 'error', t: rec.t, i: rec.i, where: 'record', message: String(err && err.stack || err) });
        }
        this.liveFrame(cap);
      }

      // A light record for the page: no pixels, a few points for the preview.
      const pts = [];
      if (res.lm) for (const k of OVERLAY_POINTS) pts.push(res.lm[k * 3], res.lm[k * 3 + 1]);
      const msg = {
        type: 'cap',
        cap: { i: rec.i, t: rec.t, w: W, h: H, rec: !!rec.rec, face: res.present, faces: res.faces, band: [band.x, band.y, band.w, band.h], pts, q, ms },
      };
      // A page that runs an estimator itself (the live page, options.landmarks)
      // also gets the frame record an estimator needs, with the values rounded
      // as a session stores them. No pixels, unless it asks for the eye band
      // (options.landmarks 'band'). Nothing is written anywhere.
      if (this.options.landmarks) {
        msg.full = {
          i: rec.i, t: rec.t, tNow: rec.tNow, tCap: rec.tCap, mediaTime: rec.mediaTime, srcTs: rec.srcTs, drop: rec.drop || 0, w: W, h: H,
          face: res.present, faceRun, faces: res.faces, lm: res.lm, mat: res.mat, blend: cap.blend, q,
          netState: netOffer ? netOffer.state : null,
          band: { x: band.x, y: band.y, w: band.w, h: band.h, format: band.format, cs: band.cs, data: this.options.landmarks === 'band' ? band.data : null },
        };
      }
      this.post(msg);
      if (this.frames % 10 === 0) {
        this.post({
          type: 'quality', summary: this.quality.summary(), lines: this.quality.describe(), timing: this.timing(),
          writer: this.recorder ? { backlog: this.recorder.backlog, encodeQueue: this.recorder.encodeQueue(), counts: this.recorder.counts } : null,
        });
      }
    });
  }

  timing() {
    const sorted = (a) => [...a].sort((x, y) => x - y);
    const o = {};
    for (const [k, a] of Object.entries(this.stageMs)) {
      const b = sorted(a);
      o[k] = { median: b.length ? b[Math.floor(b.length / 2)] : null, p95: b.length ? b[Math.floor(0.95 * (b.length - 1))] : null, max: b.length ? b[b.length - 1] : null, n: b.length };
    }
    o.maxPending = this.maxPending;
    return o;
  }
}
