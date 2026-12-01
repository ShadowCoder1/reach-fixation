// NetMerge: puts the gaze network's answers back on the frame records, in frame order, on the page.
//
// The pipeline hands the page one record per camera frame (push). Frames with a face for which the network was
// asked ('wait') have to wait for their answer, which comes later as a 'net' message (result). Records leave in
// the order they came, so the tracker sees time go forward:
//   - a record with an answer leaves with net = {pitch, yaw, fc, prepMs, inferMs} (the gaze network) or
//     {emb, w, prepMs, inferMs} (the saccade eye model)
//   - a record the network did not answer for (no usable head pose, a failure) leaves with net = null: the face
//     was there, the method has no answer for this frame
//   - a record that was never sent or was replaced by a newer frame is dropped here: it carries nothing new, and
//     is only counted
//   - a record without a face leaves at once (in order)
// A record that waits longer than timeoutMs leaves with net = null (the gaze worker has stopped).
//
//   const m = new NetMerge({ emit: (record) => ..., now: () => performance.now() })
//   m.push(record)   m.result(msg)   m.tick()   m.stats()

export class NetMerge {
  constructor({ emit, timeoutMs = 2500, now = () => performance.now() }) {
    this.emit = emit; this.timeoutMs = timeoutMs; this.now = now;
    this.queue = []; this.early = new Map();
    this.n = { frames: 0, answered: 0, noAnswer: 0, skippedBusy: 0, skippedNotReady: 0, replaced: 0, timedOut: 0, withFace: 0 };
  }

  push(rec) {
    this.n.frames += 1;
    const st = rec.netState;
    if (st === 'wait') {
      this.n.withFace += 1;
      const e = { rec, state: 'wait', net: null, drop: false, at: this.now() };
      const early = this.early.get(rec.i);
      this.queue.push(e);
      if (early) { this.early.delete(rec.i); this._resolve(e, early); }
    } else if (st === 'busy' || st === 'notready') {
      this.n.withFace += 1;
      if (st === 'busy') this.n.skippedBusy += 1; else this.n.skippedNotReady += 1;
      return; // nothing new in it; it is not passed on
    } else {
      this.queue.push({ rec, state: 'ready', net: null, drop: false, at: this.now() });
    }
    this._flush();
  }

  result(m) {
    const e = this.queue.find((q) => q.rec.i === m.i && q.state === 'wait');
    if (e) { this._resolve(e, m); this._flush(); } else {
      this.early.set(m.i, m);
      if (this.early.size > 60) this.early.delete(this.early.keys().next().value);
    }
  }

  _resolve(e, m) {
    e.state = 'ready';
    if (m.ok) {
      e.net = m.emb ? { emb: m.emb, w: m.w, prepMs: m.prepMs, inferMs: m.inferMs } : { pitch: m.pitch, yaw: m.yaw, fc: m.fc, prepMs: m.prepMs, inferMs: m.inferMs };
      this.n.answered += 1;
    } else if (m.dropped === 'replaced' || m.dropped === 'failed') {
      e.drop = true; this.n.replaced += 1;
    } else { this.n.noAnswer += 1; e.why = m.why || null; }
  }

  tick() {
    const t = this.now();
    for (const e of this.queue) if (e.state === 'wait' && t - e.at > this.timeoutMs) { e.state = 'ready'; e.net = null; this.n.timedOut += 1; e.why = 'timed out'; }
    this._flush();
  }

  _flush() {
    while (this.queue.length && this.queue[0].state === 'ready') {
      const e = this.queue.shift();
      if (e.drop) continue;
      this.emit({ ...e.rec, net: e.net, netWhy: e.why || null });
    }
  }

  stats() { return { ...this.n, waiting: this.queue.filter((q) => q.state === 'wait').length }; }
}
