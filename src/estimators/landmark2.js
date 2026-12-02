// landmark2: a second landmark-only estimator. Like the baseline it uses only
// the recorded MediaPipe landmarks and transformation matrix, not the eye band.
// It comes out of the anatomy of the first real session
// (lab/results/owner_session_anatomy.md), where the baseline's error was
// traced to three things: its head terms (1/distance and head position)
// extrapolating after a change of posture, a gain below 1 from fitting every
// frame of the head-movement block, and a weak vertical signal.
//
// Columns (14):
//   iris (4)     per eye, the iris centre relative to the midpoint of the eye
//                corners, along and across the corner line, over the eye width
//                (the baseline's four)
//   lids (4)     per eye, the upper and the lower lid across the corner line
//                (mean of five mesh points each), over the eye width
//   squares (3)  of the two-eye mean iris offset: along squared, across
//                squared, along times across, centred on the still-head mean
//   rotation (3) yaw, pitch, roll from the matrix
// Not used: 1/distance and head position.
// Model: ridge regression for screen x and screen y. Columns are standardised
// on the fitting frames, except the rotation columns, which are divided by a
// fixed 10 degrees: with a still head the penalty then removes them, and with
// head movement in the calibration they are fitted.
// Fitted on:
//   - settled fixation frames (phase 'hold' of fixation blocks);
//   - pursuit frames at constant speed, labelled with the target position
//     lagMs earlier. lagMs is found per calibration: a still-head model of the
//     iris columns answers the pursuit frames, and the lag (0 to 250 ms) at
//     which those answers are closest to the earlier target position is taken
//     (if the best lag is the end of the search, the pursuit frames are left out);
//   - head-movement frames whose yaw and pitch are within 15 degrees of the
//     still-head pose (the median over the settled fixation frames).
// With fewer than 9 fixation targets and no pursuit it falls back to the iris
// and rotation columns.
// Nothing here is filtered over time.

import { LM } from '../landmarks.js?v=bb73259a83';

const BLINK = 0.5;              // eyeBlink blendshape above this: no estimate
const LAMBDA = 1e-3;            // ridge strength, standardised columns
const LAMBDA_ROT = 1e-2;        // ridge strength, rotation columns
const ROT_UNIT = 10 * Math.PI / 180;
const ENVELOPE = 15 * Math.PI / 180;
const LAG_STEP_MS = 10;
const LAG_MAX_MS = 250;
const LAG_PRE_LAMBDA = 1e-4;    // the still-head model used to find the lag
const MIN_TARGETS_FULL = 9;     // fixation targets needed for lids and squares without pursuit
const MIN_PURSUIT_FULL = 200;   // or this many usable pursuit frames

// Lid contours of the MediaPipe mesh, without the two points next to the corners.
const R_UPPER = [161, 160, 159, 158, 157];
const R_LOWER = [163, 144, 145, 153, 154];
const L_UPPER = [384, 385, 386, 387, 388];
const L_LOWER = [381, 380, 374, 373, 390];

const MODEL_VERSION = 1; // of the object exportModel gives

// What features(bundle) returns for a frame, in this order.
export const FEATURE_NAMES = ['rEyeU', 'rEyeV', 'lEyeU', 'lEyeV', 'rLidUp', 'lLidUp', 'rLidLow', 'lLidLow', 'yaw', 'pitch', 'roll'];
// The model's columns when all of them are in use: the squares are built from the features.
export const COLUMN_NAMES = ['rEyeU', 'rEyeV', 'lEyeU', 'lEyeV', 'rLidUp', 'lLidUp', 'rLidLow', 'lLidLow', 'u2', 'v2', 'uv', 'yaw', 'pitch', 'roll'];
const FULL = { iris: true, lids: true, squares: true, rot: true };

// One eye in its own frame: the iris and the lids relative to the midpoint of
// the corners (a left, b right in the image), in units of the eye width.
function eyeColumns(lm, a, b, iris, upper, lower) {
  const ax = lm[a * 3]; const ay = lm[a * 3 + 1]; const bx = lm[b * 3]; const by = lm[b * 3 + 1];
  const w = Math.hypot(bx - ax, by - ay);
  if (!(w > 1)) return null;
  const ex = (bx - ax) / w; const ey = (by - ay) / w;
  const mx = (ax + bx) / 2; const my = (ay + by) / 2;
  const across = (i) => (-(lm[i * 3] - mx) * ey + (lm[i * 3 + 1] - my) * ex) / w;
  const dx = lm[iris * 3] - mx; const dy = lm[iris * 3 + 1] - my;
  let up = 0; let low = 0;
  for (const i of upper) up += across(i) / upper.length;
  for (const i of lower) low += across(i) / lower.length;
  return [(dx * ex + dy * ey) / w, (-dx * ey + dy * ex) / w, up, low];
}

// Per-frame values in the order of FEATURE_NAMES. Null: no estimate.
export function features(bundle) {
  const { lm, mat, blend } = bundle;
  if (!bundle.face || !lm || !mat) return null;
  if (blend && (blend.eyeBlinkLeft > BLINK || blend.eyeBlinkRight > BLINK)) return null;
  const r = eyeColumns(lm, LM.R_OUTER, LM.R_INNER, LM.R_IRIS, R_UPPER, R_LOWER);
  const l = eyeColumns(lm, LM.L_INNER, LM.L_OUTER, LM.L_IRIS, L_UPPER, L_LOWER);
  if (!r || !l) return null;
  // mat is column-major: element (row, col) is mat[col * 4 + row].
  const m = (row, col) => mat[col * 4 + row];
  const yaw = Math.atan2(m(0, 2), m(2, 2));
  const pitch = Math.asin(Math.max(-1, Math.min(1, -m(1, 2))));
  const roll = Math.atan2(m(1, 0), m(1, 1));
  if (!(Math.abs(mat[14]) > 1e-6)) return null;
  const c = [r[0], r[1], l[0], l[1], r[2], l[2], r[3], l[3], yaw, pitch, roll];
  for (let j = 0; j < c.length; j++) if (!Number.isFinite(c[j])) return null;
  return c;
}

// The model's columns from the raw values. centre: [mean along, mean across] of the two-eye iris offset.
function design(c, centre, use) {
  const out = [c[0], c[1], c[2], c[3]];
  if (use.lids) out.push(c[4], c[5], c[6], c[7]);
  if (use.squares) {
    const u = (c[0] + c[2]) / 2 - centre[0]; const v = (c[1] + c[3]) / 2 - centre[1];
    out.push(u * u, v * v, u * v);
  }
  if (use.rot) out.push(c[8], c[9], c[10]);
  return out;
}

function columnInfo(use) {
  const names = COLUMN_NAMES.filter((_, j) => (j < 4) || (j < 8 && use.lids) || (j >= 8 && j < 11 && use.squares) || (j >= 11 && use.rot));
  return { names, rot: names.map((n) => n === 'yaw' || n === 'pitch' || n === 'roll') };
}

// Solve A w = b for symmetric positive definite A (n x n, row-major), partial pivoting.
function solve(A, b, n) {
  const M = new Float64Array(n * (n + 1));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) M[i * (n + 1) + j] = A[i * n + j];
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

// rows: [{f: number[], x, y}]. lambda and fixedSd are per column (fixedSd null: the column's own SD).
function fit(rows, lambda, fixedSd) {
  const n = rows.length; const d = rows[0].f.length;
  const mu = new Float64Array(d); const sd = new Float64Array(d);
  for (const r of rows) for (let j = 0; j < d; j++) mu[j] += r.f[j] / n;
  for (const r of rows) for (let j = 0; j < d; j++) sd[j] += (r.f[j] - mu[j]) ** 2 / n;
  for (let j = 0; j < d; j++) sd[j] = fixedSd[j] !== null ? fixedSd[j] : Math.max(Math.sqrt(sd[j]), 1e-9);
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
  for (let j = 0; j < d; j++) A[j * d + j] += lambda[j];
  return { mu, sd, mx, my, wx: solve(A, bx, d), wy: solve(A, by, d) };
}

function predict(model, f) {
  let x = model.mx; let y = model.my;
  for (let j = 0; j < f.length; j++) {
    const z = (f[j] - model.mu[j]) / model.sd[j];
    x += model.wx[j] * z; y += model.wy[j] * z;
  }
  return { x, y };
}

// Mean, SD and range of the features over the rows a model was fitted on.
function featureStats(rows) {
  const d = FEATURE_NAMES.length; const n = rows.length;
  const mean = new Array(d).fill(0); const sd = new Array(d).fill(0);
  const min = new Array(d).fill(Infinity); const max = new Array(d).fill(-Infinity);
  for (const r of rows) for (let j = 0; j < d; j++) { mean[j] += r.c[j] / n; if (r.c[j] < min[j]) min[j] = r.c[j]; if (r.c[j] > max[j]) max[j] = r.c[j]; }
  for (const r of rows) for (let j = 0; j < d; j++) sd[j] += (r.c[j] - mean[j]) ** 2 / n;
  return { names: FEATURE_NAMES.slice(), rows: n, mean, sd: sd.map(Math.sqrt), min, max };
}

function median(a) {
  const b = [...a].sort((p, q) => p - q); const m = b.length >> 1;
  return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
}

// Piecewise-linear lookup in (ts ascending, vs), held at the ends.
function interp(ts, vs, t) {
  const n = ts.length;
  if (t <= ts[0]) return vs[0];
  if (t >= ts[n - 1]) return vs[n - 1];
  let lo = 0; let hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ts[mid] <= t) lo = mid; else hi = mid; }
  const span = ts[hi] - ts[lo];
  return span > 0 ? vs[lo] + (vs[hi] - vs[lo]) * (t - ts[lo]) / span : vs[lo];
}

export default function create() {
  let model = null; let centre = [0, 0]; let use = FULL;
  return {
    name: 'landmark2',
    usesBand: false,
    description: 'iris offset and lids per eye, squares, head rotation; ridge fitted on fixation, lag-corrected pursuit and head movement within 15 degrees',

    // samples: bundles from calibration-role blocks, in time order.
    calibrate(samples) {
      const still = []; const head = []; const pursuitAll = [];
      for (const b of samples) {
        const s = b.stim;
        if (!s || !s.visible) continue;
        if (s.kind === 'pursuit') { pursuitAll.push(b); continue; }
        if (s.phase !== 'hold') continue;
        const c = features(b);
        if (!c) continue;
        if (s.kind === 'headpose') head.push({ c, x: s.x, y: s.y });
        else still.push({ c, x: s.x, y: s.y, group: `${s.block}|${s.targetId}` });
      }
      const groups = [...new Set(still.map((r) => r.group))];
      if (still.length < 12 || groups.length < 2) {
        model = null;
        return { ok: false, reason: 'too few settled fixation samples', samples: still.length, targets: groups.length };
      }
      const yaw0 = median(still.map((r) => r.c[8])); const pitch0 = median(still.map((r) => r.c[9]));
      const headUsed = head.filter((r) => Math.abs(r.c[8] - yaw0) <= ENVELOPE && Math.abs(r.c[9] - pitch0) <= ENVELOPE);

      // Pursuit: the path as (time, position), the frames at constant speed, and the lag.
      let lagMs = null; let lagAtLimit = false; const pursuit = []; let cruiseFrames = 0;
      if (pursuitAll.length > 1) {
        const pt = []; const px = []; const py = []; const since = [];
        for (let k = 0; k < pursuitAll.length; k++) {
          const b = pursuitAll[k]; const s = b.stim;
          const age = (s.age || 0) / 1000;
          pt.push(b.t); px.push(s.x + (s.vx || 0) * age); py.push(s.y + (s.vy || 0) * age);
          // since[k]: when the current stretch of constant speed began
          const p = k > 0 ? pursuitAll[k - 1].stim : null;
          const same = p && s.sub === 'cruise' && p.sub === 'cruise' && s.vx === p.vx && s.vy === p.vy;
          since.push(same ? since[k - 1] : b.t);
        }
        const cruise = [];
        for (let k = 0; k < pursuitAll.length; k++) {
          if (pursuitAll[k].stim.sub !== 'cruise') continue;
          const c = features(pursuitAll[k]);
          if (c) cruise.push({ c, t: pursuitAll[k].t, since: since[k] });
        }
        cruiseFrames = cruise.length;
        if (cruise.length >= 30) {
          const pre = fit(still.map((r) => ({ f: r.c.slice(0, 4), x: r.x, y: r.y })), [LAG_PRE_LAMBDA, LAG_PRE_LAMBDA, LAG_PRE_LAMBDA, LAG_PRE_LAMBDA], [null, null, null, null]);
          const ans = cruise.map((r) => predict(pre, r.c.slice(0, 4)));
          let best = Infinity;
          for (let lag = 0; lag <= LAG_MAX_MS; lag += LAG_STEP_MS) {
            let sum = 0;
            for (let k = 0; k < cruise.length; k++) {
              const t = cruise[k].t - lag;
              sum += (ans[k].x - interp(pt, px, t)) ** 2 + (ans[k].y - interp(pt, py, t)) ** 2;
            }
            if (sum < best) { best = sum; lagMs = lag; }
          }
          // A best lag at the end of the search means no lag was found (the eye did not follow the
          // target, or the timing is off): the pursuit frames are then left out.
          lagAtLimit = lagMs >= LAG_MAX_MS;
          if (!lagAtLimit) {
            for (const r of cruise) {
              if (r.t - r.since < lagMs) continue;
              pursuit.push({ c: r.c, x: interp(pt, px, r.t - lagMs), y: interp(pt, py, r.t - lagMs) });
            }
          }
        }
      }

      const full = groups.length >= MIN_TARGETS_FULL || pursuit.length >= MIN_PURSUIT_FULL;
      use = full ? FULL : { iris: true, lids: false, squares: false, rot: true };
      const info = columnInfo(use);
      const lambda = info.rot.map((r) => (r ? LAMBDA_ROT : LAMBDA));
      const fixedSd = info.rot.map((r) => (r ? ROT_UNIT : null));
      const all = [...still, ...pursuit, ...headUsed];
      const centreOf = (rows) => {
        let u = 0; let v = 0; let n = 0;
        for (const r of rows) { u += (r.c[0] + r.c[2]) / 2; v += (r.c[1] + r.c[3]) / 2; n += 1; }
        return [u / n, v / n];
      };
      const fitOn = (rows, cen) => fit(rows.map((r) => ({ f: design(r.c, cen, use), x: r.x, y: r.y })), lambda, fixedSd);

      // Leave one fixation target out, everything else kept: reported, not used for any choice.
      let cvErr = null;
      if (groups.length >= 3) {
        let sum = 0;
        for (const g of groups) {
          const test = still.filter((r) => r.group === g);
          const cen = centreOf(still.filter((r) => r.group !== g));
          const m = fitOn(all.filter((r) => r.group !== g), cen);
          let ex = 0; let ey = 0;
          for (const r of test) { const p = predict(m, design(r.c, cen, use)); ex += p.x / test.length; ey += p.y / test.length; }
          sum += Math.hypot(ex - test[0].x, ey - test[0].y);
        }
        cvErr = sum / groups.length;
      }

      centre = centreOf(still);
      model = fitOn(all, centre);
      model.lagMs = lagMs;
      model.stats = featureStats(all);
      let tr = 0;
      for (const r of all) { const p = predict(model, design(r.c, centre, use)); tr += ((p.x - r.x) ** 2 + (p.y - r.y) ** 2) / all.length; }
      return {
        ok: true, samples: all.length, targets: groups.length,
        fixationSamples: still.length, pursuitSamples: pursuit.length, pursuitFramesAtConstantSpeed: cruiseFrames,
        headMovementSamples: headUsed.length, headMovementSamplesOutsideEnvelope: head.length - headUsed.length,
        pursuitLagMs: lagMs, pursuitLagAtLimit: lagAtLimit,
        stillPoseDeg: { yaw: Math.round(yaw0 * 18000 / Math.PI) / 100, pitch: Math.round(pitch0 * 18000 / Math.PI) / 100 },
        crossValidatedErrorPx: cvErr === null ? null : Math.round(cvErr * 100) / 100,
        trainRmsPx: Math.round(Math.sqrt(tr) * 100) / 100,
        features: info.names,
      };
    },

    // Returns {x, y} in screen CSS pixels, or null (no face, a blink, or not calibrated).
    onFrame(bundle) {
      if (!model) return null;
      const c = features(bundle);
      return c ? predict(model, design(c, centre, use)) : null;
    },

    // The fitted model as plain numbers, or null when nothing is fitted.
    // featureStats describes the rows it was fitted on (the values features()
    // gives), so a live page can tell when the head has left that range.
    exportModel() {
      if (!model) return null;
      const arr = (a) => Array.from(a);
      return {
        estimator: 'landmark2', modelVersion: MODEL_VERSION, features: FEATURE_NAMES.slice(),
        columns: columnInfo(use).names, lidsAndSquares: !!use.lids, centre: centre.slice(),
        mu: arr(model.mu), sd: arr(model.sd), wx: arr(model.wx), wy: arr(model.wy), mx: model.mx, my: model.my,
        pursuitLagMs: model.lagMs ?? null,
        featureStats: model.stats || null,
      };
    },

    // Load a model that exportModel gave. Throws when it is not one of ours.
    importModel(obj) {
      const num = (v) => typeof v === 'number' && Number.isFinite(v);
      if (!obj || obj.estimator !== 'landmark2') throw new Error('landmark2 model: this is not a model of the landmark2 estimator');
      if (obj.modelVersion !== MODEL_VERSION) throw new Error(`landmark2 model: version ${obj.modelVersion}, this code reads version ${MODEL_VERSION}`);
      if (!Array.isArray(obj.features) || obj.features.join() !== FEATURE_NAMES.join()) throw new Error('landmark2 model: it was fitted on other features than this code computes');
      const u = obj.lidsAndSquares ? FULL : { iris: true, lids: false, squares: false, rot: true };
      const names = columnInfo(u).names;
      if (!Array.isArray(obj.columns) || obj.columns.join() !== names.join()) throw new Error('landmark2 model: its columns are not the ones this code builds');
      const vec = (a, what) => {
        if (!Array.isArray(a) || a.length !== names.length || !a.every(num)) throw new Error(`landmark2 model: ${what} is not a list of ${names.length} numbers`);
        return Float64Array.from(a);
      };
      if (!num(obj.mx) || !num(obj.my)) throw new Error('landmark2 model: intercepts missing');
      if (!Array.isArray(obj.centre) || obj.centre.length !== 2 || !obj.centre.every(num)) throw new Error('landmark2 model: the centre of the iris offsets is missing');
      const sd = vec(obj.sd, 'sd');
      if (!sd.every((v) => v > 0)) throw new Error('landmark2 model: a column SD is not above zero');
      model = { mu: vec(obj.mu, 'mu'), sd, wx: vec(obj.wx, 'wx'), wy: vec(obj.wy, 'wy'), mx: obj.mx, my: obj.my, lagMs: obj.pursuitLagMs ?? null, stats: obj.featureStats || null };
      centre = obj.centre.slice(); use = u;
      return { ok: true, features: names };
    },
  };
}
