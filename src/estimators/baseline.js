// Baseline estimator: the standard landmark approach, as the number to beat.
// It uses only the recorded MediaPipe landmarks and transformation matrix. It
// does not look at the eye band.
//
// Features (10):
//   per eye (2 eyes x 2): the iris centre relative to the midpoint of the eye
//     corners, along and across the corner-to-corner line, divided by the eye
//     width
//   head rotation (3): yaw, pitch, roll from the transformation matrix
//   head scale (1): 1 / distance, from the matrix translation
//   head position (2): x / distance and y / distance, from the matrix translation
// Model: features are standardised on the calibration samples, then one ridge
// regression each for screen x and screen y. The ridge strength is chosen by
// leave-one-target-out cross-validation on the calibration targets.
// Fitted on: settled samples (phase 'hold', target visible, face found, eyes
// open) of the calibration samples it is given.
//
// The MediaPipe matrix assumes a camera with a 63 degree vertical field of
// view and an average face, so its distances are relative, not metric. That is
// fine for a regression. Nothing here is filtered over time.
//
// A fitted model can be saved and loaded again (exportModel, importModel): it
// is the feature means and SDs, the two weight vectors, the two intercepts and
// the ridge strength, as plain numbers. JSON keeps a double exactly, so a
// loaded model answers every frame with the same bits as the fitted one.

import { LM } from '../landmarks.js?v=bb73259a83';

const BLINK = 0.5;                       // eyeBlink blendshape above this: no estimate
const LAMBDAS = [1e-4, 1e-3, 1e-2, 1e-1, 1, 10];
const SD_FLOOR = [0.004, 0.004, 0.004, 0.004, 0.004, 0.004, 0.004, 0.0002, 0.002, 0.002];

export const FEATURE_NAMES = ['rEyeU', 'rEyeV', 'lEyeU', 'lEyeV', 'yaw', 'pitch', 'roll', 'scale', 'headX', 'headY'];
const MODEL_VERSION = 1; // of the object exportModel gives

function eyeOffset(lm, a, b, c) {
  const ax = lm[a * 3]; const ay = lm[a * 3 + 1]; const bx = lm[b * 3]; const by = lm[b * 3 + 1];
  const w = Math.hypot(bx - ax, by - ay);
  if (!(w > 1)) return null;
  const ex = (bx - ax) / w; const ey = (by - ay) / w;
  const dx = lm[c * 3] - (ax + bx) / 2; const dy = lm[c * 3 + 1] - (ay + by) / 2;
  return [(dx * ex + dy * ey) / w, (-dx * ey + dy * ex) / w];
}

export function features(bundle) {
  const { lm, mat, blend } = bundle;
  if (!bundle.face || !lm || !mat) return null;
  if (blend && (blend.eyeBlinkLeft > BLINK || blend.eyeBlinkRight > BLINK)) return null;
  // Both eyes are measured left to right in the image.
  const r = eyeOffset(lm, LM.R_OUTER, LM.R_INNER, LM.R_IRIS);
  const l = eyeOffset(lm, LM.L_INNER, LM.L_OUTER, LM.L_IRIS);
  if (!r || !l) return null;
  // mat is column-major: element (row, col) is mat[col * 4 + row].
  const m = (row, col) => mat[col * 4 + row];
  const yaw = Math.atan2(m(0, 2), m(2, 2));
  const pitch = Math.asin(Math.max(-1, Math.min(1, -m(1, 2))));
  const roll = Math.atan2(m(1, 0), m(1, 1));
  const tz = Math.abs(mat[14]);
  if (!(tz > 1e-6)) return null;
  return [r[0], r[1], l[0], l[1], yaw, pitch, roll, 1 / tz, mat[12] / tz, mat[13] / tz];
}

// Solve (A + lambda I) w = b for symmetric positive definite A (n x n, row-major).
function solveRidge(A, b, n, lambda) {
  const M = new Float64Array(n * (n + 1));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) M[i * (n + 1) + j] = A[i * n + j] + (i === j ? lambda : 0);
    M[i * (n + 1) + n] = b[i];
  }
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let i = c + 1; i < n; i++) if (Math.abs(M[i * (n + 1) + c]) > Math.abs(M[p * (n + 1) + c])) p = i;
    if (p !== c) for (let j = 0; j <= n; j++) { const t = M[c * (n + 1) + j]; M[c * (n + 1) + j] = M[p * (n + 1) + j]; M[p * (n + 1) + j] = t; }
    const d = M[c * (n + 1) + c] || 1e-12;
    for (let i = c + 1; i < n; i++) {
      const f = M[i * (n + 1) + c] / d;
      if (f !== 0) for (let j = c; j <= n; j++) M[i * (n + 1) + j] -= f * M[c * (n + 1) + j];
    }
  }
  const w = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i * (n + 1) + n];
    for (let j = i + 1; j < n; j++) s -= M[i * (n + 1) + j] * w[j];
    w[i] = s / (M[i * (n + 1) + i] || 1e-12);
  }
  return w;
}

// rows: [{f: number[], x, y, group}]. Returns the fitted model.
function fit(rows, lambda) {
  const n = rows.length; const d = rows[0].f.length;
  const mu = new Float64Array(d); const sd = new Float64Array(d);
  for (const r of rows) for (let j = 0; j < d; j++) mu[j] += r.f[j] / n;
  for (const r of rows) for (let j = 0; j < d; j++) sd[j] += (r.f[j] - mu[j]) ** 2 / n;
  for (let j = 0; j < d; j++) sd[j] = Math.max(Math.sqrt(sd[j]), SD_FLOOR[j] || 1e-6);
  const lo = new Float64Array(d).fill(Infinity); const hi = new Float64Array(d).fill(-Infinity);
  for (const r of rows) for (let j = 0; j < d; j++) { if (r.f[j] < lo[j]) lo[j] = r.f[j]; if (r.f[j] > hi[j]) hi[j] = r.f[j]; }
  let mx = 0; let my = 0;
  for (const r of rows) { mx += r.x / n; my += r.y / n; }
  const A = new Float64Array(d * d); const bx = new Float64Array(d); const by = new Float64Array(d);
  const z = new Float64Array(d);
  for (const r of rows) {
    for (let j = 0; j < d; j++) z[j] = (r.f[j] - mu[j]) / sd[j];
    for (let i = 0; i < d; i++) {
      bx[i] += z[i] * (r.x - mx) / n; by[i] += z[i] * (r.y - my) / n;
      for (let j = 0; j < d; j++) A[i * d + j] += z[i] * z[j] / n;
    }
  }
  return { mu, sd, mx, my, wx: solveRidge(A, bx, d, lambda), wy: solveRidge(A, by, d, lambda), lambda, lo, hi, rows: n };
}

function predict(model, f) {
  let x = model.mx; let y = model.my;
  for (let j = 0; j < f.length; j++) {
    const z = (f[j] - model.mu[j]) / model.sd[j];
    x += model.wx[j] * z; y += model.wy[j] * z;
  }
  return { x, y };
}

export default function create() {
  let model = null;
  return {
    name: 'baseline',
    usesBand: false, // replay may skip reading band pixels for this estimator
    description: 'iris offset between eye corners per eye, head pose from the MediaPipe matrix, ridge regression',

    // samples: bundles from calibration-role blocks, in time order.
    calibrate(samples) {
      const rows = [];
      for (const b of samples) {
        const s = b.stim;
        if (!s || !s.visible || s.phase !== 'hold') continue;
        const f = features(b);
        if (f) rows.push({ f, x: s.x, y: s.y, group: `${s.block}|${s.targetId}` });
      }
      const groups = [...new Set(rows.map((r) => r.group))];
      if (rows.length < 12 || groups.length < 2) {
        model = null;
        return { ok: false, reason: 'too few settled calibration samples', samples: rows.length, targets: groups.length };
      }
      // Ridge strength by leave-one-target-out cross-validation.
      let best = { lambda: 0.1, err: null };
      if (groups.length >= 3) {
        for (const lambda of LAMBDAS) {
          let sum = 0; let cnt = 0;
          for (const g of groups) {
            const train = rows.filter((r) => r.group !== g); const test = rows.filter((r) => r.group === g);
            const m = fit(train, lambda);
            let ex = 0; let ey = 0;
            for (const r of test) { const p = predict(m, r.f); ex += p.x / test.length; ey += p.y / test.length; }
            sum += Math.hypot(ex - test[0].x, ey - test[0].y); cnt += 1;
          }
          const err = sum / cnt;
          if (best.err === null || err < best.err) best = { lambda, err };
        }
      }
      model = fit(rows, best.lambda);
      let tr = 0;
      for (const r of rows) { const p = predict(model, r.f); tr += ((p.x - r.x) ** 2 + (p.y - r.y) ** 2) / rows.length; }
      return {
        ok: true, samples: rows.length, targets: groups.length, lambda: best.lambda,
        crossValidatedErrorPx: best.err === null ? null : Math.round(best.err * 100) / 100,
        trainRmsPx: Math.round(Math.sqrt(tr) * 100) / 100,
        features: FEATURE_NAMES,
      };
    },

    // Returns {x, y} in screen CSS pixels, or null (no face, a blink, or not calibrated).
    onFrame(bundle) {
      if (!model) return null;
      const f = features(bundle);
      return f ? predict(model, f) : null;
    },

    // The fitted model as plain numbers, or null when nothing is fitted.
    // featureStats describes the rows it was fitted on: a live page can tell
    // from it when the head has left the range the calibration covered.
    exportModel() {
      if (!model) return null;
      const arr = (a) => Array.from(a);
      return {
        estimator: 'baseline', modelVersion: MODEL_VERSION, features: FEATURE_NAMES.slice(),
        mu: arr(model.mu), sd: arr(model.sd), wx: arr(model.wx), wy: arr(model.wy),
        mx: model.mx, my: model.my, lambda: model.lambda,
        featureStats: { names: FEATURE_NAMES.slice(), rows: model.rows ?? null, mean: arr(model.mu), sd: arr(model.sd), min: model.lo ? arr(model.lo) : null, max: model.hi ? arr(model.hi) : null },
      };
    },

    // Load a model that exportModel gave. Throws when it is not one of ours.
    importModel(obj) {
      const d = FEATURE_NAMES.length;
      const vec = (a, what) => {
        if (!Array.isArray(a) || a.length !== d || !a.every((v) => typeof v === 'number' && Number.isFinite(v))) throw new Error(`baseline model: ${what} is not a list of ${d} numbers`);
        return Float64Array.from(a);
      };
      if (!obj || obj.estimator !== 'baseline') throw new Error('baseline model: this is not a model of the baseline estimator');
      if (obj.modelVersion !== MODEL_VERSION) throw new Error(`baseline model: version ${obj.modelVersion}, this code reads version ${MODEL_VERSION}`);
      if (!Array.isArray(obj.features) || obj.features.join() !== FEATURE_NAMES.join()) throw new Error('baseline model: it was fitted on other features than this code computes');
      if (![obj.mx, obj.my, obj.lambda].every((v) => typeof v === 'number' && Number.isFinite(v))) throw new Error('baseline model: intercepts or ridge strength missing');
      const sd = vec(obj.sd, 'sd');
      if (!sd.every((v) => v > 0)) throw new Error('baseline model: a feature SD is not above zero');
      const st = obj.featureStats || {};
      model = {
        mu: vec(obj.mu, 'mu'), sd, wx: vec(obj.wx, 'wx'), wy: vec(obj.wy, 'wy'), mx: obj.mx, my: obj.my, lambda: obj.lambda,
        lo: Array.isArray(st.min) ? Float64Array.from(st.min) : null, hi: Array.isArray(st.max) ? Float64Array.from(st.max) : null, rows: st.rows ?? null,
      };
      return { ok: true, features: FEATURE_NAMES };
    },
  };
}
