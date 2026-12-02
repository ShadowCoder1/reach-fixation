// Dedicated worker for the estimator that runs while a session is recorded.
//
// It has its own thread on purpose. The thread that reads camera frames
// (pipeline-worker.js) must never wait for an estimator: the camera keeps only
// a few frames, and a calibration fit that blocked that thread for half a
// second would lose frames at the camera, exactly where the first validation
// block starts. Here a slow fit only delays this worker's own answers.
//
// Each recorded frame arrives after it has been written to the session. Its
// bundle is built by the function replay uses (makeBundle), with the stimulus
// state at the frame's time, once the stimulus log is known to have reached
// that time. So the labels and the answers here are those a replay gives.
//
// Messages in (from pipeline-core.js):
//   {type: 'init', id, estimator, screen, info}   reply: {description, usesBand}
//   {type: 'stim', rec}        a stimulus log record
//   {type: 'tick', t}          the page clock has reached t
//   {type: 'frame', cap}       one recorded frame (pixels only if the estimator uses them)
//   {type: 'stop', id}         reply: the summary, scored like a replay
// Messages out:
//   {type: 'row', i, t, pred, line}   one per frame; line goes to live.jsonl
//   {type: 'calibration', c}          a fit was made
//   {type: 'live_error', i, t, message}   the estimator threw: it is switched off

import { StimTrack, makeBundle, EstimatorRunner, stimKey } from './bundle.js?v=bb73259a83';
import { scoreSession } from './score.js?v=bb73259a83';

const LABEL_WAIT_MS = 120; // longest a frame waits for the stimulus log to reach its time

let name = null; let est = null; let runner = null; let screen = null;
const stimTrack = new StimTrack({ keepMs: 20000 });
let mainT = -Infinity; let waiters = []; let stalled = false;
let chain = Promise.resolve();
const rows = [];
const state = { predictions: 0, lateLabels: 0, error: null };

// The page's clock has reached t and every stimulus record up to t is here.
function tick(t) {
  if (!(t > mainT)) return;
  mainT = t; stalled = false;
  if (!waiters.length) return;
  const keep = [];
  for (const w of waiters) { if (t >= w.t) w.done(true); else keep.push(w); }
  waiters = keep;
}

// Resolves once the stimulus log covers time t. If the page stops reporting (a
// stalled main thread) it gives up after LABEL_WAIT_MS, says so, and does not
// wait again until the page is heard from.
function labelsReady(t) {
  if (mainT >= t) return Promise.resolve(true);
  if (stalled) return Promise.resolve(false);
  return new Promise((resolve) => {
    const w = { t, done: null };
    const timer = setTimeout(() => { waiters = waiters.filter((q) => q !== w); stalled = true; resolve(false); }, LABEL_WAIT_MS);
    w.done = (ok) => { clearTimeout(timer); resolve(ok); };
    waiters.push(w);
  });
}

async function frame(cap) {
  if (state.error || !runner) return;
  try {
    if (!(await labelsReady(cap.t))) state.lateLabels += 1;
    const stim = stimTrack.at(cap.t);
    const pred = await runner.push(makeBundle(cap, stim, screen));
    if (pred) state.predictions += 1;
    rows.push({ frameId: cap.i, t: cap.t, stim, pred });
    self.postMessage({ type: 'row', i: cap.i, t: cap.t, pred, line: `${JSON.stringify({ i: cap.i, x: pred ? pred.x : null, y: pred ? pred.y : null, k: stimKey(stim) })}\n` });
  } catch (err) {
    state.error = String(err && err.stack || err);
    self.postMessage({ type: 'live_error', i: cap.i, t: cap.t, message: state.error });
  }
}

function reply(id, promise) {
  Promise.resolve(promise).then(
    (result) => self.postMessage({ type: 'reply', id, result }),
    (err) => self.postMessage({ type: 'reply', id, error: String(err && err.message || err) }),
  );
}

self.onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'stim': stimTrack.push(m.rec); tick(m.rec.t); break;
    case 'tick': tick(m.t); break;
    case 'frame': chain = chain.then(() => frame(m.cap)); break;
    case 'init':
      reply(m.id, (async () => {
        name = m.estimator; screen = m.screen || null;
        const mod = await import(`./estimators/${name}.js`);
        est = mod.default({ screen, ...(m.info || {}) });
        runner = new EstimatorRunner(est, { onCalibrate: (c) => self.postMessage({ type: 'calibration', c: { t: c.t, samples: c.samples, ms: c.ms, info: c.info } }) });
        return { description: est.description || null, usesBand: est.usesBand !== false };
      })());
      break;
    case 'stop':
      reply(m.id, (async () => {
        tick(Infinity); // the page has stopped the stimulus: its log is complete
        await chain;
        let score = null;
        try { score = scoreSession(rows, screen); } catch (err) { state.error = state.error || `scoring: ${String(err && err.message || err)}`; }
        return {
          estimator: name, description: est ? est.description || null : null, frames: rows.length, predictions: state.predictions,
          calibrations: runner ? runner.calibrations.length : 0, lateLabels: state.lateLabels, error: state.error, score,
        };
      })());
      break;
    default: break;
  }
};
