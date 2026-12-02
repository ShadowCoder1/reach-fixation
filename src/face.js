// Face stage: a thin wrapper around MediaPipe FaceLandmarker (tasks-vision,
// vendored under /vendor/mediapipe, no network).
//
// What it returns per frame, all from the one frame it was given:
//   lm     Float32Array(478 * 3): x, y in pixels of the frame, z in the same
//          pixel scale as x (MediaPipe's relative depth, not metric)
//   mat    Float32Array(16): the facial transformation matrix, column-major,
//          canonical face model (cm) to MediaPipe's assumed camera space
//   blend  Float32Array(52) blendshape scores, names in stage.blendNames
//
// Temporal filtering, measured on a real 640x480 clip with
// app/test/smoothing.html (300 frames, GPU delegate, Chrome 157, Apple M3):
//  - VIDEO mode with numFaces 1 filters landmarks over time. After a step of
//    0.2 to 0.6 px it reports 17 to 30% of the step on the first frame and 56
//    to 78% after five frames. Its landmarks also depend on the previous
//    frame through the tracked face box.
//  - VIDEO mode with numFaces 2 gave, on every frame, exactly the landmarks of
//    IMAGE mode on that frame alone, and a repeated frame gave identical
//    output. No filter and no dependence on earlier frames was seen while one
//    face is in view. It costs about 4 ms more per frame (the face detector
//    runs every frame).
// The default here is therefore numFaces 2. When two faces are found the one
// with the larger eye distance is used, and the count is reported per frame:
// with two faces in view MediaPipe tracks both boxes from frame to frame.

import { FaceLandmarker, FilesetResolver } from '../vendor/mediapipe/vision_bundle.mjs?v=bb73259a83';
import { LM, EYE_BLENDSHAPES, N_LANDMARKS } from './landmarks.js?v=bb73259a83';
import { hasWebGL2, NO_WEBGL2_TEXT } from './capture.js?v=bb73259a83';

export { LM, EYE_BLENDSHAPES, N_LANDMARKS };

const WASM_BASE = new URL('../vendor/mediapipe/wasm', import.meta.url).href;
const MODEL_URL = new URL('../vendor/mediapipe/face_landmarker.task', import.meta.url).href;

let filesetPromise = null;

// The face model draws every image through WebGL2, on the GPU delegate and on
// the CPU delegate alike (measured, Chrome 157: with no WebGL2 context the CPU
// delegate builds and then fails on every frame with "memory access out of
// bounds"). So without WebGL2 there is no face stage at all: see hasWebGL2 in
// capture.js, which the page also asks at load.

async function build(delegate, runningMode, numFaces) {
  if (!filesetPromise) filesetPromise = FilesetResolver.forVisionTasks(WASM_BASE);
  const fileset = await filesetPromise;
  return FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode,
    numFaces,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });
}

export async function createFaceStage({ numFaces = 2, delegate = 'GPU', runningMode = 'VIDEO' } = {}) {
  if (!hasWebGL2()) throw Object.assign(new Error(NO_WEBGL2_TEXT), { name: 'NoWebGL2Error' });
  let used = delegate;
  let landmarker;
  let fallbackReason = null;
  try {
    landmarker = await build(delegate, runningMode, numFaces);
  } catch (err) {
    if (delegate === 'CPU') throw err;
    fallbackReason = String(err && err.message ? err.message : err);
    used = 'CPU';
    landmarker = await build('CPU', runningMode, numFaces);
  }

  const stage = {
    delegate: used,
    requestedDelegate: delegate,
    fallbackReason,
    runningMode,
    numFaces,
    blendNames: null,
    lastTs: -1,

    // source: a VideoFrame, ImageBitmap, canvas or video element.
    // width, height: pixel size of the source. tMs: time in ms, any origin.
    detect(source, width, height, tMs) {
      const t0 = performance.now();
      let res;
      if (runningMode === 'VIDEO') {
        // MediaPipe needs strictly increasing integer milliseconds.
        let ts = Math.round(tMs);
        if (ts <= stage.lastTs) ts = stage.lastTs + 1;
        stage.lastTs = ts;
        res = landmarker.detectForVideo(source, ts);
      } else {
        res = landmarker.detect(source);
      }
      const n = res.faceLandmarks ? res.faceLandmarks.length : 0;
      const out = { present: n > 0, faces: n, lm: null, mat: null, blend: null, ms: 0 };
      if (n > 0) {
        let pick = 0;
        if (n > 1) {
          let best = -1;
          for (let i = 0; i < n; i++) {
            const f = res.faceLandmarks[i];
            const dx = (f[LM.L_OUTER].x - f[LM.R_OUTER].x) * width;
            const dy = (f[LM.L_OUTER].y - f[LM.R_OUTER].y) * height;
            const d = dx * dx + dy * dy;
            if (d > best) { best = d; pick = i; }
          }
        }
        const f = res.faceLandmarks[pick];
        const lm = new Float32Array(f.length * 3);
        for (let i = 0; i < f.length; i++) {
          lm[i * 3] = f[i].x * width;
          lm[i * 3 + 1] = f[i].y * height;
          lm[i * 3 + 2] = f[i].z * width;
        }
        out.lm = lm;
        const m = res.facialTransformationMatrixes && res.facialTransformationMatrixes[pick];
        if (m && m.data) out.mat = Float32Array.from(m.data);
        const b = res.faceBlendshapes && res.faceBlendshapes[pick];
        if (b && b.categories) {
          if (!stage.blendNames) stage.blendNames = b.categories.map((c) => c.categoryName);
          out.blend = Float32Array.from(b.categories, (c) => c.score);
        }
      }
      out.ms = performance.now() - t0;
      return out;
    },

    // The eye-related blendshapes as a plain object, 3 decimals.
    eyeBlend(blend) {
      if (!blend || !stage.blendNames) return null;
      const o = {};
      for (const name of EYE_BLENDSHAPES) {
        const i = stage.blendNames.indexOf(name);
        if (i >= 0) o[name] = Math.round(blend[i] * 1000) / 1000;
      }
      return o;
    },

    // Run the model once on a blank image of camera size, so the first real
    // frame does not pay for shader compilation (about 0.4 s), and so a face
    // stage that cannot run at all fails here, with its own message, and not
    // silently on every frame. Uses one timestamp.
    warmUp() {
      const c = new OffscreenCanvas(640, 480);
      const g = c.getContext('2d'); g.fillStyle = '#808080'; g.fillRect(0, 0, 640, 480);
      try { stage.detect(c, 640, 480, 0); } catch (err) {
        throw Object.assign(new Error(`The face model was loaded but failed on a test picture (${String(err && err.message || err)}, delegate ${used}).`), { name: 'FaceModelError' });
      }
    },

    close() { try { landmarker.close(); } catch { /* already closed */ } },
  };
  return stage;
}
