// saccade.js (@saccadejs/core 1.0.0) on its own thread: its face landmarker, eye crop and eye model, run on the
// camera's frames as they come (MediaStreamTrackProcessor). The frame step is the one of saccade.js's pipeline.ts:
// the picture work for frame N + 1 overlaps the model's run on frame N, one run at a time. A classic worker,
// because MediaPipe loads its wasm with importScripts.
let S = null; let land = null; let model = null; let inflight = null; let stopped = false; let toPage = 0;
let canvas = null; let ctx = null; let clock = Infinity;

const pageNow = () => performance.now() + toPage;

// The frame's own time stamp on the page's clock. The smallest delay seen so far ties the two clocks, so a frame
// that waited in the queue is not taken for a newer one; it creeps up slowly to follow drift.
function captureTime(frame) {
  const ts = frame.timestamp / 1000;
  clock = Math.min(clock + 0.005, pageNow() - ts);
  return ts + clock;
}

function look(frame) {
  const st = { capture: captureTime(frame), t0: performance.now(), landmark: 0, crop: 0, face: false, eye: null, quality: null, error: null };
  try {
    const W = frame.displayWidth; const H = frame.displayHeight;
    if (!canvas || canvas.width !== W || canvas.height !== H) { canvas = new OffscreenCanvas(W, H); ctx = canvas.getContext('2d', { willReadFrequently: true }); }
    ctx.drawImage(frame, 0, 0, W, H);
    const image = ctx.getImageData(0, 0, W, H);
    const t1 = performance.now();
    const lm = land.detect(frame, t1);
    const t2 = performance.now();
    st.landmark = t2 - t1;
    if (lm) {
      st.face = true;
      const eye = S.extractEyeCrop(image.data, W, H, lm);
      st.crop = performance.now() - t2;
      if (eye) { st.eye = eye.data; st.quality = { interocularDistance: S.interocularDistance(lm), eyeBrightness: eye.brightness, eyeContrast: eye.contrast }; }
    }
  } catch (err) { st.error = String(err && err.message ? err.message : err); } finally { frame.close(); }
  return st;
}

function send(st, r, embed) {
  const m = { type: 'frame', capture: st.capture, emit: pageNow(), face: st.face, weight: r ? r.weight : null, embedding: r ? r.embedding : null, quality: st.quality, error: st.error, timings: { landmark: st.landmark, crop: st.crop, embed, total: performance.now() - st.t0 } };
  self.postMessage(m, r ? [r.embedding.buffer] : []);
}

async function retire(p) {
  let r = null;
  try { r = await p.promise; } catch (err) { p.st.error = String(err && err.message ? err.message : err); }
  send(p.st, r, p.done - p.started);
}

async function step(frame) {
  const st = look(frame);
  const p = inflight; inflight = null;
  if (p) await retire(p);
  if (stopped) return;
  if (!st.eye) { send(st, null, 0); return; }
  const q = { st, started: performance.now(), done: 0, promise: null };
  q.promise = model.embed(st.eye).finally(() => { q.done = performance.now(); });
  q.promise.catch(() => {});
  inflight = q;
}

async function run(readable) {
  const reader = readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done || stopped) { if (value) value.close(); break; }
    await step(value);
  }
  if (inflight) { await inflight.promise.catch(() => {}); inflight = null; }
  self.postMessage({ type: 'ended' });
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'init') {
    try {
      toPage = performance.timeOrigin - m.timeOrigin;
      const res = await fetch(m.core, { integrity: m.integrity });
      importScripts(URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' })));
      S = self.Saccade;
      const onProgress = (p) => self.postMessage({ type: 'progress', p });
      land = await S.Landmarker.create({ onProgress });
      model = new S.OrtEmbeddingModel({ onProgress });
      const { ep } = await model.init();
      self.postMessage({ type: 'ready', ep, delegate: land.delegate, identity: model.identity() });
    } catch (err) { self.postMessage({ type: 'failed', message: String(err && err.message ? err.message : err) }); }
  } else if (m.type === 'stream') {
    run(m.readable).catch((err) => self.postMessage({ type: 'failed', message: String(err && err.message ? err.message : err) }));
  } else if (m.type === 'stop') stopped = true;
};
