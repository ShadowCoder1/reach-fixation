// saccade: the eye-embedding model of saccade.js (github.com/jspsych/saccadejs, MIT) with its ridge regression.
//
// The model runs in a worker (app/src/gaze/saccade-worker.js). It reads a 144 x 36 grey strip of both eyes and
// gives 128 numbers and a usability weight; its answer for a frame arrives in bundle.net:
//   net = { emb: Float32Array(128), w }
// This file does the rest, and nothing in it touches a pixel (the file is the same as saccade.js's ridge.ts and
// calibration.ts in what it computes, and lab/experiments/saccade_compare.py in Python):
//   - calibrate: ridge regression without an intercept from the 128 numbers to
//     (x / screen width - 0.5, y / screen height - 0.5), one row per settled frame of a fixation target, each row
//     weighted by the usability weight (plus 1e-7), penalty 3.
//   - onFrame: the 128 numbers times the 128 x 2 matrix, plus 0.5, times the screen size.
// Frames without a network answer get no prediction. Blinks are left to the live page's filter, as in the
// Python measurement.
//
// Licence of the model: MIT (saccade.js). See app/src/gaze/saccade-crop.js for the port of its crop.

export const DIM = 128;
export const LAMBDA = 3;
const EPS = 1e-7;
const MODEL_VERSION = 1;
const MIN_TARGETS = 3;
const MIN_SAMPLES = 12;

// ---------------------------------------------------------------------------
// Ridge (Cholesky), pure functions: the unit tests compare them with numpy.

// rows: [{e: array(d), w, x, y}] with x, y the labels (already centred). Returns the d x 2 matrix as a flat
// Float64Array (row i: [kx, ky]). Weighted: Xt diag(w + 1e-7) X + lambda I.
export function normalEquations(rows, d = DIM) {
  const a = new Float64Array(d * d); const b = new Float64Array(d * 2);
  for (const r of rows) {
    const wt = r.w + EPS;
    for (let i = 0; i < d; i++) {
      const v = r.e[i] * wt;
      if (v === 0) continue;
      const ro = i * d;
      for (let j = 0; j < d; j++) a[ro + j] += v * r.e[j];
      b[i * 2] += v * r.x; b[i * 2 + 1] += v * r.y;
    }
  }
  return { a, b, d };
}

export function solveNormal(a0, b0, d, lambda) {
  const a = Float64Array.from(a0);
  for (let i = 0; i < d; i++) a[i * d + i] += lambda;
  for (let i = 0; i < d; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = a[i * d + j];
      for (let k = 0; k < j; k++) sum -= a[i * d + k] * a[j * d + k];
      if (i === j) { if (!(sum > 0)) throw new Error('the normal equations are not positive definite'); a[i * d + j] = Math.sqrt(sum); } else a[i * d + j] = sum / a[j * d + j];
    }
  }
  const y = new Float64Array(d * 2);
  for (let i = 0; i < d; i++) {
    let s0 = b0[i * 2]; let s1 = b0[i * 2 + 1];
    for (let k = 0; k < i; k++) { s0 -= a[i * d + k] * y[k * 2]; s1 -= a[i * d + k] * y[k * 2 + 1]; }
    const l = a[i * d + i]; y[i * 2] = s0 / l; y[i * 2 + 1] = s1 / l;
  }
  const out = new Float64Array(d * 2);
  for (let i = d - 1; i >= 0; i--) {
    let s0 = y[i * 2]; let s1 = y[i * 2 + 1];
    for (let k = i + 1; k < d; k++) { s0 -= a[k * d + i] * out[k * 2]; s1 -= a[k * d + i] * out[k * 2 + 1]; }
    const l = a[i * d + i]; out[i * 2] = s0 / l; out[i * 2 + 1] = s1 / l;
  }
  return out;
}

export function ridgeFit(rows, lambda = LAMBDA, d = DIM) {
  if (!rows.length) throw new Error('ridgeFit: no rows');
  const n = normalEquations(rows, d);
  return solveNormal(n.a, n.b, d, lambda);
}

// e (array of d) times K (flat d x 2) -> [x, y] before the 0.5.
export function ridgePredict(e, K, d = DIM) {
  let x = 0; let y = 0;
  for (let i = 0; i < d; i++) { x += e[i] * K[i * 2]; y += e[i] * K[i * 2 + 1]; }
  return [x, y];
}

// ---------------------------------------------------------------------------

export const FEATURE_NAMES = Array.from({ length: DIM }, (_, i) => `emb${i}`);

// {e, w} or null.
export function features(bundle) {
  const n = bundle && bundle.net;
  if (!bundle || !bundle.face || !n || !n.emb || n.emb.length !== DIM) return null;
  const w = Number.isFinite(n.w) ? n.w : 1;
  for (let i = 0; i < DIM; i++) if (!Number.isFinite(n.emb[i])) return null;
  return { e: n.emb, w };
}

export default function create(info = {}) {
  let K = null; let size = null; // size: [width, height] of the screen the labels were fractions of
  const sizeOf = (s) => (s && s.width > 0 && s.height > 0 ? [s.width, s.height] : null);
  const infoSize = sizeOf(info && info.screen);
  return {
    name: 'saccade',
    usesBand: false,
    description: 'saccade.js eye-embedding model (MIT) with a weighted ridge regression to the screen position',

    // samples: bundles from calibration-role blocks, in time order.
    async calibrate(samples) {
      let sz = infoSize;
      for (const b of samples) { const s = sizeOf(b.screen); if (s) { sz = s; break; } }
      if (!sz) return { ok: false, reason: 'the screen size is not known', samples: 0, targets: 0 };
      const rows = []; const groups = [];
      for (const b of samples) {
        const s = b.stim;
        if (!s || !s.visible || s.phase !== 'hold' || s.kind === 'pursuit' || s.kind === 'headpose') continue;
        const f = features(b);
        if (!f) continue;
        const g = `${s.block}|${s.targetId}`;
        let gi = groups.findIndex((q) => q.id === g);
        if (gi < 0) { groups.push({ id: g, x: s.x, y: s.y, rows: [] }); gi = groups.length - 1; }
        const r = { e: Float64Array.from(f.e), w: f.w, x: s.x / sz[0] - 0.5, y: s.y / sz[1] - 0.5 };
        rows.push(r); groups[gi].rows.push(r);
      }
      if (rows.length < MIN_SAMPLES || groups.length < MIN_TARGETS) {
        K = null;
        return { ok: false, reason: 'too few settled fixation samples with a network answer', samples: rows.length, targets: groups.length };
      }
      const total = normalEquations(rows);
      let cv = null;
      if (groups.length >= 4) {
        // Leave one target out, from the normal equations: total minus the target's own.
        let sum = 0; let n = 0;
        for (const g of groups) {
          const own = normalEquations(g.rows);
          const a = new Float64Array(total.a.length); const b = new Float64Array(total.b.length);
          for (let i = 0; i < a.length; i++) a[i] = total.a[i] - own.a[i];
          for (let i = 0; i < b.length; i++) b[i] = total.b[i] - own.b[i];
          let Kg;
          try { Kg = solveNormal(a, b, DIM, LAMBDA); } catch { continue; }
          let ex = 0; let ey = 0;
          for (const r of g.rows) { const p = ridgePredict(r.e, Kg); ex += (p[0] + 0.5) * sz[0]; ey += (p[1] + 0.5) * sz[1]; }
          ex /= g.rows.length; ey /= g.rows.length;
          sum += Math.hypot(ex - g.x, ey - g.y); n += 1;
        }
        cv = n ? sum / n : null;
      }
      K = solveNormal(total.a, total.b, DIM, LAMBDA); size = sz;
      let tr = 0;
      for (const r of rows) { const p = ridgePredict(r.e, K); tr += ((p[0] - r.x) * sz[0]) ** 2 + ((p[1] - r.y) * sz[1]) ** 2; }
      const rnd = (v) => Math.round(v * 100) / 100;
      return {
        ok: true, samples: rows.length, targets: groups.length, fixationSamples: rows.length,
        crossValidatedErrorPx: cv === null ? null : rnd(cv), trainRmsPx: rnd(Math.sqrt(tr / rows.length)),
        lambda: LAMBDA, features: 'emb128',
      };
    },

    // {x, y} in screen CSS px, or null (no network answer, no face, or not calibrated).
    onFrame(bundle) {
      if (!K) return null;
      const f = features(bundle);
      if (!f) return null;
      const sz = sizeOf(bundle.screen) || infoSize || size;
      if (!sz) return null;
      const p = ridgePredict(f.e, K);
      const x = (p[0] + 0.5) * sz[0]; const y = (p[1] + 0.5) * sz[1];
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    },

    exportModel() {
      if (!K) return null;
      return { estimator: 'saccade', modelVersion: MODEL_VERSION, dim: DIM, lambda: LAMBDA, K: Array.from(K), screen: size ? { width: size[0], height: size[1] } : null, featureStats: null };
    },

    importModel(obj) {
      if (!obj || obj.estimator !== 'saccade') throw new Error('saccade model: this is not a model of the saccade estimator');
      if (obj.modelVersion !== MODEL_VERSION) throw new Error(`saccade model: version ${obj.modelVersion}, this code reads version ${MODEL_VERSION}`);
      if (obj.dim !== DIM) throw new Error(`saccade model: it was fitted on ${obj.dim} numbers per frame, this code computes ${DIM}`);
      if (!Array.isArray(obj.K) || obj.K.length !== DIM * 2 || !obj.K.every((v) => typeof v === 'number' && Number.isFinite(v))) throw new Error('saccade model: K is not 128 x 2 numbers');
      const s = obj.screen;
      if (s !== null && s !== undefined && !(s.width > 0 && s.height > 0)) throw new Error('saccade model: the screen size is not usable');
      K = Float64Array.from(obj.K); size = s ? [s.width, s.height] : null;
      return { ok: true, features: 'emb128' };
    },
  };
}
