// Truth in capture: what the camera really delivers, measured from the frames
// and their timestamps, never from what the browser says it configured.
//
// Per frame (cheap, written to frames.jsonl as "q"):
//   iris       mean horizontal iris diameter of the two eyes, native pixels,
//              from MediaPipe's iris ring points. Coarse: it is a landmark
//              estimate, good to perhaps a pixel.
//   sharp      RMS luma gradient over the two eye boxes divided by the luma SD
//              there (1/pixel). Rises with fine detail, and with noise.
//   lap        variance of the 4-neighbour Laplacian of luma over the eye boxes
//   lum        mean luma of the eye band, 0 black to 255 white
//   clipHi, clipLo   fraction of band pixels at or beyond the ends of the range
// A few times a second (written when measured):
//   faceLum, faceClipHi, faceClipLo   the same over the whole face box
//
// The camera tier follows research/00-synthesis.md section 6 and is set by the
// iris diameter in native pixels, not by the stream label.

import { LM } from './landmarks.js?v=bb73259a83';
import { luma255 } from './band.js?v=bb73259a83';

const dist = (lm, a, b) => Math.hypot(lm[a * 3] - lm[b * 3], lm[a * 3 + 1] - lm[b * 3 + 1]);

export function irisDiameterPx(lm) {
  if (!lm) return null;
  // Ring order is right, top, left, bottom of each iris: 0-2 is horizontal.
  const r = dist(lm, LM.R_IRIS_RING[0], LM.R_IRIS_RING[2]);
  const l = dist(lm, LM.L_IRIS_RING[0], LM.L_IRIS_RING[2]);
  return { r, l, mean: (r + l) / 2 };
}

// Tier table of dossier section 6. Accuracy and precision are estimates from
// the literature review, in degrees. Between bands the figures are interpolated.
const TIERS = [
  { tier: 'C', lo: -Infinity, hi: 18, acc: [1.6, 2.3], prec: [0.2, 0.35] },
  { tier: 'B', lo: 22, hi: 32, acc: [1.1, 1.6], prec: [0.12, 0.25] },
  { tier: 'A', lo: 35, hi: 45, acc: [0.9, 1.3], prec: [0.1, 0.2] },
  { tier: 'A+', lo: 50, hi: Infinity, acc: [0.7, 1.1], prec: [0.06, 0.15] },
];

export function tierFromIrisPx(px) {
  if (!(px > 0)) return null;
  for (let i = 0; i < TIERS.length; i++) {
    const t = TIERS[i];
    if (px >= t.lo && px <= t.hi) {
      return { tier: t.tier, index: i, between: false, accuracyDeg: t.acc, precisionDeg: t.prec, irisPx: px };
    }
    const n = TIERS[i + 1];
    if (n && px > t.hi && px < n.lo) {
      const f = (px - t.hi) / (n.lo - t.hi);
      const mix = (a, b) => [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])];
      return {
        tier: `${t.tier}/${n.tier}`, index: i + f, between: true,
        accuracyDeg: mix(t.acc, n.acc), precisionDeg: mix(t.prec, n.prec), irisPx: px,
      };
    }
  }
  return null;
}

// The tier in plain words, for the setup screen. t: what tierFromIrisPx returned.
export function tierWords(t) {
  if (!t) return null;
  const px = t.irisPx.toFixed(0);
  const acc = `${t.accuracyDeg[0].toFixed(1)} to ${t.accuracyDeg[1].toFixed(1)} degrees`;
  const what = {
    C: `Your iris is ${px} pixels wide in the camera image. That is few: the eye is small in the picture.`,
    B: `Your iris is ${px} pixels wide in the camera image. That is what a 1080p laptop camera gives at arm's length.`,
    A: `Your iris is ${px} pixels wide in the camera image. That is a large eye image for a webcam.`,
    'A+': `Your iris is ${px} pixels wide in the camera image. That is about as large as a webcam gives.`,
  }[t.tier] || `Your iris is ${px} pixels wide in the camera image, between two tiers.`;
  return {
    head: `Camera tier ${t.tier}.`,
    text: `${what} Expected accuracy of a finished tracker at this size: about ${acc}. This is an estimate from the literature review, not a measurement.`,
    advice: t.irisPx < 22 ? 'Sitting closer makes the iris larger in the image, which is the main thing that helps.' : null,
  };
}

// Eye boxes inside the band, from the eye corners: each box is the eye width
// plus 20% wide and 0.7 eye widths high, centred on the eye.
function eyeBoxes(lm, band) {
  if (!lm) return null;
  const boxes = [];
  for (const [a, b] of [[LM.R_OUTER, LM.R_INNER], [LM.L_INNER, LM.L_OUTER]]) {
    const ax = lm[a * 3]; const ay = lm[a * 3 + 1]; const bx = lm[b * 3]; const by = lm[b * 3 + 1];
    const ew = Math.hypot(bx - ax, by - ay);
    const cx = (ax + bx) / 2 - band.x; const cy = (ay + by) / 2 - band.y;
    const x0 = Math.max(1, Math.round(cx - 0.6 * ew)); const x1 = Math.min(band.w - 2, Math.round(cx + 0.6 * ew));
    const y0 = Math.max(1, Math.round(cy - 0.35 * ew)); const y1 = Math.min(band.h - 2, Math.round(cy + 0.35 * ew));
    if (x1 - x0 >= 4 && y1 - y0 >= 4) boxes.push([x0, y0, x1, y1]);
  }
  return boxes.length ? boxes : null;
}

let lumaScratch = new Uint8Array(0);

// band: as readBand returns it (band.js). lm: pixel landmarks or null.
export function bandStats(band, lm) {
  const { w, h } = band;
  const n = w * h;
  if (lumaScratch.length !== n) lumaScratch = new Uint8Array(n);
  const L = luma255(band, lumaScratch);
  let sum = 0; let hi = 0; let lo = 0;
  for (let i = 0; i < n; i++) { const v = L[i]; sum += v; if (v >= 250) hi++; else if (v <= 5) lo++; }
  const boxes = eyeBoxes(lm, band) || [[1, 1, w - 2, h - 2]];
  let g2 = 0; let lapSum = 0; let lap2 = 0; let s = 0; let s2 = 0; let m = 0;
  for (const [x0, y0, x1, y1] of boxes) {
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        const i = row + x; const v = L[i];
        const gx = (L[i + 1] - L[i - 1]) / 2; const gy = (L[i + w] - L[i - w]) / 2;
        const lp = L[i + 1] + L[i - 1] + L[i + w] + L[i - w] - 4 * v;
        g2 += gx * gx + gy * gy; lapSum += lp; lap2 += lp * lp; s += v; s2 += v * v; m++;
      }
    }
  }
  const sd = m ? Math.sqrt(Math.max(0, s2 / m - (s / m) ** 2)) : 0;
  return {
    lum: sum / n, clipHi: hi / n, clipLo: lo / n,
    sharp: m && sd > 0.5 ? Math.sqrt(g2 / m) / sd : 0,
    lap: m ? lap2 / m - (lapSum / m) ** 2 : 0,
  };
}

// Frame-rate meter over a sliding window of frame times (ms).
export class RateMeter {
  constructor(windowSize = 120) { this.n = windowSize; this.t = []; this.drops = 0; this.total = 0; }

  push(tMs, dropped = 0) {
    this.t.push(tMs); if (this.t.length > this.n) this.t.shift();
    this.drops += dropped; this.total += 1;
  }

  stats() {
    const t = this.t;
    if (t.length < 5) return null;
    const d = [];
    for (let i = 1; i < t.length; i++) d.push(t[i] - t[i - 1]);
    const sorted = [...d].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    const mean = d.reduce((a, b) => a + b, 0) / d.length;
    const sd = Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / d.length);
    const long = d.filter((x) => x > 1.5 * med).length;
    return {
      fps: 1000 / mean,            // delivered rate including gaps
      fpsNominal: 1000 / med,      // rate of the typical interval
      intervalMs: med, jitterMs: sd, cv: sd / mean,
      longFrac: long / d.length,   // fraction of intervals over 1.5 times the median
      p95Ms: sorted[Math.floor(0.95 * (sorted.length - 1))],
      maxMs: sorted[sorted.length - 1],
      n: t.length,
    };
  }
}

// Collects the latest measurements and words them for the setup screen.
export class QualityMonitor {
  constructor() {
    this.rate = new RateMeter(150);
    this.size = null; this.iris = []; this.last = {}; this.face = null; this.facePresent = [];
    this.frames = 0; this.dropped = 0; this.camera = null;
  }

  // The camera's own frame interval, measured without pipeline load (camera
  // streams only): {ms, source}. See PipelineCore.cameraInterval.
  setCamera(c) { this.camera = c && c.ms > 0 ? { intervalMs: c.ms, fps: 1000 / c.ms, source: c.source } : null; }

  // rec: frame record from the capture loop. q: per-frame quality scalars.
  push(rec, q, facePresent) {
    this.frames += 1; this.dropped += rec.drop || 0;
    this.rate.push(rec.t, rec.drop || 0);
    this.size = [rec.w, rec.h];
    this.facePresent.push(facePresent ? 1 : 0); if (this.facePresent.length > 60) this.facePresent.shift();
    if (q) {
      if (q.iris) { this.iris.push(q.iris); if (this.iris.length > 60) this.iris.shift(); }
      this.last = { ...this.last, ...q };
    }
  }

  setFaceStats(s) { this.face = s; }

  irisMedian() {
    if (this.iris.length < 5) return null;
    const a = [...this.iris].sort((x, y) => x - y);
    return a[Math.floor(a.length / 2)];
  }

  summary() {
    const rate = this.rate.stats();
    const iris = this.irisMedian();
    return {
      width: this.size ? this.size[0] : null, height: this.size ? this.size[1] : null,
      // camera: what the camera delivers. rate: what this pipeline read.
      camera: this.camera, rate, irisPx: iris, tier: iris ? tierFromIrisPx(iris) : null,
      sharp: this.last.sharp ?? null, lap: this.last.lap ?? null,
      bandLum: this.last.lum ?? null, bandClipHi: this.last.clipHi ?? null, bandClipLo: this.last.clipLo ?? null,
      face: this.face,
      faceSeen: this.facePresent.length ? this.facePresent.reduce((a, b) => a + b, 0) / this.facePresent.length : 0,
      frames: this.frames, dropped: this.dropped,
    };
  }

  // Plain sentences for the setup screen. Each is {text, level} with level
  // 'ok', 'note' or 'warn'.
  describe() {
    const s = this.summary();
    const out = [];
    if (!s.width) return [{ text: 'Waiting for the first frame.', level: 'note' }];
    out.push({ text: `The camera delivers ${s.width} x ${s.height} pixels.`, level: s.height >= 1080 ? 'ok' : 'note' });
    // Two different things: what the camera delivers, and how much of it this
    // computer manages to read. Only the first has to do with light.
    const cam = s.camera; const r = s.rate;
    const camFps = cam ? cam.fps : r ? r.fps : null;
    if (camFps !== null) {
      out.push({ text: `${cam ? 'The camera' : 'It'} delivers ${camFps.toFixed(1)} frames per second.`, level: camFps >= 28 ? 'ok' : camFps >= 20 ? 'note' : 'warn' });
      if (camFps < 24) out.push({ text: 'The frame rate is low. Cameras slow down in dim light: add light on your face.', level: 'warn' });
    }
    if (r) {
      if (cam && r.fps < 0.9 * cam.fps) {
        out.push({ text: `This computer keeps up with only ${r.fps.toFixed(1)} of them (typical gap ${r.intervalMs.toFixed(1)} ms, longest ${r.maxMs.toFixed(0)} ms). The frames are lost in this computer, not in the camera: close other programs and tabs.`, level: 'warn' });
      } else {
        out.push({ text: `This computer reads ${r.fps.toFixed(1)} frames per second (typical gap ${r.intervalMs.toFixed(1)} ms, longest ${r.maxMs.toFixed(0)} ms).`, level: 'ok' });
        if (r.longFrac > 0.05) out.push({ text: `The frame rate is uneven: ${(100 * r.longFrac).toFixed(0)}% of gaps are more than 1.5 times the usual gap.`, level: 'warn' });
      }
    }
    if (this.dropped > 0) out.push({ text: `${this.dropped} of ${this.frames + this.dropped} frames are missing so far (counted, not hidden).`, level: this.dropped / (this.frames + this.dropped) > 0.02 ? 'warn' : 'note' });
    if (s.faceSeen < 0.5) {
      out.push({ text: 'No face found. Sit so your whole face is in the picture.', level: 'warn' });
      return out;
    }
    if (s.irisPx) {
      const w = tierWords(s.tier);
      out.push({ key: 'tier', text: `${w.head} ${w.text}`, level: s.tier.index >= 1 ? 'ok' : 'note' });
      if (w.advice) out.push({ key: 'tier-advice', text: w.advice, level: 'note' });
    }
    if (s.sharp !== null) out.push({ text: `Eye sharpness score ${s.sharp.toFixed(3)} (higher is sharper, compare between cameras and positions).`, level: 'note' });
    const lum = s.face ? s.face.mean : s.bandLum; const clipHi = s.face ? s.face.clipHi : s.bandClipHi; const clipLo = s.face ? s.face.clipLo : s.bandClipLo;
    if (lum !== null && lum !== undefined) {
      let level = 'ok'; let extra = '';
      if (lum < 60) { level = 'warn'; extra = ' Too dark: add light in front of you.'; }
      else if (lum > 200) { level = 'warn'; extra = ' Too bright: reduce the light or move away from a window.'; }
      out.push({ text: `Face brightness ${lum.toFixed(0)} of 255.${extra}`, level });
      if (clipHi > 0.02) out.push({ text: `${(100 * clipHi).toFixed(1)}% of the face is burnt out to white.`, level: 'warn' });
      if (clipLo > 0.05) out.push({ text: `${(100 * clipLo).toFixed(1)}% of the face is crushed to black.`, level: 'warn' });
    }
    return out;
  }
}
