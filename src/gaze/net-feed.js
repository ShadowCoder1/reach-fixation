// NetFeed: the pipeline worker's side of the network stage. It copies a frame's pixels to RGBA and hands them,
// with the landmarks, to a worker. It is made only when the page asked for a network (options.gazeNet), so the
// landmark methods never touch this file. options.gazeNet is true or {kind: 'unigaze'} for the gaze network
// (gaze-net-worker.js, the whole frame) and {kind: 'saccade'} for saccade.js's eye model (saccade-worker.js,
// only the rectangle of the eye strip is copied).
//
// Latest wins, end to end. At most POOL pixel buffers exist (8 MB each at 1080p): one in the gaze worker, one
// waiting there, one being filled here. A frame with no buffer free is not sent. A frame that waits in the gaze
// worker is replaced by the next one. Every frame with a face gets exactly one of: an answer, a "dropped", or
// "no answer", so the page can tell what became of it (see net-merge.js).
//
// offer(frame, W, H, lm, rec) returns { state, done }:
//   state 'wait'      the frame was sent (or is being copied): its result arrives as a 'net' message
//   state 'busy'      no buffer was free: the frame is skipped here
//   state 'notready'  the model is not loaded (or failed): the frame is skipped
//   done              a promise (never rejects) that settles when the frame's pixels are no longer needed
//
// Messages to the page, through post():
//   {type: 'net', i, t, ok, pitch, yaw, fc, prepMs, inferMs, why, dropped}   see gaze-net-worker.js
//   {type: 'net_status', state, text, info}

import { cropBBox } from './saccade-crop.js?v=bb73259a83';

const POOL = 3;

export class NetFeed {
  constructor({ post, options = {} }) {
    this.post = post; this.options = options;
    this.worker = null; this.ready = false; this.failed = null;
    this.free = []; this.made = 0;
    this.sent = 0; this.skippedBusy = 0; this.skippedNotReady = 0; this.copyFailed = 0;
  }

  start() {
    const o = this.options.gazeNet && typeof this.options.gazeNet === 'object' ? this.options.gazeNet : {};
    this.kind = o.kind === 'saccade' ? 'saccade' : 'unigaze';
    try {
      this.worker = new Worker(new URL(this.kind === 'saccade' ? './saccade-worker.js?v=bb73259a83' : './gaze-net-worker.js?v=bb73259a83', import.meta.url), { type: 'module' });
    } catch (err) {
      this._fail(`The gaze network could not be started (${String(err && err.message || err)}).`);
      return;
    }
    this.worker.onmessage = (e) => this._message(e.data);
    this.worker.onerror = (e) => this._fail(`The gaze network worker stopped (${e.message || 'error'}).`);
    this.worker.onmessageerror = () => this._fail('A message of the gaze network worker could not be read.');
    this.worker.postMessage({
      // Next to the pages (models/, ort/), so that the same files work on the local server and under a site's sub-path.
      type: 'init', modelUrl: o.modelUrl || new URL(this.kind === 'saccade' ? '../../models/saccade_eye_embedding.onnx' : '../../models/unigaze_b16_joint.fp16.onnx', import.meta.url).href,
      ortUrl: o.ortUrl || new URL('../../ort/ort.webgpu.min.mjs?v=bb73259a83', import.meta.url).href, ortBase: o.ortBase || new URL('../../ort/', import.meta.url).href, provider: o.provider || null,
    });
  }

  _fail(text) {
    this.ready = false; this.failed = text;
    this.post({ type: 'net_status', state: 'failed', text, info: null });
  }

  _message(m) {
    if (m.type === 'recycle') { this.free.push(m.buf); }
    else if (m.type === 'status') {
      if (m.state === 'ready') this.ready = true;
      if (m.state === 'failed') { this.ready = false; this.failed = m.text; }
      this.post({ type: 'net_status', state: m.state, text: m.text, info: m.info });
    } else if (m.type === 'result') {
      this.post({ ...m, type: 'net' });
    }
  }

  offer(frame, W, H, lm, rec) {
    if (!this.worker || !this.ready) { this.skippedNotReady += 1; return { state: 'notready', done: Promise.resolve() }; }
    // What to copy. The gaze network wants the whole frame. The eye model wants the rectangle of its strip,
    // rounded out to even numbers (the frame is usually I420, whose chroma planes are half size).
    let rect = null; let box = null; let need = W * H * 4;
    if (this.kind === 'saccade') {
      box = cropBBox(lm, W, H);
      if (!box) { this.skippedNoBox = (this.skippedNoBox || 0) + 1; this.post({ type: 'net', i: rec.i, t: rec.t, ok: false, why: 'the eye box has no area' }); return { state: 'wait', done: Promise.resolve() }; }
      const x0 = box.left & ~1; const y0 = box.top & ~1;
      const x1 = Math.min(W, (box.right + 1) & ~1); const y1 = Math.min(H, (box.bottom + 1) & ~1);
      rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
      need = rect.width * rect.height * 4;
    }
    let buf = null;
    if (this.kind === 'saccade') {
      // Buffers of any size at least this big are fine (the worker reads only what it needs).
      for (let k = this.free.length - 1; k >= 0; k--) if (this.free[k].byteLength >= need) { buf = this.free.splice(k, 1)[0]; break; }
      if (!buf && this.free.length) { this.free.pop(); this.made -= 1; }
      if (!buf) {
        if (this.made >= POOL) { this.skippedBusy += 1; return { state: 'busy', done: Promise.resolve() }; }
        this.made += 1; buf = new ArrayBuffer(Math.max(need, 65536) + (need >> 1));
      }
    } else {
      while (this.free.length) { const b = this.free.pop(); if (b.byteLength === need) { buf = b; break; } this.made -= 1; }
      if (!buf) {
        if (this.made >= POOL) { this.skippedBusy += 1; return { state: 'busy', done: Promise.resolve() }; }
        this.made += 1; buf = new ArrayBuffer(need);
      }
    }
    const i = rec.i; const t = rec.t;
    const done = (async () => {
      try {
        if (rect) {
          await frame.copyTo(new Uint8Array(buf, 0, need), { format: 'RGBA', rect });
          this.sent += 1;
          this.worker.postMessage({ type: 'frame', i, t, box, ox: rect.x, oy: rect.y, rw: rect.width, buf }, [buf]);
        } else {
          await frame.copyTo(new Uint8Array(buf), { format: 'RGBA' });
          this.sent += 1;
          this.worker.postMessage({ type: 'frame', i, t, w: W, h: H, lm: lm.slice(), buf }, [buf]);
        }
      } catch (err) {
        this.copyFailed += 1; this.free.push(buf);
        this.post({ type: 'net', i, t, ok: false, why: `the frame could not be copied (${String(err && err.message || err)})` });
      }
    })();
    return { state: 'wait', done };
  }
}
