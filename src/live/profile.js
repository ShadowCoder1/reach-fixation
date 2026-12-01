// Profiles: a fitted personal model of one estimator, saved as numbers only.
//
// A profile is what "my saved calibration" means on the live page. It holds
// the model the estimator exported (exportModel in app/src/bundle.js), the
// set-up it was fitted on, and its own error figures. It holds no picture and
// no landmark of any frame.
//
// {
//   format: 'fovea-profile', version: 1,
//   name            file name without .json: <session>-<estimator>, or live-<time>-<estimator>
//   createdIso, commit {hash, dirty}
//   estimator       name of the estimator module (app/src/estimators/<name>.js)
//   description     the estimator's own one-line description
//   model           what exportModel() returned
//   featureStats    {names, rows, mean, sd, min, max} of the fitted rows, or null
//   source          {kind: 'session' | 'live', session, protocol {name, version}, blocks, samples}
//   fit             what calibrate() returned (samples, targets, its own
//                   cross-validated error in px, ...)
//   screen          {width, height, innerWidth, innerHeight, originX, originY,
//                    devicePixelRatio, diagonalIn, distanceCm, pxPerCm}
//                   width, height: the display in CSS px. innerWidth,
//                   innerHeight, originX, originY: the stimulus area the
//                   targets were drawn in and where it sat on the display.
//   camera          {label, width, height, fps}
//   validation      held-out error on the session it came from, scored with
//                   score.js: {targets, accuracyPx {mean, median}, accuracyXPx,
//                   accuracyYPx, sdPx, rmsS2SPx, lossFraction, blocks [...]},
//                   or null when the session had no validation block
// }
//
// No DOM here: the page, the server and the Node tools all import this file.

// The estimator the live page runs when the address names none.
//
// Why landmark2 and not the baseline. Measured on the first owner session
// (20261110-013624-71a6, MacBook Pro 14 camera at 1920 x 1080, 35 held-out
// targets), one fit on the calibration blocks, which is what a saved profile
// is:
//   landmark2   96 px mean, 89 px median (horizontal 56, vertical 67)
//   baseline   187 px mean, 166 px median (horizontal 86, vertical 147)
// landmark2 is closer on 29 of the 35 targets (the mean difference is 91 px,
// 57 to 127 when targets are resampled, 36 to 158 when the three blocks are
// resampled too) and in each validation block: 68 against 149 px straight
// after the calibration, 94 against 136 after the head had moved, 108
// against 251 after the owner had got up and sat down again. The last is the
// situation of a saved calibration: it is used in a posture other than the
// one it was fitted in. It also does not depend on the head-movement block
// being there: fitted on the grid alone it scores 85 px where the baseline
// scores 539. A touch-up on top of it lowered the error on the other targets
// of a block in simulation (tools/test/live-sim.mjs).
// Checked: no validation frame can reach either fit (tools/test/leak.mjs), and
// tools/test/independent_score.py derives the figures above again from the
// raw files with code of its own.
// What this does not show.
//  - landmark2 was designed after its author had studied the baseline's
//    errors on those same 35 targets, so its figure is not a clean
//    out-of-sample one. One person, one session, one camera.
//  - Where the landmarks carry no information it does worse than answering
//    the middle of the screen, and the baseline does not: on the test clips,
//    whose person is not looking at the targets, landmark2 scores 494 and 386
//    px, the middle of the screen 409 and 301, the baseline 409 and 311. Its
//    ridge strength is fixed, where the baseline's is chosen by
//    cross-validation and falls back to the middle. So a calibration during
//    which the eyes did not follow the targets gives a point that jumps
//    about. The page shows the held-out error of every calibration it fits.
// live.html?estimator=baseline runs the baseline.
//
// Since 2026-11-10 the default is the eye model of saccade.js (MIT), with a ridge regression on 9 dots (about 15
// seconds, no questions). On the two owner sessions, fitted on the 19 grid targets and scored on the held-out
// targets, it scored 63.2 px mean / 64.0 median (this session) and 47.5 / 46.5 (the second session), against
// 96.3 / 89.0 for landmark2 on this session (lab/results/saccade_compare.json). The comparison above is why
// landmark2 was the default before; it is still reachable with live.html?estimator=landmark2.
export const DEFAULT_LIVE_ESTIMATOR = 'saccade';

// The estimator whose profile the recording page's end screen fits from a recorded session (it needs no camera
// frame, only the stored landmarks, which the eye model cannot use).
export const RECORDER_LIVE_ESTIMATOR = 'landmark2';

export const PROFILE_FORMAT = 'fovea-profile';
export const PROFILE_VERSION = 1;
export const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;
export const ESTIMATOR_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;

const r = (v, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

// CSS pixels per centimetre of a screen, or null when the diagonal is not known.
export function pxPerCm(screen) {
  const s = screen || {};
  return s.width > 0 && s.height > 0 && s.diagonalIn > 0 ? Math.hypot(s.width, s.height) / (s.diagonalIn * 2.54) : null;
}

// CSS pixels per degree of visual angle at the screen centre.
export function pxPerDegree(ppcm, distanceCm) {
  return ppcm > 0 && distanceCm > 0 ? ppcm * distanceCm * Math.tan(Math.PI / 180) : null;
}

// The validation part of a score (scoreSession in score.js), cut down to what
// a profile keeps.
export function validationSummary(score) {
  const v = score && score.validation;
  if (!v || !v.targetsScored) return null;
  return {
    targets: v.targets, targetsScored: v.targetsScored, samples: v.samples, lossFraction: v.lossFraction,
    accuracyPx: v.accuracyPx, accuracyXPx: v.accuracyXPx, accuracyYPx: v.accuracyYPx, sdPx: v.sdPx, rmsS2SPx: v.rmsS2SPx,
    accuracyDeg: v.accuracyDeg || null,
    meanGazeBaselinePx: score.meanGazeBaseline ? score.meanGazeBaseline.accuracyPx : null,
    blocks: score.blocks.filter((b) => b.role === 'validation').map((b) => ({
      block: b.block, targets: b.summary.targetsScored, accuracyPx: b.summary.accuracyPx,
      accuracyXPx: b.summary.accuracyXPx, accuracyYPx: b.summary.accuracyYPx, sdPx: b.summary.sdPx,
    })),
  };
}

// Put a profile together. est: a fitted estimator. Throws when the estimator
// cannot export a model or has none.
export function buildProfile({ name, estimatorName, est, fit = null, source = null, screen = null, camera = null, validation = null, commit = null, createdIso = null }) {
  if (!PROFILE_NAME_RE.test(name || '')) throw new Error(`"${name}" is not a usable profile name`);
  if (typeof est.exportModel !== 'function') throw new Error(`the estimator "${estimatorName}" cannot save its model (it has no exportModel)`);
  const model = est.exportModel();
  if (!model) throw new Error(`the estimator "${estimatorName}" has no fitted model to save`);
  const s = screen || {};
  const ppcm = pxPerCm(s);
  return {
    format: PROFILE_FORMAT, version: PROFILE_VERSION,
    name, createdIso: createdIso || new Date().toISOString(), commit,
    estimator: estimatorName, description: est.description || null,
    model, featureStats: model.featureStats || null,
    source, fit,
    screen: {
      width: s.width ?? null, height: s.height ?? null,
      innerWidth: s.innerWidth ?? null, innerHeight: s.innerHeight ?? null,
      originX: s.originX ?? null, originY: s.originY ?? null,
      devicePixelRatio: s.devicePixelRatio ?? null,
      diagonalIn: s.diagonalIn ?? null, distanceCm: s.distanceCm ?? null, pxPerCm: r(ppcm, 3),
    },
    camera: camera ? { label: camera.label ?? null, width: camera.width ?? null, height: camera.height ?? null, fps: r(camera.fps, 2) } : null,
    validation,
  };
}

// Is this object a profile this code can use? Returns a list of problems
// (empty when it is fine).
export function profileProblems(p) {
  const out = [];
  if (!p || typeof p !== 'object') return ['not an object'];
  if (p.format !== PROFILE_FORMAT) out.push('format is not fovea-profile');
  if (p.version !== PROFILE_VERSION) out.push(`version ${p.version}, this code reads version ${PROFILE_VERSION}`);
  if (!PROFILE_NAME_RE.test(p.name || '')) out.push('bad name');
  if (!ESTIMATOR_NAME_RE.test(p.estimator || '')) out.push('bad estimator name');
  if (!p.model || typeof p.model !== 'object') out.push('no model');
  if (!p.screen || !(p.screen.width > 0) || !(p.screen.height > 0)) out.push('no screen size');
  return out;
}

// A short description for lists: everything the page needs to offer a profile,
// without the model.
export function profileListing(p) {
  return {
    name: p.name, createdIso: p.createdIso || null, estimator: p.estimator,
    source: p.source ? { kind: p.source.kind, session: p.source.session ?? null, protocol: p.source.protocol ?? null } : null,
    screen: p.screen ? { width: p.screen.width, height: p.screen.height, innerWidth: p.screen.innerWidth, innerHeight: p.screen.innerHeight, diagonalIn: p.screen.diagonalIn } : null,
    camera: p.camera || null,
    fit: p.fit ? { samples: p.fit.samples ?? null, targets: p.fit.targets ?? null, crossValidatedErrorPx: p.fit.crossValidatedErrorPx ?? null } : null,
    validation: p.validation ? { targets: p.validation.targetsScored, accuracyPx: p.validation.accuracyPx } : null,
  };
}

// Why a profile does not fit the set-up in front of the camera now. Returns a
// list of plain sentences, empty when it matches. now: {estimator,
// cameraLabel, cameraWidth, cameraHeight, screenWidth, screenHeight}. A value
// that is not known yet (null) is not compared.
export function profileMismatch(p, now) {
  const out = [];
  if (now.estimator && p.estimator !== now.estimator) out.push(`it belongs to the estimator "${p.estimator}", and this page runs "${now.estimator}"`);
  const c = p.camera || {};
  if (now.cameraLabel != null && c.label != null && c.label !== now.cameraLabel) out.push(`it was fitted on the camera "${c.label}", and this is "${now.cameraLabel}"`);
  if (now.cameraWidth && c.width && (c.width !== now.cameraWidth || c.height !== now.cameraHeight)) out.push(`it was fitted on ${c.width} x ${c.height} camera frames, and the camera now delivers ${now.cameraWidth} x ${now.cameraHeight}`);
  const s = p.screen || {};
  if (now.screenWidth && (s.width !== now.screenWidth || s.height !== now.screenHeight)) out.push(`it was fitted on a ${s.width} x ${s.height} screen, and this screen is ${now.screenWidth} x ${now.screenHeight}`);
  return out;
}

// How far the head features of one frame lie outside the range the profile
// was fitted on, in fitted SDs beyond the nearest end of the range (0 when
// inside). f: the feature vector of the frame. names: which features to look
// at (the head ones by default). Returns {worst, name} or null when the
// profile has no feature statistics.
const HEAD_FEATURES = ['yaw', 'pitch', 'roll', 'scale', 'headX', 'headY'];
export function outsideFittedRange(featureStats, f, names = HEAD_FEATURES) {
  const st = featureStats;
  if (!st || !Array.isArray(st.names) || !Array.isArray(st.min) || !Array.isArray(st.max) || !f) return null;
  let worst = 0; let name = null;
  for (const n of names) {
    const j = st.names.indexOf(n);
    if (j < 0 || !(st.sd[j] > 0)) continue;
    const v = f[j];
    const d = v < st.min[j] ? (st.min[j] - v) / st.sd[j] : v > st.max[j] ? (v - st.max[j]) / st.sd[j] : 0;
    if (d > worst) { worst = d; name = n; }
  }
  return { worst, name };
}
