// Small fixed-size linear algebra, rotations, homographies and a perspective-n-point solver.
// Dependency-free ES module. Runs in Node and in a browser worker.
//
// Port of the geometry parts of lab/fovea_lab/normalize.py (see normalize.js for the commit hash).
//
// STORAGE
//   vec3   Float64Array(3) or any array-like of 3 numbers.
//   mat3   Float64Array(9), ROW-major:  m[3*r + c].
//   mat4   Float64Array(16), ROW-major. mat4FromColumnMajor() converts MediaPipe's column-major matrix.
//   Every function returns a new array unless it says "out". Nothing here keeps state.
//
// FRAMES (same as normalize.py)
//   Camera: x right in the image, y down, z away from the camera. Millimetres.
//   Gaze (pitch, yaw), radians: pitch = asin(-y), yaw = atan2(-x, -z). pitch > 0 is up.
//   A gaze into the camera is (0, 0, -1).

// ---------------------------------------------------------------------------------------------
// vec3
// ---------------------------------------------------------------------------------------------
export const vec3 = (x = 0, y = 0, z = 0) => Float64Array.of(x, y, z);
export const vecAdd = (a, b) => vec3(a[0] + b[0], a[1] + b[1], a[2] + b[2]);
export const vecSub = (a, b) => vec3(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const vecScale = (a, s) => vec3(a[0] * s, a[1] * s, a[2] * s);
export const vecDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const vecCross = (a, b) => vec3(
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]);
export const vecNorm = (a) => Math.hypot(a[0], a[1], a[2]);
export function vecNormalize(a) {
  const n = vecNorm(a);
  return vec3(a[0] / n, a[1] / n, a[2] / n);
}
// Angle in degrees between two vectors. Uses atan2 so that tiny angles keep their precision.
export function angleBetweenDeg(a, b) {
  const c = vecNorm(vecCross(a, b));
  return Math.atan2(c, vecDot(a, b)) * 180 / Math.PI;
}

// ---------------------------------------------------------------------------------------------
// mat3 (row-major)
// ---------------------------------------------------------------------------------------------
export const mat3 = (...v) => Float64Array.from(v);
export const mat3Identity = () => mat3(1, 0, 0, 0, 1, 0, 0, 0, 1);
export function mat3Mul(a, b) {
  const o = new Float64Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      o[3 * r + c] = a[3 * r] * b[c] + a[3 * r + 1] * b[3 + c] + a[3 * r + 2] * b[6 + c];
    }
  }
  return o;
}
export const mat3T = (m) => mat3(m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]);
export const mat3MulVec = (m, v) => vec3(
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2]);
// m.T @ v without building the transpose.
export const mat3TMulVec = (m, v) => vec3(
  m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
  m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
  m[2] * v[0] + m[5] * v[1] + m[8] * v[2]);
export const mat3Det = (m) =>
  m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
export function mat3Inv(m) {
  const d = mat3Det(m);
  if (d === 0) throw new Error('mat3Inv: singular matrix');
  const i = 1 / d;
  return mat3(
    (m[4] * m[8] - m[5] * m[7]) * i, (m[2] * m[7] - m[1] * m[8]) * i, (m[1] * m[5] - m[2] * m[4]) * i,
    (m[5] * m[6] - m[3] * m[8]) * i, (m[0] * m[8] - m[2] * m[6]) * i, (m[2] * m[3] - m[0] * m[5]) * i,
    (m[3] * m[7] - m[4] * m[6]) * i, (m[1] * m[6] - m[0] * m[7]) * i, (m[0] * m[4] - m[1] * m[3]) * i);
}
export const mat3Diag = (a, b, c) => mat3(a, 0, 0, 0, b, 0, 0, 0, c);
export const mat3FromRows = (r0, r1, r2) => mat3(r0[0], r0[1], r0[2], r1[0], r1[1], r1[2], r2[0], r2[1], r2[2]);
export const mat3Col = (m, c) => vec3(m[c], m[3 + c], m[6 + c]);
export const mat3Row = (m, r) => vec3(m[3 * r], m[3 * r + 1], m[3 * r + 2]);
// Largest absolute difference between two matrices, divided by the largest absolute entry of b.
export function relMaxDiff(a, b) {
  let d = 0;
  let s = 0;
  for (let i = 0; i < b.length; i++) {
    d = Math.max(d, Math.abs(a[i] - b[i]));
    s = Math.max(s, Math.abs(b[i]));
  }
  return d / s;
}

// ---------------------------------------------------------------------------------------------
// mat4 (row-major)
// ---------------------------------------------------------------------------------------------
export const mat4Identity = () => {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
};
export function mat4Mul(a, b) {
  const o = new Float64Array(16);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[4 * r + k] * b[4 * k + c];
      o[4 * r + c] = s;
    }
  }
  return o;
}
export function mat4FromColumnMajor(a) {
  const o = new Float64Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[4 * r + c] = a[4 * c + r];
  return o;
}
export function mat4FromRt(R, t) {
  const m = mat4Identity();
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) m[4 * r + c] = R[3 * r + c];
    m[4 * r + 3] = t[r];
  }
  return m;
}
export function mat4ToRt(m) {
  return {
    R: mat3(m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]),
    t: vec3(m[3], m[7], m[11]),
  };
}
// Inverse of a rigid transform [R t; 0 1] (rotation plus translation, no scale).
export function mat4RigidInv(m) {
  const { R, t } = mat4ToRt(m);
  const Rt = mat3T(R);
  return mat4FromRt(Rt, vecScale(mat3MulVec(Rt, t), -1));
}
export function mat4MulPoint(m, p) {
  return vec3(
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11]);
}

// ---------------------------------------------------------------------------------------------
// rotations
// ---------------------------------------------------------------------------------------------
// Rodrigues vector (axis * angle, radians) -> rotation matrix. Same as cv2.Rodrigues(rvec)[0].
export function rodriguesToMat(rv) {
  const th = vecNorm(rv);
  if (th < 1e-12) {
    // First-order: I + [rv]x
    return mat3(1, -rv[2], rv[1], rv[2], 1, -rv[0], -rv[1], rv[0], 1);
  }
  const x = rv[0] / th;
  const y = rv[1] / th;
  const z = rv[2] / th;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const k = 1 - c;
  return mat3(
    c + k * x * x, k * x * y - s * z, k * x * z + s * y,
    k * y * x + s * z, c + k * y * y, k * y * z - s * x,
    k * z * x - s * y, k * z * y + s * x, c + k * z * z);
}

// Rotation matrix -> Rodrigues vector with angle in [0, pi], for a true rotation matrix. The round trip through
// rodriguesToMat is good to 1e-9 at every angle (tested on 252 rotations).
// Against cv2.Rodrigues(R)[0]: the same rotation wherever cv2 is accurate. cv2 (5.0.0) is less accurate than this
// function in two places: it returns the zero vector for angles below 1e-5 rad, and within 1e-5 rad of a half turn
// it fixes the sign of the axis by a rule instead of by the matrix (rotation error up to 1e-5 rad). At exactly a
// half turn, where both signs are the same rotation, this function follows cv2's rule: the first non-zero
// component of the vector is positive.
export function matToRodrigues(R) {
  const vx = R[7] - R[5];
  const vy = R[2] - R[6];
  const vz = R[3] - R[1];
  const s = 0.5 * Math.hypot(vx, vy, vz); // sin(theta)
  const c = 0.5 * (R[0] + R[4] + R[8] - 1); // cos(theta)
  const th = Math.atan2(s, c);
  if (s > 1e-3) {
    const f = th / (2 * s);
    return vec3(vx * f, vy * f, vz * f);
  }
  if (c > 0) {
    // near the identity: th / sin(th) = 1 + th^2 / 6 + ...
    const f = 0.5 * (1 + th * th / 6);
    return vec3(vx * f, vy * f, vz * f);
  }
  // Angle near pi: the antisymmetric part (2 sin(theta) * axis) is too small to give the axis to full precision.
  // The symmetric part is (R + R^T) / 2 = cos(theta) I + (1 - cos(theta)) a a^T, so B = (R + R^T) / 2 - cos(theta) I
  // is (1 - cos(theta)) a a^T. Take its column with the largest diagonal entry.
  const b00 = R[0] - c;
  const b11 = R[4] - c;
  const b22 = R[8] - c;
  const b01 = 0.5 * (R[1] + R[3]);
  const b02 = 0.5 * (R[2] + R[6]);
  const b12 = 0.5 * (R[5] + R[7]);
  let ax;
  if (b00 >= b11 && b00 >= b22) ax = vecNormalize(vec3(b00, b01, b02));
  else if (b11 >= b22) ax = vecNormalize(vec3(b01, b11, b12));
  else ax = vecNormalize(vec3(b02, b12, b22));
  // Sign: from the antisymmetric part while it is above rounding noise, else cv2's rule.
  const dot = ax[0] * vx + ax[1] * vy + ax[2] * vz;
  let flip;
  if (s > 1e-14) flip = dot < 0;
  else flip = ax[0] < 0 || (ax[0] === 0 && (ax[1] < 0 || (ax[1] === 0 && ax[2] < 0)));
  if (flip) ax = vecScale(ax, -1);
  return vecScale(ax, th);
}

export const rotX = (a) => mat3(1, 0, 0, 0, Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a));
export const rotY = (a) => mat3(Math.cos(a), 0, Math.sin(a), 0, 1, 0, -Math.sin(a), 0, Math.cos(a));
export const rotZ = (a) => mat3(Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1);

// Head rotation <-> (yaw, pitch, roll), radians. R maps head-frame vectors to camera-frame vectors.
//   R = Ry(yaw) * Rx(pitch) * Rz(roll)      (rotations about the camera axes x right, y down, z forward)
// These are plain right-hand angles about the stated axes. Against the gaze angles of vectorToPitchYaw, for the
// direction the face points in (R * (0, 0, -1)): head yaw has the SAME sign as gaze yaw (positive = towards the
// image-left half), head pitch has the OPPOSITE sign of gaze pitch (positive head pitch = face turned down).
// pitch is in [-pi/2, pi/2]; at +-pi/2 roll is set to 0.
// There is no Python counterpart of these two functions; they are tested by round trips only.
export function rotationToYawPitchRoll(R) {
  // R[5] = -sin(pitch)
  const sp = Math.max(-1, Math.min(1, -R[5]));
  const pitch = Math.asin(sp);
  if (Math.abs(sp) > 1 - 1e-12) {
    // Gimbal lock: only yaw +- roll is defined. Put it all in yaw.
    const yaw = Math.atan2(-R[6], R[0]);
    return { yaw, pitch, roll: 0 };
  }
  const yaw = Math.atan2(R[2], R[8]);
  const roll = Math.atan2(R[3], R[4]);
  return { yaw, pitch, roll };
}
export function yawPitchRollToRotation(yaw, pitch, roll) {
  return mat3Mul(mat3Mul(rotY(yaw), rotX(pitch)), rotZ(roll));
}

// ---------------------------------------------------------------------------------------------
// gaze angles (radians). Exactly normalize.py vector_to_pitchyaw / pitchyaw_to_vector.
// ---------------------------------------------------------------------------------------------
export function vectorToPitchYaw(v) {
  const n = vecNorm(v);
  const x = v[0] / n;
  const y = v[1] / n;
  const z = v[2] / n;
  return { pitch: Math.asin(Math.max(-1, Math.min(1, -y))), yaw: Math.atan2(-x, -z) };
}
export function pitchYawToVector(pitch, yaw) {
  return vec3(-Math.cos(pitch) * Math.sin(yaw), -Math.sin(pitch), -Math.cos(pitch) * Math.cos(yaw));
}

// ---------------------------------------------------------------------------------------------
// camera matrix and homography helpers
// ---------------------------------------------------------------------------------------------
// Ideal pinhole camera: square pixels, principal point at the image centre.
export function pinholeCamera(width, height, focalPx) {
  return mat3(focalPx, 0, width / 2, 0, focalPx, height / 2, 0, 0, 1);
}
// Focal length in pixels for a vertical field of view (degrees) and an image height.
export const focalFromVerticalFov = (heightPx, vfovDeg) => (heightPx / 2) / Math.tan(vfovDeg * Math.PI / 360);

// Apply a 3x3 homography to a pixel. Returns [x, y] (a new array).
export function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}
export const homographyInverse = mat3Inv;
export const homographyCompose = mat3Mul; // compose(B, A) applies A first, then B
// Homography from 4 or more point pairs (src -> dst), arrays of [x, y]. Least squares by the normal equations
// with H[8] = 1, after centring and scaling both point sets for conditioning.
export function homographyFromPoints(src, dst) {
  const n = src.length;
  if (n < 4) throw new Error('homographyFromPoints: need 4 or more points');
  const norm = (pts) => {
    let mx = 0;
    let my = 0;
    for (const p of pts) { mx += p[0]; my += p[1]; }
    mx /= pts.length; my /= pts.length;
    let d = 0;
    for (const p of pts) d += Math.hypot(p[0] - mx, p[1] - my);
    d /= pts.length;
    const s = d > 0 ? Math.SQRT2 / d : 1;
    return { T: mat3(s, 0, -s * mx, 0, s, -s * my, 0, 0, 1), pts: pts.map((p) => [s * (p[0] - mx), s * (p[1] - my)]) };
  };
  const a = norm(src);
  const b = norm(dst);
  const A = new Float64Array(64);
  const rhs = new Float64Array(8);
  for (let i = 0; i < n; i++) {
    const [x, y] = a.pts[i];
    const [u, v] = b.pts[i];
    const r1 = [x, y, 1, 0, 0, 0, -u * x, -u * y];
    const r2 = [0, 0, 0, x, y, 1, -v * x, -v * y];
    for (let p = 0; p < 8; p++) {
      for (let q = 0; q < 8; q++) A[8 * p + q] += r1[p] * r1[q] + r2[p] * r2[q];
      rhs[p] += r1[p] * u + r2[p] * v;
    }
  }
  const h = solveLinear(A, rhs, 8);
  const Hn = mat3(h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1);
  const H = mat3Mul(mat3Mul(mat3Inv(b.T), Hn), a.T);
  const k = 1 / H[8];
  for (let i = 0; i < 9; i++) H[i] *= k;
  return H;
}

// Solve A x = b for a dense n x n system (A row-major, copied) by Gaussian elimination with partial pivoting.
export function solveLinear(A, b, n) {
  const M = Float64Array.from(A);
  const x = Float64Array.from(b);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[n * r + c]) > Math.abs(M[n * p + c])) p = r;
    if (Math.abs(M[n * p + c]) < 1e-300) throw new Error('solveLinear: singular matrix');
    if (p !== c) {
      for (let k = 0; k < n; k++) { const t = M[n * c + k]; M[n * c + k] = M[n * p + k]; M[n * p + k] = t; }
      const t = x[c]; x[c] = x[p]; x[p] = t;
    }
    for (let r = c + 1; r < n; r++) {
      const f = M[n * r + c] / M[n * c + c];
      if (f === 0) continue;
      for (let k = c; k < n; k++) M[n * r + k] -= f * M[n * c + k];
      x[r] -= f * x[c];
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    let s = x[r];
    for (let k = r + 1; k < n; k++) s -= M[n * r + k] * x[k];
    x[r] = s / M[n * r + r];
  }
  return x;
}

// ---------------------------------------------------------------------------------------------
// perspective-n-point
// ---------------------------------------------------------------------------------------------
// Camera intrinsics from a 3x3 row-major matrix or an object { fx, fy, cx, cy }.
function intrinsics(K) {
  if (K.fx !== undefined) return K;
  return { fx: K[0], fy: K[4], cx: K[2], cy: K[5] };
}

// Reprojection residuals (pixels) and cost for a pose. obj: array of [x,y,z]; img: array of [x,y].
function residuals(obj, img, k, R, t, out) {
  let cost = 0;
  for (let i = 0; i < obj.length; i++) {
    const p = obj[i];
    const X = R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0];
    const Y = R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1];
    const Z = R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2];
    const u = k.fx * X / Z + k.cx - img[i][0];
    const v = k.fy * Y / Z + k.cy - img[i][1];
    out[2 * i] = u;
    out[2 * i + 1] = v;
    cost += u * u + v * v;
  }
  return cost;
}

// Levenberg-Marquardt refinement of (R, t) from a start pose. Left-perturbation update R <- exp(dw) R, t <- t + dt.
// Returns { rvec, tvec, R, cost (sum of squared pixel residuals), rms (pixels), iterations, converged }.
export function refinePose(obj, img, K, startRvec, startTvec, opts = {}) {
  const k = intrinsics(K);
  const maxIter = opts.maxIter ?? 200;
  const n = obj.length;
  let R = rodriguesToMat(startRvec);
  let t = Float64Array.from(startTvec);
  const res = new Float64Array(2 * n);
  const resNew = new Float64Array(2 * n);
  let cost = residuals(obj, img, k, R, t, res);
  let lambda = 1e-3;
  let iterations = 0;
  let converged = false;
  const J = new Float64Array(12 * n);
  for (; iterations < maxIter; iterations++) {
    // Jacobian of the residuals with respect to (dw, dt).
    for (let i = 0; i < n; i++) {
      const p = obj[i];
      const rx = R[0] * p[0] + R[1] * p[1] + R[2] * p[2];
      const ry = R[3] * p[0] + R[4] * p[1] + R[5] * p[2];
      const rz = R[6] * p[0] + R[7] * p[1] + R[8] * p[2];
      const X = rx + t[0];
      const Y = ry + t[1];
      const Z = rz + t[2];
      const iz = 1 / Z;
      const a = k.fx * iz;
      const b = -k.fx * X * iz * iz;
      const c = k.fy * iz;
      const d = -k.fy * Y * iz * iz;
      // d(Pc)/d(dw) = -[R p]x  = [[0, rz, -ry], [-rz, 0, rx], [ry, -rx, 0]]
      const o = 12 * i;
      J[o + 0] = b * ry; J[o + 1] = a * rz - b * rx; J[o + 2] = -a * ry; J[o + 3] = a; J[o + 4] = 0; J[o + 5] = b;
      J[o + 6] = -c * rz + d * ry; J[o + 7] = -d * rx; J[o + 8] = c * rx; J[o + 9] = 0; J[o + 10] = c; J[o + 11] = d;
    }
    // Normal equations.
    const H = new Float64Array(36);
    const g = new Float64Array(6);
    for (let i = 0; i < n; i++) {
      for (let r = 0; r < 2; r++) {
        const o = 12 * i + 6 * r;
        const e = res[2 * i + r];
        for (let p = 0; p < 6; p++) {
          g[p] += J[o + p] * e;
          for (let q = 0; q < 6; q++) H[6 * p + q] += J[o + p] * J[o + q];
        }
      }
    }
    let improved = false;
    for (let tries = 0; tries < 30; tries++) {
      const A = Float64Array.from(H);
      for (let p = 0; p < 6; p++) A[7 * p] += lambda * Math.max(H[7 * p], 1e-9);
      let step;
      try { step = solveLinear(A, g.map((v) => -v), 6); } catch { lambda *= 10; continue; }
      const dw = vec3(step[0], step[1], step[2]);
      const Rn = mat3Mul(rodriguesToMat(dw), R);
      const tn = Float64Array.of(t[0] + step[3], t[1] + step[4], t[2] + step[5]);
      const costNew = residuals(obj, img, k, Rn, tn, resNew);
      if (Number.isFinite(costNew) && tn[2] > 0 && costNew <= cost) {
        const dc = cost - costNew;
        R = Rn; t = tn; res.set(resNew);
        const stepSize = Math.hypot(step[0], step[1], step[2]) + Math.hypot(step[3], step[4], step[5]) * 1e-3;
        cost = costNew;
        lambda = Math.max(lambda / 5, 1e-12);
        improved = true;
        if (stepSize < 1e-12 || dc < 1e-18 * (1 + cost)) converged = true;
        break;
      }
      lambda *= 5;
    }
    if (!improved || converged) { converged = true; break; }
  }
  // A start pose or data that is not finite gives a cost that is not finite: no step is ever accepted. That is not
  // convergence.
  if (!Number.isFinite(cost)) converged = false;
  return {
    rvec: matToRodrigues(R), tvec: t, R, cost, rms: Math.sqrt(cost / n), iterations, converged,
  };
}

// Start pose from a plane homography. The model points are treated as lying in the plane z = 0 of the model
// (a good approximation for the almost flat 6-point face model), the homography from model (x, y) to normalised
// image coordinates is decomposed into [r1 r2 t], and the rotation is made orthonormal by SVD-free Gram-Schmidt.
// Returns { R, t } or null.
function planarStart(obj, imgNorm) {
  const src = obj.map((p) => [p[0], p[1]]);
  const H = homographyFromPoints(src, imgNorm);
  const h1 = mat3Col(H, 0);
  const h2 = mat3Col(H, 1);
  const h3 = mat3Col(H, 2);
  const s = 2 / (vecNorm(h1) + vecNorm(h2));
  let r1 = vecScale(h1, s);
  let r2 = vecScale(h2, s);
  let t = vecScale(h3, s);
  if (t[2] < 0) { r1 = vecScale(r1, -1); r2 = vecScale(r2, -1); t = vecScale(t, -1); }
  // Orthonormalise: symmetric split so r1, r2 stay as close to the measured pair as possible.
  const u = vecNormalize(vecAdd(vecNormalize(r1), vecNormalize(r2)));
  const v = vecNormalize(vecSub(vecNormalize(r1), vecNormalize(r2)));
  const nrm = vecScale(vecAdd(u, v), Math.SQRT1_2);
  const nrm2 = vecScale(vecSub(u, v), Math.SQRT1_2);
  const q1 = nrm;
  const q2 = vecNormalize(vecSub(nrm2, vecScale(q1, vecDot(q1, nrm2))));
  const q3 = vecCross(q1, q2);
  const R = mat3(q1[0], q2[0], q3[0], q1[1], q2[1], q3[1], q1[2], q2[2], q3[2]);
  return { R, t };
}

// ---------------------------------------------------------------------------------------------
// OpenCV-compatible PnP: EPnP, then OpenCV's iterative refinement
// ---------------------------------------------------------------------------------------------
// normalize.py calls cv2.solvePnP(EPNP) and then cv2.solvePnP(ITERATIVE, useExtrinsicGuess). The second call is NOT
// a converged least-squares fit: OpenCV 5's LevMarq stops after 20 tried steps or when one of three loose tests
// passes (see refinePoseOpenCV), and because the 6-point face model is almost flat the cost has a long shallow
// valley, so the stopping point differs from the true minimum of that valley by up to about 0.6 degrees in rotation.
// To give the same numbers as the lab code, epnpPose() and refinePoseOpenCV() below follow OpenCV 5.0.0 (the
// version on the training PC; modules/geometry/src/epnp.cpp, levmarq.cpp, pinhole.cpp undistortPoints,
// calibration_base.cpp findExtrinsicCameraParams2) step by step.
// OpenCV 4.x uses a different LM (calibration.cpp LevMarq) that stops at slightly different points.
//
// HOW CLOSE "THE SAME NUMBERS" CAN BE. The refinement's geodesic step divides a difference of two nearly equal
// vectors by 1e-8, so rounding in the last bit of any input moves the result. Measured on the 210 first fixtures by
// changing the camera matrix in its last bit: the pose moves by 4e-6 degrees in the median and 1.3e-4 at worst. The
// port agrees with cv2 to the same level (median 4e-6, worst 8e-5 degrees on those fixtures; worst 2.4e-3 degrees
// and 4e-3 mm on 4000 wide poses), so the difference that is left is this rounding and not a difference in method.
// R and W of the normalisation are within 1e-6 relative of Python on all first fixtures and on all but 11 of the
// 4000 wide poses (worst 1.2e-5).

// One-sided Jacobi SVD of an m x n matrix (row-major, m >= n). Returns { U (m x n), S (n), V (n x n) }, singular
// values sorted in decreasing order. Used for symmetric eigen problems (V = eigenvectors of A^T A) and small
// least-squares problems.
export function svdJacobi(A, m, n) {
  const U = Float64Array.from(A);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[n * i + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let rotated = false;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        let alpha = 0;
        let beta = 0;
        let gamma = 0;
        for (let i = 0; i < m; i++) {
          const up = U[n * i + p];
          const uq = U[n * i + q];
          alpha += up * up; beta += uq * uq; gamma += up * uq;
        }
        if (gamma === 0 || Math.abs(gamma) <= 1e-15 * Math.sqrt(alpha * beta)) continue;
        rotated = true;
        const zeta = (beta - alpha) / (2 * gamma);
        const t = Math.sign(zeta || 1) / (Math.abs(zeta) + Math.sqrt(1 + zeta * zeta));
        const c = 1 / Math.sqrt(1 + t * t);
        const sn = c * t;
        for (let i = 0; i < m; i++) {
          const up = U[n * i + p];
          const uq = U[n * i + q];
          U[n * i + p] = c * up - sn * uq;
          U[n * i + q] = sn * up + c * uq;
        }
        for (let i = 0; i < n; i++) {
          const vp = V[n * i + p];
          const vq = V[n * i + q];
          V[n * i + p] = c * vp - sn * vq;
          V[n * i + q] = sn * vp + c * vq;
        }
      }
    }
    if (!rotated) break;
  }
  const S = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    let s = 0;
    for (let i = 0; i < m; i++) s += U[n * i + j] * U[n * i + j];
    S[j] = Math.sqrt(s);
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => S[b] - S[a]);
  const U2 = new Float64Array(m * n);
  const V2 = new Float64Array(n * n);
  const S2 = new Float64Array(n);
  order.forEach((j, k) => {
    S2[k] = S[j];
    for (let i = 0; i < m; i++) U2[n * i + k] = S[j] > 0 ? U[n * i + j] / S[j] : 0;
    for (let i = 0; i < n; i++) V2[n * i + k] = V[n * i + j];
  });
  return { U: U2, S: S2, V: V2 };
}

// Minimum-norm least squares x = pinv(A) b by SVD, with OpenCV's cutoff (singular values below 2 eps * sum are
// dropped). A is m x n row-major (m >= n), b has length m.
function lstsqSvd(A, b, m, n) {
  const { U, S, V } = svdJacobi(A, m, n);
  let sum = 0;
  for (let j = 0; j < n; j++) sum += S[j];
  const thr = sum * 2.220446049250313e-16 * 2;
  const x = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    if (S[j] <= thr) continue;
    let d = 0;
    for (let i = 0; i < m; i++) d += U[n * i + j] * b[i];
    d /= S[j];
    for (let i = 0; i < n; i++) x[i] += V[n * i + j] * d;
  }
  return x;
}

// Port of epnp::qr_solve (Householder QR least squares, in place on copies).
function qrSolve(Ain, bin, nr, nc) {
  const A = Float64Array.from(Ain);
  const b = Float64Array.from(bin);
  const A1 = new Float64Array(nc);
  const A2 = new Float64Array(nc);
  for (let k = 0; k < nc; k++) {
    let eta = Math.abs(A[nc * k + k]);
    for (let i = k + 1; i < nr; i++) eta = Math.max(eta, Math.abs(A[nc * i + k]));
    if (eta === 0) { A1[k] = A2[k] = 0; return new Float64Array(nc); }
    let sum2 = 0;
    const inv = 1 / eta;
    for (let i = k; i < nr; i++) { A[nc * i + k] *= inv; sum2 += A[nc * i + k] * A[nc * i + k]; }
    let sigma = Math.sqrt(sum2);
    if (A[nc * k + k] < 0) sigma = -sigma;
    A[nc * k + k] += sigma;
    A1[k] = sigma * A[nc * k + k];
    A2[k] = -eta * sigma;
    for (let j = k + 1; j < nc; j++) {
      let sum = 0;
      for (let i = k; i < nr; i++) sum += A[nc * i + k] * A[nc * i + j];
      const tau = sum / A1[k];
      for (let i = k; i < nr; i++) A[nc * i + j] -= tau * A[nc * i + k];
    }
  }
  for (let j = 0; j < nc; j++) {
    let tau = 0;
    for (let i = j; i < nr; i++) tau += A[nc * i + j] * b[i];
    tau /= A1[j];
    for (let i = j; i < nr; i++) b[i] -= tau * A[nc * i + j];
  }
  const X = new Float64Array(nc);
  X[nc - 1] = b[nc - 1] / A2[nc - 1];
  for (let i = nc - 2; i >= 0; i--) {
    let sum = 0;
    for (let j = i + 1; j < nc; j++) sum += A[nc * i + j] * X[j];
    X[i] = (b[i] - sum) / A2[i];
  }
  return X;
}

const dot3 = (a, ia, b, ib) => a[ia] * b[ib] + a[ia + 1] * b[ib + 1] + a[ia + 2] * b[ib + 2];

// Inverse of a 3x3 matrix by SVD with OpenCV's cutoff (cv::invert with DECOMP_SVD): singular values below
// 2 eps * sum are dropped, so a singular matrix gives its pseudo-inverse instead of an error.
function mat3PinvSvd(A) {
  const { U, S, V } = svdJacobi(A, 3, 3);
  const thr = (S[0] + S[1] + S[2]) * 2.220446049250313e-16 * 2;
  const o = new Float64Array(9);
  for (let j = 0; j < 3; j++) {
    if (S[j] <= thr) continue;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[3 * r + c] += V[3 * r + j] * U[3 * c + j] / S[j];
  }
  return o;
}

// EPnP as in OpenCV (epnp::compute_pose). obj: array of [x,y,z]; img: array of [x,y] pixels. Returns { R, t, err }.
//   opts.float32Image  true: do what cv2.solvePnP(EPNP) does when it is given float32 image points, which is how
//                      normalize.py calls it. OpenCV first turns the pixels into normalised coordinates
//                      (u - cx) / fx, stores them in the type of the input (float32), and EPnP maps them back to
//                      pixels. The rounding moves a landmark by up to 1e-5 px, the EPnP pose by about 1e-5 degrees
//                      (up to 6e-3), and through the unconverged refinement the final pose by up to 0.07 degrees.
// Needs 5 or more points to be reliable (with 4 the answer depends on an arbitrary basis of a 4-dimensional null
// space). A model that is exactly flat is accepted, like in OpenCV.
export function epnpPose(obj, img, K, opts = {}) {
  const k = intrinsics(K);
  const n = obj.length;
  if (opts.float32Image) {
    const ifx = 1 / k.fx;
    const ify = 1 / k.fy;
    img = img.map((p) => [Math.fround((p[0] - k.cx) * ifx) * k.fx + k.cx, Math.fround((p[1] - k.cy) * ify) * k.fy + k.cy]);
  }
  const pws = new Float64Array(3 * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) pws[3 * i + j] = obj[i][j];
  // control points: centroid plus PCA axes scaled by sqrt(eigenvalue / n)
  const cws = [new Float64Array(3), new Float64Array(3), new Float64Array(3), new Float64Array(3)];
  for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) cws[0][j] += pws[3 * i + j] / n;
  const C = new Float64Array(9);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < 3; a++) {
      for (let b = 0; b < 3; b++) C[3 * a + b] += (pws[3 * i + a] - cws[0][a]) * (pws[3 * i + b] - cws[0][b]);
    }
  }
  const pca = svdJacobi(C, 3, 3);
  for (let i = 1; i < 4; i++) {
    const kk = Math.sqrt(pca.S[i - 1] / n);
    for (let j = 0; j < 3; j++) cws[i][j] = cws[0][j] + kk * pca.V[3 * j + (i - 1)];
  }
  // barycentric coordinates
  const CC = mat3(
    cws[1][0] - cws[0][0], cws[2][0] - cws[0][0], cws[3][0] - cws[0][0],
    cws[1][1] - cws[0][1], cws[2][1] - cws[0][1], cws[3][1] - cws[0][1],
    cws[1][2] - cws[0][2], cws[2][2] - cws[0][2], cws[3][2] - cws[0][2]);
  // OpenCV inverts by SVD. For a flat model the third control point coincides with the centroid and CC is singular.
  const ci = mat3PinvSvd(CC);
  const alphas = new Float64Array(4 * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < 3; j++) {
      alphas[4 * i + 1 + j] = ci[3 * j] * (pws[3 * i] - cws[0][0]) + ci[3 * j + 1] * (pws[3 * i + 1] - cws[0][1])
        + ci[3 * j + 2] * (pws[3 * i + 2] - cws[0][2]);
    }
    alphas[4 * i] = 1 - alphas[4 * i + 1] - alphas[4 * i + 2] - alphas[4 * i + 3];
  }
  // M (2n x 12) and its null space
  const M = new Float64Array(24 * n);
  for (let i = 0; i < n; i++) {
    const u = img[i][0];
    const v = img[i][1];
    for (let j = 0; j < 4; j++) {
      const a = alphas[4 * i + j];
      M[24 * i + 3 * j] = a * k.fx;
      M[24 * i + 3 * j + 2] = a * (k.cx - u);
      M[24 * i + 12 + 3 * j + 1] = a * k.fy;
      M[24 * i + 12 + 3 * j + 2] = a * (k.cy - v);
    }
  }
  const MtM = new Float64Array(144);
  for (let r = 0; r < 2 * n; r++) {
    for (let a = 0; a < 12; a++) {
      const ma = M[12 * r + a];
      if (ma === 0) continue;
      for (let b = 0; b < 12; b++) MtM[12 * a + b] += ma * M[12 * r + b];
    }
  }
  const eig = svdJacobi(MtM, 12, 12);
  // vv[i] = eigenvector of the i-th smallest eigenvalue (OpenCV: ut row 11 - i)
  const vv = [0, 1, 2, 3].map((i) => {
    const col = 11 - i;
    const o = new Float64Array(12);
    for (let r = 0; r < 12; r++) o[r] = eig.V[12 * r + col];
    return o;
  });
  // L (6 x 10) and rho
  const dv = vv.map((v) => {
    const out = [];
    let a = 0;
    let b = 1;
    for (let j = 0; j < 6; j++) {
      out.push([v[3 * a] - v[3 * b], v[3 * a + 1] - v[3 * b + 1], v[3 * a + 2] - v[3 * b + 2]]);
      b++;
      if (b > 3) { a++; b = a + 1; }
    }
    return out;
  });
  const d3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const L = new Float64Array(60);
  for (let i = 0; i < 6; i++) {
    const r = 10 * i;
    L[r] = d3(dv[0][i], dv[0][i]);
    L[r + 1] = 2 * d3(dv[0][i], dv[1][i]);
    L[r + 2] = d3(dv[1][i], dv[1][i]);
    L[r + 3] = 2 * d3(dv[0][i], dv[2][i]);
    L[r + 4] = 2 * d3(dv[1][i], dv[2][i]);
    L[r + 5] = d3(dv[2][i], dv[2][i]);
    L[r + 6] = 2 * d3(dv[0][i], dv[3][i]);
    L[r + 7] = 2 * d3(dv[1][i], dv[3][i]);
    L[r + 8] = 2 * d3(dv[2][i], dv[3][i]);
    L[r + 9] = d3(dv[3][i], dv[3][i]);
  }
  const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
  const rho = Float64Array.of(d2(cws[0], cws[1]), d2(cws[0], cws[2]), d2(cws[0], cws[3]),
    d2(cws[1], cws[2]), d2(cws[1], cws[3]), d2(cws[2], cws[3]));
  const cols = (idx) => {
    const A = new Float64Array(6 * idx.length);
    for (let i = 0; i < 6; i++) idx.forEach((c, j) => { A[idx.length * i + j] = L[10 * i + c]; });
    return A;
  };
  const approx1 = () => {
    const b4 = lstsqSvd(cols([0, 1, 3, 6]), rho, 6, 4);
    const s = b4[0] < 0 ? -1 : 1;
    const b0 = Math.sqrt(s * b4[0]);
    return Float64Array.of(b0, s * b4[1] / b0, s * b4[2] / b0, s * b4[3] / b0);
  };
  const approx2 = () => {
    const b3 = lstsqSvd(cols([0, 1, 2]), rho, 6, 3);
    const be = new Float64Array(4);
    if (b3[0] < 0) { be[0] = Math.sqrt(-b3[0]); be[1] = b3[2] < 0 ? Math.sqrt(-b3[2]) : 0; } else {
      be[0] = Math.sqrt(b3[0]); be[1] = b3[2] > 0 ? Math.sqrt(b3[2]) : 0;
    }
    if (b3[1] < 0) be[0] = -be[0];
    return be;
  };
  const approx3 = () => {
    const b5 = lstsqSvd(cols([0, 1, 2, 3, 4]), rho, 6, 5);
    const be = new Float64Array(4);
    if (b5[0] < 0) { be[0] = Math.sqrt(-b5[0]); be[1] = b5[2] < 0 ? Math.sqrt(-b5[2]) : 0; } else {
      be[0] = Math.sqrt(b5[0]); be[1] = b5[2] > 0 ? Math.sqrt(b5[2]) : 0;
    }
    if (b5[1] < 0) be[0] = -be[0];
    be[2] = b5[3] / be[0];
    return be;
  };
  const gaussNewton = (be) => {
    for (let it = 0; it < 5; it++) {
      const A = new Float64Array(24);
      const b = new Float64Array(6);
      for (let i = 0; i < 6; i++) {
        const l = (c) => L[10 * i + c];
        A[4 * i] = 2 * l(0) * be[0] + l(1) * be[1] + l(3) * be[2] + l(6) * be[3];
        A[4 * i + 1] = l(1) * be[0] + 2 * l(2) * be[1] + l(4) * be[2] + l(7) * be[3];
        A[4 * i + 2] = l(3) * be[0] + l(4) * be[1] + 2 * l(5) * be[2] + l(8) * be[3];
        A[4 * i + 3] = l(6) * be[0] + l(7) * be[1] + l(8) * be[2] + 2 * l(9) * be[3];
        b[i] = rho[i] - (l(0) * be[0] * be[0] + l(1) * be[0] * be[1] + l(2) * be[1] * be[1] + l(3) * be[0] * be[2]
          + l(4) * be[1] * be[2] + l(5) * be[2] * be[2] + l(6) * be[0] * be[3] + l(7) * be[1] * be[3]
          + l(8) * be[2] * be[3] + l(9) * be[3] * be[3]);
      }
      const x = qrSolve(A, b, 6, 4);
      for (let i = 0; i < 4; i++) be[i] += x[i];
    }
  };
  const poseFromBetas = (be) => {
    const ccs = [0, 1, 2, 3].map((j) => {
      const c = new Float64Array(3);
      for (let i = 0; i < 4; i++) for (let kk = 0; kk < 3; kk++) c[kk] += be[i] * vv[i][3 * j + kk];
      return c;
    });
    const pcs = new Float64Array(3 * n);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < 3; j++) {
        pcs[3 * i + j] = alphas[4 * i] * ccs[0][j] + alphas[4 * i + 1] * ccs[1][j]
          + alphas[4 * i + 2] * ccs[2][j] + alphas[4 * i + 3] * ccs[3][j];
      }
    }
    if (pcs[2] < 0) for (let i = 0; i < pcs.length; i++) pcs[i] = -pcs[i];
    const pc0 = [0, 0, 0];
    const pw0 = [0, 0, 0];
    for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) { pc0[j] += pcs[3 * i + j] / n; pw0[j] += pws[3 * i + j] / n; }
    const ABt = new Float64Array(9);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < 3; j++) {
        for (let kk = 0; kk < 3; kk++) ABt[3 * j + kk] += (pcs[3 * i + j] - pc0[j]) * (pws[3 * i + kk] - pw0[kk]);
      }
    }
    // R = U V^T of the SVD of ABt (polar factor)
    const sv = svdJacobi(ABt, 3, 3);
    const Uc = new Float64Array(9);
    for (let j = 0; j < 3; j++) {
      if (sv.S[j] > 1e-9 * sv.S[0]) {
        for (let i = 0; i < 3; i++) {
          Uc[3 * i + j] = (ABt[3 * i] * sv.V[j] + ABt[3 * i + 1] * sv.V[3 + j] + ABt[3 * i + 2] * sv.V[6 + j]) / sv.S[j];
        }
      }
    }
    if (!(sv.S[2] > 1e-9 * sv.S[0])) {
      const u3 = vecCross(mat3Col(Uc, 0), mat3Col(Uc, 1));
      const v3 = mat3Col(sv.V, 2);
      // sign: keep det(U V^T) positive here; OpenCV then flips a row when det < 0, which gives the same result
      for (let i = 0; i < 3; i++) Uc[3 * i + 2] = u3[i];
      const Rtry = mat3Mul(Uc, mat3T(sv.V));
      if (mat3Det(Rtry) < 0) { for (let i = 0; i < 3; i++) Uc[3 * i + 2] = -u3[i]; }
      void v3;
    }
    const R = mat3Mul(Uc, mat3T(sv.V));
    if (mat3Det(R) < 0) { R[6] = -R[6]; R[7] = -R[7]; R[8] = -R[8]; }
    const t = vec3(
      pc0[0] - (R[0] * pw0[0] + R[1] * pw0[1] + R[2] * pw0[2]),
      pc0[1] - (R[3] * pw0[0] + R[4] * pw0[1] + R[5] * pw0[2]),
      pc0[2] - (R[6] * pw0[0] + R[7] * pw0[1] + R[8] * pw0[2]));
    let sum2 = 0;
    for (let i = 0; i < n; i++) {
      const Xc = dot3(R, 0, pws, 3 * i) + t[0];
      const Yc = dot3(R, 3, pws, 3 * i) + t[1];
      const iz = 1 / (dot3(R, 6, pws, 3 * i) + t[2]);
      const ue = k.cx + k.fx * Xc * iz;
      const ve = k.cy + k.fy * Yc * iz;
      sum2 += Math.sqrt((img[i][0] - ue) ** 2 + (img[i][1] - ve) ** 2);
    }
    return { R, t, err: sum2 / n };
  };
  const cand = [approx1, approx2, approx3].map((f) => {
    const be = f();
    gaussNewton(be);
    return poseFromBetas(be);
  });
  let N = 0;
  if (cand[1].err < cand[0].err) N = 1;
  if (cand[2].err < cand[N].err) N = 2;
  return { R: cand[N].R, t: cand[N].t, err: cand[N].err };
}

// Reprojection errors (projection minus observation, pixels) and, when `wantJ`, the 2n x 6 Jacobian with respect to
// the raw parameters (rvec, tvec), like cv::projectPoints.
function projectionError(obj, img, k, p, wantJ) {
  const n = obj.length;
  const rv = vec3(p[0], p[1], p[2]);
  const R = rodriguesToMat(rv);
  const err = new Float64Array(2 * n);
  let J = null;
  let Jl = null;
  if (wantJ) {
    J = new Float64Array(12 * n);
    const th = vecNorm(rv);
    // left Jacobian of SO(3): d(omega) = Jl d(rvec)
    const a = th < 1e-4 ? 0.5 - th * th / 24 : (1 - Math.cos(th)) / (th * th);
    const b = th < 1e-4 ? 1 / 6 - th * th / 120 : (th - Math.sin(th)) / (th * th * th);
    const cx = mat3(0, -rv[2], rv[1], rv[2], 0, -rv[0], -rv[1], rv[0], 0);
    const cx2 = mat3Mul(cx, cx);
    Jl = new Float64Array(9);
    for (let i = 0; i < 9; i++) Jl[i] = (i % 4 === 0 ? 1 : 0) + a * cx[i] + b * cx2[i];
  }
  for (let i = 0; i < n; i++) {
    const q = obj[i];
    const rx = R[0] * q[0] + R[1] * q[1] + R[2] * q[2];
    const ry = R[3] * q[0] + R[4] * q[1] + R[5] * q[2];
    const rz = R[6] * q[0] + R[7] * q[1] + R[8] * q[2];
    const X = rx + p[3];
    const Y = ry + p[4];
    const Z = rz + p[5];
    const iz = Z !== 0 ? 1 / Z : 1; // cv::projectPoints: a point in the camera plane is not divided
    err[2 * i] = k.fx * X * iz + k.cx - img[i][0];
    err[2 * i + 1] = k.fy * Y * iz + k.cy - img[i][1];
    if (wantJ) {
      const a = k.fx * iz;
      const b = -k.fx * X * iz * iz;
      const c = k.fy * iz;
      const d = -k.fy * Y * iz * iz;
      // derivative with respect to a left rotation perturbation, then chained with Jl
      const w = [b * ry, a * rz - b * rx, -a * ry, -c * rz + d * ry, -d * rx, c * rx];
      for (let col = 0; col < 3; col++) {
        J[12 * i + col] = w[0] * Jl[col] + w[1] * Jl[3 + col] + w[2] * Jl[6 + col];
        J[12 * i + 6 + col] = w[3] * Jl[col] + w[4] * Jl[3 + col] + w[5] * Jl[6 + col];
      }
      J[12 * i + 3] = a; J[12 * i + 4] = 0; J[12 * i + 5] = b;
      J[12 * i + 9] = 0; J[12 * i + 10] = c; J[12 * i + 11] = d;
    }
  }
  return { err, J };
}

// OpenCV 5.0's refinement step of cv2.solvePnP(ITERATIVE) with a start pose: findExtrinsicCameraParams2 runs
// cv::LevMarq (modules/geometry/src/levmarq.cpp) with Settings().setMaxIterations(20).setGeodesic(true) on the raw
// parameters (rvec, tvec), residuals = projection - observation in pixels, energy = sum of squares. Defaults of
// that class that matter: initial lambda 1e-4, lambda step by step quality with a floor of 1/3, up factor 2
// doubling on each failure, diagonal damping clamped to [1e-6, 1e32], geodesic acceleration with h = 1e-4 and
// scale 0.5, stop when max|J^T b| < 1e-6, |step|^2 < 1e-6, or relative energy change < 1e-6, and at most 20
// iterations (each tried step counts). Not a converged fit; see the comment above.
// opts.maxIter overrides the 20. Returns the same fields as refinePose(). `converged` is OpenCV's "found": one of
// the three stop tests passed. It is false when the 20 steps ran out, when lambda overflowed, and when the energy
// is not a number (bad data or a bad start pose): OpenCV gives up there and so does this function, with the last
// accepted pose. The energy is checked on every pass, so the loop always ends.
export function refinePoseOpenCV(obj, img, K, startRvec, startTvec, opts = {}) {
  const k = intrinsics(K);
  const maxIter = opts.maxIter ?? 20;
  const n = obj.length;
  const m = 2 * n;
  const hGeo = 1e-4;
  const geoScale = 0.5;
  const tol = 1e-6;
  let x = Float64Array.of(startRvec[0], startRvec[1], startRvec[2], startTvec[0], startTvec[1], startTvec[2]);
  const sq = (v) => { let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i]; return s; };
  const jacobianTerms = (J, b) => {
    const jtj = new Float64Array(36);
    const jtb = new Float64Array(6);
    for (let r = 0; r < m; r++) {
      for (let a = 0; a < 6; a++) {
        const ja = J[6 * r + a];
        jtb[a] += ja * b[r];
        for (let c = 0; c < 6; c++) jtj[6 * a + c] += ja * J[6 * r + c];
      }
    }
    return { jtj, jtb };
  };
  let { err: b, J } = projectionError(obj, img, k, x, true);
  let energy = sq(b);
  let oldEnergy = energy;
  let { jtj, jtb } = jacobianTerms(J, b);
  let lambda = 1e-4;
  let upFactor = 2;
  let iter = 0;
  // An energy that is not a number at the start: nothing to optimise (OpenCV returns "not found" at once).
  let failed = Number.isNaN(energy);
  let done = failed;
  let smallGradient = false;
  let smallStep = false;
  let smallEnergyDelta = false;
  while (!done) {
    let gradientMax = 0;
    for (let i = 0; i < 6; i++) gradientMax = Math.max(gradientMax, Math.abs(jtb[i]));
    const diag = Float64Array.from({ length: 6 }, (_, i) => jtj[7 * i]);
    let enough = false;
    while (!enough && !done) {
      const lmDiag = diag.map((d) => Math.min(Math.max(d * lambda, 1e-6), 1e32));
      const A = Float64Array.from(jtj);
      for (let i = 0; i < 6; i++) A[7 * i] = lmDiag[i] + diag[i];
      const negJtb = jtb.map((v) => -v);
      let step = lstsqSvd(A, negJtb, 6, 6);
      let jacCostChange = 0;
      for (let i = 0; i < 6; i++) jacCostChange -= 0.5 * step[i] * (jtb[i] - lmDiag[i] * step[i]);
      const xNorm = sq(step);
      // geodesic acceleration
      const xGeo = Float64Array.from(x, (v, i) => v + step[i] * hGeo);
      const bv = projectionError(obj, img, k, xGeo, false).err;
      const jtbv = new Float64Array(6);
      for (let r = 0; r < m; r++) for (let a = 0; a < 6; a++) jtbv[a] += J[6 * r + a] * bv[r];
      const jtrvv = Float64Array.from({ length: 6 }, (_, i) =>
        (jtbv[i] + jtb[i] * (hGeo - 1) + lmDiag[i] * step[i] * hGeo) / (hGeo * hGeo));
      const xg = lstsqSvd(A, jtrvv.map((v) => -v), 6, 6);
      const trunc = Math.sqrt(sq(xg) / sq(step));
      if (trunc < 1) step = Float64Array.from(step, (v, i) => v + xg[i] * geoScale);
      const probe = Float64Array.from(x, (v, i) => v + step[i]);
      const eNew = sq(projectionError(obj, img, k, probe, false).err);
      // OpenCV: "Error while calculating energy function", return not found. Leaving only the inner loop here
      // would run the outer loop again with nothing changed, for ever.
      if (Number.isNaN(eNew)) { failed = true; done = true; break; }
      const costChange = oldEnergy - eNew;
      const stepQuality = costChange / jacCostChange;
      if (costChange < 0) {
        lambda *= upFactor;
        upFactor *= 2;
      } else {
        enough = true;
        // std::max(1/3, f): when f is NaN (a zero step: 0 / 0) C++ keeps 1/3. Math.max would give NaN.
        const down = 1 - (2 * stepQuality - 1) ** 3;
        lambda *= down > 1 / 3 ? down : 1 / 3;
        upFactor = 2;
        smallGradient = gradientMax < tol;
        smallStep = xNorm < tol;
        smallEnergyDelta = costChange / eNew < tol;
        x = probe;
        energy = eNew;
        oldEnergy = eNew;
      }
      iter++;
      done = iter >= maxIter || lambda >= 1e32 || smallGradient || smallStep || smallEnergyDelta || energy < 0;
    }
    if (!done) {
      ({ err: b, J } = projectionError(obj, img, k, x, true));
      ({ jtj, jtb } = jacobianTerms(J, b));
    }
  }
  const final = projectionError(obj, img, k, x, false).err;
  const cost = sq(final);
  const rvec = vec3(x[0], x[1], x[2]);
  return {
    rvec, tvec: vec3(x[3], x[4], x[5]), R: rodriguesToMat(rvec), cost, rms: Math.sqrt(cost / n),
    iterations: iter, converged: !failed && (smallGradient || smallStep || smallEnergyDelta),
  };
}

function allFinite(a) {
  for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false;
  return true;
}

// Mean, plane normal and the singular values of the scatter matrix of a set of 3D points.
function modelShape(obj) {
  const n = obj.length;
  const mean = vec3();
  for (const p of obj) for (let j = 0; j < 3; j++) mean[j] += p[j] / n;
  const C = new Float64Array(9);
  for (const p of obj) {
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[3 * a + b] += (p[a] - mean[a]) * (p[b] - mean[b]);
  }
  const { S, V } = svdJacobi(C, 3, 3);
  return { mean, normal: mat3Col(V, 2), S };
}

// Eigenvalues (large, small) of the 2x2 scatter matrix of a set of image points.
function imageSpread(img) {
  let mx = 0;
  let my = 0;
  for (const p of img) { mx += p[0] / img.length; my += p[1] / img.length; }
  let a = 0;
  let b = 0;
  let c = 0;
  for (const p of img) { a += (p[0] - mx) ** 2; b += (p[0] - mx) * (p[1] - my); c += (p[1] - my) ** 2; }
  const h = Math.hypot((a - c) / 2, b);
  return [(a + c) / 2 + h, (a + c) / 2 - h];
}

// Rotation by half a turn about a unit axis: 2 a a^T - I.
const halfTurn = (a) => mat3(
  2 * a[0] * a[0] - 1, 2 * a[0] * a[1], 2 * a[0] * a[2],
  2 * a[1] * a[0], 2 * a[1] * a[1] - 1, 2 * a[1] * a[2],
  2 * a[2] * a[0], 2 * a[2] * a[1], 2 * a[2] * a[2] - 1);

// The other pose of the two-fold ambiguity of a nearly flat model: the plane normal is reflected about the line of
// sight and the directions inside the plane keep their image. R' = halfTurn(line of sight) * R * halfTurn(normal),
// and t' keeps the model centroid where it is. (halfTurn(line of sight) * R alone is the face upside down.)
function mirrorPose(R, t, shape) {
  const c = vecAdd(mat3MulVec(R, shape.mean), t);
  const Rm = mat3Mul(mat3Mul(halfTurn(vecNormalize(c)), R), halfTurn(shape.normal));
  return { R: Rm, t: vecSub(c, mat3MulVec(Rm, shape.mean)) };
}

// Solve for the pose of `obj` (array of [x,y,z], model frame, mm) seen at `img` (array of [x,y], pixels), camera K
// (3x3 row-major or {fx, fy, cx, cy}), no distortion. point_cam = R(rvec) * point_model + tvec.
//
//   opts.method = 'opencv' (default)  what normalize.py does: EPnP, then OpenCV's iterative refinement
//                                      (refinePoseOpenCV). Same numbers as cv2.solvePnP down to rounding (see the
//                                      comment above epnpPose). Needs 5 or more points unless a start pose is
//                                      given: with 4 points EPnP is not reliable, and the call throws.
//                 'lm'                a converged Levenberg-Marquardt fit from several starts: the 'opencv' answer,
//                                      a plane homography, the mirror pose of each (the other pose of the
//                                      two-fold ambiguity of a flat model) and four tilted starts. The lowest
//                                      reprojection error wins, so it is never above that of 'opencv'. It can
//                                      differ from 'opencv' by tens of degrees: with landmark noise the two
//                                      poses of the ambiguity fit about equally well and the lower error is
//                                      not always the true pose (on 4000 wide poses neither method was better).
//                                      Use 'opencv' wherever numbers must match the lab code.
//   opts.float32 = true               behave like cv2.solvePnP called with float32 arrays, which is what
//                                      normalize.py does: model and image points are rounded to float32 and EPnP
//                                      works on float32 normalised coordinates (epnpPose float32Image).
//                                      Default false.
//   opts.startRvec, opts.startTvec    start pose. Only that start is refined, like cv2.solvePnP with
//                                      useExtrinsicGuess=True. WARNING for the default method: it is not a
//                                      converged fit, so its answer then depends on the start pose (up to 0.5
//                                      degrees for a start 1 degree away, measured). Starting from the previous
//                                      frame makes the head pose depend on earlier frames, which the tracker
//                                      forbids upstream of gaze, and it no longer matches normalize.py.
//
// Throws when an input is not finite, when the image points or the model points are degenerate (all in one place
// or on one line: the pose is then not determined, and OpenCV returns a pose with a small reprojection error that
// means nothing), and when no finite pose comes out. It never returns a pose made of NaN and never loops for ever.
//
// Returns { rvec, tvec, R, cost, rms, iterations, converged, starts }. A pose with converged = false is still the
// pose normalize.py would use (cv2 does not report whether its 20 steps were enough).
export function solvePnP(obj, img, K, opts = {}) {
  if (obj.length !== img.length || obj.length < 4) throw new Error('solvePnP: need 4 or more matching points');
  const method = opts.method ?? 'opencv';
  const haveStart = !!(opts.startRvec && opts.startTvec);
  const k = intrinsics(K);
  if (!allFinite([k.fx, k.fy, k.cx, k.cy]) || k.fx === 0 || k.fy === 0) {
    throw new Error('solvePnP: the camera matrix is not finite or has a zero focal length');
  }
  for (let i = 0; i < obj.length; i++) {
    if (!(Number.isFinite(obj[i][0]) && Number.isFinite(obj[i][1]) && Number.isFinite(obj[i][2])
      && Number.isFinite(img[i][0]) && Number.isFinite(img[i][1]))) {
      throw new Error(`solvePnP: point ${i} is not finite`);
    }
  }
  if (haveStart && !(allFinite(opts.startRvec) && allFinite(opts.startTvec))) {
    throw new Error('solvePnP: the start pose is not finite');
  }
  if (opts.float32) {
    obj = obj.map((p) => [Math.fround(p[0]), Math.fround(p[1]), Math.fround(p[2])]);
    img = img.map((p) => [Math.fround(p[0]), Math.fround(p[1])]);
  }
  const [l1, l2] = imageSpread(img);
  if (!(l1 > 1e-6) || !(l2 > 1e-12 * l1)) {
    throw new Error('solvePnP: degenerate image points (all in one place or on one line)');
  }
  const shape = modelShape(obj);
  if (!(shape.S[0] > 0) || !(shape.S[1] > 1e-12 * shape.S[0])) {
    throw new Error('solvePnP: degenerate model points (all in one place or on one line)');
  }
  const finitePose = (r) => {
    if (!r || !allFinite(r.rvec) || !allFinite(r.tvec)) throw new Error('solvePnP: no finite pose found');
    return r;
  };
  const epnpThenOpenCV = () => {
    const e = epnpPose(obj, img, K, { float32Image: !!opts.float32 });
    return refinePoseOpenCV(obj, img, K, matToRodrigues(e.R), e.t, opts);
  };
  if (method === 'opencv') {
    let r;
    if (haveStart) r = refinePoseOpenCV(obj, img, K, opts.startRvec, opts.startTvec, opts);
    else {
      if (obj.length < 5) {
        throw new Error("solvePnP: method 'opencv' needs 5 or more points unless a start pose is given "
          + "(EPnP on 4 points is not reliable); use method 'lm'");
      }
      r = epnpThenOpenCV();
    }
    r.starts = 1;
    return finitePose(r);
  }
  if (haveStart) {
    const r = refinePose(obj, img, K, opts.startRvec, opts.startTvec, opts);
    r.starts = 1;
    return finitePose(r);
  }
  const starts = [];
  const usable = (s) => s && allFinite(s.R) && allFinite(s.t);
  const add = (s) => {
    if (!usable(s)) return;
    starts.push(s);
    const m = mirrorPose(s.R, s.t, shape);
    if (usable(m)) starts.push(m);
  };
  // 1. What the default method gives. The fit below only ever lowers the cost, so 'lm' is never worse than it.
  try { const o = epnpThenOpenCV(); add({ R: o.R, t: o.tvec }); } catch { /* EPnP can fail on odd models */ }
  // 2. A plane homography (the model taken as flat), and tilted versions of it.
  let base = null;
  try { base = planarStart(obj, img.map((p) => [(p[0] - k.cx) / k.fx, (p[1] - k.cy) / k.fy])); } catch { /* no start */ }
  if (usable(base)) {
    add(base);
    for (const [ax, ay] of [[0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5]]) {
      starts.push({ R: mat3Mul(rodriguesToMat(vec3(ax, ay, 0)), base.R), t: base.t });
    }
  }
  let best = null;
  for (const s of starts) {
    let r;
    try { r = refinePose(obj, img, K, matToRodrigues(s.R), s.t, opts); } catch { continue; }
    if (!Number.isFinite(r.cost)) continue;
    if (!best || r.cost < best.cost - 1e-9) best = r;
  }
  if (!best) throw new Error('solvePnP: no start converged');
  best.starts = starts.length;
  return finitePose(best);
}
