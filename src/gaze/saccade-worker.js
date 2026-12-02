// The saccade stage: a worker that turns the pixels of a frame's eye strip into the 128 numbers and the usability
// weight of saccade.js's eye-embedding model (models/saccade_eye_embedding.onnx, MIT). Started by NetFeed
// (net-feed.js) from the pipeline worker, only when the page runs the saccade method.
//
// It runs on WebGPU when the browser has a real graphics adapter and on WASM (the CPU) otherwise, and says which
// in its status. The shape is the one of gaze-net-worker.js: latest frame wins (a frame that waits is replaced
// by a newer one and reported as dropped), every answer carries the frame's own t, never a queue.
//
// Messages in:
//   {type: 'init', modelUrl, ortUrl, ortBase, provider}   provider 'wasm' skips WebGPU (tests)
//   {type: 'frame', i, t, box: {left, top, right, bottom}, ox, oy, rw, buf}
//        buf: the RGBA pixels of the area that starts at (ox, oy) of the frame and is rw pixels wide (it holds
//        box); transferred
// Messages out:
//   {type: 'status', state: 'loading' | 'ready' | 'failed', text, info}   info.provider: 'webgpu' | 'wasm'
//   {type: 'recycle', buf}
//   {type: 'result', i, t, ok: true, emb: Float32Array(128), w, prepMs, inferMs}
//   {type: 'result', i, t, ok: false, why}
//   {type: 'result', i, t, ok: false, dropped: 'replaced' | 'failed'}

import { extractEyeStrip, EYE_W, EYE_H } from './saccade-crop.js?v=bb73259a83';

const post = (m, tr) => self.postMessage(m, tr || []);
const now = () => performance.now();
const words = (err) => String(err && err.message || err);
let session = null; let ort = null; let ready = false; let provider = null;
let pending = null; let running = false;
const input = new Float32Array(EYE_W * EYE_H);

function say(state, text, info = null) { post({ type: 'status', state, text, info }); }

async function webgpuAdapter() {
  if (!('gpu' in navigator) || !navigator.gpu) return { why: 'this browser has no WebGPU inside a worker' };
  let adapter = null;
  try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch (err) { return { why: `WebGPU did not start (${words(err)})` }; }
  if (!adapter) return { why: 'WebGPU gave no graphics adapter' };
  const ai = adapter.info || {};
  if (ai.isFallbackAdapter || adapter.isFallbackAdapter) return { why: 'WebGPU offered only a software adapter' };
  return { adapter: [ai.vendor, ai.architecture, ai.device, ai.description].filter(Boolean).join(' ') || 'unnamed adapter' };
}

async function init(m) {
  say('loading', 'Loading the eye model.');
  try {
    try { ort = await import(m.ortUrl); } catch (err) { throw new Error(`The runtime file ${m.ortUrl} did not load (${words(err)}). Run "npm install" in the fovea folder and start the server again.`); }
    ort.env.wasm.wasmPaths = m.ortBase;
    ort.env.wasm.proxy = false;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2))) : 1;
    ort.env.logLevel = 'error';
    const t0 = now();
    const res = await fetch(m.modelUrl);
    if (!res.ok) throw new Error(`The model file ${m.modelUrl} answered ${res.status}. models/saccade_eye_embedding.onnx is not in git: see models/README.md.`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const tFetch = now();
    const gpu = m.provider === 'wasm' ? { why: 'the page asked for the processor (netprovider=wasm)' } : await webgpuAdapter();
    let fellBack = null; let adapter = null;
    if (gpu.adapter) {
      try { session = await ort.InferenceSession.create(bytes, { executionProviders: [{ name: 'webgpu' }] }); provider = 'webgpu'; adapter = gpu.adapter; } catch (err) { fellBack = `WebGPU could not load the model (${words(err)})`; }
    } else fellBack = gpu.why;
    if (!session) { session = await ort.InferenceSession.create(bytes, { executionProviders: [{ name: 'wasm' }] }); provider = 'wasm'; }
    const tCreate = now();
    // One inference on a blank input compiles the shaders, so that the first real frame is not slow.
    await session.run({ eye_image: new ort.Tensor('float32', new Float32Array(EYE_W * EYE_H), [1, EYE_H, EYE_W, 1]) });
    ready = true;
    say('ready', `The eye model is loaded and runs on ${provider === 'webgpu' ? 'the graphics chip (WebGPU)' : 'the processor (WASM)'}${fellBack ? `: ${fellBack}` : ''}.`, {
      model: m.modelUrl, provider, adapter, fellBackBecause: fellBack, fetchMs: Math.round(tFetch - t0), createMs: Math.round(tCreate - tFetch), warmupMs: Math.round(now() - tCreate),
    });
  } catch (err) {
    session = null; ready = false;
    say('failed', words(err));
  }
}

function drop(item, why) { post({ type: 'result', i: item.i, t: item.t, ok: false, dropped: why }); }

async function infer(m) {
  const t0 = now();
  const strip = extractEyeStrip(new Uint8Array(m.buf, 0, m.rw * (m.box.bottom - m.oy) * 4), m.rw, m.ox, m.oy, m.box);
  post({ type: 'recycle', buf: m.buf }, [m.buf]);
  if (!strip) { post({ type: 'result', i: m.i, t: m.t, ok: false, why: 'the eye box has no area' }); return; }
  for (let k = 0; k < strip.length; k++) input[k] = strip[k];
  const t1 = now();
  try {
    const out = await session.run({ eye_image: new ort.Tensor('float32', input, [1, EYE_H, EYE_W, 1]) });
    const emb = Float32Array.from(out.embedding.data);
    const w = out.cal_weight.data[0];
    if (!Number.isFinite(w) || emb.some((v) => !Number.isFinite(v))) { post({ type: 'result', i: m.i, t: m.t, ok: false, why: 'the model gave a number that is not finite' }); return; }
    post({ type: 'result', i: m.i, t: m.t, ok: true, emb, w, prepMs: t1 - t0, inferMs: now() - t1 }, [emb.buffer]);
  } catch (err) {
    post({ type: 'result', i: m.i, t: m.t, ok: false, why: `the model failed on this frame (${words(err)})` });
  }
}

async function kick() {
  if (running || !ready) return;
  running = true;
  try {
    while (pending) { const item = pending; pending = null; await infer(item); }
  } finally { running = false; }
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') { init(m); return; }
  if (m.type === 'frame') {
    if (!ready) { post({ type: 'recycle', buf: m.buf }, [m.buf]); post({ type: 'result', i: m.i, t: m.t, ok: false, dropped: 'failed' }); return; }
    if (pending) { post({ type: 'recycle', buf: pending.buf }, [pending.buf]); drop(pending, 'replaced'); pending = null; }
    pending = m;
    kick();
  }
};
