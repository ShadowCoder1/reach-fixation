// Eye band: the raw sensing record.
//
// An axis-aligned, integer-pixel rectangle cut from the full-resolution frame
// with no resampling. It is centred between the eyes, about 2.6 eye distances
// wide and 1.3 high, and holds both eyes, the brows, the nasal root and the
// outer orbital rims with room for about 15 degrees of head roll. The
// rectangle stays fixed and is re-centred only when the eyes come near its
// border or the face changes size. Every change is reported to the caller.
//
// Pixels. Chrome delivers camera and video frames as 4:2:0 YUV (NV12 or I420).
// readBand copies the native planes of the rectangle (an exact copy, no
// scaling, no colour management) and that is what band.bin holds: the samples
// the camera delivered, nothing computed from them.
//   format 'i420'   w*h luma bytes, then (w/2)*(h/2) U bytes, then (w/2)*(h/2)
//                   V bytes, rows top to bottom, no padding. 1.5 bytes per
//                   pixel. NV12 input is stored the same way (its interleaved
//                   chroma plane is split in two, sample for sample).
//   format 'rgb24'  w*h*3 bytes, for the rare frame that is already RGB, and
//                   for formats the code does not know (then the browser's own
//                   conversion is used and the colour code is "browser").
// RGB is not stored for YUV frames because it cannot hold them: a conversion
// to 8-bit RGB clips every sample whose colour falls outside the RGB cube, and
// which samples those are depends on a range flag the browser can get wrong
// (Chrome 157 tagged a full-range MJPEG camera as limited range).
//
// The colour code ("601l", "709l", "601f", "709f") is what the frame declared:
// matrix and range. It is stored with every frame, and the declared colour
// space itself is in meta.json. bandRgb() turns the planes into RGB with a
// fixed integer formula and nearest-neighbour chroma, the same on every
// machine and in lab/fovea_lab/session.py. A reader that knows better than the
// declared code can pass another one.
//
// "Eye distance" here is the distance between the two eye centres, each taken
// as the midpoint of that eye's corners (close to the inter-pupil distance and
// steadier than the iris points).

import { LM } from './landmarks.js?v=bb73259a83';

const even = (v) => 2 * Math.round(v / 2);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function eyeGeometry(lm) {
  const p = (i) => [lm[i * 3], lm[i * 3 + 1]];
  const ro = p(LM.R_OUTER); const ri = p(LM.R_INNER); const li = p(LM.L_INNER); const lo = p(LM.L_OUTER);
  const cr = [(ro[0] + ri[0]) / 2, (ro[1] + ri[1]) / 2];
  const cl = [(li[0] + lo[0]) / 2, (li[1] + lo[1]) / 2];
  const ipd = Math.hypot(cl[0] - cr[0], cl[1] - cr[1]);
  return {
    corners: [ro, ri, li, lo], cr, cl, ipd,
    centre: [(cr[0] + cl[0]) / 2, (cr[1] + cl[1]) / 2],
    rollDeg: Math.atan2(cl[1] - cr[1], cl[0] - cr[0]) * 180 / Math.PI,
  };
}

export class BandTracker {
  // widthIpd, heightIpd: band size in eye distances.
  // marginX, marginY: how close (in eye distances) an eye corner may come to
  //   the border before the band is re-centred.
  // resize: relative change of eye distance that triggers a new size.
  // fixed: {x, y, w, h} to pin the band (rig work and tests with no face).
  constructor({ widthIpd = 2.6, heightIpd = 1.3, marginX = 0.30, marginY = 0.25, resize = 0.12, fixed = null } = {}) {
    Object.assign(this, { widthIpd, heightIpd, marginX, marginY, resize, fixed });
    this.rect = null;
    this.ipdRef = null;
    this.isDefault = false;
    this.changes = 0;
  }

  _fit(x, y, w, h, W, H) {
    const maxW = 2 * Math.floor(W / 2); const maxH = 2 * Math.floor(H / 2);
    w = clamp(even(w), 2, maxW); h = clamp(even(h), 2, maxH);
    x = clamp(even(x), 0, maxW - w); y = clamp(even(y), 0, maxH - h);
    return { x, y, w, h };
  }

  // lm: Float32Array of pixel landmarks or null. W, H: frame size.
  // Returns {rect, changed, reason}. reason is null when nothing changed.
  update(lm, W, H) {
    let next = null; let reason = null;
    if (this.fixed) {
      if (!this.rect) { next = this._fit(this.fixed.x, this.fixed.y, this.fixed.w, this.fixed.h, W, H); reason = 'fixed'; }
    } else if (!lm) {
      if (!this.rect) {
        // No face seen yet: a centred placeholder so every frame has a band.
        const w = 0.4 * W;
        next = this._fit(W / 2 - w / 2, 0.42 * H - w / 4, w, w / 2, W, H); reason = 'default'; this.isDefault = true;
      }
    } else {
      const g = eyeGeometry(lm);
      if (g.ipd > 4 && Number.isFinite(g.ipd)) {
        if (!this.rect || this.isDefault) reason = 'init';
        else {
          const r = this.rect; const mx = this.marginX * this.ipdRef; const my = this.marginY * this.ipdRef;
          for (const [px, py] of g.corners) {
            if (px < r.x + mx || px > r.x + r.w - mx) reason = 'edge-x';
            else if (py < r.y + my || py > r.y + r.h - my) reason = reason || 'edge-y';
          }
          if (!reason && Math.abs(g.ipd / this.ipdRef - 1) > this.resize) reason = 'scale';
        }
        if (reason) {
          const w = this.widthIpd * g.ipd; const h = this.heightIpd * g.ipd;
          next = this._fit(g.centre[0] - w / 2, g.centre[1] - h / 2, w, h, W, H);
          this.ipdRef = g.ipd; this.isDefault = false;
        }
      }
    }
    if (next && this.rect && next.x === this.rect.x && next.y === this.rect.y && next.w === this.rect.w && next.h === this.rect.h) {
      next = null; // clamped at the frame edge: nothing actually moved
    }
    if (next) {
      const from = this.rect; this.rect = next; this.changes += 1;
      return { rect: next, changed: true, reason, from };
    }
    return { rect: this.rect, changed: false, reason: null, from: null };
  }
}

// ---------------------------------------------------------------------------
// Colour conversion, done by readers, never before storing.
// 16.16 fixed point, round half up, clamp to 0..255.
//   limited range: Y' = (Y - 16) * 255/219, chroma scaled by 255/224
//   full range:    Y' = Y
//   R = Y' + cRV * (V - 128)
//   G = Y' - cGU * (U - 128) - cGV * (V - 128)
//   B = Y' + cBU * (U - 128)
// The same constants are in lab/fovea_lab/session.py and tools/test.

export const COLOUR = {
  '601l': { kr: 0.299, kb: 0.114, full: false },
  '601f': { kr: 0.299, kb: 0.114, full: true },
  '709l': { kr: 0.2126, kb: 0.0722, full: false },
  '709f': { kr: 0.2126, kb: 0.0722, full: true },
};

export function colourConstants(code) {
  const c = COLOUR[code];
  if (!c) throw new Error(`unknown colour code ${code}`);
  const kg = 1 - c.kr - c.kb;
  const ys = c.full ? 1 : 255 / 219; const cs = c.full ? 1 : 255 / 224;
  const fx = (v) => Math.round(v * 65536);
  return {
    full: c.full, yOff: c.full ? 0 : 16,
    cY: fx(ys), cRV: fx(2 * (1 - c.kr) * cs), cBU: fx(2 * (1 - c.kb) * cs),
    cGU: fx((2 * (1 - c.kb) * c.kb / kg) * cs), cGV: fx((2 * (1 - c.kr) * c.kr / kg) * cs),
    // forward luma (RGB to Y), for readers that want luma back
    lR: fx(c.kr / ys), lG: fx(kg / ys), lB: fx(c.kb / ys),
  };
}

const tableCache = new Map();
function tables(code) {
  let t = tableCache.get(code);
  if (t) return t;
  const k = colourConstants(code);
  t = { y: new Int32Array(256), rv: new Int32Array(256), gu: new Int32Array(256), gv: new Int32Array(256), bu: new Int32Array(256) };
  for (let i = 0; i < 256; i++) {
    t.y[i] = (i - k.yOff) * k.cY + 32768;
    t.rv[i] = (i - 128) * k.cRV; t.gu[i] = -(i - 128) * k.cGU; t.gv[i] = -(i - 128) * k.cGV; t.bu[i] = (i - 128) * k.cBU;
  }
  tableCache.set(code, t);
  return t;
}

// One pixel, for tests and documentation. Same arithmetic as the loop below.
export function yuvToRgbPixel(code, Y, U, V) {
  const t = tables(code);
  const c8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  return [c8((t.y[Y] + t.rv[V]) >> 16), c8((t.y[Y] + t.gu[U] + t.gv[V]) >> 16), c8((t.y[Y] + t.bu[U]) >> 16)];
}

// Bytes one band of this size and format takes in band.bin.
export function bandBytes(w, h, format) { return format === 'i420' ? w * h + 2 * (w >> 1) * (h >> 1) : w * h * 3; }

// The three planes of an i420 band, as views on band.data (no copy).
export function bandPlanes(band) {
  if (band.format !== 'i420') throw new Error(`band format ${band.format} has no planes`);
  const n = band.w * band.h; const c = (band.w >> 1) * (band.h >> 1);
  return { y: band.data.subarray(0, n), u: band.data.subarray(n, n + c), v: band.data.subarray(n + c, n + 2 * c), cw: band.w >> 1, ch: band.h >> 1 };
}

// RGB24 of a band (w*h*3, rows top to bottom). For an i420 band this is the
// documented conversion with the band's own colour code, or with the code
// given (to undo a wrong range flag).
export function bandRgb(band, code = band.cs, out = null) {
  const { w, h } = band;
  if (band.format !== 'i420') return band.data;
  const rgb = out && out.length === w * h * 3 ? out : new Uint8Array(w * h * 3);
  const t = tables(code);
  const ty = t.y; const trv = t.rv; const tgu = t.gu; const tgv = t.gv; const tbu = t.bu;
  const d = band.data; const cw = w >> 1;
  const uOff = w * h; const vOff = uOff + cw * (h >> 1);
  let o = 0;
  for (let r = 0; r < h; r++) {
    const yRow = r * w; const cRow = (r >> 1) * cw;
    for (let c = 0; c < w; c++) {
      const U = d[uOff + cRow + (c >> 1)]; const V = d[vOff + cRow + (c >> 1)];
      const yy = ty[d[yRow + c]];
      let R = (yy + trv[V]) >> 16; let G = (yy + tgu[U] + tgv[V]) >> 16; let B = (yy + tbu[U]) >> 16;
      if (R < 0) R = 0; else if (R > 255) R = 255;
      if (G < 0) G = 0; else if (G > 255) G = 255;
      if (B < 0) B = 0; else if (B > 255) B = 255;
      rgb[o++] = R; rgb[o++] = G; rgb[o++] = B;
    }
  }
  return rgb;
}

// Luma of a band exactly as delivered (w*h). For an i420 band it is the Y
// plane itself (a view). For an rgb24 band it is computed with the 709 weights.
export function bandLuma(band) {
  if (band.format === 'i420') return band.data.subarray(0, band.w * band.h);
  return luma255(band, null);
}

const lumaLut = { full: null, limited: null };
function rangeLut(full) {
  const key = full ? 'full' : 'limited';
  if (!lumaLut[key]) {
    const t = new Uint8Array(256);
    for (let i = 0; i < 256; i++) t[i] = full ? i : Math.min(255, Math.max(0, Math.round((i - 16) * 255 / 219)));
    lumaLut[key] = t;
  }
  return lumaLut[key];
}

// Full-range luma (0 black, 255 white) of a band, for brightness statistics.
// For an i420 band the declared range is undone on the Y plane.
export function luma255(band, out = null) {
  const n = band.w * band.h;
  const y = out && out.length === n ? out : new Uint8Array(n);
  if (band.format === 'i420') {
    const lut = rangeLut((COLOUR[band.cs] || COLOUR['709l']).full);
    const d = band.data;
    for (let i = 0; i < n; i++) y[i] = lut[d[i]];
    return y;
  }
  const d = band.data;
  for (let i = 0, j = 0; i < n; i++, j += 3) y[i] = (d[j] * 13933 + d[j + 1] * 46871 + d[j + 2] * 4732 + 32768) >> 16;
  return y;
}

// Map a VideoFrame's declared colour space to one of the codes above.
export function colourCodeForFrame(frame) {
  const cs = frame.colorSpace || {};
  let m = null;
  if (cs.matrix === 'bt709') m = '709';
  else if (cs.matrix === 'bt470bg' || cs.matrix === 'smpte170m') m = '601';
  const assumed = m === null;
  if (assumed) m = frame.codedHeight >= 720 ? '709' : '601';
  return { code: m + (cs.fullRange ? 'f' : 'l'), assumed };
}

// Plane copies land in a scratch buffer. If a read is still in flight when the
// next one starts (copyTo is asynchronous), the later one gets its own buffer.
let scratch = new Uint8Array(0);
let scratchBusy = false;
function borrow(size) {
  if (scratchBusy) return { buf: new Uint8Array(size), release() {} };
  if (scratch.length < size) scratch = new Uint8Array(size);
  scratchBusy = true;
  return { buf: scratch, release() { scratchBusy = false; } };
}

// Copy the band rectangle out of a VideoFrame.
// rect must have even x, y, w, h (BandTracker guarantees it).
// Returns {x, y, w, h, format, data, cs, assumed, method}. See the header for
// the two formats. assumed is true when the frame declared no matrix and one
// was chosen from its size.
export async function readBand(frame, rect) {
  const { x, y, w, h } = rect;
  const vr = { x, y, width: w, height: h };
  const fmt = frame.format;
  if (fmt === 'NV12' || fmt === 'I420' || fmt === 'I420A' || fmt === 'NV21') {
    const { code, assumed } = colourCodeForFrame(frame);
    const lease = borrow(frame.allocationSize({ rect: vr }));
    const buf = lease.buf;
    let layout;
    try { layout = await frame.copyTo(buf, { rect: vr }); } catch (err) { lease.release(); throw err; }
    const cw = w >> 1; const ch = h >> 1;
    const data = new Uint8Array(w * h + 2 * cw * ch);
    // Luma: row by row (the copy may have a stride wider than the rectangle).
    const yOff = layout[0].offset; const yStride = layout[0].stride;
    if (yStride === w) data.set(buf.subarray(yOff, yOff + w * h), 0);
    else for (let r = 0; r < h; r++) data.set(buf.subarray(yOff + r * yStride, yOff + r * yStride + w), r * w);
    const uDst = w * h; const vDst = uDst + cw * ch;
    if (fmt === 'NV12' || fmt === 'NV21') {
      // One plane of pairs: split it into two planes, sample for sample.
      const cOff = layout[1].offset; const cStride = layout[1].stride;
      const first = fmt === 'NV12' ? uDst : vDst; const second = fmt === 'NV12' ? vDst : uDst;
      for (let r = 0; r < ch; r++) {
        let p = cOff + r * cStride; const o = r * cw;
        for (let c = 0; c < cw; c++, p += 2) { data[first + o + c] = buf[p]; data[second + o + c] = buf[p + 1]; }
      }
    } else {
      for (const [k, dst] of [[1, uDst], [2, vDst]]) {
        const off = layout[k].offset; const stride = layout[k].stride;
        for (let r = 0; r < ch; r++) data.set(buf.subarray(off + r * stride, off + r * stride + cw), dst + r * cw);
      }
    }
    lease.release();
    return { x, y, w, h, format: 'i420', data, cs: code, assumed, method: `planes-${fmt}` };
  }
  const rgb = new Uint8Array(w * h * 3);
  const direct = fmt === 'RGBA' || fmt === 'RGBX' || fmt === 'BGRA' || fmt === 'BGRX';
  const opts = direct ? { rect: vr } : { rect: vr, format: 'RGBX' };
  const lease = borrow(frame.allocationSize(opts));
  const buf = lease.buf;
  let layout;
  try { layout = await frame.copyTo(buf, opts); } catch (err) { lease.release(); throw err; }
  const off = layout[0].offset; const stride = layout[0].stride;
  const bgr = fmt === 'BGRA' || fmt === 'BGRX';
  let o = 0;
  for (let r = 0; r < h; r++) {
    let p = off + r * stride;
    for (let c = 0; c < w; c++, p += 4) {
      if (bgr) { rgb[o++] = buf[p + 2]; rgb[o++] = buf[p + 1]; rgb[o++] = buf[p]; }
      else { rgb[o++] = buf[p]; rgb[o++] = buf[p + 1]; rgb[o++] = buf[p + 2]; }
    }
  }
  lease.release();
  return { x, y, w, h, format: 'rgb24', data: rgb, cs: direct ? 'rgb' : 'browser', assumed: false, method: direct ? `copy-${fmt}` : `browser-rgbx-from-${fmt}` };
}

// Mean luma and clipping of a rectangle, read from the native Y plane when
// there is one. Used for the face brightness figure, a few times a second.
// Returns {mean, clipHi, clipLo} in full-range units (0 black, 255 white).
export async function lumaStatsOfRect(frame, rect) {
  const W2 = 2 * Math.floor(frame.codedWidth / 2); const H2 = 2 * Math.floor(frame.codedHeight / 2);
  const x = clamp(2 * Math.floor(rect.x / 2), 0, W2 - 2);
  const y = clamp(2 * Math.floor(rect.y / 2), 0, H2 - 2);
  const w = clamp(2 * Math.floor(rect.w / 2), 2, W2 - x);
  const h = clamp(2 * Math.floor(rect.h / 2), 2, H2 - y);
  const fmt = frame.format;
  if (!(fmt === 'NV12' || fmt === 'I420' || fmt === 'I420A' || fmt === 'NV21')) return null;
  const vr = { x, y, width: w, height: h };
  const buf = new Uint8Array(frame.allocationSize({ rect: vr }));
  const layout = await frame.copyTo(buf, { rect: vr });
  const full = !!(frame.colorSpace && frame.colorSpace.fullRange);
  const hiT = full ? 250 : 231; const loT = full ? 5 : 20;
  let sum = 0; let hi = 0; let lo = 0;
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 20000))); // about 20k samples
  let n = 0;
  for (let r = 0; r < h; r += step) {
    const row = layout[0].offset + r * layout[0].stride;
    for (let c = 0; c < w; c += step) {
      const v = buf[row + c]; sum += v; n++;
      if (v >= hiT) hi++; else if (v <= loT) lo++;
    }
  }
  const mean = sum / n;
  return { mean: full ? mean : (mean - 16) * 255 / 219, clipHi: hi / n, clipLo: lo / n };
}
