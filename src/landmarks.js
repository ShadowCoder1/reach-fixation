// Landmark indices and blendshape names shared by the face stage, the eye band,
// the quality measures and the estimators. No browser dependencies.

export const N_LANDMARKS = 478;

// Landmark indices used across the app. "R" is the subject's right eye, which
// is on the left of an unmirrored image.
export const LM = {
  R_OUTER: 33, R_INNER: 133, L_INNER: 362, L_OUTER: 263,
  R_IRIS: 468, R_IRIS_RING: [469, 470, 471, 472],
  L_IRIS: 473, L_IRIS_RING: [474, 475, 476, 477],
  R_UPPER: 159, R_LOWER: 145, L_UPPER: 386, L_LOWER: 374,
  NASION: 168, NOSE_TIP: 1,
};

// Blendshapes written to frames.jsonl (the eye-related ones plus the brows,
// which move the skin the eye band relies on).
export const EYE_BLENDSHAPES = [
  'eyeBlinkLeft', 'eyeBlinkRight',
  'eyeLookDownLeft', 'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight',
  'eyeLookOutLeft', 'eyeLookOutRight', 'eyeLookUpLeft', 'eyeLookUpRight',
  'eyeSquintLeft', 'eyeSquintRight', 'eyeWideLeft', 'eyeWideRight',
  'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
  'cheekSquintLeft', 'cheekSquintRight',
];
