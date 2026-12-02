// From a camera frame and its 478 landmarks to the 224 px input of the gaze network, and from the network's
// answer to a gaze direction in the camera frame. The same steps as lab/experiments/owner_teacher.py (build_patch,
// to_input, to_camera), on the parity-tested ports in app/src/track/normalize.js. Pure functions; runs in Node
// and in the gaze worker.
//
// Camera matrix. The camera is not calibrated. owner_teacher.py assumes a pinhole with the principal point at the
// image centre and a focal length of 1360 px at 1920 x 1080 (36.1 px per mm of sensor-plane-to-face geometry:
// 36.1 * 440 mm / 11.7 mm = 1358 px). For another frame size the same field of view is kept: the focal length
// scales with the frame height.
//
// Licence of the network this feeds: ModelGo MG-NC-RAI-2.0, research use, non-commercial.

import {
  normalizeFace, mpii6FromLandmarks, estimateHeadPose, faceCenterFromPose, rotateGaze, vectorToPitchyaw,
} from '../track/normalize.js?v=bb73259a83';
import { pinholeCamera } from '../track/geometry.js?v=bb73259a83';

export const FOCAL_PX_1080 = 1360;
export const INPUT_SIZE = 224;
export const INPUT_LEN = 3 * INPUT_SIZE * INPUT_SIZE;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

export const focalFor = (height) => FOCAL_PX_1080 * height / 1080;

// RGBA patch (224 x 224) -> float32 NCHW, RGB, (v / 255 - mean) / std (models/README.md, "Input").
export function patchToInput(patch, out = new Float32Array(INPUT_LEN)) {
  const plane = INPUT_SIZE * INPUT_SIZE;
  for (let c = 0; c < 3; c++) {
    const k = 1 / (255 * STD[c]);
    const m = MEAN[c] / STD[c];
    for (let i = 0, j = c, o = c * plane; i < plane; i++, j += 4, o++) out[o] = patch[j] * k - m;
  }
  return out;
}

// frame: { data: Uint8Array | Uint8ClampedArray (RGBA), width, height }; lm: the 478 x 3 landmarks of face.js.
// Returns { input, R (normalisation rotation, 9), center (face centre in the camera frame, mm) }.
// Throws on a frame it cannot use (see BAD INPUT in normalize.js): the caller treats that as "no answer".
export function prepareInput(frame, lm, out = undefined) {
  const K = pinholeCamera(frame.width, frame.height, focalFor(frame.height));
  const l6 = mpii6FromLandmarks(lm);
  const pose = estimateHeadPose(l6, K);
  const center = faceCenterFromPose(pose.R, pose.tvec);
  const { patch, R } = normalizeFace({ data: frame.data, width: frame.width, height: frame.height, channels: 4 }, K, center, pose.R);
  return { input: patchToInput(patch, out), R, center };
}

// The network's [pitch, yaw] (its normalised frame, radians) to [pitch, yaw] in the camera frame.
export function gazeToCamera(gazeNet, R) {
  return vectorToPitchyaw(rotateGaze(gazeNet, R, true));
}
