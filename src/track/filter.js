/*
 * filter.js: the output stage of the Fovea tracker.
 *
 * One call per camera frame, in, one output sample out. No DOM, no
 * dependencies. Works in Node and in a browser worker. Nothing here may be
 * used upstream of the gaze estimate (the geometry stays same-frame).
 *
 * Usage
 *   import { createGazeFilter } from "./filter.js?v=bb73259a83";
 *   const f = createGazeFilter({ unitsPerDegree: 38 });   // pixels per degree
 *   const out = f.push({ t: 1234.5, x: 410, y: 300, face: true, quality: 0.9 });
 *
 * Options (all optional; a value that makes no sense throws when the filter is made)
 *   backend           "imm" (default, the tuned filter), "oneeuro", "ema".
 *                     All three sit behind the same front end and interface.
 *   unitsPerDegree    unit scale. The filter works in the caller's units.
 *                     Degrees: 1 (default). Pixels: pixels per degree. All
 *                     tuning numbers below are in degrees and are scaled.
 *   sigma0Deg         prior noise before the online estimate is ready (1).
 *   sigmaFloorDeg     floor for the online noise estimate (0.15).
 *   fixedSigmaDeg     switch the online estimate off and use this value. Only
 *                     for tests and comparisons; it is the failure mode the
 *                     review warned about.
 *   postBlinkMs       guard after the last blink frame (200; 150 to 300).
 *   blinkThreshold    blink probability at or above this means closed (0.5).
 *   openMin           eye openness (0..1) below this means closed (0.2).
 *   blinkDriftDeg     uncertainty growth while holding, deg per sqrt(s) (2).
 *   qualityMin        quality score (0..1, higher is better) below this is
 *                     treated as no trusted frame (0.2).
 *   resetAfterLostMs  with no accepted estimate for this long the state is
 *                     dropped and the next estimate starts a new one (1000).
 *                     It does not matter whether frames arrived in between.
 *   eyeMode           "auto" (inverse variance, default), "left", "right".
 *   eyeResidual       { left:{x,y}, right:{x,y} } calibration residual SD in
 *                     caller units. Added in quadrature to each eye's noise.
 *   dedupe            an estimate that is bit-identical to the last one seen
 *                     is a copy, not a measurement (true). This holds for the
 *                     frame and for each eye on its own: a frame of copies is
 *                     a repeated frame, and an eye that sends copies while the
 *                     other eye moves is left out of the fusion. Set it to
 *                     false for an estimator with coarse output steps.
 *   imm               { qFixDeg 0.02, gate 4, pStay 0.95 }. qa is set from the
 *                     measured frame rate: 100 at 30 fps, 200 at 60 fps.
 *   oneEuro, ema      baseline parameters, see the backends below.
 *   fixSplit          { k 0.75, h 6 } change test that ends a fixation when the
 *                     eye has moved by less than the gate can see (in noise SDs,
 *                     see updateFixation).
 *
 * Input per frame (push)
 *   t          ms, real capture time. Intervals may be irregular. A missing
 *              or non-finite t throws and changes nothing. A time at or
 *              before the last one is an out-of-order frame and is ignored,
 *              unless it is more than resetAfterLostMs back: then the clock
 *              has restarted (new camera stream) and the filter starts again
 *              on the new clock, keeping its noise estimate.
 *   x, y       fused estimate, OR
 *   left, right  { x, y, varX, varY, blink, openness } per eye
 *   varX, varY optional measurement variance of the fused estimate (caller
 *              units squared, above zero). Used only as a relative per-frame
 *              weight.
 *   blink      blink probability 0..1, or true / false (either form).
 *   face       false or 0 when no face was found.
 *   quality    blur or quality score, 0..1, higher is better.
 *   Anything that is not a finite number of sane size counts as missing.
 *
 * Output per frame (a new object each time; the caller may change it)
 *   t, frame
 *   raw        { x, y }   fused but unsmoothed (null if none this frame)
 *   filtered   { x, y }   the estimate (held through blinks and loss)
 *   state      "fixation" | "saccade" | "blink" | "lost"
 *   sigma      { x, y }   1-sigma of the filtered value. Inflated for
 *                          correlated noise, grows on every held frame.
 *   fixation   { id, startT, cx, cy, n } or null. cx, cy is the running mean
 *              of raw samples since the fixation started. In a long fixation
 *              it is steadier than filtered (see the limits below). A new
 *              id starts after a saccade the gate saw, and also when the
 *              change test finds that the eye has moved by less than that;
 *              startT is then the time the move was first seen.
 *   noise      { x, y, whiteX, whiteY, rho, n } online estimate. x, y is the
 *              total per-sample SD that drives the filter. rho is the lag-1
 *              autocorrelation of the noise.
 *   eyes       { left, right } fusion weights (0..1) or null
 *   guard      { blink, untilT }
 *   fps        measured rate of new estimates. If this is far from the camera
 *              rate, t is not in milliseconds.
 *   stale      true if the frame was out of order or carried only copies
 *
 * Method notes
 *   Frame interval: from the last 15 intervals between frames that brought
 *   a new estimate, the median of the short ones (dropped frames only
 *   lengthen intervals).
 *   A dropped frame or two is stepped over with its real interval. More
 *   than 100 ms with no frame at all is a stall and is treated like the same
 *   time of lost frames: the state widens, and after resetAfterLostMs it is
 *   dropped.
 *   Noise: 1.4826 * MAD of first differences over the trailing 1.5 s,
 *   divided by sqrt(2), floored, smoothed with a 1.5 s time constant. With
 *   too few differences in the window the last full estimate is kept.
 *   The lag-1 autocorrelation of the differences is c = -(1 - rho) / 2 for
 *   AR(1) noise, so rho = 1 + 2c, estimated over 6 s from pairs that contain
 *   no outliers. A smooth movement of the eye (pursuit, a slow head turn)
 *   also raises c. It raises the correlation at lags 2 to 4 by the same
 *   amount, where AR(1) noise gives zero or less, so that share is measured
 *   there and taken out of c first, and out of the level too. The total SD
 *   is white SD / sqrt(1 - rho). Without that correction the filter would
 *   read slow wander as low noise.
 *   Uncertainty: the filter's posterior SD times sqrt((1 + rho) / (1 - rho)),
 *   never above one sample's SD. White noise gives the plain posterior.
 *   While holding, sigma^2 = last sigma^2 + blinkDriftDeg^2 * time held.
 *   IMM: a fixation model (velocity pinned to zero) and a constant velocity
 *   model, mixed. A position innovation above the gate on the fixation model
 *   resets the state to the new sample (zero lag step), as in the review's
 *   simulation (research/scripts/filter-sim/sim.py, f_imm).
 *
 * Known limits (measured in test/filter.test.mjs)
 *   The multi-model filter never averages for long: in a fixation of any
 *   length its error stays near a third of the raw noise (about 0.3 of it
 *   after 3 s at 30 fps). fixation.cx, cy keeps averaging (about 0.1 after
 *   3 s).
 *   State "saccade" needs a jump the gate can see: 6 noise SDs is labelled
 *   98% of the time, 4 SDs 56%, 3 SDs 20% (30 fps). Below that the output
 *   follows with a lag of a few frames and the state stays "fixation". The
 *   change test still starts a new fixation: within 300 ms for all moves of
 *   3 SDs, 93% of 2 SDs, 17% of 1 SD. Until it does, the old centre takes in
 *   the first samples from the new place.
 *   A still fixation gets a new id now and then: about twice a minute with
 *   white noise at 30 fps (the gate causes 0.7 of these, the change test the
 *   rest), three times a minute with rho 0.9.
 *   With strongly correlated noise (rho 0.9) every filter here is close to
 *   the raw input, and a pursuit on top of such noise lags: 0.62 deg against
 *   0.50 raw in the test. The real autocorrelation is not known yet.
 *   Below about 12 fps with a saccade every few frames the noise estimate
 *   can settle too high. The tuning is for 30 and 60 fps.
 *   One eye reported closed while the other is open is used as a one-eye
 *   frame. The first frame of a blink can look like that.
 */

const SQRT2 = Math.SQRT2;
const LIMIT = 1e12; // a coordinate beyond this is not a measurement (keeps squares finite)
// Most differences one noise tracker keeps, whatever the time unit. Above 85 fps this is
// less than the 6 s correlation window (4.3 s at 120 fps).
const MAX_BUF = 512;
const N_INTERVALS = 15; // recent intervals used for the nominal frame interval
const GAP_FRAMES = 1.6; // an interval longer than this many nominal intervals has frames missing
const DROP_MS = 100; // unseen time up to this is a dropped frame or two, beyond it a hold
const FIX_TAIL = 16; // samples of the running fixation kept to place a split
const FIX_LAG = 6; // the change test compares with the centre as it was this many samples ago

const DEFAULTS = {
  backend: "imm",
  unitsPerDegree: 1,
  sigma0Deg: 1,
  sigmaFloorDeg: 0.15,
  fixedSigmaDeg: null,
  postBlinkMs: 200,
  blinkThreshold: 0.5,
  openMin: 0.2,
  blinkDriftDeg: 2,
  qualityMin: 0.2,
  resetAfterLostMs: 1000,
  eyeMode: "auto",
  eyeResidual: null,
  dedupe: true,
  noiseWindowMs: 1500,
  rhoWindowMs: 6000,
  noiseTauMs: 1500,
  rhoTauMs: 2000,
  imm: { qFixDeg: 0.02, gate: 4, pStay: 0.95, saccadeMs: 100 },
  oneEuro: { fcMin: 1.0, dCut: 1.0, gate: 4 },
  ema: { alpha: 0.3, gate: 4 },
  fixSplit: { k: 0.75, h: 6 },
};

function merge(base, over) {
  const out = { ...base };
  if (over) {
    for (const k of Object.keys(over)) {
      if (over[k] && typeof over[k] === "object" && !Array.isArray(over[k]) && base[k] && typeof base[k] === "object") {
        out[k] = { ...base[k], ...over[k] };
      } else if (over[k] !== undefined) {
        out[k] = over[k];
      }
    }
  }
  return out;
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
// a usable coordinate
const isVal = (v) => isNum(v) && Math.abs(v) < LIMIT;
// a usable variance
const isVar = (v) => isNum(v) && v > 0 && v < LIMIT * LIMIT;
// a blink value: probability, or true / false
const prob = (v) => (v === true ? 1 : v === false ? 0 : isNum(v) ? v : null);
const isObj = (v) => v !== null && typeof v === "object";

function checkOptions(o) {
  const pos = (v) => isNum(v) && v > 0;
  const need = (ok, what) => {
    if (!ok) throw new Error("filter option " + what);
  };
  need(pos(o.unitsPerDegree), "unitsPerDegree must be a number above zero");
  need(pos(o.sigma0Deg), "sigma0Deg must be above zero");
  need(pos(o.sigmaFloorDeg), "sigmaFloorDeg must be above zero");
  need(o.fixedSigmaDeg === null || pos(o.fixedSigmaDeg), "fixedSigmaDeg must be null or above zero");
  need(isNum(o.postBlinkMs) && o.postBlinkMs >= 0, "postBlinkMs must be zero or more");
  need(pos(o.resetAfterLostMs), "resetAfterLostMs must be above zero");
  need(isNum(o.blinkDriftDeg) && o.blinkDriftDeg >= 0, "blinkDriftDeg must be zero or more");
  need(isNum(o.blinkThreshold) && isNum(o.openMin) && isNum(o.qualityMin), "blinkThreshold, openMin and qualityMin must be numbers");
  need(["auto", "left", "right"].includes(o.eyeMode), "eyeMode must be auto, left or right");
  need(pos(o.noiseWindowMs) && pos(o.rhoWindowMs) && pos(o.noiseTauMs) && pos(o.rhoTauMs), "noise windows and time constants must be above zero");
  need(isNum(o.imm.pStay) && o.imm.pStay > 0.5 && o.imm.pStay < 1, "imm.pStay must be between 0.5 and 1");
  need(pos(o.imm.gate) && pos(o.imm.qFixDeg), "imm.gate and imm.qFixDeg must be above zero");
  need(isNum(o.ema.alpha) && o.ema.alpha > 0 && o.ema.alpha <= 1, "ema.alpha must be above 0 and at most 1");
  need(pos(o.ema.gate) && pos(o.oneEuro.gate) && pos(o.oneEuro.fcMin) && pos(o.oneEuro.dCut), "ema.gate, oneEuro.gate, oneEuro.fcMin and oneEuro.dCut must be above zero");
  need(pos(o.fixSplit.k) && pos(o.fixSplit.h), "fixSplit.k and fixSplit.h must be above zero");
}

// Nominal frame interval from recent intervals (ms). Dropped frames only make intervals
// longer, so the level is set by the short ones: take the lower quartile, then the median of
// the intervals within 1.5 times of it. Holds up with 40% of frames dropped.
function nominalInterval(intervals) {
  const a = Float64Array.from(intervals).sort();
  const q = a[Math.floor((a.length - 1) * 0.25)];
  let k = 0;
  while (k < a.length && a[k] <= 1.5 * q) k++;
  return median(a.subarray(0, k));
}

function median(sorted) {
  const n = sorted.length;
  if (n === 0) return NaN;
  const h = n >> 1;
  return n % 2 ? sorted[h] : 0.5 * (sorted[h - 1] + sorted[h]);
}

// 1.4826 * MAD of values (robust SD).
function robustSd(values) {
  const a = Float64Array.from(values).sort();
  const m = median(a);
  const dev = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) dev[i] = Math.abs(a[i] - m);
  dev.sort();
  return { sd: 1.4826 * median(dev), med: m };
}

/* ------------------------------------------------------------------ */
/* Online noise estimate                                              */
/* ------------------------------------------------------------------ */

class NoiseTracker {
  // nAxes streams. floor and prior in caller units. wantRho false: level only.
  constructor(nAxes, o, wantRho = true) {
    this.n = nAxes;
    this.o = o;
    this.wantRho = wantRho;
    this.buf = []; // { t, seq, d: [..] }
    this.prev = null; // { t, seq, v: [..] }
    this.sigma = new Array(nAxes).fill(o.prior); // smoothed total SD
    this.white = new Array(nAxes).fill(o.prior);
    this.ref = new Array(nAxes).fill(o.prior); // white SD from the last full window
    this.rho = 0; // smoothed, not clipped: see rhoClipped()
    this.count = 0;
    this.lastT = null;
  }

  // The smoothed value is kept unclipped so that estimates below zero cancel estimates above
  // it. Clipping each estimate first would push white noise towards a positive rho.
  rhoClipped() {
    return Math.min(0.95, Math.max(0, this.rho));
  }

  breakChain() {
    this.prev = null;
  }

  // The clock restarted: stored times mean nothing now. The learned levels stay.
  rebase() {
    this.buf = [];
    this.prev = null;
    this.lastT = null;
    this.count = 0;
  }

  // seq counts new frames. A difference is taken only between two frames in a row.
  // exclude: leave this frame's difference out (a saccade frame). The sample still
  // becomes the reference for the next difference.
  push(t, v, seq, maxGapMs, exclude = false) {
    const o = this.o;
    const p = this.prev;
    if (!exclude && p && seq === p.seq + 1 && t > p.t && t - p.t <= maxGapMs) {
      this.buf.push({ t, seq, d: v.map((x, i) => x - p.v[i]) });
    }
    this.prev = { t, seq, v: v.slice() };
    const horizon = t - (this.wantRho ? Math.max(o.rhoWindowMs, o.noiseWindowMs) : o.noiseWindowMs);
    let k = 0;
    while (k < this.buf.length && this.buf[k].t < horizon) k++;
    if (this.buf.length - k > MAX_BUF) k = this.buf.length - MAX_BUF;
    if (k > 0) this.buf.splice(0, k);
    this._estimate(t, maxGapMs);
  }

  _estimate(t, maxGapMs) {
    const o = this.o;
    // trailing short window for the level
    const lo = t - o.noiseWindowMs;
    const recent = [];
    for (let i = this.buf.length - 1; i >= 0 && this.buf[i].t >= lo; i--) recent.push(this.buf[i]);
    this.count = recent.length;
    const wFill = Math.min(1, recent.length / 12);
    // The smoothing clock runs on time with data. A gap is not evidence of anything.
    const dtMs = this.lastT === null ? 0 : Math.min(Math.max(0, t - this.lastT), maxGapMs);
    this.lastT = t;
    let moving = 0; // share of var(d) in the short window that is smooth movement, not noise
    if (this.wantRho) {
      const r = this._lags(this.buf);
      // with too little data the last value is kept
      if (r !== null) this.rho += (1 - Math.exp(-dtMs / o.rhoTauMs)) * (r.rho - this.rho);
      const rs = this._lags(recent);
      if (rs !== null) moving = rs.v;
    }
    const rhoUse = this.rhoClipped();
    const aS = 1 - Math.exp(-dtMs / o.noiseTauMs);
    for (let a = 0; a < this.n; a++) {
      // a thin window leans on the last full estimate (the prior until there is one)
      let w2 = this.ref[a] * this.ref[a];
      if (recent.length >= 3) {
        const sw = robustSd(recent.map((e) => e.d[a])).sd / SQRT2;
        // a pursuit adds its own frame-to-frame steps to d; take that share out of the level
        w2 = wFill * sw * sw * (1 - moving) + (1 - wFill) * w2;
      }
      const white = Math.sqrt(w2);
      this.white[a] = white;
      if (wFill >= 1) this.ref[a] = white;
      const total = Math.max(o.floor, white / Math.sqrt(1 - rhoUse));
      this.sigma[a] += aS * (total - this.sigma[a]);
    }
  }

  // Correlation of the first differences d at lags 1 to 4, over the given entries.
  //
  // For AR(1) noise corr(d_i, d_{i+1}) = c = -(1 - rho) / 2, so rho = 1 + 2 c.
  // A smooth movement of the eye (pursuit, a slow head turn) adds the same positive share v
  // of var(d) to the correlation at every short lag. AR(1) noise gives
  // -rho^(k-1) (1 - rho) / 2 at lag k, which is zero or below. So v is the mean correlation
  // at lags 2 to 4 where that is positive, and c is corrected to (c - v) / (1 - v).
  //
  // Returns { rho, v } or null when there is too little data. rho may be below zero (see
  // rhoClipped). v is the share of var(d) that is movement, 0 to 0.9.
  _lags(b) {
    const n = b.length;
    if (n < 20) return null;
    const sd = [];
    const med = [];
    for (let a = 0; a < this.n; a++) {
      const r = robustSd(b.map((e) => e.d[a]));
      sd.push(r.sd);
      med.push(r.med);
    }
    const K = 4;
    const num = [0, 0, 0, 0, 0];
    const den = [0, 0, 0, 0, 0];
    const cnt = [0, 0, 0, 0, 0];
    for (let i = 1; i < n; i++) {
      for (let j = 1; j <= K && j <= i; j++) {
        // entries are in frame order; a difference left out (a saccade) makes a hole in seq
        const lag = Math.abs(b[i].seq - b[i - j].seq);
        if (lag > K) break;
        for (let a = 0; a < this.n; a++) {
          const lim = 3.5 * sd[a];
          const p = b[i - j].d[a] - med[a];
          const q = b[i].d[a] - med[a];
          if (!(sd[a] > 0) || Math.abs(p) > lim || Math.abs(q) > lim) continue;
          num[lag] += p * q;
          den[lag] += p * p;
          cnt[lag]++;
        }
      }
    }
    if (cnt[1] < 40 || den[1] <= 0) return null;
    const c = num[1] / den[1];
    let vs = 0;
    let vn = 0;
    for (let k = 2; k <= K; k++) {
      if (cnt[k] >= 40 && den[k] > 0) {
        vs += num[k] / den[k];
        vn++;
      }
    }
    const v = vn ? Math.min(0.9, Math.max(0, vs / vn)) : 0;
    return { rho: Math.min(0.95, Math.max(-1, 1 + (2 * (c - v)) / (1 - v))), v };
  }
}

/* ------------------------------------------------------------------ */
/* Back ends. Same interface:                                         */
/*   step(dt, z[2], sig[2], rscale, ctx) -> { x[2], sd[2], saccade }  */
/*   hold(dt, growth)                    -> { x[2] }                  */
/*   reset()                                                          */
/* dt is the time in seconds since the last step or hold.             */
/* ------------------------------------------------------------------ */

function lerpFps(fps, at30, at60) {
  const f = Math.min(60, Math.max(30, fps));
  return at30 + ((f - 30) / 30) * (at60 - at30);
}

// Probability that a two-state chain with per-step stay probability p is in the same
// state after k steps (k may be a fraction). It tends to one half, it never goes below.
function stayProb(p, k) {
  return 0.5 + 0.5 * Math.pow(2 * p - 1, k);
}

class ImmAxis {
  constructor() {
    this.ready = false;
  }

  init(z, R, u) {
    this.p = [z, z]; // position of the two models
    this.v = [0, 0];
    this.P = [
      [R, 0, 1.0 * u * u],
      [R, 0, 1.0 * u * u],
    ]; // [P00, P01, P11]
    this.mu = [0.9, 0.1];
    this.ready = true;
  }

  // Returns a candidate update; commit() applies it. No mutation here.
  propose(dt, z, R, prm) {
    const { qFix, qa, gate, pStay, u } = prm;
    const PI = [
      [pStay, 1 - pStay],
      [1 - pStay, pStay],
    ];
    const mu = this.mu;
    const c = [PI[0][0] * mu[0] + PI[1][0] * mu[1], PI[0][1] * mu[0] + PI[1][1] * mu[1]];
    const mix = [
      [(PI[0][0] * mu[0]) / c[0], (PI[0][1] * mu[0]) / c[1]],
      [(PI[1][0] * mu[1]) / c[0], (PI[1][1] * mu[1]) / c[1]],
    ];
    const cand = { x: [], P: [], L: [0, 0], c, e0: 0, s0: 1 };
    const out = { gateNorm: 0 };
    for (let j = 0; j < 2; j++) {
      const w0 = mix[0][j];
      const w1 = mix[1][j];
      const pm = w0 * this.p[0] + w1 * this.p[1];
      const vm = w0 * this.v[0] + w1 * this.v[1];
      const dp0 = this.p[0] - pm;
      const dp1 = this.p[1] - pm;
      const dv0 = this.v[0] - vm;
      const dv1 = this.v[1] - vm;
      const Pm00 = w0 * (this.P[0][0] + dp0 * dp0) + w1 * (this.P[1][0] + dp1 * dp1);
      const Pm01 = w0 * (this.P[0][1] + dp0 * dv0) + w1 * (this.P[1][1] + dp1 * dv1);
      const Pm11 = w0 * (this.P[0][2] + dv0 * dv0) + w1 * (this.P[1][2] + dv1 * dv1);
      let xp, vp, P00, P01, P11;
      if (j === 0) {
        xp = pm;
        vp = 0;
        P00 = Pm00 + qFix * qFix * dt;
        P01 = 0;
        P11 = 1e-4 * u * u;
      } else {
        xp = pm + dt * vm;
        vp = vm;
        P00 = Pm00 + 2 * dt * Pm01 + dt * dt * Pm11 + (qa * qa * dt ** 4) / 4;
        P01 = Pm01 + dt * Pm11 + (qa * qa * dt ** 3) / 2;
        P11 = Pm11 + qa * qa * dt * dt;
      }
      const e = z - xp;
      const S = P00 + R;
      const K0 = P00 / S;
      const K1 = P01 / S;
      if (j === 0) {
        out.gateNorm = Math.abs(e) / Math.sqrt(S);
      }
      cand.x[j] = [xp + K0 * e, vp + K1 * e];
      cand.P[j] = [P00 - K0 * P00, P01 - K0 * P01, P11 - K1 * P01];
      cand.L[j] = Math.exp((-0.5 * e * e) / S) / Math.sqrt(2 * Math.PI * S);
    }
    out.gate = out.gateNorm > gate;
    out.cand = cand;
    return out;
  }

  commit(cand) {
    let mu = [cand.L[0] * cand.c[0], cand.L[1] * cand.c[1]];
    const s = mu[0] + mu[1];
    mu = s > 0 ? [mu[0] / s, mu[1] / s] : [0.5, 0.5];
    mu = mu.map((m) => Math.min(1, Math.max(1e-3, m)));
    const s2 = mu[0] + mu[1];
    this.mu = [mu[0] / s2, mu[1] / s2];
    this.p = [cand.x[0][0], cand.x[1][0]];
    this.v = [cand.x[0][1], cand.x[1][1]];
    this.P = cand.P;
  }

  mix() {
    const m = this.mu;
    const pos = m[0] * this.p[0] + m[1] * this.p[1];
    const d0 = this.p[0] - pos;
    const d1 = this.p[1] - pos;
    const varr = m[0] * (this.P[0][0] + d0 * d0) + m[1] * (this.P[1][0] + d1 * d1);
    return { pos, sd: Math.sqrt(Math.max(0, varr)) };
  }

  hold(dt, growth) {
    const g = growth * growth * dt;
    this.P[0][0] += g;
    this.P[1][0] += g;
  }
}

class ImmBackend {
  constructor(o) {
    this.o = o;
    this.ax = [new ImmAxis(), new ImmAxis()];
    this.lastHitT = -Infinity;
  }

  reset() {
    this.ax = [new ImmAxis(), new ImmAxis()];
    this.lastHitT = -Infinity;
  }

  step(dt, z, sig, rscale, ctx) {
    const o = this.o;
    const u = ctx.u;
    const prm = {
      qFix: o.imm.qFixDeg * u,
      qa: lerpFps(ctx.fps, 100, 200) * u,
      gate: o.imm.gate,
      pStay: stayProb(o.imm.pStay, dt / ctx.dtNom),
      u,
    };
    const R = [sig[0] * sig[0] * rscale, sig[1] * sig[1] * rscale];
    if (!this.ax[0].ready) {
      for (let a = 0; a < 2; a++) this.ax[a].init(z[a], R[a], u);
      return this._out(false, ctx.t);
    }
    const prop = [this.ax[0].propose(dt, z[0], R[0], prm), this.ax[1].propose(dt, z[1], R[1], prm)];
    const hit = prop[0].gate || prop[1].gate;
    for (let a = 0; a < 2; a++) {
      const reset = prop[a].gate || (hit && prop[a].gateNorm > 0.5 * o.imm.gate);
      if (reset) {
        const A = this.ax[a];
        A.p = [z[a], z[a]];
        A.v = [0, 0];
        A.P = [
          [R[a], 0, 4 * u * u],
          [R[a], 0, 4 * u * u],
        ];
        A.mu = [0.9, 0.1];
      } else {
        this.ax[a].commit(prop[a].cand);
      }
    }
    if (hit) this.lastHitT = ctx.t;
    return this._out(hit, ctx.t);
  }

  _out(hit, t) {
    const m = [this.ax[0].mix(), this.ax[1].mix()];
    const mu1 = Math.max(this.ax[0].mu[1], this.ax[1].mu[1]);
    const sacc = hit || (t - this.lastHitT <= this.o.imm.saccadeMs && mu1 > 0.5);
    return { x: [m[0].pos, m[1].pos], sd: [m[0].sd, m[1].sd], saccade: sacc };
  }

  // The eye may have moved while nothing was seen: widen the position of both models.
  hold(dt, growth) {
    for (const A of this.ax) if (A.ready) A.hold(dt, growth);
    const m = [this.ax[0].mix(), this.ax[1].mix()];
    return { x: [m[0].pos, m[1].pos] };
  }
}

class OneEuroBackend {
  constructor(o) {
    this.o = o;
    this.reset();
  }
  reset() {
    this.y = null;
    this.dx = [0, 0];
    this.alpha = 1;
    this.held = 0;
  }
  step(dt, z, sig, rscale, ctx) {
    const o = this.o;
    const u = ctx.u;
    if (!this.y) {
      this.y = z.slice();
      return { x: this.y.slice(), sd: sig.slice(), saccade: false };
    }
    // the interval that counts is the time since the last accepted sample
    dt += this.held;
    this.held = 0;
    const beta = lerpFps(ctx.fps, 0.2, 0.5);
    const a = (fc) => dt / (dt + 1 / (2 * Math.PI * fc));
    let hit = false;
    for (let i = 0; i < 2; i++) {
      const d = (z[i] - this.y[i]) / dt / u; // deg/s
      const ad = a(o.oneEuro.dCut);
      this.dx[i] += ad * (d - this.dx[i]);
      const fc = o.oneEuro.fcMin + beta * Math.abs(this.dx[i]);
      const al = a(fc);
      if (i === 0) this.alpha = al;
      if (Math.abs(z[i] - this.y[i]) / (sig[i] * Math.sqrt(rscale)) > o.oneEuro.gate) hit = true;
      this.y[i] += al * (z[i] - this.y[i]);
    }
    const f = Math.sqrt(this.alpha / (2 - this.alpha));
    return { x: this.y.slice(), sd: [sig[0] * f, sig[1] * f], saccade: hit };
  }
  hold(dt) {
    this.held += dt;
    return { x: this.y ? this.y.slice() : [NaN, NaN] };
  }
}

class EmaBackend {
  constructor(o) {
    this.o = o;
    this.reset();
  }
  reset() {
    this.y = null;
    this.held = 0;
  }
  step(dt, z, sig, rscale, ctx) {
    const o = this.o;
    if (!this.y) {
      this.y = z.slice();
      return { x: this.y.slice(), sd: sig.slice(), saccade: false };
    }
    dt += this.held;
    this.held = 0;
    // alpha is per nominal frame; scale for irregular intervals
    const al = 1 - Math.pow(1 - o.ema.alpha, dt / ctx.dtNom);
    let hit = false;
    for (let i = 0; i < 2; i++) {
      if (Math.abs(z[i] - this.y[i]) / (sig[i] * Math.sqrt(rscale)) > o.ema.gate) hit = true;
      this.y[i] += al * (z[i] - this.y[i]);
    }
    const f = Math.sqrt(al / (2 - al));
    return { x: this.y.slice(), sd: [sig[0] * f, sig[1] * f], saccade: hit };
  }
  hold(dt) {
    this.held += dt;
    return { x: this.y ? this.y.slice() : [NaN, NaN] };
  }
}

const BACKENDS = { imm: ImmBackend, oneeuro: OneEuroBackend, ema: EmaBackend };

/* ------------------------------------------------------------------ */
/* Front end: fusion, guards, noise, fixation bookkeeping              */
/* ------------------------------------------------------------------ */

function cloneOut(q) {
  return {
    ...q,
    raw: q.raw ? { ...q.raw } : null,
    filtered: q.filtered ? { ...q.filtered } : null,
    sigma: { ...q.sigma },
    fixation: q.fixation ? { ...q.fixation } : null,
    noise: { ...q.noise },
    eyes: q.eyes ? { ...q.eyes } : null,
    guard: { ...q.guard },
  };
}

const NO_FACE = { eyesForm: false, closed: false, usable: [], fresh: [], any: false, repeat: false };

export function createGazeFilter(userOpts = {}) {
  const o = merge(DEFAULTS, userOpts);
  const BackendClass = BACKENDS[o.backend];
  if (!BackendClass) throw new Error("unknown backend " + o.backend);
  checkOptions(o);
  const u = o.unitsPerDegree;
  const growth = o.blinkDriftDeg * u;
  const fixedSig = isNum(o.fixedSigmaDeg) ? o.fixedSigmaDeg * u : null;

  const noiseOpts = {
    prior: o.sigma0Deg * u,
    floor: o.sigmaFloorDeg * u,
    noiseWindowMs: o.noiseWindowMs,
    rhoWindowMs: o.rhoWindowMs,
    noiseTauMs: o.noiseTauMs,
    rhoTauMs: o.rhoTauMs,
  };
  const floor2 = noiseOpts.floor * noiseOpts.floor;

  let st;
  function fresh() {
    return {
      frame: -1,
      seq: 0, // counts frames that carry something new
      lastT: null,
      lastNewT: null,
      intervals: [],
      dtNom: null,
      gapMs: 100,
      backend: new BackendClass(o),
      noise: new NoiseTracker(2, noiseOpts),
      eyeNoise: { left: new NoiseTracker(2, noiseOpts, false), right: new NoiseTracker(2, noiseOpts, false) },
      eyeBias: { left: [0, 0], right: [0, 0] },
      eyeBiasN: 0,
      prevIn: null, // last fused estimate seen, to spot copies
      lastEye: { left: null, right: null }, // last estimate seen per eye
      lastKind: null, // what the last frame with a new estimate was: "measure" | "blink" | "lost"
      lastRaw: null,
      satRun: 0,
      prevExclude: false,
      lastOut: null,
      lastAcceptT: null, // time of the last accepted estimate
      lastStepT: null, // time of the last backend step or hold
      holdBase: [0, 0], // sigma reported with the last accepted estimate
      heldS: 0, // seconds held since then
      blinkUntil: -Infinity,
      needInit: true,
      fix: null,
      fixCounter: 0,
      varEma: null,
    };
  }
  st = fresh();

  function reset() {
    st = fresh();
  }

  // Timestamps jumped back by more than any reordering: a new stream on a new clock.
  // Start again, but keep what was learned about the noise and the eyes.
  function restartClock() {
    const old = st;
    st = fresh();
    st.frame = old.frame;
    st.seq = old.seq;
    st.fixCounter = old.fixCounter;
    st.intervals = old.intervals;
    st.dtNom = old.dtNom;
    st.gapMs = old.gapMs;
    st.noise = old.noise;
    st.eyeNoise = old.eyeNoise;
    st.noise.rebase();
    st.eyeNoise.left.rebase();
    st.eyeNoise.right.rebase();
    st.eyeBias = old.eyeBias;
    st.eyeBiasN = old.eyeBiasN;
    st.varEma = old.varEma;
  }

  // What one frame carries. Changes no state.
  //   usable: estimates that are valid and not behind a closed lid
  //   fresh:  usable estimates that are not copies of the last one seen
  //   any:    the frame has at least one valid estimate
  //   repeat: every valid estimate in the frame is a copy (a repeated frame)
  function classify(s) {
    const closedBy = (e) => {
      const p = prob(e.blink);
      return (p !== null && p >= o.blinkThreshold) || (isNum(e.openness) && e.openness < o.openMin);
    };
    const frameClosed = closedBy(s);
    const c = { eyesForm: isObj(s.left) || isObj(s.right), closed: frameClosed, usable: [], fresh: [], any: false, repeat: false };
    let anyValid = false;
    let allCopies = true;
    const see = (name, valid, lidClosed, prev, x, y) => {
      if (!valid) return;
      anyValid = true;
      const copy = o.dedupe && prev !== null && prev[0] === x && prev[1] === y;
      if (!copy) allCopies = false;
      if (lidClosed) return;
      c.usable.push(name);
      if (!copy) c.fresh.push(name);
    };
    if (!c.eyesForm) {
      see("xy", isVal(s.x) && isVal(s.y), frameClosed, st.prevIn, s.x, s.y);
    } else {
      for (const name of ["left", "right"]) {
        if (o.eyeMode === "left" && name === "right") continue;
        if (o.eyeMode === "right" && name === "left") continue;
        const e = s[name];
        if (!isObj(e)) continue;
        const eyeClosed = closedBy(e);
        if (eyeClosed) c.closed = true;
        see(name, isVal(e.x) && isVal(e.y), eyeClosed || frameClosed, st.lastEye[name], e.x, e.y);
      }
    }
    c.any = anyValid;
    c.repeat = anyValid && allCopies;
    return c;
  }

  // Note the estimates of this frame, so the next frame can spot copies.
  function remember(s, c) {
    if (!c.eyesForm) {
      if (isVal(s.x) && isVal(s.y)) st.prevIn = [s.x, s.y];
      return;
    }
    for (const name of ["left", "right"]) {
      const e = s[name];
      if (isObj(e) && isVal(e.x) && isVal(e.y)) st.lastEye[name] = [e.x, e.y];
    }
  }

  // Fused estimate of one frame from its fresh estimates.
  // learn: also update the per-eye noise and the per-eye offsets (accepted frames only).
  // Returns { z:[x,y], eyes:{left,right}|null, callerVar }
  function fuse(s, c, t, learn) {
    if (!c.eyesForm) {
      const cv = isVar(s.varX) && isVar(s.varY) ? [s.varX, s.varY] : null;
      return { z: [s.x, s.y], eyes: null, callerVar: cv };
    }
    const names = c.fresh;
    // weights
    const w = {};
    for (const name of names) {
      const e = s[name];
      const tr = st.eyeNoise[name];
      if (learn) tr.push(t, [e.x, e.y], st.seq, st.gapMs);
      const res = o.eyeResidual && isObj(o.eyeResidual[name]) ? o.eyeResidual[name] : null;
      const rx = res && isNum(res.x) ? res.x : 0;
      const ry = res && isNum(res.y) ? res.y : 0;
      // An eye never counts as quieter than the noise floor. A constant reading would
      // otherwise get zero variance and an infinite weight.
      const vx = Math.max(isVar(e.varX) ? e.varX : tr.white[0] * tr.white[0], floor2 * (isVar(e.varX) ? 1e-6 : 1)) + rx * rx;
      const vy = Math.max(isVar(e.varY) ? e.varY : tr.white[1] * tr.white[1], floor2 * (isVar(e.varY) ? 1e-6 : 1)) + ry * ry;
      w[name] = [1 / vx, 1 / vy];
    }
    // fuse: remove each eye's slow offset, then weight by inverse variance
    const z = [0, 0];
    const raw0 = [0, 0];
    const sw = [0, 0];
    for (const name of names) {
      for (let a = 0; a < 2; a++) {
        const val = a === 0 ? s[name].x : s[name].y;
        z[a] += w[name][a] * (val - st.eyeBias[name][a]);
        raw0[a] += w[name][a] * val;
        sw[a] += w[name][a];
      }
    }
    for (let a = 0; a < 2; a++) {
      z[a] /= sw[a];
      raw0[a] /= sw[a];
    }
    if (learn && names.length === 2) {
      // learn each eye's offset from the weighted mean, slowly
      st.eyeBiasN++;
      const al = Math.max(1 / st.eyeBiasN, 0.01);
      for (const name of names) {
        for (let a = 0; a < 2; a++) {
          const val = a === 0 ? s[name].x : s[name].y;
          st.eyeBias[name][a] += al * (val - raw0[a] - st.eyeBias[name][a]);
        }
      }
    }
    const eyes = { left: 0, right: 0 };
    for (const name of names) eyes[name] = w[name][0] / sw[0];
    const fusedVar = [1 / sw[0], 1 / sw[1]];
    let cv = null;
    if (isVar(s.varX) && isVar(s.varY)) cv = [s.varX, s.varY];
    else if (names.every((nm) => isVar(s[nm].varX) && isVar(s[nm].varY))) cv = fusedVar;
    return { z, eyes, callerVar: cv };
  }

  function push(sample) {
    if (!isObj(sample) || !isNum(sample.t)) throw new Error("sample.t must be a finite number (ms)");
    const t = sample.t;
    if (st.lastT !== null && t <= st.lastT) {
      if (st.lastT - t <= o.resetAfterLostMs) {
        // out of order or duplicate time: change nothing, repeat the last output
        const rep = cloneOut(st.lastOut);
        rep.stale = true;
        return rep;
      }
      restartClock();
    }
    st.frame++;
    const frame = st.frame;
    st.lastT = t;

    // ---- what the frame carries ----
    const face = !(sample.face === false || sample.face === 0);
    const lowQuality = isNum(sample.quality) && sample.quality < o.qualityMin;
    const c = face ? classify(sample) : NO_FACE;
    if (face) remember(sample, c);

    // ---- nominal interval: the time between frames that bring a new estimate ----
    // Repeated frames do not count. Frames with no estimate do not count either: when
    // every frame is delivered twice, two lost frames cannot be told from one.
    if (!c.repeat) st.seq++;
    if (c.any && !c.repeat) {
      if (st.lastNewT !== null) {
        st.intervals.push(t - st.lastNewT);
        if (st.intervals.length > N_INTERVALS) st.intervals.shift();
        st.dtNom = nominalInterval(st.intervals) / 1000;
        st.gapMs = st.dtNom * 1000 * GAP_FRAMES;
      }
      st.lastNewT = t;
    }
    const dtNom = st.dtNom || 1 / 30;
    const fps = 1 / dtNom;

    // ---- decide mode ----
    // A closed lid is judged on every frame, copy or not: a detector that freezes its
    // estimate while the eye is shut must still start and extend the guard.
    const blinkNow = face && c.closed && c.usable.length === 0;
    const noFresh = c.usable.length > 0 && c.fresh.length === 0;
    let mode; // "measure" | "blink" | "lost" | "repeat"
    let copied = false;
    if (!face) {
      mode = "lost";
    } else if (blinkNow) {
      st.blinkUntil = t + o.postBlinkMs;
      mode = "blink";
    } else if (lowQuality || c.usable.length === 0) {
      mode = "lost";
    } else if (t < st.blinkUntil) {
      mode = "blink";
    } else if (noFresh) {
      // only copies: nothing new to accept. A copy of an accepted estimate repeats the last
      // output. A copy of a held frame stays held.
      copied = true;
      mode = st.lastKind === "measure" ? "repeat" : st.lastKind || "lost";
    } else {
      mode = "measure";
    }
    if (!copied) st.lastKind = mode;

    // fused estimate of this frame, if it has a new one (also shown while holding)
    const fz = face && c.fresh.length > 0 ? fuse(sample, c, t, mode === "measure") : null;
    const rawNow = fz ? fz.z : noFresh ? st.lastRaw : null;
    if (fz) st.lastRaw = fz.z.slice();

    let out;
    if (mode === "measure") {
      const since = st.lastAcceptT === null ? Infinity : t - st.lastAcceptT;
      const restart = st.needInit || since > o.resetAfterLostMs;
      if (restart && !st.needInit) {
        st.backend.reset();
        st.fix = null;
      }
      if (restart) st.noise.breakChain();
      const nz = st.noise; // this frame's difference is added after the step
      let sig = nz.sigma.slice();
      let rho = nz.rhoClipped();
      if (fixedSig !== null) {
        sig = [fixedSig, fixedSig];
        rho = 0;
      }
      // relative per-frame variance and quality weight
      let rscale = 1;
      if (fz.callerVar) {
        const m = 0.5 * (fz.callerVar[0] + fz.callerVar[1]);
        if (st.varEma === null) st.varEma = m;
        st.varEma += (1 - Math.exp(-dtNom / 5)) * (m - st.varEma);
        rscale *= Math.min(16, Math.max(0.25, m / st.varEma));
      }
      if (isNum(sample.quality) && sample.quality < 1) rscale /= Math.max(sample.quality, 0.25);
      let dt = dtNom;
      if (!restart) {
        dt = (t - st.lastStepT) / 1000;
        if ((dt - dtNom) * 1000 > DROP_MS) {
          // A stall, not a dropped frame. The unseen time is a hold, exactly as if lost
          // frames had arrived. A dropped frame or two is stepped over with its real interval:
          // widening the state for those costs precision and gains nothing (measured).
          st.backend.hold(dt - dtNom, growth);
          dt = dtNom;
        }
      }
      const r = st.backend.step(dt, fz.z, sig, rscale, { u, fps, dtNom, t });
      st.needInit = false;
      st.lastAcceptT = t;
      st.lastStepT = t;
      const infl = Math.sqrt((1 + rho) / (1 - rho));
      const cap = [sig[0] * Math.sqrt(rscale), sig[1] * Math.sqrt(rscale)];
      const sd = [Math.min(r.sd[0] * infl, cap[0]), Math.min(r.sd[1] * infl, cap[1])];
      st.holdBase = sd.slice();
      st.heldS = 0;
      const state = r.saccade ? "saccade" : "fixation";
      // Saccade frames are left out of the noise estimate, but only the first three in a row:
      // a long run of gate hits means the noise went up, and the estimate must be able to follow.
      st.satRun = r.saccade ? st.satRun + 1 : 0;
      const exclude = (st.satRun > 0 && st.satRun <= 3) || st.prevExclude;
      st.prevExclude = st.satRun > 0 && st.satRun <= 3;
      nz.push(t, fz.z, st.seq, st.gapMs, exclude);
      updateFixation(state, t, fz.z, restart, cap, (1 + rho) / (1 - rho));
      out = build(t, frame, fz.z, r.x, state, sd, fz.eyes, sig, rho, false, fps);
    } else if (mode === "repeat") {
      out = cloneOut(st.lastOut);
      out.t = t;
      out.frame = frame;
      out.fps = fps;
      out.stale = true;
      out.guard = { blink: false, untilT: st.blinkUntil };
    } else {
      // hold: blink, blink guard or lost
      const eyes = fz ? fz.eyes : null;
      if (st.needInit) {
        out = build(t, frame, rawNow, null, mode, [Infinity, Infinity], eyes, st.noise.sigma, 0, mode === "blink", fps);
      } else {
        const dt = Math.max(0, (t - st.lastStepT) / 1000);
        const r = st.backend.hold(dt, growth);
        st.lastStepT = t;
        st.heldS += dt;
        const g = growth * Math.sqrt(st.heldS);
        const sd = [Math.hypot(st.holdBase[0], g), Math.hypot(st.holdBase[1], g)];
        if (t - st.lastAcceptT > o.resetAfterLostMs) st.fix = null;
        out = build(t, frame, rawNow, r.x, mode, sd, eyes, st.noise.sigma, st.noise.rhoClipped(), mode === "blink", fps);
      }
      out.stale = copied;
      // the noise chain cannot span a hold
      st.noise.breakChain();
    }
    // keep a private copy: the caller owns the object it gets
    st.lastOut = cloneOut(out);
    return out;
  }

  // samples: [[t, x, y], ...] that already belong to the new fixation
  function startFixation(samples) {
    st.fixCounter++;
    let sx = 0;
    let sy = 0;
    for (const p of samples) {
      sx += p[1];
      sy += p[2];
    }
    // cu: one-sided running sums of the change test, per axis and direction
    st.fix = { id: st.fixCounter, startT: samples[0][0], sx, sy, n: samples.length, cu: [0, 0, 0, 0], tail: samples.slice() };
  }

  // sd: SD of one raw sample per axis. widen: variance factor for correlated noise.
  //
  // The gate only sees a jump of about 4 noise SDs or more in one frame. A smaller saccade
  // would leave the fixation running, and its centre would then be a blend of two places.
  // So each new sample is also tested with a two-sided CUSUM (slack k, limit h, in noise
  // SDs) against the centre as it was FIX_LAG samples ago, so that a move does not pull its
  // own reference along (early in a fixation the lag is half its length). When a sum
  // crosses the limit the eye has moved. The most likely frame of the move is then looked
  // for among the last FIX_TAIL samples (the split that makes the two means differ most),
  // and a new fixation starts there.
  function updateFixation(state, t, z, restart, sd, widen) {
    if (state === "saccade") {
      st.fix = null;
      return;
    }
    if (restart) st.fix = null;
    if (!st.fix) {
      startFixation([[t, z[0], z[1]]]);
      return;
    }
    const F = st.fix;
    // reference: the fixation without its newest samples
    const lag = Math.min(FIX_LAG, F.n >> 1);
    let rx = F.sx;
    let ry = F.sy;
    for (let j = F.tail.length - lag; j < F.tail.length; j++) {
      rx -= F.tail[j][1];
      ry -= F.tail[j][2];
    }
    const rn = F.n - lag;
    const ref = [rx / rn, ry / rn];
    const limit = o.fixSplit.h * Math.min(widen, 10);
    const grow = Math.sqrt(1 + 1 / rn); // the reference is itself uncertain early on
    let alarm = false;
    for (let a = 0; a < 2; a++) {
      const r = (z[a] - ref[a]) / (sd[a] * grow);
      for (let side = 0; side < 2; side++) {
        const v = Math.max(0, F.cu[2 * a + side] + (side ? -r : r) - o.fixSplit.k);
        F.cu[2 * a + side] = v;
        if (v > limit) alarm = true;
      }
    }
    F.sx += z[0];
    F.sy += z[1];
    F.n++;
    F.tail.push([t, z[0], z[1]]);
    if (F.tail.length > FIX_TAIL) F.tail.shift();
    if (!alarm) return;
    // where did it move? Try every split of the tail against the rest of the fixation.
    const m = F.tail.length;
    let best = m - 1;
    let bestStat = -1;
    let ax = 0;
    let ay = 0;
    for (let j = m - 1; j >= 0; j--) {
      ax += F.tail[j][1];
      ay += F.tail[j][2];
      const na = m - j;
      const nb = F.n - na;
      if (nb < 1) break;
      const dx = (ax / na - (F.sx - ax) / nb) / sd[0];
      const dy = (ay / na - (F.sy - ay) / nb) / sd[1];
      const stat = ((dx * dx + dy * dy) * na * nb) / (na + nb);
      if (stat > bestStat) {
        bestStat = stat;
        best = j;
      }
    }
    startFixation(F.tail.slice(best));
  }

  function build(t, frame, rawz, filt, state, sd, eyes, sig, rho, guardBlink, fps) {
    const nz = st.noise;
    const fix = st.fix ? { id: st.fix.id, startT: st.fix.startT, cx: st.fix.sx / st.fix.n, cy: st.fix.sy / st.fix.n, n: st.fix.n } : null;
    return {
      t,
      frame,
      raw: rawz ? { x: rawz[0], y: rawz[1] } : null,
      filtered: filt ? { x: filt[0], y: filt[1] } : null,
      state,
      sigma: { x: sd[0], y: sd[1] },
      fixation: state === "saccade" ? null : fix,
      noise: { x: sig[0], y: sig[1], whiteX: nz.white[0], whiteY: nz.white[1], rho, n: nz.count },
      eyes: eyes ? { ...eyes } : null,
      guard: { blink: guardBlink, untilT: st.blinkUntil },
      fps,
      stale: false,
    };
  }

  return { push, reset, options: o };
}

export function createEmaFilter(opts = {}) {
  return createGazeFilter({ ...opts, backend: "ema" });
}

export function createOneEuroFilter(opts = {}) {
  return createGazeFilter({ ...opts, backend: "oneeuro" });
}

// For tests only.
export const _internals = { stayProb };
