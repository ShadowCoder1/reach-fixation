// Dedicated worker that runs the per-frame pipeline (pipeline-core.js).
//
// This is a classic worker on purpose: MediaPipe's wasm loader is loaded with
// importScripts, which module workers do not have. The pipeline itself is
// plain ES modules, brought in with a dynamic import.
//
// Messages from the page:
//   {type: 'init', id, options, timeOrigin}      reply: face stage configuration
//   {type: 'frame', frame, rec}                  one VideoFrame (transferred) and its record
//   {type: 'stream', readable}                   the camera track's frames (MediaStreamTrackProcessor)
//   {type: 'rvfc', meta}                         callback metadata, to tie the frame clock to the page clock
//   {type: 'stim', rec}                          a stimulus log record
//   {type: 'tick', t}                            the page clock has reached t (once per display frame while recording)
//   {type: 'clock', id}                          reply: {raw, offset}: this worker's own clock now, and the offset in use
//   {type: 'clock_set', offset}                  page clock minus worker clock, as the page measured it
//   {type: 'page_event', ev}                     an event the page noticed
//   {type: 'record_start', id, meta, video, estimator, screen}   reply: {id, video}
//   {type: 'record_on', ev}                      frames are recorded from here on
//   {type: 'record_stop', id, summary}           reply: the finished session
//   {type: 'video_info', info}                   the page recorded the video itself (fallback)
//   {type: 'drain', id}, {type: 'state', id}
//   {type: 'test_block', ms}                     test: block this thread for ms
// Messages to the page: see Pipeline in capture.js.

let core = null;
// Page clock minus this worker's clock, ms. The page measures it with round
// trips (Pipeline.syncClock in capture.js) before the first frame is read and
// again when a recording starts. The difference of the two time origins is
// only the starting guess: Chrome estimates each context's time origin when
// the context is made, and for a worker made t seconds after the page that
// difference was wrong by about 5 microseconds per second of t (measured,
// Chrome 157: 0.26 ms at 48 s, 1.0 ms at 181 s).
let clockOffset = 0;
let clockMeasured = false;

function reply(id, promise) {
  Promise.resolve(promise).then(
    (result) => self.postMessage({ type: 'reply', id, result }),
    (err) => self.postMessage({ type: 'reply', id, error: String(err && err.message || err) }),
  );
}

// Read every frame of the camera track. While a frame is being processed the
// next few wait in the track's buffer (about 5 frames in Chrome 157). Anything
// that blocks this thread for longer loses frames at the camera.
async function pump(readable) {
  const reader = readable.getReader();
  try {
    for (;;) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      if (core) core.streamFrame(frame); else frame.close();
    }
  } catch (err) {
    self.postMessage({ type: 'event', ev: { type: 'error', t: performance.now() + clockOffset, where: 'camera stream', message: String(err && err.message || err) } });
  }
}

self.onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'frame':
      if (core) core.frame(m.frame, m.rec); else m.frame.close();
      break;
    case 'stim': if (core) core.stim(m.rec); break;
    case 'tick': if (core) core.tick(m.t); break;
    case 'clock': { const raw = performance.now(); reply(m.id, { raw, offset: clockOffset }); break; }
    case 'clock_set': clockOffset = m.offset; clockMeasured = true; break;
    case 'page_event': if (core) core.pageEvent(m.ev); break;
    case 'record_on': if (core) core.recordOn(m.ev, m.streamMode); break;
    case 'rvfc': if (core) core.rvfcMeta(m.meta); break;
    case 'stream': pump(m.readable); break;
    case 'video_info': if (core) core.setVideoInfo(m.info); break;
    // Test only: keep this thread busy for m.ms, as a stall of the pipeline would.
    case 'test_block': { const end = performance.now() + m.ms; while (performance.now() < end) { /* busy */ } break; }
    case 'init':
      reply(m.id, (async () => {
        if (!clockMeasured) clockOffset = self.performance.timeOrigin - m.timeOrigin; // the starting guess only
        const { PipelineCore } = await import('./pipeline-core.js?v=bb73259a83');
        core = new PipelineCore({
          options: m.options,
          post: (msg) => self.postMessage(msg),
          nowMain: () => performance.now() + clockOffset,
        });
        return core.init();
      })());
      break;
    case 'record_start': reply(m.id, core.recordStart(m)); break;
    case 'record_stop': reply(m.id, core.recordStop(m.summary)); break;
    case 'drain': reply(m.id, core ? core.drain() : null); break;
    case 'state': reply(m.id, core ? core.state() : null); break;
    default: break;
  }
};
