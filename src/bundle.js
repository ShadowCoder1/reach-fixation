// The frame bundle: what an estimator is given for each frame, live or in
// replay. It is built by the same function in both cases, from values that are
// rounded at the source exactly as they are written to the session, so a
// method developed against replay sees the same numbers live.
//
// bundle = {
//   frameId   our frame counter
//   t         frame time, ms on the performance.now() clock of the recording
//   tNow, tCap, mediaTime   the raw times (see capture.js)
//   width, height           size of the camera frame in pixels
//   face      true when a face was found in this frame
//   faceRun   false when the face model was not run on this frame (a slow
//             machine or a fast camera): then lm, mat and blend are null
//   faces     how many faces MediaPipe reported
//   lm        Float32Array(478 * 3) landmarks in frame pixels (x, y, z), or null
//   mat       Float32Array(16) facial transformation matrix, column-major, or null
//   blend     {name: score} eye-related blendshapes, or null
//   band      {x, y, w, h, format, data, cs}: the eye band cut from this frame,
//             as the camera delivered it. For format 'i420' data holds the
//             luma plane (w * h bytes), then U and V (w/2 * h/2 each), rows top
//             to bottom. cs is the colour code the frame declared. band.js has
//             bandLuma(band), bandPlanes(band) and bandRgb(band). data is null
//             for an estimator that says it does not use the band.
//   q         per-frame quality scalars (see quality.js)
//   stim      the stimulus state at time t, or null when no target was shown:
//             {block, kind, role, targetId, x, y, visible, phase, sub, bg, age,
//              vx, vy, pace}
//             x, y are CSS pixels of the screen, as drawn in the last display
//             frame at or before t. age is t minus the time of that display
//             frame (ms). vx, vy (pursuit) and pace (head pose) are null for
//             other blocks.
//   screen    the screen description from meta.json (same object every frame)
// }
//
// Estimator interface (app/src/estimators/<name>.js, default export a factory):
//   const est = create({ screen, camera, participant })
//   await est.calibrate(samples)   samples: bundles from calibration-role blocks
//   est.onFrame(bundle)            returns {x, y} in screen CSS pixels, or null
// Optional, for an estimator whose fitted personal model can be saved (see
// app/src/live/profile.js):
//   est.exportModel()              the fitted model as plain JSON (numbers
//                                  only, no pixels), or null when not fitted.
//                                  It may carry featureStats {names, mean, sd,
//                                  min, max} of the rows it was fitted on.
//   est.importModel(obj)           load such a model in place of calibrate().
//                                  Throws when obj is not a model it can read.
//                                  After it, onFrame answers exactly as the
//                                  estimator that exported the model did.
//
// What an estimator is told. Labels reach it only through calibrate(): those
// bundles carry stim, and only calibration-role frames get there. The bundle
// given to onFrame has stim null on every frame, so an answer can never be
// read off the label, on a validation frame or on any other. The factory gets
// the screen, the camera description and the participant's answers from
// meta.json. It does not get the protocol, which lists the validation targets.

export function roundArray(a, scale) {
  if (!a) return a;
  for (let i = 0; i < a.length; i++) a[i] = Math.round(a[i] * scale) / scale;
  return a;
}

export function roundObject(o, scale) {
  if (!o) return o;
  for (const k of Object.keys(o)) if (typeof o[k] === 'number') o[k] = Math.round(o[k] * scale) / scale;
  return o;
}

// Stimulus log with lookup by time. Live: push records as they arrive (it keeps
// the last few seconds). Replay: load the whole log.
export class StimTrack {
  constructor({ keepMs = Infinity, maxAgeMs = 100 } = {}) {
    this.recs = []; this.keepMs = keepMs; this.maxAgeMs = maxAgeMs; this.cursor = 0;
  }

  push(rec) {
    this.recs.push(rec);
    if (Number.isFinite(this.keepMs) && this.recs.length > 4096 && rec.t - this.recs[2048].t > this.keepMs) {
      this.recs.splice(0, 2048); this.cursor = 0;
    }
  }

  // State at time t: the last record at or before t, exactly as it was drawn.
  // Nothing from a later record is used. The live pipeline has not seen the
  // next record when it handles a frame, so a lookup that reached forward
  // would give a replay other labels than the live run had. The target on the
  // glass also stays where it was drawn until the next display frame. A
  // consumer that wants the intended position of a moving target between
  // display frames can add vx * age / 1000 itself.
  // Null when no target was on screen: the last record says the target is gone
  // (visible false, written on the first display frame without it), or it is
  // older than maxAgeMs (the display stalled, or the log ends).
  at(t) {
    const r = this.recs;
    if (!r.length || t < r[0].t) return null;
    let lo = 0; let hi = r.length - 1;
    // Lookups are nearly always in time order: try near the last answer first.
    if (this.cursor < r.length && r[this.cursor].t <= t) {
      lo = this.cursor;
      let step = 1;
      while (lo + step < r.length && r[lo + step].t <= t) { lo += step; step *= 2; }
      hi = Math.min(r.length - 1, lo + step);
    }
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (r[mid].t <= t) lo = mid; else hi = mid - 1; }
    this.cursor = lo;
    const a = r[lo];
    const age = t - a.t;
    if (a.visible === false || age > this.maxAgeMs) return null;
    return {
      block: a.block, kind: a.kind, role: a.role, targetId: a.targetId,
      x: a.x, y: a.y, visible: a.visible, phase: a.phase, sub: a.sub ?? null, bg: a.bg ?? null, age,
      vx: a.vx ?? null, vy: a.vy ?? null, pace: a.pace ?? null,
    };
  }

  // Time of the newest record held (live: how far the stimulus log has got).
  get lastT() { return this.recs.length ? this.recs[this.recs.length - 1].t : -Infinity; }
}

// The label a frame was given, as one string, so a live run and a replay can
// be compared frame by frame.
export function stimKey(stim) {
  return stim ? `${stim.block}|${stim.targetId}|${stim.phase}|${stim.x}|${stim.y}` : null;
}

// cap: a capture record from the pipeline (live) or the session reader (replay).
export function makeBundle(cap, stim, screen) {
  return {
    frameId: cap.i, t: cap.t, tNow: cap.tNow, tCap: cap.tCap, mediaTime: cap.mediaTime,
    width: cap.w, height: cap.h,
    face: !!cap.face, faceRun: cap.faceRun !== false && cap.faceRun !== 0, faces: cap.faces || 0,
    lm: cap.lm || null, mat: cap.mat || null, blend: cap.blend || null,
    band: cap.band, q: cap.q || {},
    stim: stim || null, screen: screen || null,
    // The gaze network's answer for this frame ({pitch, yaw, fc, ...}), or null. Only the live page with the
    // unigaze estimator sets it (app/src/gaze/net-merge.js).
    net: cap.net || null,
  };
}

// Drives an estimator in time order, the same way live and in replay.
//  - Bundles with a visible target in a calibration-role block are kept as
//    calibration samples.
//  - calibrate(samples) is called with every sample so far when new samples
//    are waiting and either a target of another role appears or one second
//    passes with no calibration target. Calibration blocks that follow each
//    other are therefore fitted once, together.
//  - onFrame(bundle) is called for every frame. Its answer is kept only once a
//    calibration has been fitted.
export class EstimatorRunner {
  constructor(estimator, { gapMs = 1000, onCalibrate = null } = {}) {
    this.est = estimator; this.gapMs = gapMs; this.onCalibrate = onCalibrate;
    this.samples = []; this.pending = 0; this.lastCalT = -Infinity;
    this.calibrations = []; this.calibrated = false;
  }

  async push(bundle) {
    const s = bundle.stim;
    const isCal = !!(s && s.role === 'calibration');
    if (isCal && s.visible) { this.samples.push(bundle); this.pending += 1; this.lastCalT = bundle.t; }
    const otherRole = !!(s && !isCal);
    if (this.pending > 0 && (otherRole || bundle.t - this.lastCalT > this.gapMs)) await this.fit(bundle.t);
    let pred = null;
    // The estimator answers without the label (see the header).
    const out = this.est.onFrame(s ? { ...bundle, stim: null } : bundle);
    if (this.calibrated && out && Number.isFinite(out.x) && Number.isFinite(out.y)) pred = out;
    return pred;
  }

  async fit(t) {
    const t0 = performance.now();
    const info = await this.est.calibrate(this.samples);
    this.pending = 0; this.calibrated = true;
    const rec = { t, samples: this.samples.length, ms: performance.now() - t0, info: info ?? null };
    this.calibrations.push(rec);
    if (this.onCalibrate) this.onCalibrate(rec);
  }
}
