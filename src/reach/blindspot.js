// The viewing distance from the blind spot: the virtual chinrest (Li, Joo, Yeatman and Reinecke 2020, Scientific
// Reports 10:904, https://doi.org/10.1038/s41598-019-57204-1), as the jsPsych plugin virtual-chinrest does it. One eye
// is covered; the other looks at a square while a red dot moves away from it along the horizontal. The dot disappears
// when it enters the blind spot of the open eye, and the participant presses the space bar. The square-to-dot distance
// on the screen at the press, over tan(13.5 degrees) (the paper's angle for the entry point, the press included), is
// the distance from the eye to the screen. The plugin takes 5 presses and their mean; here the 5 that agree best (at
// most 10 presses), which keeps a press made too early or too late out of the mean.
//
// The open eye is the one whose blind spot is in the seen field: the left eye (blind spot on the left) for a blind
// field on the right or none, the right eye for a blind field on the left (LH, LUQ, LLQ), the dot then moving right.
export const SPOT_DEG = 13.5;
// The plugin moves the dot 2 px a frame: at 60 frames a second on a 13-inch laptop (about 48 px a cm) 2.5 cm a second.
// The 13.5 degrees take in the time to press at that speed, so the speed is kept, in cm (by the bank card).
export const SPOT_SPEED_CM_S = 2.5;
export const SPOT_REPS = 5; export const SPOT_MAX_SWEEPS = 10;
export const SPOT_RANGE = 0.2; // the 5 kept may differ by at most a fifth of their median
export const SPOT_BAND = 0.2; // a measured distance within a fifth of the distance asked for is taken
const START_CM = 4; const MARGIN_CM = 1.5; const SIZE_CM = 0.7; const EARLY_MS = 300; const MISSES = 3;

export const spotEye = (field) => (field && String(field)[0].toUpperCase() === 'L' ? 'right' : 'left');
export const spotDistance = (px, pxPerCm) => px / pxPerCm / Math.tan(SPOT_DEG * Math.PI / 180);
export const spotInBand = (d, want) => Math.abs(d - want) <= SPOT_BAND * want;

// The 5 presses (of all so far) that agree best: the 5 neighbours in sorted order with the smallest range. done: they
// agree, or there have been 10 presses.
export function spotSummary(cms, reps = SPOT_REPS) {
  if (cms.length < reps) return { done: false, consistent: false, distCm: null, rangePct: null, kept: [] };
  const s = cms.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  let best = null;
  for (let k = 0; k + reps <= s.length; k++) {
    const w = s.slice(k, k + reps); const range = w[reps - 1].v - w[0].v;
    if (!best || range < best.range) best = { w, range };
  }
  const vals = best.w.map((x) => x.v); const median = vals[reps >> 1];
  const consistent = best.range <= SPOT_RANGE * median;
  return { done: consistent || cms.length >= SPOT_MAX_SWEEPS, consistent, distCm: vals.reduce((a, b) => a + b, 0) / reps, rangePct: Math.round(1000 * best.range / median) / 10, kept: best.w.map((x) => x.i).sort((a, b) => a - b) };
}

// What the dot is doing, for tests and for looking in from the console.
let state = { phase: 'off' };
export const spotState = () => ({ ...state });

// One round of presses on the elements of #spot: the square, the dot and a line of text at the top. Starts when
// the instructions are on the screen and the space bar is pressed; resolves with { sweeps, misses, summary,
// result: 'ok' | 'missed' }. Every press is { px (square to dot), cm (the distance it gives), ms (from the dot's
// start), x }.
export function spotRound({ root, msg, sq, dot, pxPerCm, eye, line }) {
  return new Promise((resolve) => {
    const W = window.innerWidth; const H = window.innerHeight;
    const size = Math.max(12, Math.round(SIZE_CM * pxPerCm)); const margin = Math.round(MARGIN_CM * pxPerCm);
    const dir = eye === 'right' ? 1 : -1; // the dot moves towards the open eye's blind spot
    const xSq = eye === 'right' ? margin : W - margin; const y = Math.round(H / 2);
    const x0 = xSq + dir * START_CM * pxPerCm; const xEnd = eye === 'right' ? W - size : size;
    const speed = SPOT_SPEED_CM_S * pxPerCm;
    const sweeps = []; let misses = 0; let missRun = 0; let raf = 0; let tMove = null; let timer = 0;
    const place = (e, x) => { e.style.left = `${Math.round(x - size / 2)}px`; e.style.top = `${y - size / 2}px`; };
    for (const e of [sq, dot]) { e.style.width = `${size}px`; e.style.height = `${size}px`; }
    place(sq, xSq); sq.style.display = 'block';
    state = { phase: 'ready', x: x0, xSq, dir, pxPerCm, eye, n: 0, misses: 0 };
    const count = () => (sweeps.length < SPOT_REPS ? `${sweeps.length} of ${SPOT_REPS} done.` : 'A few more, please.');
    const text = (extra) => { msg.className = 'top'; msg.textContent = `${line} ${extra || count()}`; };
    const ready = (wait) => {
      tMove = null; place(dot, x0); dot.style.display = 'block'; state.phase = 'ready'; state.x = x0;
      timer = setTimeout(() => { tMove = performance.now(); state.phase = 'moving'; raf = requestAnimationFrame(move); }, wait);
    };
    const move = (now) => {
      const x = x0 + dir * speed * Math.max(0, now - tMove) / 1000;
      if (dir * (x - xEnd) >= 0) { miss(); return; }
      place(dot, x); state.x = x; raf = requestAnimationFrame(move);
    };
    const miss = () => {
      cancelAnimationFrame(raf); tMove = null; dot.style.display = 'none'; misses++; missRun++; state.misses = misses; state.phase = 'gap';
      if (missRun >= MISSES) { finish('missed'); return; }
      text('The dot reached the edge. Press the space bar as soon as it disappears.');
      timer = setTimeout(() => { text(); ready(900); }, 2500);
    };
    const key = (e) => {
      if (e.key !== ' ') return;
      e.preventDefault();
      if (state.phase !== 'moving' || tMove === null) return;
      const ms = (e.timeStamp || performance.now()) - tMove;
      if (ms < EARLY_MS) return; // too soon to be the blind spot: a second press of the space bar
      cancelAnimationFrame(raf);
      const x = x0 + dir * speed * ms / 1000; const px = Math.abs(x - xSq);
      sweeps.push({ px: Math.round(px * 10) / 10, cm: Math.round(spotDistance(px, pxPerCm) * 100) / 100, ms: Math.round(ms), x: Math.round(x) });
      missRun = 0; state.n = sweeps.length; tMove = null; dot.style.display = 'none'; state.phase = 'gap';
      const s = spotSummary(sweeps.map((w) => w.cm));
      if (s.done) { finish('ok', s); return; }
      text(); timer = setTimeout(() => ready(900), 500);
    };
    const finish = (result, s = spotSummary(sweeps.map((w) => w.cm))) => {
      cancelAnimationFrame(raf); clearTimeout(timer); window.removeEventListener('keydown', key, true);
      sq.style.display = 'none'; dot.style.display = 'none'; state = { phase: 'off' };
      resolve({ sweeps, misses, summary: s, result, layout: { width: W, height: H, squareX: Math.round(xSq), startX: Math.round(x0), endX: Math.round(xEnd), y, sizePx: size, speedPxPerS: Math.round(speed * 10) / 10 } });
    };
    window.addEventListener('keydown', key, true);
    root.hidden = false; text(); ready(1200);
  });
}
