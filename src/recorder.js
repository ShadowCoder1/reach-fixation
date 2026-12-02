// Session writer. Everything goes to the local server in chunks while
// recording, so a session is never held in memory.
//
// Files (data/sessions/<id>/):
//   meta.json        written at start, completed at finish
//   frames.jsonl     one line per captured frame:
//     i frame id, t frame time (ms), tNow, tCap, tRvfc, tRecv, mediaTime, edt,
//     tPres, pf (presentedFrames), drop (frames the page never saw before this
//     one), skip (frames seen but not taken), srcTs, vts (timestamp in the
//     video file, microseconds), w, h, band [x, y, w, h], cs (the colour code
//     the frame declared: matrix and range, see band.js),
//     face (0 or 1), faceRun (0 when the face model was not run on this frame),
//     faces, lm (478 * 3 pixel landmarks, 2 decimals), mat (16,
//     column-major), blend (eye blendshapes), q (quality), ms (stage times)
//   band.bin         the eye band of every frame as the camera delivered it,
//                    concatenated in frame order: the native 4:2:0 planes
//                    (luma, then U, then V), not resampled and not converted
//                    (see band.js)
//   band.idx.jsonl   one line per frame: {i, o, w, h, n, f} = frame id, byte
//                    offset, band width and height in pixels, bytes, format
//                    ("i420", or "rgb24" for a frame that was already RGB)
//   video.mp4        every frame, H.264 through WebCodecs, fragmented MP4, one
//                    encoded frame per captured frame, timestamp = frame time
//                    minus the first frame's time (microseconds)
//   stimulus.jsonl   the stimulus engine's onLog records
//   events.jsonl     stimulus events and everything the page noticed
//   clock.jsonl      camera streams only: {i, cap} per frame whose captureTime
//                    the page's frame callback reported. cap is that raw
//                    captureTime (ms, page clock). The frame's own time t is its
//                    timestamp plus one constant, so cap minus t shows, frame by
//                    frame, how well that constant held.
//   live.jsonl       only when an estimator ran live, one line per frame:
//                    {i, x, y, k}. x and y are its answer in screen CSS pixels
//                    (null when it gave none), k is the label the frame was
//                    given (block|targetId|phase|x|y, null with no target)
//
// Integrity. Each append states the byte offset it expects to write at and the
// server refuses a mismatch, so a lost or repeated chunk cannot go unnoticed.
// Any failed write stops the recording with an error. Nothing is dropped to
// keep up: if the server cannot take data fast enough the backlog grows, is
// reported, and past a hard limit the recording fails loudly.

import { Muxer, StreamTarget } from '../vendor/mp4-muxer/mp4-muxer.mjs?v=bb73259a83';
import { bandBytes } from './band.js?v=bb73259a83';

const enc = new TextEncoder();
const HARD_BACKLOG = 384 * 1024 * 1024;
const WARN_BACKLOG = 96 * 1024 * 1024;

class AppendFile {
  constructor(rec, name, flushBytes) {
    this.rec = rec; this.name = name; this.flushBytes = flushBytes;
    this.parts = []; this.pending = 0; this.offset = 0; this.written = 0;
    this.chain = Promise.resolve(); this.inFlight = 0;
  }

  write(data) {
    const u8 = typeof data === 'string' ? enc.encode(data) : data;
    if (!u8.length) return;
    this.parts.push(u8); this.pending += u8.length; this.written += u8.length;
    this.rec.backlog += u8.length;
    if (this.pending >= this.flushBytes) this.flush();
  }

  flush() {
    if (!this.pending || this.rec.failed) return this.chain;
    const parts = this.parts; const n = this.pending;
    this.parts = []; this.pending = 0;
    const offset = this.offset; this.offset += n; this.inFlight += n;
    this.chain = this.chain.then(async () => {
      if (this.rec.failed) return;
      const body = new Blob(parts);
      try {
        const res = await fetch(`/api/session/${this.rec.id}/append?file=${encodeURIComponent(this.name)}&offset=${offset}`, { method: 'POST', body });
        if (!res.ok) {
          let msg = `${res.status}`;
          try { msg = (await res.json()).error || msg; } catch { /* no body */ }
          throw new Error(`write to ${this.name} at ${offset} refused: ${msg}`);
        }
        const j = await res.json();
        if (j.size !== offset + n) throw new Error(`write to ${this.name}: server has ${j.size} bytes, expected ${offset + n}`);
      } catch (err) {
        this.rec.fail(err);
      } finally {
        this.inFlight -= n; this.rec.backlog -= n;
      }
    });
    return this.chain;
  }
}

// A number that is not finite is written as null: NaN and Infinity are not
// JSON, and one of them would make the whole line unreadable in the browser.
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);
const num = (v) => (Number.isFinite(v) ? v : null);

// Compact JSON array of numbers with a fixed number of decimals. Returns the
// text and how many values were not finite (written as null).
function fixedArray(a, digits) {
  let s = '['; let bad = 0;
  for (let i = 0; i < a.length; i++) {
    if (i) s += ',';
    const v = a[i];
    if (!Number.isFinite(v)) { s += 'null'; bad += 1; } else s += Number.isInteger(v) ? v : Number(v.toFixed(digits));
  }
  return { text: `${s}]`, bad };
}

export class Recorder {
  // now(): the page's clock (the recorder may run in a worker, whose own
  // performance.now() has another zero). Every event time comes from it.
  constructor({ onError = null, onEvent = null, now = () => performance.now() } = {}) {
    this.id = null; this.failed = null; this.onError = onError; this.onEvent = onEvent; this.now = now;
    this.backlog = 0; this.maxBacklog = 0; this.warned = false;
    this.files = null; this.timer = null;
    this.counts = { frames: 0, bandEntries: 0, bandBytes: 0, encoded: 0, encodeSubmitted: 0, stimulus: 0, events: 0, dropped: 0, skipped: 0, faceFrames: 0, faceRuns: 0, clockPairs: 0, notFinite: 0 };
    this.video = { kind: 'none' };
    this.t0 = null; this.lastTsUs = -1;
    this.encoder = null; this.muxer = null; this.videoError = null; this.frameDurationUs = 33333; this.lastFrameT = null;
    this.muxOffset = 0;
  }

  fail(err) {
    if (this.failed) return;
    this.failed = err instanceof Error ? err : new Error(String(err));
    if (this.onError) this.onError(this.failed);
  }

  // meta: everything the page knows at start. Returns the session id.
  async start(meta) {
    const res = await fetch('/api/session/start', { method: 'POST', body: JSON.stringify(meta) });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || `server refused to start a session (${res.status})`);
    this.id = j.id; this.commit = j.commit; this.freeBytesAtStart = j.freeBytes;
    this.files = {
      frames: new AppendFile(this, 'frames.jsonl', 512 * 1024),
      band: new AppendFile(this, 'band.bin', 4 * 1024 * 1024),
      bandIdx: new AppendFile(this, 'band.idx.jsonl', 64 * 1024),
      stim: new AppendFile(this, 'stimulus.jsonl', 128 * 1024),
      events: new AppendFile(this, 'events.jsonl', 16 * 1024),
      video: null,
    };
    this.timer = setInterval(() => this.flushAll(), 500);
    return this.id;
  }

  flushAll() {
    if (!this.files) return;
    for (const f of Object.values(this.files)) if (f) f.flush();
    this.maxBacklog = Math.max(this.maxBacklog, this.backlog);
    if (this.backlog > WARN_BACKLOG && !this.warned) {
      this.warned = true;
      this.event({ type: 'write_backlog', t: this.now(), bytes: this.backlog });
    }
    if (this.backlog > HARD_BACKLOG) this.fail(new Error(`The server is not taking data fast enough (${(this.backlog / 1e6).toFixed(0)} MB waiting). Recording stopped.`));
  }

  // --- video -------------------------------------------------------------

  // Set up the encoder for frames of this size. kind: 'webcodecs' (default),
  // 'mediarecorder' or 'none'. Returns what is in use: kind 'none' means the
  // page must record the video itself with MediaRecorderWriter, or go without.
  async startVideo({ width, height, fps = 30, kind = 'webcodecs' }) {
    if (kind === 'none') { this.video = { kind: 'none' }; return this.video; }
    if (kind === 'webcodecs') {
      const cfg = await pickEncoderConfig(width, height, fps);
      if (cfg) {
        this.files.video = new AppendFile(this, 'video.mp4', 2 * 1024 * 1024);
        const target = new StreamTarget({
          onData: (data, position) => {
            if (position !== this.muxOffset) { this.fail(new Error(`muxer wrote at ${position}, expected ${this.muxOffset}`)); return; }
            this.muxOffset += data.byteLength;
            this.files.video.write(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
          },
        });
        this.muxer = new Muxer({ target, video: { codec: 'avc', width, height }, fastStart: 'fragmented', firstTimestampBehavior: 'strict', minFragmentDuration: 1 });
        this.encoder = new VideoEncoder({
          output: (chunk, meta) => {
            if (this.videoError) return;
            try { this.muxer.addVideoChunk(chunk, meta); this.counts.encoded += 1; } catch (err) { this.videoFail(err); }
          },
          error: (err) => this.videoFail(new Error(`video encoder: ${err.message}`)),
        });
        this.encoder.configure(cfg);
        this.frameDurationUs = Math.round(1e6 / Math.max(1, fps));
        this.video = { kind: 'webcodecs', file: 'video.mp4', codec: cfg.codec, bitrate: cfg.bitrate, hardwareAcceleration: cfg.hardwareAcceleration, width, height, keyEvery: Math.max(1, Math.round(fps * 2)), container: 'fragmented mp4', muxer: 'mp4-muxer 5.2.2' };
        return this.video;
      }
    }
    // No WebCodecs H.264 encoder. The page falls back to MediaRecorder
    // (MediaRecorderWriter below), which needs the MediaStream and so cannot
    // run here when this code is in a worker.
    this.video = { kind: 'none', note: kind === 'webcodecs' ? 'WebCodecs H.264 encoding is not available' : 'MediaRecorder was asked for' };
    return this.video;
  }

  // The video is a backup. If its encoder fails, the rest of the session is
  // still written, the failure is logged and the session is marked incomplete.
  videoFail(err) {
    if (this.videoError) return;
    this.videoError = String(err && err.message || err);
    this.event({ type: 'error', t: this.lastFrameT ?? this.now(), where: 'video', message: this.videoError });
  }

  // Called with the frame the face model saw, before it is closed.
  encodeFrame(frame, rec) {
    this.lastFrameT = rec.t;
    if (!this.encoder || this.failed || this.videoError) return null;
    if (this.t0 === null) this.t0 = rec.t;
    let ts = Math.round((rec.t - this.t0) * 1000);
    if (ts <= this.lastTsUs) ts = this.lastTsUs + 1;
    this.lastTsUs = ts;
    // A second handle on the same pixels with our timestamp. No copy is made.
    // Camera frames carry no duration and the muxer needs one for the last
    // sample; every other sample's duration comes from the next timestamp.
    const f = new VideoFrame(frame, { timestamp: ts, duration: this.frameDurationUs });
    try {
      this.encoder.encode(f, { keyFrame: this.counts.encodeSubmitted % this.video.keyEvery === 0 });
      this.counts.encodeSubmitted += 1;
    } finally { f.close(); }
    return ts;
  }

  encodeQueue() { return this.encoder ? this.encoder.encodeQueueSize : 0; }

  // --- per-frame record ----------------------------------------------------

  // cap: capture record from the pipeline (see capture.js). videoTs: the
  // timestamp given to the encoder for this frame, or null.
  frame(cap, videoTs = null) {
    if (this.failed) return;
    const band = cap.band;
    const o = this.counts.bandBytes;
    const n = band.data.length;
    if (n !== bandBytes(band.w, band.h, band.format)) { this.fail(new Error(`band size mismatch at frame ${cap.i}`)); return; }
    this.files.band.write(band.data);
    this.counts.bandBytes += n;
    this.files.bandIdx.write(`{"i":${cap.i},"o":${o},"w":${band.w},"h":${band.h},"n":${n},"f":${JSON.stringify(band.format)}}\n`);
    this.counts.bandEntries += 1;

    const q = {};
    for (const [k, v] of Object.entries(cap.q || {})) if (typeof v === 'number' && Number.isFinite(v)) q[k] = v;
    const ms = {};
    for (const [k, v] of Object.entries(cap.ms || {})) if (Number.isFinite(v)) ms[k] = r2(v);
    let line = `{"i":${cap.i},"t":${r3(cap.t)},"tNow":${r3(cap.tNow)},"tCap":${r3(cap.tCap)},"tRvfc":${r3(cap.tRvfc)},"tRecv":${r3(cap.tRecv)}`
      + `,"mediaTime":${num(cap.mediaTime)},"edt":${r3(cap.edt)},"tPres":${r3(cap.tPres)},"pf":${num(cap.pf)},"drop":${cap.drop || 0},"skip":${cap.skip || 0},"srcTs":${num(cap.srcTs)}`
      + `,"vts":${num(videoTs)},"w":${cap.w},"h":${cap.h},"band":[${band.x},${band.y},${band.w},${band.h}],"cs":${JSON.stringify(band.cs)}`
      + `,"face":${cap.face ? 1 : 0},"faceRun":${cap.faceRun === false ? 0 : 1},"faces":${cap.faces || 0}`;
    let notFinite = 0;
    if (cap.lm) { const a = fixedArray(cap.lm, 2); line += `,"lm":${a.text}`; notFinite += a.bad; }
    if (cap.mat) { const a = fixedArray(cap.mat, 4); line += `,"mat":${a.text}`; notFinite += a.bad; }
    if (notFinite) {
      this.counts.notFinite += notFinite;
      if (this.counts.notFinite === notFinite) this.event({ type: 'not_finite', t: r3(cap.t), i: cap.i, count: notFinite, note: 'the face model gave a value that is not a number: written as null (first frame only is reported, meta.json has the total)' });
    }
    if (cap.blend) line += `,"blend":${JSON.stringify(cap.blend)}`;
    line += `,"q":${JSON.stringify(q)},"ms":${JSON.stringify(ms)}}\n`;
    this.files.frames.write(line);
    this.counts.frames += 1;
    this.counts.dropped += cap.drop || 0;
    this.counts.skipped += cap.skip || 0;
    if (cap.face) this.counts.faceFrames += 1;
    if (cap.faceRun !== false) this.counts.faceRuns += 1;
  }

  stim(rec) {
    if (this.failed || !this.files) return;
    this.files.stim.write(`${JSON.stringify(rec)}\n`);
    this.counts.stimulus += 1;
  }

  // The raw captureTime the page's frame callback gave for recorded frame i.
  clock(i, cap) {
    if (this.failed || !this.files) return;
    if (!this.files.clock) this.files.clock = new AppendFile(this, 'clock.jsonl', 32 * 1024);
    this.files.clock.write(`{"i":${i},"cap":${r3(cap)}}\n`);
    this.counts.clockPairs += 1;
  }

  // What an estimator that ran live did with one frame (optional), one JSON line each.
  live(line) {
    if (this.failed || !this.files) return;
    if (!this.files.live) this.files.live = new AppendFile(this, 'live.jsonl', 64 * 1024);
    this.files.live.write(line);
  }

  event(ev) {
    if (!this.files) return;
    if (this.onEvent) this.onEvent(ev);
    if (this.failed) return;
    this.files.events.write(`${JSON.stringify(ev)}\n`);
    this.counts.events += 1;
  }

  // --- end -----------------------------------------------------------------

  async finish(summary = {}) {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    let videoError = this.videoError;
    try {
      if (this.encoder) {
        if (this.encoder.state === 'configured') { await this.encoder.flush(); this.encoder.close(); }
        if (!this.videoError) this.muxer.finalize();
        videoError = this.videoError;
      }
    } catch (err) { videoError = videoError || String(err && err.message || err); }
    for (const f of Object.values(this.files)) if (f) await f.flush();
    for (const f of Object.values(this.files)) if (f) await f.chain;
    const body = {
      ...summary,
      counts: this.counts,
      video: { ...this.video, t0: this.t0, error: videoError },
      writer: { maxBacklogBytes: this.maxBacklog, failed: this.failed ? String(this.failed.message) : null },
      complete: !this.failed && !videoError,
    };
    const res = await fetch(`/api/session/${this.id}/finish`, { method: 'POST', body: JSON.stringify(body) });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || 'finish failed');
    return { ...j, counts: this.counts, failed: this.failed };
  }
}

// Fallback video writer for browsers without a WebCodecs H.264 encoder. It
// runs on the page (MediaRecorder needs the MediaStream) and writes the video
// file of an already started session. MediaRecorder does not promise one
// encoded frame per captured frame, so the checker only warns about the count.
export class MediaRecorderWriter {
  constructor(sessionId, stream, { width, height, onError = null } = {}) {
    this.id = sessionId; this.failed = null; this.backlog = 0; this.onError = onError;
    const mime = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    if (!mime) throw new Error('MediaRecorder supports no usable video format');
    const file = mime.startsWith('video/mp4') ? 'video.mp4' : 'video.webm';
    this.file = new AppendFile(this, file, 2 * 1024 * 1024);
    this.order = Promise.resolve();
    this.mr = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrateFor(width, height) });
    this.mr.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      this.order = this.order.then(async () => { this.file.write(new Uint8Array(await e.data.arrayBuffer())); this.file.flush(); });
    };
    this.mr.onerror = (e) => this.fail(new Error(`MediaRecorder: ${e.error ? e.error.message : 'error'}`));
    this.mr.start(1000);
    this.info = { kind: 'mediarecorder', file, mimeType: mime, width, height, note: 'frame count is not guaranteed to match frames.jsonl' };
  }

  fail(err) { if (this.failed) return; this.failed = err; if (this.onError) this.onError(err); }

  async stop() {
    if (this.mr.state !== 'inactive') {
      await new Promise((resolve) => { this.mr.addEventListener('stop', resolve, { once: true }); this.mr.stop(); });
    }
    await this.order; await this.file.flush(); await this.file.chain;
    return { ...this.info, bytes: this.file.written, error: this.failed ? String(this.failed.message) : null };
  }
}

export function bitrateFor(width, height) {
  // About 12 Mbit/s at 1080p, in proportion to pixel count, never under 3.
  return Math.max(3_000_000, Math.round(12_000_000 * (width * height) / (1920 * 1080)));
}

async function pickEncoderConfig(width, height, fps) {
  if (typeof VideoEncoder === 'undefined') return null;
  const big = width * height > 1920 * 1088 || fps > 31;
  const level = width * height > 1920 * 1088 ? '34' : (big ? '2A' : '28'); // 5.2, 4.2, 4.0
  const base = { width, height, bitrate: bitrateFor(width, height), framerate: Math.round(fps), latencyMode: 'quality', avc: { format: 'avc' } };
  const tries = [
    { ...base, codec: `avc1.6400${level}`, hardwareAcceleration: 'prefer-hardware' },
    { ...base, codec: `avc1.6400${level}`, hardwareAcceleration: 'no-preference' },
    { ...base, codec: `avc1.4D00${level}`, hardwareAcceleration: 'no-preference' },
    { ...base, codec: `avc1.42E0${level}`, hardwareAcceleration: 'no-preference' },
  ];
  for (const cfg of tries) {
    try {
      const r = await VideoEncoder.isConfigSupported(cfg);
      if (r.supported) return cfg;
    } catch { /* try the next */ }
  }
  return null;
}
