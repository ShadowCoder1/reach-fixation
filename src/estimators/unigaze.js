// unigaze: the gaze network (UniGaze-B, see app/src/gaze/) as an estimator.
//
// The network runs in a worker (app/src/gaze/) and its answer for a frame arrives in bundle.net:
//   net = { pitch, yaw, fc: [x, y, z] }   gaze direction in the camera frame (radians) and the face centre (mm)
// This file does the rest, and nothing in it touches a pixel:
//   - predict: the ray from the face centre along the gaze direction meets the screen plane. The plane is the
//     assumed one of lab/fovea_lab/metrics.py assumed_screen_plane: the camera at the top centre of the display,
//     CAMERA_ABOVE_MM above the top edge of the page (the strip above the page on this MacBook), looking along
//     the display normal, no roll. Screen pixels are CSS pixels from the top left of the page, the same
//     coordinates the targets are drawn in. Then the personal layer corrects the angles first.
//   - calibrate: the layer "cam.og.zero" of lab/fovea_lab/personal.py: per axis the correction
//     d = true - network = (gain - 1) * a + offset, with a the network's angle, fitted by MAP with the prior of
//     unigaze-prior.js (zero centre). Every second of calibration is one observation: a target's settled
//     frames share the weight 1 / (their number). The true angle of a calibration frame is the direction from
//     the frame's face centre to the target on the plane.
// Frames without a network answer, with a blink or without a face get no prediction.
//
// Licence: the weights are ModelGo MG-NC-RAI-2.0 (research use, non-commercial). A reference, not for shipping.

import { PRIOR_OG_ZERO } from './unigaze-prior.js?v=bb73259a83';

export const CAMERA_ABOVE_MM = 3.7;      // as lab/experiments/owner_teacher.py (CAMERA_ABOVE_PAGE_MM)
export const ASSUMED_PX_PER_CM = 43;     // when the screen diagonal is not known (the page's own assumption)
const BLINK = 0.5;
const MODEL_VERSION = 1;
const D2R = Math.PI / 180; const R2D = 180 / Math.PI;
const MIN_TARGETS = 3;
const MIN_SAMPLES = 12;

export const FEATURE_NAMES = ['gazePitch', 'gazeYaw', 'faceX', 'faceY', 'faceZ'];

// [pitch deg, yaw deg, face centre x, y, z mm], or null.
export function features(bundle) {
  const n = bundle && bundle.net;
  if (!bundle || !bundle.face || !n || !Array.isArray(n.fc) && !ArrayBuffer.isView(n.fc)) return null;
  const b = bundle.blend;
  if (b && (b.eyeBlinkLeft > BLINK || b.eyeBlinkRight > BLINK)) return null;
  const f = [n.pitch * R2D, n.yaw * R2D, n.fc[0], n.fc[1], n.fc[2]];
  for (let j = 0; j < 5; j++) if (!Number.isFinite(f[j])) return null;
  return f;
}

// Geometry of the screen plane in millimetres. screen: {width, diagonalIn, height} (CSS px, inches).
export function geometryOf(screen, cameraAboveMm = CAMERA_ABOVE_MM) {
  const s = screen || {};
  const known = s.width > 0 && s.height > 0 && s.diagonalIn > 0;
  const ppcm = known ? Math.hypot(s.width, s.height) / (s.diagonalIn * 2.54) : ASSUMED_PX_PER_CM;
  const ppmm = ppcm / 10;
  const widthPx = s.width > 0 ? s.width : 1512;
  return { ppcm, ppmm, widthMm: widthPx / ppmm, cameraAboveMm, assumed: !known };
}

// Where the ray from fc (mm) along (pitch, yaw) degrees meets the plane: {x, y} in screen px, or null.
export function raySpot(pitchDeg, yawDeg, fc, geo) {
  const p = pitchDeg * D2R; const y = yawDeg * D2R;
  const dx = -Math.cos(p) * Math.sin(y); const dy = -Math.sin(p); const dz = -Math.cos(p) * Math.cos(y);
  const denom = -dz;               // d . n with n = (0, 0, -1)
  const s = fc[2] / denom;         // (t - o) . n = fc_z
  if (!Number.isFinite(s) || s <= 0) return null;
  const hx = fc[0] + s * dx; const hy = fc[1] + s * dy;
  const u = geo.widthMm / 2 - hx; const v = hy - geo.cameraAboveMm;
  const x = u * geo.ppmm; const yy = v * geo.ppmm;
  return Number.isFinite(x) && Number.isFinite(yy) ? { x, y: yy } : null;
}

// The inverse: the direction (pitch, yaw degrees) from fc to the screen point (px).
export function spotAngles(xPx, yPx, fc, geo) {
  const px = -(xPx / geo.ppmm) + geo.widthMm / 2; const py = yPx / geo.ppmm + geo.cameraAboveMm;
  const vx = px - fc[0]; const vy = py - fc[1]; const vz = 0 - fc[2];
  const n = Math.hypot(vx, vy, vz);
  return [Math.asin(Math.max(-1, Math.min(1, -vy / n))) * R2D, Math.atan2(-vx, -vz) * R2D];
}

// MAP fit of one axis: rows [{a, d, w}] (angle deg, correction deg, weight) -> [slope per 10 deg, offset].
function fitAxis(rows, j) {
  const pr = PRIOR_OG_ZERO;
  const p0 = [pr.sigma2[j] / pr.var[j][0], pr.sigma2[j] / pr.var[j][1]];
  let a00 = p0[0]; let a01 = 0; let a11 = p0[1]; let b0 = 0; let b1 = 0;
  for (const r of rows) {
    const u = r.a / 10;
    a00 += r.w * u * u; a01 += r.w * u; a11 += r.w;
    b0 += r.w * u * r.d; b1 += r.w * r.d;
  }
  const det = a00 * a11 - a01 * a01;
  return [(a11 * b0 - a01 * b1) / det, (a00 * b1 - a01 * b0) / det];
}

// rows: [{f: features, x, y (target px), group}] -> U = [[slope, offset] pitch, [slope, offset] yaw]
function fitLayer(rows, geo) {
  const count = new Map();
  for (const r of rows) count.set(r.group, (count.get(r.group) || 0) + 1);
  const pitch = []; const yaw = [];
  for (const r of rows) {
    const w = 1 / count.get(r.group);
    const t = spotAngles(r.x, r.y, [r.f[2], r.f[3], r.f[4]], geo);
    pitch.push({ a: r.f[0], d: t[0] - r.f[0], w });
    yaw.push({ a: r.f[1], d: t[1] - r.f[1], w });
  }
  return [fitAxis(pitch, 0), fitAxis(yaw, 1)];
}

function applyLayer(U, f, geo) {
  const pitch = f[0] + U[0][0] * f[0] / 10 + U[0][1];
  const yaw = f[1] + U[1][0] * f[1] / 10 + U[1][1];
  return raySpot(pitch, yaw, [f[2], f[3], f[4]], geo);
}

function featureStats(rows) {
  const d = FEATURE_NAMES.length; const n = rows.length;
  const mean = new Array(d).fill(0); const sd = new Array(d).fill(0);
  const min = new Array(d).fill(Infinity); const max = new Array(d).fill(-Infinity);
  for (const r of rows) for (let j = 0; j < d; j++) { mean[j] += r.f[j] / n; if (r.f[j] < min[j]) min[j] = r.f[j]; if (r.f[j] > max[j]) max[j] = r.f[j]; }
  for (const r of rows) for (let j = 0; j < d; j++) sd[j] += (r.f[j] - mean[j]) ** 2 / n;
  return { names: FEATURE_NAMES.slice(), rows: n, mean, sd: sd.map(Math.sqrt), min, max };
}

export default function create(info = {}) {
  // The diagonal may come with the participant's answers (a replayed session) instead of with the screen.
  const withDiag = (s) => ({ ...s, diagonalIn: (s && s.diagonalIn) || (info && info.participant && info.participant.screenDiagonalIn) || null });
  let U = null; let geo = geometryOf(withDiag(info && info.screen)); let stats = null;
  const setScreen = (s) => { if (s && s.width > 0) geo = geometryOf(withDiag(s), geo.cameraAboveMm); };
  return {
    name: 'unigaze',
    usesBand: false,
    description: 'UniGaze-B gaze network (research licence) with a MAP offset and gain per axis; the gaze ray meets the screen plane',

    // samples: bundles from calibration-role blocks, in time order.
    async calibrate(samples) {
      for (const b of samples) if (b.screen && b.screen.width > 0) { setScreen(b.screen); break; }
      const rows = [];
      for (const b of samples) {
        const s = b.stim;
        if (!s || !s.visible || s.phase !== 'hold' || s.kind === 'pursuit' || s.kind === 'headpose') continue;
        const f = features(b);
        if (f) rows.push({ f, x: s.x, y: s.y, group: `${s.block}|${s.targetId}` });
      }
      const groups = [...new Set(rows.map((r) => r.group))];
      if (rows.length < MIN_SAMPLES || groups.length < MIN_TARGETS) {
        U = null;
        return { ok: false, reason: 'too few settled fixation samples with a network answer', samples: rows.length, targets: groups.length };
      }
      // Leave one target out: reported, not used for any choice.
      let cv = null;
      if (groups.length >= 4) {
        let sum = 0; let n = 0;
        for (const g of groups) {
          const test = rows.filter((r) => r.group === g);
          const Ug = fitLayer(rows.filter((r) => r.group !== g), geo);
          let ex = 0; let ey = 0; let k = 0;
          for (const r of test) { const q = applyLayer(Ug, r.f, geo); if (q) { ex += q.x; ey += q.y; k += 1; } }
          if (k) { sum += Math.hypot(ex / k - test[0].x, ey / k - test[0].y); n += 1; }
        }
        cv = n ? sum / n : null;
      }
      U = fitLayer(rows, geo);
      stats = featureStats(rows);
      let tr = 0; let nt = 0;
      for (const r of rows) { const q = applyLayer(U, r.f, geo); if (q) { tr += (q.x - r.x) ** 2 + (q.y - r.y) ** 2; nt += 1; } }
      const rnd = (v) => Math.round(v * 100) / 100;
      return {
        ok: true, samples: rows.length, targets: groups.length, fixationSamples: rows.length,
        crossValidatedErrorPx: cv === null ? null : rnd(cv), trainRmsPx: nt ? rnd(Math.sqrt(tr / nt)) : null,
        layer: 'cam.og.zero', pitch: { slopePer10Deg: U[0][0], offsetDeg: U[0][1] }, yaw: { slopePer10Deg: U[1][0], offsetDeg: U[1][1] },
        screenScaleAssumed: geo.assumed, pxPerCm: rnd(geo.ppcm), features: FEATURE_NAMES.slice(),
      };
    },

    // {x, y} in screen CSS px, or null (no network answer, a blink, no face, or not calibrated).
    onFrame(bundle) {
      if (!U) return null;
      const f = features(bundle);
      return f ? applyLayer(U, f, geo) : null;
    },

    exportModel() {
      if (!U) return null;
      return {
        estimator: 'unigaze', modelVersion: MODEL_VERSION, layer: 'cam.og.zero', features: FEATURE_NAMES.slice(),
        U: U.map((r) => r.slice()), cameraAboveMm: geo.cameraAboveMm, featureStats: stats,
      };
    },

    importModel(obj) {
      const num = (v) => typeof v === 'number' && Number.isFinite(v);
      if (!obj || obj.estimator !== 'unigaze') throw new Error('unigaze model: this is not a model of the unigaze estimator');
      if (obj.modelVersion !== MODEL_VERSION) throw new Error(`unigaze model: version ${obj.modelVersion}, this code reads version ${MODEL_VERSION}`);
      if (!Array.isArray(obj.features) || obj.features.join() !== FEATURE_NAMES.join()) throw new Error('unigaze model: it was fitted on other features than this code computes');
      if (!Array.isArray(obj.U) || obj.U.length !== 2 || !obj.U.every((r) => Array.isArray(r) && r.length === 2 && r.every(num))) throw new Error('unigaze model: U is not two pairs of numbers');
      if (obj.cameraAboveMm !== undefined && !num(obj.cameraAboveMm)) throw new Error('unigaze model: cameraAboveMm is not a number');
      U = obj.U.map((r) => r.slice());
      if (num(obj.cameraAboveMm)) geo = geometryOf(withDiag(info && info.screen), obj.cameraAboveMm);
      stats = obj.featureStats || null;
      return { ok: true, features: FEATURE_NAMES.slice() };
    },
  };
}
