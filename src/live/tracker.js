// LiveTracker: everything between a frame's landmarks and the point drawn on
// the screen, with no DOM in it. The live page feeds it frame records from the
// pipeline; the Node tests feed it the frames of a recorded session. It is the
// same code in both.
//
//   frame record -> bundle (makeBundle, the function replay uses)
//                -> estimator.onFrame          the profile's answer ("raw")
//                -> touch-up correction        ("corrected", still unfiltered)
//                -> output filter              (app/src/track/filter.js)
//
// Raw, corrected and filtered are all kept on every output, so nothing the
// filter does can hide what the estimator said.
//
//   const tr = new LiveTracker({ estimator, estimatorName, screen, pxPerDegree })
//   tr.useProfile(profile)            a saved model (importModel)
//   tr.setCorrection(c)               a touch-up result, or null
//   tr.stim(rec)                      a stimulus log record, while targets are shown
//   const out = await tr.frame(cap)   one frame; see below
//   tr.collect('touchup') ... tr.stopCollect()   rows of the frames in between
//
// Fitting from scratch: tr.beginCalibration() before the calibration protocol
// starts. Frames are then driven through EstimatorRunner, the class the
// recorder's live estimator and replay use: calibration-role samples are
// gathered, the fit is made when the first target of another role appears,
// and the validation targets that follow are answered by the fitted model
// without their labels. tr.endCalibration() makes the fit if none was made.
//
// Output of frame():
//   { i, t, face, blink, raw, corrected, filtered, sigma, state, fps, noise,
//     fixation, stale, stim, outside }
//   raw        the estimator's answer {x, y} in screen CSS px, or null
//   corrected  raw after the touch-up correction, or null
//   filtered   the filter's estimate {x, y} or null (held through blinks)
//   sigma      the filter's 1-sigma {x, y}: noise only, not calibration error
//   state      'fixation' | 'saccade' | 'blink' | 'lost'
//   stim       the label of this frame (only while targets are shown)
//   outside    {worst, name}: how far the head is outside the fitted range
//
// Labels. A frame's label is the stimulus record at or before the frame's
// time (StimTrack.at). On the page the stimulus log and the frames arrive on
// one thread, and a frame is handled after its capture time, so every record
// up to that time is already there.

import { StimTrack, makeBundle, EstimatorRunner } from '../bundle.js?v=bb73259a83';
import { createGazeFilter } from '../track/filter.js?v=bb73259a83';
import { applyCorrection } from './touchup.js?v=bb73259a83';
import { outsideFittedRange } from './profile.js?v=bb73259a83';

// The filter works in degrees. When the viewing distance is not known its
// tuning assumes this one: it only scales the noise floor and the prior, the
// noise level itself is measured from the stream.
export const ASSUMED_DISTANCE_CM = 60;
export const ASSUMED_PX_PER_CM = 43; // about 110 pixels per inch, when the screen size is not known either

export function blinkOf(blend) {
  if (!blend) return null;
  const l = blend.eyeBlinkLeft; const r = blend.eyeBlinkRight;
  if (typeof l !== 'number' && typeof r !== 'number') return null;
  return Math.max(typeof l === 'number' ? l : 0, typeof r === 'number' ? r : 0);
}

export class LiveTracker {
  // estimator: an estimator object (a module's default export, called).
  // features: the module's features(bundle) function, if it has one (used
  // only to say when the head has left the fitted range).
  constructor({ estimator, estimatorName = null, features = null, screen = null, pxPerDegree = null, filter = {} } = {}) {
    if (!estimator || typeof estimator.onFrame !== 'function') throw new Error('LiveTracker needs an estimator');
    this.est = estimator; this.name = estimatorName || estimator.name || 'estimator';
    this.features = features; this.screen = screen;
    this.filterOptions = { ...filter, unitsPerDegree: pxPerDegree > 0 ? pxPerDegree : (filter.unitsPerDegree || ASSUMED_PX_PER_CM * ASSUMED_DISTANCE_CM * Math.tan(Math.PI / 180)) };
    this.filter = createGazeFilter(this.filterOptions);
    this.stimTrack = new StimTrack({ keepMs: 30000 });
    this.profile = null; this.correction = null; this.runner = null; this.ready = false;
    this.rows = null; this.collectKind = null; this.last = null; this.frames = 0; this.lastT = -Infinity;
    this.chain = Promise.resolve();
  }

  // What the filter was made with, for the logs.
  filterInfo() {
    const o = this.filter.options;
    return { backend: o.backend, unitsPerDegree: Math.round(o.unitsPerDegree * 1000) / 1000, sigma0Deg: o.sigma0Deg, sigmaFloorDeg: o.sigmaFloorDeg, postBlinkMs: o.postBlinkMs, blinkThreshold: o.blinkThreshold, resetAfterLostMs: o.resetAfterLostMs, imm: o.imm };
  }

  setScreen(screen) { this.screen = screen; }

  setPxPerDegree(v) {
    if (!(v > 0) || v === this.filterOptions.unitsPerDegree) return;
    this.filterOptions = { ...this.filterOptions, unitsPerDegree: v };
    this.filter = createGazeFilter(this.filterOptions);
  }

  useProfile(profile) {
    if (typeof this.est.importModel !== 'function') throw new Error(`the estimator "${this.name}" cannot load a saved model (it has no importModel)`);
    this.est.importModel(profile.model);
    this.profile = profile; this.runner = null; this.ready = true; this.correction = null;
    this.filter.reset();
  }

  // c: what fitTouchup returned, or null. A correction that is not ok, or
  // that found nothing to correct, is the same as none.
  setCorrection(c) { this.correction = c && c.ok && c.changed !== false ? c : null; this.filter.reset(); }

  beginCalibration() {
    this.runner = new EstimatorRunner(this.est, { gapMs: Infinity });
    this.ready = false; this.profile = null; this.correction = null; this.filter.reset();
  }

  // Fit now if the protocol ended on a calibration block. Returns the fits made.
  async endCalibration() {
    const r = this.runner;
    if (!r) return [];
    await this.chain;
    if (r.pending > 0) await r.fit(this.lastT);
    this.ready = r.calibrated;
    this.runner = null;
    return r.calibrations;
  }

  stim(rec) { this.stimTrack.push(rec); }

  collect(kind) { this.rows = []; this.collectKind = kind; }

  stopCollect() { const r = this.rows || []; this.rows = null; this.collectKind = null; return r; }

  // One frame. cap: {i, t, w, h, face, faceRun, faces, lm, mat, blend, q, band, ...}
  // as the pipeline hands it over. Frames are handled in the order given.
  frame(cap) {
    const p = this.chain.then(() => this._frame(cap));
    this.chain = p.catch(() => {});
    return p;
  }

  async _frame(cap) {
    this.frames += 1; this.lastT = cap.t;
    const stim = this.stimTrack.at(cap.t);
    const bundle = makeBundle(cap, stim, this.screen);
    if (!bundle.faceRun && !this.runner) {
      // The face model was not run on this frame (a slow computer runs it on
      // every second or third frame). There is nothing new: the last output
      // stands, and the filter is not told about a frame that carries nothing.
      const held = this.last ? { ...this.last, i: cap.i, t: cap.t, stim, stale: true, noFaceRun: true }
        : { i: cap.i, t: cap.t, face: false, faceRun: false, blink: null, raw: null, corrected: null, filtered: null, sigma: { x: Infinity, y: Infinity }, state: 'lost', fps: null, noise: null, fixation: null, stale: true, stim, outside: null, noFaceRun: true };
      if (this.rows) this.rows.push({ frameId: cap.i, t: cap.t, stim, pred: null, corrected: null, filtered: null, state: held.state, noFaceRun: true });
      return held;
    }
    let raw = null;
    if (this.runner) {
      raw = await this.runner.push(bundle);
      if (this.runner.calibrated) this.ready = true;
    } else if (this.ready) {
      // The estimator answers without the label (see bundle.js).
      const out = this.est.onFrame(stim ? { ...bundle, stim: null } : bundle);
      if (out && Number.isFinite(out.x) && Number.isFinite(out.y)) raw = { x: out.x, y: out.y };
    }
    const corrected = raw ? applyCorrection(this.correction, raw) : null;
    const blink = blinkOf(bundle.blend);
    const sample = { t: cap.t, face: bundle.face };
    if (corrected) { sample.x = corrected.x; sample.y = corrected.y; }
    if (blink !== null) sample.blink = blink;
    const f = this.filter.push(sample);
    let outside = null;
    if (this.features && this.profile && this.profile.featureStats && bundle.face) {
      try { outside = outsideFittedRange(this.profile.featureStats, this.features(bundle)); } catch { outside = null; }
    }
    const out = {
      i: cap.i, t: cap.t, face: bundle.face, faceRun: bundle.faceRun, blink, raw, corrected,
      filtered: f.filtered, sigma: f.sigma, state: f.state, fps: f.fps, noise: f.noise, fixation: f.fixation, stale: f.stale,
      stim, outside,
    };
    if (this.rows) this.rows.push({ frameId: cap.i, t: cap.t, stim, pred: raw, corrected, filtered: f.filtered ? { x: f.filtered.x, y: f.filtered.y } : null, state: f.state });
    this.last = out;
    return out;
  }
}
