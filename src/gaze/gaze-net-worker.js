// The gaze network stage: a worker that turns (camera frame pixels, landmarks) into the network's gaze
// direction for that frame. It is started by NetFeed (net-feed.js) from the pipeline worker, and only when the
// page asked for the gaze network (live.html?estimator=unigaze).
//
// The network is UniGaze-B/16 (models/unigaze_b16_joint.fp16.onnx) on WebGPU through onnxruntime-web. Its
// weights are under the ModelGo MG-NC-RAI-2.0 licence: research use, non-commercial. A reference, not for
// shipping. There is no fallback: no WebGPU or no model file means this worker says so (state 'failed' with the
// reason in words) and answers nothing. Nothing else is run in its place.
//
// Latest wins. A frame that arrives while an inference runs waits; a newer frame replaces the waiting one, which
// is reported as dropped. The worker never builds a queue.
//
// Messages in:
//   {type: 'init', modelUrl, ortUrl, ortBase}
//   {type: 'frame', i, t, w, h, lm: Float32Array(478 * 3), buf: ArrayBuffer(w * h * 4, RGBA)}   buf is transferred
// Messages out:
//   {type: 'status', state: 'loading' | 'ready' | 'failed', text, info}
//   {type: 'recycle', buf}                          the pixel buffer, free again
//   {type: 'result', i, t, ok: true, pitch, yaw, fc: [x, y, z], prepMs, inferMs}   radians, camera frame; mm
//   {type: 'result', i, t, ok: false, why}          this frame has no answer (no usable head pose, ...)
//   {type: 'result', i, t, ok: false, dropped: 'replaced'}   a newer frame took its place
// t is whatever the sender put in (the frame's capture time on the page clock): it is returned unchanged.

import { prepareInput, gazeToCamera, INPUT_SIZE, INPUT_LEN } from './net-prep.js?v=bb73259a83';

const post = (m, tr) => self.postMessage(m, tr || []);
const now = () => performance.now();
let session = null; let ort = null; let ready = false;
let pending = null; let running = false;

function say(state, text, info = null) { post({ type: 'status', state, text, info }); }
const words = (err) => String(err && err.message || err);

async function init(m) {
  say('loading', 'Loading the gaze network.');
  try {
    if (!('gpu' in navigator) || !navigator.gpu) throw new Error('This browser has no WebGPU inside a worker (it is off or not supported), and the gaze network needs it.');
    let adapter = null;
    try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch (err) { throw new Error(`WebGPU did not start (${words(err)}).`); }
    if (!adapter) throw new Error('WebGPU gave no graphics adapter (the graphics chip is blocked or switched off in this browser), and the gaze network needs it.');
    const ai = adapter.info || {};
    if (ai.isFallbackAdapter || adapter.isFallbackAdapter) throw new Error('WebGPU offered only a software adapter, which is far too slow for the gaze network.');
    try { ort = await import(m.ortUrl); } catch (err) { throw new Error(`The runtime file ${m.ortUrl} did not load (${words(err)}). Run "npm install" in the fovea folder and start the server again.`); }
    ort.env.wasm.wasmPaths = m.ortBase;
    ort.env.wasm.proxy = false;
    ort.env.wasm.numThreads = 1;
    ort.env.logLevel = 'error';
    const t0 = now();
    const res = await fetch(m.modelUrl);
    if (!res.ok) throw new Error(`The model file ${m.modelUrl} answered ${res.status}. The .onnx files are not in git: see models/README.md to make it.`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const tFetch = now();
    session = await ort.InferenceSession.create(bytes, { executionProviders: [{ name: 'webgpu' }] });
    const tCreate = now();
    // One inference on a blank input: compiles the shaders, so that the first real frame is not slow.
    await session.run({ input: new ort.Tensor('float32', new Float32Array(INPUT_LEN), [1, 3, INPUT_SIZE, INPUT_SIZE]) });
    ready = true;
    say('ready', 'The gaze network is loaded.', {
      model: m.modelUrl, provider: 'webgpu', adapter: [ai.vendor, ai.architecture, ai.device, ai.description].filter(Boolean).join(' ') || 'unnamed adapter',
      fetchMs: Math.round(tFetch - t0), createMs: Math.round(tCreate - tFetch), warmupMs: Math.round(now() - tCreate),
    });
  } catch (err) {
    session = null; ready = false;
    say('failed', words(err));
  }
}

// The input of a frame is prepared when the frame arrives, which is while the previous frame's inference runs
// on the graphics chip (the worker's thread is free then). Two input arrays, so that the one the running
// inference reads is not overwritten by the next frame's. A frame that is replaced before its turn has cost
// its preparation and nothing else.
const inputs = [new Float32Array(INPUT_LEN), new Float32Array(INPUT_LEN)];
let inUse = 0; // the array the running (or last) inference reads

function drop(item, why) {
  post({ type: 'result', i: item.i, t: item.t, ok: false, dropped: why });
}

// m -> a prepared item, or null (a result saying why is posted).
function prepare(m) {
  const t0 = now();
  const into = inputs[1 - inUse];
  let prep;
  try {
    prep = prepareInput({ data: new Uint8Array(m.buf), width: m.w, height: m.h }, m.lm, into);
  } catch (err) {
    post({ type: 'recycle', buf: m.buf }, [m.buf]);
    post({ type: 'result', i: m.i, t: m.t, ok: false, why: `no usable head pose (${words(err)})` });
    return null;
  }
  post({ type: 'recycle', buf: m.buf }, [m.buf]);
  return { i: m.i, t: m.t, input: into, which: 1 - inUse, R: prep.R, center: prep.center, prepMs: now() - t0 };
}

async function infer(item) {
  inUse = item.which;
  const t1 = now();
  try {
    const out = await session.run({ input: new ort.Tensor('float32', item.input, [1, 3, INPUT_SIZE, INPUT_SIZE]) });
    const g = out.gaze.data;
    const inferMs = now() - t1;
    const [pitch, yaw] = gazeToCamera([g[0], g[1]], item.R);
    if (!Number.isFinite(pitch) || !Number.isFinite(yaw)) { post({ type: 'result', i: item.i, t: item.t, ok: false, why: 'the network gave a number that is not finite' }); return; }
    post({ type: 'result', i: item.i, t: item.t, ok: true, pitch, yaw, fc: [item.center[0], item.center[1], item.center[2]], prepMs: item.prepMs, inferMs });
  } catch (err) {
    post({ type: 'result', i: item.i, t: item.t, ok: false, why: `the network failed on this frame (${words(err)})` });
  }
}

async function kick() {
  if (running || !ready) return;
  running = true;
  try {
    while (pending) {
      const item = pending; pending = null;
      await infer(item);
    }
  } finally { running = false; }
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') { init(m); return; }
  if (m.type === 'frame') {
    if (!ready) { post({ type: 'recycle', buf: m.buf }, [m.buf]); post({ type: 'result', i: m.i, t: m.t, ok: false, dropped: 'failed' }); return; }
    if (pending) { drop(pending, 'replaced'); pending = null; }
    pending = prepare(m);
    kick();
  }
};
