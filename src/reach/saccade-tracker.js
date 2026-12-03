// The eye tracker of the reaching page. saccade.js as published does all its work on the page's own thread, where
// it holds up the cursor, and takes its pictures from a hidden video, which at times stops giving new ones. Here
// the same code (face landmarks, eye crop, eye model) runs in a worker on the camera's own frames; calibration
// points, the fit and the gaze are saccade.js's functions. Where the browser cannot do that, saccade.js's own
// tracker is used as it is.
const SAC = window.Saccade;

class WorkerTracker {
  constructor(stream, video, onProgress) {
    this.stream = stream; this.video = video; this.onProgress = onProgress; this.thread = 'worker';
    this.subs = new Set(); this.waiters = []; this.cal = []; this.kernel = null; this.identity = null; this.fps = 0; this.lastEmit = 0;
  }

  async init() {
    const tag = document.querySelector('script[src*="@saccadejs/core"]');
    this.worker = new Worker(new URL('./saccade-worker.js?v=6905d8b9b2', import.meta.url));
    const ready = new Promise((resolve, reject) => {
      this.worker.onerror = (e) => reject(new Error(e.message || 'the worker could not be started'));
      this.worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'frame') this.frame(m);
        else if (m.type === 'progress') this.onProgress(m.p);
        else if (m.type === 'ready') resolve(m);
        else if (m.type === 'failed') reject(new Error(m.message));
      };
    });
    this.worker.postMessage({ type: 'init', core: tag.src, integrity: tag.integrity, timeOrigin: performance.timeOrigin });
    const r = await ready;
    this.identity = r.identity; this.delegate = r.delegate;
    return { ep: r.ep, videoWidth: this.video.videoWidth, videoHeight: this.video.videoHeight };
  }

  start() {
    const track = this.stream.getVideoTracks()[0].clone();
    this.track = track;
    const { readable } = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 });
    this.worker.postMessage({ type: 'stream', readable }, [readable]);
  }

  stop() { if (this.worker) this.worker.postMessage({ type: 'stop' }); }

  // The camera picture is only for the check at the start; the worker has its own frames.
  hidePreview() { this.video.pause(); this.video.srcObject = null; this.video.remove(); }

  dispose() {
    if (this.worker) this.worker.terminate();
    if (this.track) this.track.stop();
    this.stream.getTracks().forEach((t) => t.stop());
  }

  frame(m) {
    if (this.lastEmit) { const r = 1000 / Math.max(1, m.emit - this.lastEmit); this.fps = this.fps ? this.fps * 0.9 + r * 0.1 : r; }
    this.lastEmit = m.emit;
    const gaze = m.embedding && this.kernel ? SAC.predict(m.embedding, this.kernel, SAC.CENTER) : null;
    const f = { gaze, faceFound: m.face, embedding: m.embedding, weight: m.weight, quality: m.quality, timings: m.timings, time: { capture: m.capture, emit: m.emit, source: 'track' }, fps: this.fps, error: m.error };
    for (const cb of [...this.subs]) cb(f);
    for (const w of this.waiters.splice(0)) w(f);
  }

  onFrame(cb) { this.subs.add(cb); return () => this.subs.delete(cb); }

  nextFrame() { return new Promise((resolve) => this.waiters.push(resolve)); }

  async nextSample() { const f = await this.nextFrame(); return f.embedding ? { embedding: f.embedding, weight: f.weight } : null; }

  addCalibrationPoint(target, embeddings, weights = null) { if (embeddings.length) this.cal.push({ target, embeddings, weights, meanEmbedding: SAC.meanEmbedding(embeddings, weights) }); }

  getCalibrationPoints() { return this.cal.slice(); }

  clearCalibration() { this.cal = []; this.kernel = null; }

  fitCalibration() {
    if (!this.cal.length) return null;
    const nPoints = SAC.countTargets(this.cal); const fit = 'frames'; const lambda = SAC.lambdaFor(nPoints, fit);
    const { kernel, weighting } = SAC.fitRidge(this.cal, null, lambda, SAC.CENTER, fit);
    this.kernel = kernel;
    return { lambda, nPoints, weighting, fit };
  }

  getModelIdentity() { return this.identity; }
}

// Camera, then tracker. onProgress gets saccade.js's stages. Resolves { tracker, info }.
export async function openTracker(onProgress, allowWorker = true) {
  onProgress({ stage: 'camera' });
  const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false });
  let why = null;
  if (!allowWorker) why = 'switched off'; else if (typeof MediaStreamTrackProcessor === 'undefined') why = 'no MediaStreamTrackProcessor';
  if (!why) {
    const video = document.createElement('video');
    video.autoplay = true; video.muted = true; video.playsInline = true; video.srcObject = stream;
    video.play().catch(() => {});
    if (!video.videoWidth) await new Promise((r) => { video.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 3000); });
    const tracker = new WorkerTracker(stream, video, onProgress);
    try { return { tracker, info: await tracker.init(), why: null }; } catch (err) { why = String(err && err.message ? err.message : err); if (tracker.worker) tracker.worker.terminate(); }
  }
  const tracker = new SAC.SaccadeTracker({ stream, onProgress });
  tracker.thread = 'page';
  const info = await tracker.init();
  const dispose = tracker.dispose.bind(tracker);
  tracker.dispose = () => { dispose(); stream.getTracks().forEach((t) => t.stop()); };
  return { tracker, info, why };
}
