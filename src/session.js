// Session reader for the browser. Used by replay.html.
//
//   const s = await Session.load('20261109-213000-ab12')
//   s.meta, s.frames, s.stimulus, s.events, s.bandIndex
//   for await (const bundle of s.bundles()) { ... }   bundles exactly as live
//
// Frames and logs are read once. Band pixels are read from band.bin by byte
// range as they are needed, a few megabytes at a time, so a long session does
// not have to fit in memory.

import { StimTrack, makeBundle } from './bundle.js?v=bb73259a83';
import { bandBytes } from './band.js?v=bb73259a83';

// Lines of a .jsonl file. A line that is not valid JSON stops the load with a
// message that names it, unless bad is a list: then the line is skipped and
// noted there (the last line of a session that was cut off is often half a
// record).
async function* jsonLines(url, bad = null) {
  const res = await fetch(url);
  if (res.status === 404) return;
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = ''; let no = 0;
  const parse = (line) => {
    no += 1;
    try { return JSON.parse(line); } catch {
      const name = url.slice(url.lastIndexOf('/') + 1);
      if (!bad) throw new Error(`${name} line ${no} is not valid JSON`);
      bad.push([name, no]);
      return undefined;
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += value;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (line.length) { const o = parse(line); if (o !== undefined) yield o; }
    }
    if (done) break;
  }
  if (buf.trim().length) { const o = parse(buf); if (o !== undefined) yield o; }
}

async function readAll(url, bad = null) { const out = []; for await (const o of jsonLines(url, bad)) out.push(o); return out; }

export class Session {
  constructor(id, base) {
    this.id = id; this.url = `${base}/${encodeURIComponent(id)}`;
    this.meta = null; this.frames = []; this.bandIndex = []; this.stimulus = []; this.events = []; this.live = [];
    this.stimTrack = new StimTrack();
    this.bandBytes = 0; this.truncated = null;
    this._win = null; this._winStart = 0; this.chunkBytes = 8 * 1024 * 1024; this.rangeRequests = 0;
  }

  static async load(id, { base = '/data/sessions' } = {}) {
    const s = new Session(id, base);
    const res = await fetch(`${s.url}/meta.json`);
    if (!res.ok) throw new Error(`No session ${id} (${res.status}).`);
    s.meta = await res.json();
    if (s.meta.formatVersion !== 2) throw new Error(`Session ${id} has format version ${s.meta.formatVersion}. This reader reads version 2.`);
    // A session that was never closed (a crash, a closed lid) is read up to
    // the last frame that is whole in every file. s.truncated says so.
    const closed = !!s.meta.finished;
    const bad = closed ? null : [];
    for await (const f of jsonLines(`${s.url}/frames.jsonl`, bad)) {
      // Typed arrays: the same Float32 values the live pipeline produced.
      if (f.lm) f.lm = Float32Array.from(f.lm);
      if (f.mat) f.mat = Float32Array.from(f.mat);
      s.frames.push(f);
    }
    s.bandIndex = await readAll(`${s.url}/band.idx.jsonl`, bad);
    s.stimulus = await readAll(`${s.url}/stimulus.jsonl`, bad);
    s.events = await readAll(`${s.url}/events.jsonl`, bad);
    s.live = await readAll(`${s.url}/live.jsonl`, bad);
    for (const r of s.stimulus) s.stimTrack.push(r);
    const head = await fetch(`${s.url}/band.bin`, { method: 'HEAD' });
    s.bandBytes = head.ok ? Number(head.headers.get('Content-Length')) : 0;
    if (closed) {
      if (s.bandIndex.length !== s.frames.length) throw new Error(`Session ${id}: ${s.frames.length} frames but ${s.bandIndex.length} band entries.`);
    } else {
      let keep = 0;
      while (keep < s.frames.length && keep < s.bandIndex.length) {
        const f = s.frames[keep]; const e = s.bandIndex[keep];
        if (f.i !== keep || e.i !== keep || e.o + e.n > s.bandBytes) break;
        keep += 1;
      }
      s.truncated = {
        reason: 'the session was never finished (meta.json has finished false)',
        framesKept: keep, frameLines: s.frames.length, bandIndexLines: s.bandIndex.length, bandBytes: s.bandBytes, unreadableLines: bad,
      };
      s.frames.length = keep; s.bandIndex.length = keep;
      s.live = s.live.filter((l) => l.i < keep);
    }
    return s;
  }

  get screen() {
    const m = this.meta;
    return { ...m.screen, distanceCm: m.participant ? m.participant.distanceCm : null, diagonalIn: m.participant ? m.participant.screenDiagonalIn : null };
  }

  // Band pixels of frame k (index into this.frames).
  async band(k) {
    const f = this.frames[k]; const e = this.bandIndex[k];
    if (e.i !== f.i) throw new Error(`band index entry ${k} is for frame ${e.i}, expected ${f.i}`);
    const n = e.n;
    if (f.band[2] !== e.w || f.band[3] !== e.h) throw new Error(`frame ${f.i}: band size in frames.jsonl and band.idx.jsonl differ`);
    if (n !== bandBytes(e.w, e.h, e.f)) throw new Error(`frame ${f.i}: band.idx.jsonl gives ${n} bytes for a ${e.w} x ${e.h} ${e.f} band`);
    let data = new Uint8Array(0);
    if (n > 0) {
      if (e.o + n > this.bandBytes) throw new Error(`frame ${f.i}: band.bin is too short`);
      if (!this._win || e.o < this._winStart || e.o + n > this._winStart + this._win.length) {
        const end = Math.min(this.bandBytes, e.o + Math.max(n, this.chunkBytes));
        const res = await fetch(`${this.url}/band.bin`, { headers: { Range: `bytes=${e.o}-${end - 1}` } });
        if (res.status !== 206 && res.status !== 200) throw new Error(`band.bin range read failed (${res.status})`);
        this._win = new Uint8Array(await res.arrayBuffer());
        this._winStart = res.status === 206 ? e.o : 0;
        this.rangeRequests += 1;
      }
      const a = e.o - this._winStart;
      data = this._win.slice(a, a + n); // a copy: the window is replaced later
    }
    return { x: f.band[0], y: f.band[1], w: e.w, h: e.h, format: e.f, data, cs: f.cs };
  }

  // The bundle of frame k, built by the same function as live.
  async bundle(k, { withBand = true } = {}) {
    const f = this.frames[k];
    const band = withBand ? await this.band(k) : { x: f.band[0], y: f.band[1], w: f.band[2], h: f.band[3], format: this.bandIndex[k].f, data: null, cs: f.cs };
    return makeBundle({ ...f, band }, this.stimTrack.at(f.t), this.screen);
  }

  async* bundles(opts = {}) {
    for (let k = 0; k < this.frames.length; k++) yield await this.bundle(k, opts);
  }
}
