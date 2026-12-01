// The eye strip of saccade.js, in plain JavaScript.
//
// Ported from packages/core/src/crop.ts of saccade.js (github.com/jspsych/saccadejs), with the types removed and
// two changes at the edges: the landmarks come as Fovea's flat array in camera pixels (not fractions of the
// frame), and the pixels come as the RGBA of the strip's rectangle only (not of the whole frame). The grey
// conversion, the bilinear resize and CLAHE are the original code, which reproduces OpenCV bit for bit.
//
// MIT License
//
// Copyright (c) the saccade.js authors (jspsych/saccadejs)
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without
// limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
// Software, and to permit persons to whom the Software is furnished to do so, subject to the following
// conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or substantial portions
// of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
// TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
// THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
// CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
// DEALINGS IN THE SOFTWARE.
//
// (The copyright line above names the project, not a person: the LICENSE file of the saccade.js repository was
// not among the files this port was made from, and its exact line applies if it differs.)

export const EYE_W = 144;
export const EYE_H = 36;
const PADDING = 0.01;

function cvRound(v) {
  const f = Math.floor(v);
  const d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function satUchar(v) {
  const r = cvRound(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}

function satShort(v) {
  return v < -32768 ? -32768 : v > 32767 ? 32767 : v;
}

// lm: flat landmarks (x, y, z per point) in camera pixels; W, H: the frame. {left, top, right, bottom} in
// pixels of the frame, or null. The padding is a fraction of the frame, as in saccade.js.
export function cropBBox(lm, W, H) {
  const X = (k) => lm[k * 3] / W;
  const Y = (k) => lm[k * 3 + 1] / H;
  let left = Math.trunc((X(226) - PADDING) * W);
  let right = Math.trunc((X(446) + PADDING) * W);
  let top = Math.trunc((Math.min(Y(27), Y(257)) - PADDING) * H);
  let bottom = Math.trunc((Math.max(Y(23), Y(253)) + PADDING) * H);
  if (!(right - left > 0) || !(bottom - top > 0)) return null;
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(W, right);
  bottom = Math.min(H, bottom);
  if (right - left <= 0 || bottom - top <= 0) return null;
  return { left, top, right, bottom };
}

// The grey of the rectangle bbox, from RGBA pixels that hold the rectangle's area starting at (ox, oy) of the
// frame and are rw pixels wide. BT.601, integer arithmetic as in OpenCV.
function grayRegion(rgba, rw, ox, oy, bbox, out) {
  const cw = bbox.right - bbox.left;
  let o = 0;
  for (let y = bbox.top; y < bbox.bottom; y++) {
    let p = ((y - oy) * rw + (bbox.left - ox)) * 4;
    for (let x = 0; x < cw; x++, p += 4) {
      out[o++] = (rgba[p] * 9798 + rgba[p + 1] * 19235 + rgba[p + 2] * 3735 + 16384) >> 15;
    }
  }
  return out;
}

function computeLinearCoeffs(ssize, dsize, ofs, alpha, clampEdge) {
  const scale = ssize / dsize;
  for (let d = 0; d < dsize; d++) {
    let f = Math.fround((d + 0.5) * scale - 0.5);
    let s = Math.floor(f);
    f = Math.fround(f - s);
    if (clampEdge) {
      if (s < 0) {
        s = 0;
        f = 0;
      }
      if (s >= ssize - 1) {
        s = ssize - 1;
        f = 0;
      }
    }
    ofs[d] = s;
    alpha[2 * d] = satShort(cvRound(Math.fround(Math.fround(1 - f) * 2048)));
    alpha[2 * d + 1] = satShort(cvRound(Math.fround(f * 2048)));
  }
}

let resizeScratch = null;

function getResizeScratch(sw, sh, dw, dh) {
  let s = resizeScratch;
  if (s && s.sw === sw && s.sh === sh && s.dw === dw && s.dh === dh) return s;
  if (!s || s.dw !== dw || s.dh !== dh) {
    s = {
      xofs: new Int32Array(dw),
      xalpha: new Int32Array(dw * 2),
      yofs: new Int32Array(dh),
      yalpha: new Int32Array(dh * 2),
      row0: new Int32Array(dw),
      row1: new Int32Array(dw),
      out: new Uint8Array(dw * dh),
      sw: -1,
      sh: -1,
      dw,
      dh,
    };
    resizeScratch = s;
  }
  if (s.sw !== sw) computeLinearCoeffs(sw, dw, s.xofs, s.xalpha, true);
  if (s.sh !== sh) computeLinearCoeffs(sh, dh, s.yofs, s.yalpha, false);
  s.sw = sw;
  s.sh = sh;
  s.dw = dw;
  s.dh = dh;
  return s;
}

function hResize(src, sw, srow, dw, xofs, xalpha, dst) {
  const base = srow * sw;
  for (let d = 0; d < dw; d++) {
    const sx = xofs[d];
    const a0 = xalpha[2 * d];
    const a1 = xalpha[2 * d + 1];
    dst[d] = sx + 1 < sw ? src[base + sx] * a0 + src[base + sx + 1] * a1 : src[base + sx] * 2048;
  }
}

// cv2.resize(src, (dw, dh), interpolation=cv2.INTER_LINEAR) on 8-bit grey. Returns a buffer that is reused by
// the next call.
export function resizeBilinearCv(src, sw, sh, dw, dh) {
  const s = getResizeScratch(sw, sh, dw, dh);
  const out = s.out;
  let c0 = -1;
  let c1 = -1;
  let row0 = s.row0;
  let row1 = s.row1;
  for (let dy = 0; dy < dh; dy++) {
    const raw = s.yofs[dy];
    const sy0 = raw < 0 ? 0 : raw > sh - 1 ? sh - 1 : raw;
    const sy1 = raw + 1 < 0 ? 0 : raw + 1 > sh - 1 ? sh - 1 : raw + 1;
    if (c1 === sy0 && c0 !== sy0) {
      const t = row0;
      row0 = row1;
      row1 = t;
      const tc = c0;
      c0 = c1;
      c1 = tc;
    }
    if (c0 !== sy0) {
      hResize(src, sw, sy0, dw, s.xofs, s.xalpha, row0);
      c0 = sy0;
    }
    if (c1 !== sy1) {
      hResize(src, sw, sy1, dw, s.xofs, s.xalpha, row1);
      c1 = sy1;
    }
    const b0 = s.yalpha[2 * dy];
    const b1 = s.yalpha[2 * dy + 1];
    const o = dy * dw;
    for (let x = 0; x < dw; x++) {
      out[o + x] = (((b0 * (row0[x] >> 4)) >> 16) + ((b1 * (row1[x] >> 4)) >> 16) + 2) >> 2;
    }
  }
  return out;
}

function reflect101(i, n) {
  if (n === 1) return 0;
  let v = i;
  const p = 2 * n - 2;
  v = ((v % p) + p) % p;
  return v < n ? v : p - v;
}

let claheScratch = null;

// OpenCV's CLAHE, reproduced bit for bit (cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply). A 144 x 36
// strip does not divide into 8 x 8 tiles, so OpenCV pads it to 144 x 40; clip 2 over 90 pixels truncates to an
// effective clip limit of 1. Do not "clean it up".
export function clahe(src, w, h, opts = { clip: 2, tiles: [8, 8] }) {
  const tilesX = opts.tiles[0];
  const tilesY = opts.tiles[1];
  const padded = w % tilesX !== 0 || h % tilesY !== 0;
  const pw = padded ? w + (tilesX - (w % tilesX)) : w;
  const ph = padded ? h + (tilesY - (h % tilesY)) : h;
  const tw = pw / tilesX;
  const th = ph / tilesY;
  const tileTotal = tw * th;
  const lutScale = Math.fround(255 / tileTotal);
  let clipLimit = 0;
  if (opts.clip > 0) {
    clipLimit = Math.trunc((opts.clip * tileTotal) / 256);
    if (clipLimit < 1) clipLimit = 1;
  }

  const key = `${w}x${h}x${tilesX}x${tilesY}`;
  let s = claheScratch;
  if (!s || s.key !== key) {
    s = {
      lut: new Uint8Array(tilesX * tilesY * 256),
      padded: new Uint8Array(pw * ph),
      hist: new Int32Array(256),
      ind1: new Int32Array(w),
      ind2: new Int32Array(w),
      xa: new Float32Array(w),
      xa1: new Float32Array(w),
      out: new Uint8Array(w * h),
      key,
    };
    const invTw = Math.fround(1 / tw);
    for (let x = 0; x < w; x++) {
      const txf = Math.fround(Math.fround(x * invTw) - 0.5);
      let tx1 = Math.floor(txf);
      let tx2 = tx1 + 1;
      s.xa[x] = Math.fround(txf - tx1);
      s.xa1[x] = Math.fround(1 - s.xa[x]);
      if (tx1 < 0) tx1 = 0;
      if (tx2 > tilesX - 1) tx2 = tilesX - 1;
      s.ind1[x] = tx1 * 256;
      s.ind2[x] = tx2 * 256;
    }
    claheScratch = s;
  }

  let lutSrc;
  let lw;
  if (padded) {
    lutSrc = s.padded;
    lw = pw;
    for (let y = 0; y < ph; y++) {
      const sy = y < h ? y : reflect101(y, h);
      const so = sy * w;
      const doff = y * pw;
      for (let x = 0; x < pw; x++) {
        lutSrc[doff + x] = src[so + (x < w ? x : reflect101(x, w))];
      }
    }
  } else {
    lutSrc = src;
    lw = w;
  }

  const hist = s.hist;
  const lut = s.lut;
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      hist.fill(0);
      const x0 = tx * tw;
      const y0 = ty * th;
      for (let y = 0; y < th; y++) {
        const o = (y0 + y) * lw + x0;
        for (let x = 0; x < tw; x++) hist[lutSrc[o + x]]++;
      }
      if (clipLimit > 0) {
        let clipped = 0;
        for (let i = 0; i < 256; i++) {
          if (hist[i] > clipLimit) {
            clipped += hist[i] - clipLimit;
            hist[i] = clipLimit;
          }
        }
        const redistBatch = Math.trunc(clipped / 256);
        let residual = clipped - redistBatch * 256;
        for (let i = 0; i < 256; i++) hist[i] += redistBatch;
        if (residual !== 0) {
          const step = Math.max(Math.trunc(256 / residual), 1);
          for (let i = 0; i < 256 && residual > 0; i += step, residual--) {
            hist[i]++;
          }
        }
      }
      let sum = 0;
      const lo = (ty * tilesX + tx) * 256;
      for (let i = 0; i < 256; i++) {
        sum += hist[i];
        lut[lo + i] = satUchar(Math.fround(sum * lutScale));
      }
    }
  }

  const out = s.out;
  const invTh = Math.fround(1 / th);
  for (let y = 0; y < h; y++) {
    const tyf = Math.fround(Math.fround(y * invTh) - 0.5);
    let ty1 = Math.floor(tyf);
    let ty2 = ty1 + 1;
    const ya = Math.fround(tyf - ty1);
    const ya1 = Math.fround(1 - ya);
    if (ty1 < 0) ty1 = 0;
    if (ty2 > tilesY - 1) ty2 = tilesY - 1;
    const p1 = ty1 * tilesX * 256;
    const p2 = ty2 * tilesX * 256;
    const so = y * w;
    for (let x = 0; x < w; x++) {
      const v = src[so + x];
      const i1 = s.ind1[x] + v;
      const i2 = s.ind2[x] + v;
      const xa = s.xa[x];
      const xa1 = s.xa1[x];
      const r1 = Math.fround(Math.fround(lut[p1 + i1] * xa1) + Math.fround(lut[p1 + i2] * xa));
      const r2 = Math.fround(Math.fround(lut[p2 + i1] * xa1) + Math.fround(lut[p2 + i2] * xa));
      out[so + x] = satUchar(Math.fround(Math.fround(r1 * ya1) + Math.fround(r2 * ya)));
    }
  }
  return out;
}

let cropScratch = null;

// The 144 x 36 strip the model reads, as a fresh Uint8Array, or null when the box is empty.
//   rgba    pixels of the area that starts at (ox, oy) of the frame and is rw pixels wide (RGBA); it must hold
//           bbox. For a whole frame: ox = oy = 0 and rw = the frame's width.
export function extractEyeStrip(rgba, rw, ox, oy, bbox) {
  const cw = bbox.right - bbox.left;
  const ch = bbox.bottom - bbox.top;
  if (!(cw > 0) || !(ch > 0)) return null;
  const need = cw * ch;
  if (!cropScratch || cropScratch.length < need) cropScratch = new Uint8Array(need);
  const gray = grayRegion(rgba, rw, ox, oy, bbox, cropScratch);
  const resized = resizeBilinearCv(gray, cw, ch, EYE_W, EYE_H);
  return new Uint8Array(clahe(resized, EYE_W, EYE_H, { clip: 2, tiles: [8, 8] }));
}
