// Face image normalisation for appearance-based gaze networks, ported from Python to JavaScript.
// Dependency-free ES module. Runs in Node and in a browser worker.
//
// PORTED FROM  lab/fovea_lab/normalize.py  at git commit 7c5bba4ee79f72cd65c714017d6f7ce6d684c0c2
//   (file content sha1 with LF line ends: 9eb4464d521eac99d778b17f60b256811d146a7a).
// If normalize.py changes, rebuild the fixtures with lab/experiments/make_js_fixtures.py and run
//   node --test app/src/track/test/
// The "meta" block of the fixtures holds the sha1 of the Python file they were made from; the test
// normalize.test.mjs fails when the file in the repo no longer matches (it only checks when the repo is present).
//
// Function names follow the Python ones (snake_case becomes camelCase). Angles are RADIANS.
//
// FRAMES AND CONVENTIONS (identical to normalize.py; read its header for the reasoning)
//   Camera frame: x right in the image, y down, z away from the camera. Millimetres.
//   A gaze direction is a unit vector from the face towards what is looked at. Into the camera = (0, 0, -1).
//   (pitch, yaw): pitch = asin(-y), yaw = atan2(-x, -z). pitch > 0 is up.
//   Head frame: the frame of the 6-point MPIIGaze face model. gaze_head = head_R^T * gaze_cam.
//   Normalised camera (ETH-XGaze / UniGaze): rows of R are (right, down, forward); gaze_norm = R * gaze_cam;
//   de-normalisation gaze_cam = R^T * gaze_norm. Only the rotation is applied to gaze, never the scaling.
//   Crop-ray frame: z along the ray through the crop centre, no roll correction.
//
// BROWSER INPUT
//   app/src/face.js gives 478 landmarks as Float32Array(478*3) in pixels of the frame and a column-major 4x4 face
//   matrix that assumes a camera with a 63 degree vertical field of view (cm, canonical face model). Use
//   mpii6FromLandmarks(lm) for the 6 points and mediapipeCameraMatrix(width, height) for K. Landmarks of the frame
//   must be undistorted already (webcams are treated as distortion free here).
//
// PIXEL CENTRES
//   Everything in this file uses OpenCV's convention: the centre of the top-left pixel is (0, 0). The camera
//   matrix, the warp and projectToPatch all work in it. MediaPipe's landmarks (x * width, as face.js stores them)
//   put that centre at (0.5, 0.5). mpii6FromLandmarks subtracts the half pixel, exactly as
//   lab/fovea_lab/features_nets.py does before it calls normalize.py. Any other MediaPipe point that is used with
//   K or W needs the same shift (MEDIAPIPE_PIXEL_SHIFT).
//
// UNITS
//   Millimetres for the face model, head translation and distanceNorm. The default head-pose method stops on
//   fixed thresholds that mix radians and millimetres, so a model in centimetres gives a slightly different pose,
//   and a face centre in centimetres with distanceNorm in millimetres draws the face 10 times too small.
//
// BAD INPUT
//   estimateHeadPose, normalizeFace and warpPerspective throw an Error on input they cannot use (NaN, a wrong
//   count, coincident or collinear landmarks, a face centre behind the camera, a frame buffer of the wrong
//   size). They never return a NaN pose or a silent black patch. Catch the error and treat the frame as "no head
//   pose".
//
// SAME FRAME
//   Every function here is a pure function of its arguments. The head pose of a frame depends on that frame's
//   landmarks only, unless a start pose is passed to estimateHeadPose (see there).

import {
  vec3, vecCross, vecNorm, vecNormalize, vecSub,
  mat3, mat3Mul, mat3T, mat3Inv, mat3Diag, mat3Col, mat3FromRows, mat3MulVec, mat3TMulVec,
  rodriguesToMat, solvePnP, pinholeCamera, focalFromVerticalFov,
  vectorToPitchYaw, pitchYawToVector, applyHomography,
} from './geometry.js?v=bb73259a83';

export const SOURCE_COMMIT = '7c5bba4ee79f72cd65c714017d6f7ce6d684c0c2';
const allFinite = (a) => { for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false; return true; };
export const SOURCE_SHA1_LF = '9eb4464d521eac99d778b17f60b256811d146a7a';

// The 6-point generic face model of MPIIGaze / MPIIFaceGaze, millimetres, rows in the order of the MPIIFaceGaze
// annotation: right-eye outer corner, right-eye inner, left-eye inner, left-eye outer, mouth left, mouth right.
// Flat Float64Array(18), row = point.
export const MPII_FACE_MODEL = Float64Array.from([
  -45.096768, -0.483773, 2.397030,
  -21.312858, 0.483773, -2.397030,
  21.312858, 0.483773, -2.397030,
  45.096768, -0.483773, 2.397030,
  -26.299577, 68.595035, -0.000000,
  26.299577, 68.595035, -0.000000,
]);
export const MPII_FACE_CENTER_MODEL = (() => {
  const c = vec3();
  for (let i = 0; i < 6; i++) for (let k = 0; k < 3; k++) c[k] += MPII_FACE_MODEL[3 * i + k] / 6;
  return c;
})();
// MediaPipe FaceMesh indices of the 6 MPIIFaceGaze landmarks, same order.
export const FACEMESH_MPII6 = Object.freeze([33, 133, 362, 263, 61, 291]);

// MediaPipe's facial transformation matrix assumes this vertical field of view.
export const MEDIAPIPE_VFOV_DEG = 63;
// MediaPipe pixel coordinates minus this are OpenCV pixel coordinates (pixel centres at integers).
export const MEDIAPIPE_PIXEL_SHIFT = 0.5;

export { pinholeCamera };

// ---------------------------------------------------------------------------------------------
// angles and vectors (radians)
// ---------------------------------------------------------------------------------------------
// Gaze vector -> Float64Array [pitch, yaw].
export function vectorToPitchyaw(v) {
  const { pitch, yaw } = vectorToPitchYaw(v);
  return Float64Array.of(pitch, yaw);
}
// [pitch, yaw] -> unit vector.
export function pitchyawToVector(py) {
  return pitchYawToVector(py[0], py[1]);
}

// ---------------------------------------------------------------------------------------------
// camera and head pose
// ---------------------------------------------------------------------------------------------
// Camera matrix of the browser camera as MediaPipe's face matrix sees it: principal point at the image centre,
// vertical field of view 63 degrees. Use the measured intrinsics instead when they are known.
export function mediapipeCameraMatrix(width, height, vfovDeg = MEDIAPIPE_VFOV_DEG) {
  return pinholeCamera(width, height, focalFromVerticalFov(height, vfovDeg));
}

// The 6 landmarks out of MediaPipe's 478 x 3 array (face.js `lm`), as OpenCV pixel coordinates: x and y minus half
// a pixel (see PIXEL CENTRES in the header). Returns Float64Array(12), ready for estimateHeadPose and projectToPatch.
// This is what features_nets.py computes: lm[FACEMESH_MPII6, :2] - 0.5.
export function mpii6FromLandmarks(lm) {
  if (!lm || lm.length < 3 * (Math.max(...FACEMESH_MPII6) + 1)) {
    throw new Error('mpii6FromLandmarks: expected the 478 x 3 landmark array of face.js');
  }
  const o = new Float64Array(12);
  for (let i = 0; i < 6; i++) {
    o[2 * i] = lm[3 * FACEMESH_MPII6[i]] - MEDIAPIPE_PIXEL_SHIFT;
    o[2 * i + 1] = lm[3 * FACEMESH_MPII6[i] + 1] - MEDIAPIPE_PIXEL_SHIFT;
  }
  return o;
}

// Flat [a0, b0, a1, b1, ...] or array of rows -> array of rows of n numbers. Returns null when the shape is wrong.
function toRows(a, n) {
  if (!a || typeof a.length !== 'number' || a.length === 0) return null;
  if (typeof a[0] === 'number') {
    if (a.length % n !== 0) return null;
    const o = new Array(a.length / n);
    for (let i = 0; i < o.length; i++) o[i] = n === 2 ? [a[2 * i], a[2 * i + 1]] : [a[3 * i], a[3 * i + 1], a[3 * i + 2]];
    return o;
  }
  const o = Array.from(a, (p) => Array.from(p));
  return o.every((p) => p.length === n) ? o : null;
}

// Head pose from 2D landmarks and the 3D face model.
//   landmarksPx: flat [x0, y0, x1, y1, ...] or array of [x, y], OpenCV pixel coordinates (mpii6FromLandmarks)
//   K: 3x3 row-major camera matrix (or {fx, fy, cx, cy}); no distortion
//   opts.faceModel: flat [x, y, z, ...] or array of [x, y, z], millimetres (default MPII_FACE_MODEL)
//   opts.float32: default true. normalize.py hands float32 arrays to OpenCV; with true, landmarks and model are
//     rounded to float32 and EPnP works on float32 normalised coordinates, so the pose is the one Python gets.
//   opts.method: 'opencv' (default, the numbers of normalize.py) or 'lm' (see solvePnP in geometry.js)
//   opts.startRvec / opts.startTvec: refine this start pose only (cv2 useExtrinsicGuess). Do NOT pass the previous
//     frame's pose in the tracker: the default method is not a converged fit, so the answer then depends on the
//     earlier frame (up to 0.5 degrees for a start 1 degree away) and is no longer what normalize.py computes.
// Returns { rvec, tvec, R, rms (px), converged, ... } with point_cam = R * point_model + tvec (mm).
// Throws on input it cannot use (see BAD INPUT in the header).
//
// HOW FAR TO TRUST THE ROTATION. The 6-point model is almost flat, so pitch and yaw of this pose are noisy (a flat
// target has two poses that look alike). On 4000 synthetic wide poses the rotation was off by 0.6 degrees in the
// median and by more than 10 degrees on 1.6% of poses with 0.7 px of landmark noise, and on 11% with 2 px. On real
// MediaPipe landmarks a shift of half a pixel moved the rotation by 43 degrees on one frame of 90. The face centre
// and the direction of the head x axis, which are all the image normalisation uses, are stable. Do not use this
// rotation as the head rotation of a gaze model without a check (denormalizeGazeToHead inherits its errors).
export function estimateHeadPose(landmarksPx, K, opts = {}) {
  const model = toRows(opts.faceModel ?? MPII_FACE_MODEL, 3);
  if (!model) throw new Error('estimateHeadPose: the face model must be a list of x, y, z');
  const lm = toRows(landmarksPx, 2);
  if (!lm || lm.length !== model.length) {
    throw new Error(`estimateHeadPose: expected ${model.length} landmarks (x, y), got ${landmarksPx?.length ?? 'nothing'}`
      + ' numbers or rows; pass the six points of mpii6FromLandmarks, not the whole MediaPipe array');
  }
  return solvePnP(model, lm, K, { ...opts, float32: opts.float32 ?? true });
}
export { rodriguesToMat as rodrigues };

// Face centre in the camera frame (mm): mean of the face-model points after the head pose is applied.
export function faceCenterFromPose(headR, headT, faceModel = MPII_FACE_MODEL) {
  const n = faceModel.length / 3;
  const c = vec3();
  for (let i = 0; i < n; i++) {
    const x = faceModel[3 * i];
    const y = faceModel[3 * i + 1];
    const z = faceModel[3 * i + 2];
    for (let r = 0; r < 3; r++) c[r] += (headR[3 * r] * x + headR[3 * r + 1] * y + headR[3 * r + 2] * z + headT[r]) / n;
  }
  return c;
}

// ---------------------------------------------------------------------------------------------
// normalisation
// ---------------------------------------------------------------------------------------------
// Rotation R (rows: right, down, forward) of a virtual camera whose z axis points at `center` and whose x axis is as
// close as possible to `xAxis`. xAxis = first column of the head rotation: normalised camera. xAxis = (1,0,0):
// crop-ray frame.
export function lookAtRotation(center, xAxis) {
  const forward = vecNormalize(center);
  const down = vecNormalize(vecCross(forward, xAxis));
  const right = vecNormalize(vecCross(down, forward));
  return mat3FromRows(right, down, forward);
}

// Homography W (3x3 row-major) from original image pixels to the normalised patch:
//   W = K_norm * S * R * inv(K),  S = diag(1, 1, distanceNorm / |center|).
export function normalizationWarp(center, R, K, focalNorm, distanceNorm, roi) {
  const distance = vecNorm(center);
  const Kn = mat3(focalNorm, 0, roi / 2, 0, focalNorm, roi / 2, 0, 0, 1);
  const S = mat3Diag(1, 1, distanceNorm / distance);
  return mat3Mul(mat3Mul(mat3Mul(Kn, S), R), mat3Inv(K));
}

// Rotation into the crop-ray frame for a crop centred on pixel (x, y).
export function cropRayRotation(K, pixelXY) {
  const ray = mat3MulVec(mat3Inv(K), vec3(pixelXY[0], pixelXY[1], 1));
  return lookAtRotation(ray, vec3(1, 0, 0));
}

// Rotate gaze given as [pitch, yaw] by R. inverse = true applies R^T (network frame -> camera frame; camera -> head
// when R is the head rotation), inverse = false applies R. Returns a unit vector.
export function rotateGaze(pitchyaw, R, inverse) {
  const v = pitchyawToVector(pitchyaw);
  return vecNormalize(inverse ? mat3TMulVec(R, v) : mat3MulVec(R, v));
}
// Predicted gaze [pitch, yaw] in the normalised frame -> unit vector in the camera frame.
export const denormalizeGaze = (pitchyaw, R) => rotateGaze(pitchyaw, R, true);
// Camera-frame gaze vector -> unit vector in the head frame.
export function gazeToHead(gazeCam, headR) {
  return vecNormalize(mat3TMulVec(headR, gazeCam));
}
// Predicted gaze [pitch, yaw] in the normalised frame -> unit vector in the head frame.
export const denormalizeGazeToHead = (pitchyaw, R, headR) => gazeToHead(denormalizeGaze(pitchyaw, R), headR);

// ---------------------------------------------------------------------------------------------
// image warp (CPU, typed arrays)
// ---------------------------------------------------------------------------------------------
// frame: { data: Uint8Array | Uint8ClampedArray, width, height, channels: 1 (luma) | 3 | 4 (RGBA, as ImageData) }
// Returns Uint8Array(roi * roi * channels): dst(x, y) = src(W^-1 (x, y, 1)), bilinear in float, neighbours outside the
// image count as 0 (the behaviour of cv2.warpPerspective with its default border), result rounded to the nearest
// integer. Pixel centres are at integer coordinates (OpenCV's convention for warpPerspective).
//
// Difference to OpenCV: this function uses float weights. Against cv2.warpPerspective of OpenCV 5.0.0 (measured on
// the fixtures, sharp grid lines included): never more than 1 grey level, 99.9% of pixels identical. OpenCV 4
// computes the weights in fixed point with 1/32 pixel steps and can differ by about 2 grey levels at edges.
// Throws when the frame buffer does not hold width * height * channels values, when W is not finite or cannot be
// inverted, and when `out` has the wrong length.
export function warpPerspective(frame, W, roi, out) {
  const { data, width, height, channels } = frame ?? {};
  const ch = channels;
  if (!data || !(width > 0) || !(height > 0) || !(ch === 1 || ch === 3 || ch === 4) || data.length !== width * height * ch) {
    throw new Error('warpPerspective: frame must be { data, width, height, channels } with data.length = width * height * channels');
  }
  if (!W || W.length !== 9 || !allFinite(W)) throw new Error('warpPerspective: W is not a finite 3x3 matrix');
  if (out && out.length !== roi * roi * ch) throw new Error('warpPerspective: out must have roi * roi * channels entries');
  const dst = out ?? new Uint8Array(roi * roi * ch);
  const Wi = mat3Inv(W);
  const stride = width * ch;
  for (let y = 0; y < roi; y++) {
    // numerators and denominator of the inverse mapping for x = 0, then step by x
    let a = Wi[1] * y + Wi[2];
    let b = Wi[4] * y + Wi[5];
    let c = Wi[7] * y + Wi[8];
    for (let x = 0; x < roi; x++, a += Wi[0], b += Wi[3], c += Wi[6]) {
      const u = a / c;
      const v = b / c;
      const x0 = Math.floor(u);
      const y0 = Math.floor(v);
      const o = (y * roi + x) * ch;
      if (!(x0 >= -1 && x0 < width && y0 >= -1 && y0 < height)) { for (let k = 0; k < ch; k++) dst[o + k] = 0; continue; }
      const fx = u - x0;
      const fy = v - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const inX0 = x0 >= 0;
      const inX1 = x0 + 1 < width;
      const inY0 = y0 >= 0;
      const inY1 = y0 + 1 < height;
      const i00 = y0 * stride + x0 * ch;
      for (let k = 0; k < ch; k++) {
        let s = 0;
        if (inY0) {
          if (inX0) s += w00 * data[i00 + k];
          if (inX1) s += w10 * data[i00 + ch + k];
        }
        if (inY1) {
          if (inX0) s += w01 * data[i00 + stride + k];
          if (inX1) s += w11 * data[i00 + stride + ch + k];
        }
        const r = Math.floor(s + 0.5);
        dst[o + k] = r < 0 ? 0 : r > 255 ? 255 : r;
      }
    }
  }
  return dst;
}

// Bilinear resize of an interleaved uint8 image with the half-pixel convention of cv2.resize(INTER_LINEAR). For an
// exact factor of 2 down this is the mean of 2 x 2 pixels. Edge samples are clamped.
export function resizeBilinear(src, srcSize, outSize, channels) {
  const dst = new Uint8Array(outSize * outSize * channels);
  const scale = srcSize / outSize;
  for (let y = 0; y < outSize; y++) {
    const fy = (y + 0.5) * scale - 0.5;
    let y0 = Math.floor(fy);
    const wy = fy - y0;
    const y1 = Math.min(srcSize - 1, y0 + 1);
    y0 = Math.max(0, y0);
    for (let x = 0; x < outSize; x++) {
      const fx = (x + 0.5) * scale - 0.5;
      let x0 = Math.floor(fx);
      const wx = fx - x0;
      const x1 = Math.min(srcSize - 1, x0 + 1);
      x0 = Math.max(0, x0);
      for (let k = 0; k < channels; k++) {
        const s = (src[(y0 * srcSize + x0) * channels + k] * (1 - wx) + src[(y0 * srcSize + x1) * channels + k] * wx) * (1 - wy)
          + (src[(y1 * srcSize + x0) * channels + k] * (1 - wx) + src[(y1 * srcSize + x1) * channels + k] * wx) * wy;
        const r = Math.floor(s + 0.5);
        dst[(y * outSize + x) * channels + k] = r < 0 ? 0 : r > 255 ? 255 : r;
      }
    }
  }
  return dst;
}

// ETH-XGaze / UniGaze face patch from an undistorted frame. Returns { patch, R, W, channels } where patch is
// Uint8Array(outSize * outSize * channels) in the channel order of the input, R the normalisation rotation, W the
// homography to the roi-sized patch (before the final resize). Defaults reproduce UniGaze's MPIIFaceGaze preparation:
// warp to 448 px at distance 300 mm with focal 960, then bilinear resize to 224 px.
// K must be the 3x3 matrix here (the { fx, fy, cx, cy } form is only understood by estimateHeadPose).
// Throws instead of returning a black or mirrored patch when K, center or headR are not usable: not finite, the
// face centre not in front of the camera (z <= 0), or the head x axis along the line of sight.
export function normalizeFace(frame, K, center, headR, opts = {}) {
  const focalNorm = opts.focalNorm ?? 960;
  const distanceNorm = opts.distanceNorm ?? 300;
  const roi = opts.roi ?? 448;
  const outSize = opts.outSize ?? 224;
  if (!K || K.length !== 9) throw new Error('normalizeFace: the camera matrix must be a 3x3 matrix (9 numbers, row-major)');
  if (!allFinite(K) || !center || center.length !== 3 || !allFinite(center) || !headR || headR.length !== 9 || !allFinite(headR)) {
    throw new Error('normalizeFace: camera matrix, face centre and head rotation must be finite');
  }
  if (!(center[2] > 0)) throw new Error('normalizeFace: the face centre is not in front of the camera');
  const R = lookAtRotation(center, mat3Col(headR, 0));
  const W = normalizationWarp(center, R, K, focalNorm, distanceNorm, roi);
  if (!allFinite(W)) throw new Error('normalizeFace: no finite warp (is the head x axis along the line of sight?)');
  let patch = warpPerspective(frame, W, roi);
  if (outSize !== roi) patch = resizeBilinear(patch, roi, outSize, frame.channels);
  return { patch, R, W, channels: frame.channels };
}

// Where a pixel of the original image lands in the roi-sized patch (handy for drawing landmarks on the patch).
// x, y are OpenCV pixel coordinates: for a MediaPipe landmark subtract MEDIAPIPE_PIXEL_SHIFT first.
export const projectToPatch = (W, x, y) => applyHomography(W, x, y);

export { mat3T, vecSub };
