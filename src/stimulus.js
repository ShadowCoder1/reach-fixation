// Fovea stimulus engine.
//
//   import { Stimulus } from './stimulus.js?v=bb73259a83'
//   const stim = new Stimulus({ canvas, protocol, clock: () => performance.now(),
//                               onLog, onEvent, timeScale: 1, autoAdvance: false })
//   await stim.run()         resolves when the protocol ends, rejects on abort
//   stim.abort()
//   stim.currentTarget()     {block, kind, role, targetId, x, y, visible, phase} or null
//
// The canvas is a full-window canvas on a fullscreen page. The engine sizes the
// backing store to device pixels and draws in CSS pixels.
//
// Coordinates. Protocols give positions as fractions of the stimulus area (the
// canvas, which is the whole screen in fullscreen). Logged x and y are CSS
// pixels of the display the page is on, measured from that display's own top
// left corner: canvas position plus the position of the viewport on the
// display.
//  - In fullscreen the window is the display, so its position on the desktop
//    (window.screenX, window.screenY) is not used: on any display but the
//    primary one those are the display's offset on the desktop, not zero. If
//    the fullscreen window is smaller than screen.width x screen.height, the
//    part of the display it does not cover is taken to be a strip at the top
//    (a camera notch, a bar) and equal borders left and right. What Chrome
//    reports on a notched display has not been checked on a real machine:
//    every block_start event carries the raw geometry (innerH, outerH,
//    screenH, screenX, screenY and the rest) and the rule that was used.
//  - Outside fullscreen (tests) the window position is used, less the
//    display's offset on the desktop where that can be told. It is an estimate.
//
// Time. Every t is a reading of the clock function passed in, taken at the top
// of the requestAnimationFrame callback that drew the frame. The frame reaches
// the glass later, by about one or two display refreshes (not measured). The
// engine keeps no time base of its own. Block boundaries are chained on nominal
// times, so a late frame does not push the rest of the protocol back. When the
// display misses frames the engine does not catch up: the gap shows in t and
// what those frames would have drawn is skipped.
//
// onLog(rec), once per display frame while a target is on screen:
//   {t, block, kind, role, targetId, x, y, visible, phase, bg, prompt,
//    sub, frame}                            always
// and once more on the first display frame without it (a text screen, a rest,
// the end of the protocol, an abort): the same block, kind, role and targetId
// with visible false, phase 'off' and x, y null. A label therefore ends when
// its target leaves the screen, not some time later.
//   vx, vy                                  pursuit only, CSS px per second of clock time
//   pace                                    headpose only, commanded head position, -1 to 1
// phase is 'move' (target in transit), 'settle' (target in place but the eye
// may still be arriving, or a prompt is being read, or the pupil is adapting:
// not for fitting) or 'hold' (use these). sub says what the frame belongs to:
//   pursuit     lead | ramp | cruise | tail
//   headpose    yaw | pitch | depth (pace > 0 is right, up, closer)
//   luminance   the level id
//   expression  the step id
//
// onEvent(ev): {t, type, ...} with type one of
//   block_start  block, kind, role, index, nominalMs, waitsForKey, seed, order,
//                timeScale, protocol, version, geometry
//   block_end    block, kind, role, index, frames, elapsedMs
//   prompt       block, text ('' when a prompt is removed)
//   key          block, key, code
//   abort        block, reason (escape | api | fullscreen_exit | hidden | error)
// One more type is sent only if the window changes size, position, pixel
// ratio or pinch zoom during a run, which should not happen in a real session:
//   geometry     block, geometry
//
// Extras beyond the fixed interface: constructor option seed (integer),
// stim.seed, stim.plan, Stimulus.plan(protocol, {width, height, seed,
// autoAdvance}) for durations and target positions without a canvas, and the
// named exports compileProtocol and summarizePlan. Nothing here touches the DOM
// at import time, so Node tools can import this file.
//
// Protocol format: see app/protocols/*.json. Background colours must be hex.

export const KINDS = ['instruction', 'fixation', 'pursuit', 'headpose', 'luminance', 'expression', 'rest', 'free'];
export const ROLES = ['calibration', 'validation', 'noise', 'probe', 'none'];
export const PHASES = ['move', 'settle', 'hold'];

// Reference stimulus area used when no size is given: a 14 inch MacBook Pro
// in fullscreen at its default scaling.
export const REFERENCE_SIZE = { width: 1512, height: 945 };

const DEFAULTS = {
  background: '#808080',
  target: { outerPx: 30, innerPx: 9, pulseMs: 450, pulseScale: 3.2 }, // the ring is clamped to the screen (see _drawTarget)
  instruction: { minMs: 600, autoMs: 800, readMs: 6000 },
  fixation: { moveMs: 250, settleMs: 750, holdMs: 1000 },
  pursuit: { speed: 0.27, rampMs: 400, leadMs: 1000, tailMs: 400 },
  headpose: { moveMs: 250, settleMs: 750, cueMs: 1500, motionMs: 5000 },
  luminance: { moveMs: 250, settleMs: 750, holdMs: 1200, adaptMs: 3500 },
  expression: { moveMs: 250, settleMs: 750, cueMs: 1500, stepMs: 5000 },
  rest: { durationMs: 5000 },
  free: { durationMs: 5000 },
};

// The prompts say how far to go. The nose pointing at an edge of a laptop
// screen is about 15 degrees of yaw and 10 of pitch at 55 cm, which is the
// range the calibration wants, and both eyes stay in the camera picture.
const HEADPOSE_PROMPTS = {
  yaw: 'Turn slowly: nose to the left edge of the screen, then the right',
  pitch: 'Nod slowly: nose to the top edge of the screen, then the bottom',
  depth: 'Lean slowly: a hand\'s width closer, then back',
};

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

// ---------------------------------------------------------------------------
// Small helpers

export function mulberry32(seed) {
  let s = seed >>> 0;
  return function next() {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Each block shuffles with its own stream, so the order inside one block does
// not depend on what other blocks draw.
function blockSeed(seed, index) {
  return (Math.imul((seed ^ Math.imul(index + 1, 0x9E3779B1)) >>> 0, 0x85EBCA6B) ^ 0xC2B2AE35) >>> 0;
}

function shuffled(list, rand) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function randomSeed() {
  const c = globalThis.crypto;
  if (c && c.getRandomValues) return c.getRandomValues(new Uint32Array(1))[0];
  return Math.floor(Math.random() * 4294967296) >>> 0;
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, u) => a + (b - a) * u;
const round2 = (v) => Math.round(v * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');

function hexToRgb(hex) {
  let h = String(hex).trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  if (h.length !== 6 || Number.isNaN(n)) throw new Error(`background "${hex}" is not a hex colour`);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function isDark(hex) {
  const [r, g, b] = hexToRgb(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.3;
}

// Progress along one pursuit leg. Speed rises on a raised cosine for r ms, is
// constant, then falls on a raised cosine for r ms. Returns the fraction of the
// leg covered (u) and its rate per ms (du).
export function legProgress(tau, T, r) {
  if (tau <= 0) return { u: 0, du: 0 };
  if (tau >= T) return { u: 1, du: 0 };
  const vp = 1 / (T - r);
  const rise = (x) => 0.5 * vp * (x - (r / Math.PI) * Math.sin((Math.PI * x) / r));
  const speed = (x) => 0.5 * vp * (1 - Math.cos((Math.PI * x) / r));
  if (r > 0 && tau < r) return { u: rise(tau), du: speed(tau) };
  if (tau <= T - r) return { u: vp * (tau - r / 2), du: vp };
  return { u: 1 - rise(T - tau), du: speed(T - tau) };
}

// ---------------------------------------------------------------------------
// Compiling a protocol into timed segments

function fail(block, msg) {
  throw new Error(`protocol block "${block && block.id}": ${msg}`);
}

function param(protocol, block, name) {
  if (block[name] !== undefined) return block[name];
  const d = protocol.defaults && protocol.defaults[block.kind];
  if (d && d[name] !== undefined) return d[name];
  return DEFAULTS[block.kind][name];
}

function point(block, p) {
  const o = Array.isArray(p) ? { x: p[0], y: p[1] } : p;
  if (!o || typeof o.x !== 'number' || typeof o.y !== 'number' || o.x < 0 || o.x > 1 || o.y < 0 || o.y > 1) {
    fail(block, `position ${JSON.stringify(p)} is not a pair of fractions between 0 and 1`);
  }
  return o;
}

function resolveTargets(protocol, block, spec) {
  let list = spec;
  let prefix = block.id;
  if (typeof spec === 'string') {
    list = protocol.targetSets && protocol.targetSets[spec];
    if (!list) fail(block, `unknown target set "${spec}"`);
    prefix = spec;
  }
  if (!Array.isArray(list) || list.length === 0) fail(block, 'needs a list of targets');
  return list.map((p, i) => {
    const o = point(block, p);
    return { ...(Array.isArray(p) ? {} : p), id: o.id || `${prefix}-${pad2(i + 1)}`, x: o.x, y: o.y };
  });
}

function push(segs, t, dur, fields) {
  if (!(dur > 0)) return t;
  segs.push({ t0: t, t1: t + dur, sub: '', prompt: '', ...fields });
  return t + dur;
}

function compileFixation(protocol, b, ctx) {
  const moveMs = param(protocol, b, 'moveMs');
  const settleMs = param(protocol, b, 'settleMs');
  const holdMs = param(protocol, b, 'holdMs');
  let targets = resolveTargets(protocol, b, b.targets);
  if (b.shuffle) targets = shuffled(targets, ctx.rand);
  const segs = [];
  let t = 0;
  let prev = null;
  for (const g of targets) {
    const base = { targetId: g.id, onset: t, bg: ctx.bg };
    t = push(segs, t, moveMs, { ...base, phase: 'move', from: prev || g, to: g });
    t = push(segs, t, settleMs, { ...base, phase: 'settle', from: g });
    t = push(segs, t, holdMs, { ...base, phase: 'hold', from: g });
    prev = g;
  }
  if (b.prompt) {
    const until = b.promptMs !== undefined ? b.promptMs : moveMs + settleMs;
    for (const s of segs) if (s.t0 < until) s.prompt = b.prompt;
  }
  return { segments: segs, durationMs: t, targets, order: targets.map((g) => g.id) };
}

function compilePursuit(protocol, b, ctx) {
  const speed = param(protocol, b, 'speed');
  const r = param(protocol, b, 'rampMs');
  const leadMs = param(protocol, b, 'leadMs');
  const tailMs = param(protocol, b, 'tailMs');
  if (!Array.isArray(b.path) || b.path.length < 2) fail(b, 'pursuit needs a path of at least two points');
  if (!(speed > 0)) fail(b, 'pursuit speed must be positive');
  const path = b.path.map((p) => point(b, p));
  const pxPerMs = (speed * ctx.width) / 1000;
  const id = b.targetId || b.id;
  const segs = [];
  const legs = [];
  let t = 0;
  const first = { x: path[0].x, y: path[0].y };
  t = push(segs, t, leadMs, { targetId: id, onset: 0, bg: ctx.bg, phase: 'settle', sub: 'lead', from: first, prompt: b.prompt || '' });
  for (let i = 0; i + 1 < path.length; i++) {
    const from = { x: path[i].x, y: path[i].y };
    const to = { x: path[i + 1].x, y: path[i + 1].y };
    const dist = Math.hypot((to.x - from.x) * ctx.width, (to.y - from.y) * ctx.height);
    if (!(dist > 0)) fail(b, `path points ${i} and ${i + 1} are the same`);
    // Distance = peak speed * (T - r). A leg too short to reach the cruise speed
    // keeps the ramps and peaks lower.
    const cruiseMs = Math.max(0, dist / pxPerMs - r);
    const T = cruiseMs + 2 * r;
    const leg = { index: i, t0: t, T, r, from, to, distPx: dist, peakPxPerS: (dist / (T - r)) * 1000 };
    legs.push(leg);
    const base = { targetId: id, onset: 0, bg: ctx.bg, phase: 'move', from, to, leg };
    t = push(segs, t, r, { ...base, sub: 'ramp' });
    t = push(segs, t, cruiseMs, { ...base, sub: 'cruise' });
    t = push(segs, t, r, { ...base, sub: 'ramp' });
  }
  const last = { x: path[path.length - 1].x, y: path[path.length - 1].y };
  t = push(segs, t, tailMs, { targetId: id, onset: 0, bg: ctx.bg, phase: 'hold', sub: 'tail', from: last });
  return { segments: segs, durationMs: t, targets: [], order: [id], path, legs };
}

function compileHeadpose(protocol, b, ctx) {
  const moveMs = param(protocol, b, 'moveMs');
  const settleMs = param(protocol, b, 'settleMs');
  const cueMs = param(protocol, b, 'cueMs');
  const motionMs = param(protocol, b, 'motionMs');
  const prompts = { ...HEADPOSE_PROMPTS, ...(b.prompts || {}) };
  const targets = resolveTargets(protocol, b, b.targets);
  const segs = [];
  let t = 0;
  let prev = null;
  for (const g of targets) {
    const motions = g.motions || b.motions;
    if (!Array.isArray(motions) || motions.length === 0) fail(b, `target ${g.id} has no motions`);
    const base = { targetId: g.id, onset: t, bg: ctx.bg };
    t = push(segs, t, moveMs, { ...base, phase: 'move', from: prev || g, to: g });
    t = push(segs, t, settleMs, { ...base, phase: 'settle', from: g });
    for (const m of motions) {
      if (!prompts[m]) fail(b, `unknown head motion "${m}"`);
      const cue = { motion: m, t0: t + cueMs, T: motionMs };
      t = push(segs, t, cueMs, { ...base, phase: 'settle', sub: m, from: g, prompt: prompts[m], cue });
      t = push(segs, t, motionMs, { ...base, phase: 'hold', sub: m, from: g, prompt: prompts[m], cue });
    }
    prev = g;
  }
  return { segments: segs, durationMs: t, targets, order: targets.map((g) => g.id) };
}

function compileLuminance(protocol, b, ctx) {
  const moveMs = param(protocol, b, 'moveMs');
  const settleMs = param(protocol, b, 'settleMs');
  const holdMs = param(protocol, b, 'holdMs');
  const adaptMs = param(protocol, b, 'adaptMs');
  if (!Array.isArray(b.levels) || b.levels.length === 0) fail(b, 'luminance needs levels');
  const targets = resolveTargets(protocol, b, b.targets);
  const segs = [];
  let t = 0;
  let prev = null;
  let onset = 0;
  b.levels.forEach((level, k) => {
    if (!level.id || !level.bg) fail(b, 'each level needs an id and a bg');
    hexToRgb(level.bg);
    // The target order reverses on every other level. Each level then starts on
    // the target the last one ended on, so the background changes while the eye
    // is already there and no saccade is mixed into the luminance step. A target
    // that stays in place gets no onset ring either.
    const order = b.alternate !== false && k % 2 === 1 ? targets.slice().reverse() : targets;
    order.forEach((g, j) => {
      if (prev !== g) onset = t;
      const base = { targetId: g.id, onset, bg: level.bg, sub: level.id };
      if (prev !== g) t = push(segs, t, moveMs, { ...base, phase: 'move', from: prev || g, to: g });
      const wait = j === 0 ? (level.adaptMs !== undefined ? level.adaptMs : adaptMs) : settleMs;
      t = push(segs, t, wait, { ...base, phase: 'settle', from: g });
      t = push(segs, t, holdMs, { ...base, phase: 'hold', from: g });
      prev = g;
    });
  });
  return { segments: segs, durationMs: t, targets, order: targets.map((g) => g.id), levels: b.levels.map((l) => l.id) };
}

function compileExpression(protocol, b, ctx) {
  const moveMs = param(protocol, b, 'moveMs');
  const settleMs = param(protocol, b, 'settleMs');
  const cueMs = param(protocol, b, 'cueMs');
  const stepMs = param(protocol, b, 'stepMs');
  if (!Array.isArray(b.steps) || b.steps.length === 0) fail(b, 'expression needs steps');
  const targets = resolveTargets(protocol, b, b.targets || [b.target || [0.5, 0.5]]);
  const segs = [];
  let t = 0;
  let prev = null;
  for (const g of targets) {
    const base = { targetId: g.id, onset: t, bg: ctx.bg };
    t = push(segs, t, moveMs, { ...base, phase: 'move', from: prev || g, to: g });
    t = push(segs, t, settleMs, { ...base, phase: 'settle', from: g });
    for (const step of b.steps) {
      if (!step.id || !step.prompt) fail(b, 'each step needs an id and a prompt');
      const cue = step.cueMs !== undefined ? step.cueMs : cueMs;
      const dur = step.ms !== undefined ? step.ms : stepMs;
      t = push(segs, t, cue, { ...base, phase: 'settle', sub: step.id, from: g, prompt: step.prompt });
      t = push(segs, t, dur, { ...base, phase: 'hold', sub: step.id, from: g, prompt: step.prompt });
    }
    prev = g;
  }
  return { segments: segs, durationMs: t, targets, order: targets.map((g) => g.id) };
}

const COMPILERS = {
  fixation: compileFixation,
  pursuit: compilePursuit,
  headpose: compileHeadpose,
  luminance: compileLuminance,
  expression: compileExpression,
};

// Turns a protocol into blocks of timed segments for a stimulus area of the
// given size in CSS pixels. All times are in ms at timeScale 1.
export function compileProtocol(protocol, opts = {}) {
  if (!protocol || !Array.isArray(protocol.blocks) || protocol.blocks.length === 0) {
    throw new Error('protocol has no blocks');
  }
  const width = opts.width || REFERENCE_SIZE.width;
  const height = opts.height || REFERENCE_SIZE.height;
  const seed = (opts.seed !== undefined && opts.seed !== null ? opts.seed : protocol.seed !== undefined ? protocol.seed : 1) >>> 0;
  const autoAdvance = !!opts.autoAdvance;
  const bg = protocol.background || DEFAULTS.background;
  hexToRgb(bg);
  const target = { ...DEFAULTS.target, ...(protocol.target || {}) };
  const seen = new Set();
  let timedMs = 0;
  let readMs = 0;
  let keyScreens = 0;

  const blocks = protocol.blocks.map((b, index) => {
    if (!b || !b.id) throw new Error(`protocol block ${index} has no id`);
    if (seen.has(b.id)) fail(b, 'duplicate id');
    seen.add(b.id);
    if (!KINDS.includes(b.kind)) fail(b, `unknown kind "${b.kind}"`);
    if (!ROLES.includes(b.role)) fail(b, `unknown role "${b.role}"`);
    const blockBg = b.background || bg;
    hexToRgb(blockBg);
    const out = {
      index, id: b.id, kind: b.kind, role: b.role, bg: blockBg,
      segments: [], targets: [], order: [], waitsForKey: false, readMs: 0, startMs: timedMs,
    };
    if (b.kind === 'instruction') {
      const text = Array.isArray(b.text) ? b.text : [String(b.text || '')];
      out.text = text;
      out.minMs = param(protocol, b, 'minMs');
      out.readMs = param(protocol, b, 'readMs');
      out.waitsForKey = !autoAdvance;
      out.durationMs = autoAdvance ? param(protocol, b, 'autoMs') : 0;
      out.continueText = b.continueText || 'Press the space bar to continue.';
      readMs += out.readMs;
      keyScreens += 1;
    } else if (b.kind === 'rest' || b.kind === 'free') {
      out.durationMs = param(protocol, b, 'durationMs');
      out.prompt = b.prompt || '';
      out.arrow = b.arrow || '';
      out.countdown = b.kind === 'rest' && b.countdown !== false;
    } else {
      const ctx = { width, height, bg: blockBg, rand: mulberry32(blockSeed(seed, index)) };
      Object.assign(out, COMPILERS[b.kind](protocol, b, ctx));
    }
    if (!(out.durationMs >= 0)) fail(b, 'has no duration');
    out.phaseMs = { move: 0, settle: 0, hold: 0 };
    out.phaseSegs = { move: 0, settle: 0, hold: 0 };
    for (const s of out.segments) {
      out.phaseMs[s.phase] += s.t1 - s.t0;
      out.phaseSegs[s.phase] += 1;
    }
    timedMs += out.durationMs;
    return out;
  });

  return {
    name: protocol.name, version: protocol.version, seed, width, height, autoAdvance,
    background: bg, target, blocks, timedMs, keyScreens, readMs,
    // Planned length of a session: the timed content plus the reading allowance
    // of each screen that waits for the space bar.
    totalMs: autoAdvance ? timedMs : timedMs + readMs,
  };
}

// A plain JSON view of a compiled plan: durations and target positions, no
// segment lists.
export function summarizePlan(plan) {
  return {
    name: plan.name, version: plan.version, seed: plan.seed, width: plan.width, height: plan.height,
    autoAdvance: plan.autoAdvance, timedMs: plan.timedMs, keyScreens: plan.keyScreens,
    readMs: plan.readMs, totalMs: plan.totalMs, target: plan.target,
    blocks: plan.blocks.map((b) => ({
      index: b.index, id: b.id, kind: b.kind, role: b.role, durationMs: b.durationMs,
      waitsForKey: b.waitsForKey, readMs: b.readMs, startMs: b.startMs,
      phaseMs: b.phaseMs, phaseSegs: b.phaseSegs, order: b.order,
      targets: b.targets.map((g) => ({ id: g.id, x: g.x, y: g.y })),
      path: b.path ? b.path.map((p) => [p.x, p.y]) : undefined,
      legs: b.legs ? b.legs.map((l) => ({ index: l.index, ms: l.T, distPx: l.distPx, peakPxPerS: l.peakPxPerS })) : undefined,
      levels: b.levels,
    })),
  };
}

// Where a canvas sits on the display it is shown on, and how large it is.
// The engine logs target positions as originX + canvas x, originY + canvas y
// (see the header for the rule). Exported so that a page which draws on the
// screen itself (the live page) places its marks by the same rule.
export function readDisplayGeometry(c) {
  const rect = c.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const cssW = c.clientWidth;
  const cssH = c.clientHeight;
  const fullscreen = !!document.fullscreenElement;
  // Browser chrome is assumed to sit above the page, with equal side borders.
  // In fullscreen there is none.
  const side = Math.max(0, (window.outerWidth - window.innerWidth) / 2);
  const top = Math.max(0, window.outerHeight - window.innerHeight - side);
  const vv = window.visualViewport;
  let winX; let winY; let originRule;
  if (fullscreen) {
    // The window is the display. Whatever it does not cover is a strip at
    // the top and equal borders at the sides (see the header).
    winX = Math.max(0, (screen.width - window.outerWidth) / 2);
    winY = Math.max(0, screen.height - window.outerHeight);
    originRule = 'fullscreen: the window is the display, any uncovered strip is at the top';
  } else {
    // The window's place on the desktop, less the display's own offset. The
    // available area starts at the display's corner unless a dock or a menu
    // bar sits there, so an offset under 200 px is taken to be such a bar.
    const dx = Math.abs(screen.availLeft) >= 200 ? screen.availLeft : 0;
    const dy = Math.abs(screen.availTop) >= 200 ? screen.availTop : 0;
    winX = window.screenX - dx;
    winY = window.screenY - dy;
    originRule = 'window: position on the desktop less the display offset, estimated';
  }
  const g = {
    cssW, cssH, dpr,
    backingW: Math.max(1, Math.round(cssW * dpr)),
    backingH: Math.max(1, Math.round(cssH * dpr)),
    originX: winX + side + rect.left,
    originY: winY + top + rect.top,
    originRule,
    canvasLeft: rect.left, canvasTop: rect.top,
    screenW: screen.width, screenH: screen.height,
    availLeft: screen.availLeft, availTop: screen.availTop,
    availW: screen.availWidth, availH: screen.availHeight,
    innerW: window.innerWidth, innerH: window.innerHeight,
    outerW: window.outerWidth, outerH: window.outerHeight,
    screenX: window.screenX, screenY: window.screenY,
    fullscreen,
    // Pinch zoom (trackpad): 1 when the page is not magnified.
    viewportScale: vv ? vv.scale : 1,
    viewportLeft: vv ? vv.offsetLeft : 0, viewportTop: vv ? vv.offsetTop : 0,
  };
  return g;
}

// ---------------------------------------------------------------------------
// The engine

export class Stimulus {
  constructor({ canvas, protocol, clock, onLog, onEvent, timeScale = 1, autoAdvance = false, seed } = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') throw new Error('Stimulus: canvas is required');
    if (!protocol) throw new Error('Stimulus: protocol is required');
    this.canvas = canvas;
    this.protocol = protocol;
    this.clock = clock || (() => performance.now());
    this.onLog = onLog || null;
    this.onEvent = onEvent || null;
    this.timeScale = timeScale > 0 ? Number(timeScale) : 1;
    this.autoAdvance = !!autoAdvance;
    this.seed = (seed !== undefined && seed !== null ? seed
      : protocol.seed !== undefined ? protocol.seed : randomSeed()) >>> 0;
    this.plan = null;

    this._state = 'idle';       // idle | running | done | aborted
    this._ctx = null;
    this._geom = null;
    this._bi = -1;              // index of the current block
    this._block = null;
    this._blockT0 = 0;          // clock time at which the current block started
    this._blockRealT0 = 0;      // clock time of its block_start event
    this._blockFrames = 0;
    this._segIndex = 0;
    this._frame = 0;
    this._doneMs = 0;           // nominal ms of the blocks already finished
    this._spaceAt = null;       // clock time of a space press not yet used
    this._shownAt = 0;
    this._prompt = '';
    this._current = null;
    this._gone = null;          // a target that has left the screen and is not yet logged as gone
    this._raf = 0;
    this._resolve = null;
    this._reject = null;
    this._onFrame = this._onFrame.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onFullscreen = this._onFullscreen.bind(this);
    this._onVisibility = this._onVisibility.bind(this);
  }

  // Durations and target positions of a protocol, without a canvas.
  static plan(protocol, opts = {}) {
    return summarizePlan(compileProtocol(protocol, opts));
  }

  // The target as drawn in the most recent display frame, or null.
  currentTarget() {
    return this._current ? { ...this._current } : null;
  }

  run() {
    if (this._state !== 'idle') return Promise.reject(new Error('Stimulus: run() was already called'));
    return new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
      try {
        this._ctx = this.canvas.getContext('2d', { alpha: false });
        if (!this._ctx) throw new Error('Stimulus: no 2d context');
        this._readGeometry();
        if (!(this._geom.cssW > 0 && this._geom.cssH > 0)) throw new Error('Stimulus: the canvas has no size');
        this.plan = compileProtocol(this.protocol, {
          width: this._geom.cssW, height: this._geom.cssH, seed: this.seed, autoAdvance: this.autoAdvance,
        });
        this._state = 'running';
        this._wasFullscreen = !!document.fullscreenElement;
        this._savedCursor = this.canvas.style.cursor;
        this.canvas.style.cursor = 'none';
        window.addEventListener('keydown', this._onKeyDown);
        window.addEventListener('keyup', this._onKeyUp);
        document.addEventListener('fullscreenchange', this._onFullscreen);
        document.addEventListener('visibilitychange', this._onVisibility);
        const now = this.clock();
        this._startedAt = now;
        this._startBlock(0, now, now);
        this._drawFrame(now);
        this._raf = requestAnimationFrame(this._onFrame);
      } catch (err) {
        this._fail(err);
      }
    });
  }

  abort(reason = 'api') {
    if (this._state !== 'running') return;
    const err = new Error(`stimulus aborted: ${reason}`);
    err.name = 'AbortError';
    err.reason = String(reason);
    try {
      const t = this.clock();
      this._emit({ t, type: 'abort', block: this._block ? this._block.id : null, reason: String(reason) });
      if (this._current) this._gone = { ...this._current };
      this._logTargetGone(t);
    } catch (cause) {
      err.cause = cause;
    }
    this._finish('aborted');
    this._reject(err);
  }

  // -- lifecycle ------------------------------------------------------------

  _fail(err) {
    if (this._state === 'running') {
      try {
        this._emit({
          t: this.clock(), type: 'abort', block: this._block ? this._block.id : null,
          reason: 'error', message: String(err && err.message ? err.message : err),
        });
      } catch { /* the callback itself is what failed */ }
    }
    this._finish('aborted');
    if (this._reject) this._reject(err);
  }

  _finish(state) {
    const wasRunning = this._state === 'running';
    this._state = state;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._current = null;
    if (!wasRunning) return;
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    document.removeEventListener('fullscreenchange', this._onFullscreen);
    document.removeEventListener('visibilitychange', this._onVisibility);
    this.canvas.style.cursor = this._savedCursor || '';
    const g = this._geom;
    const ctx = this._ctx;
    ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
    ctx.fillStyle = this.plan ? this.plan.background : DEFAULTS.background;
    ctx.fillRect(0, 0, g.cssW, g.cssH);
  }

  _emit(ev) {
    if (this.onEvent) this.onEvent(ev);
  }

  _onKeyDown(e) {
    if (this._state !== 'running') return;
    if (e.code === 'Space') e.preventDefault();
    if (e.repeat) return;
    const now = this.clock();
    try {
      this._emit({ t: now, type: 'key', block: this._block ? this._block.id : null, key: e.key, code: e.code });
    } catch (err) {
      this._fail(err);
      return;
    }
    if (e.code === 'Escape') {
      this.abort('escape');
    } else if (e.code === 'Space' && this._block && this._block.waitsForKey) {
      // Ignore a press that comes before the screen could have been read.
      if (now - this._shownAt >= this._block.minMs * this.timeScale) this._spaceAt = now;
    }
  }

  _onKeyUp(e) {
    // Stops the space bar from pressing a page button that still has focus.
    if (this._state === 'running' && e.code === 'Space') e.preventDefault();
  }

  // Chrome leaves fullscreen on Escape and may not send the key to the page, so
  // leaving fullscreen during a run is treated as the abort key.
  _onFullscreen() {
    if (this._state !== 'running') return;
    if (document.fullscreenElement) this._wasFullscreen = true;
    else if (this._wasFullscreen) this.abort('fullscreen_exit');
  }

  // A hidden page gets no display frames. The session cannot be trusted.
  _onVisibility() {
    if (this._state === 'running' && document.visibilityState === 'hidden') this.abort('hidden');
  }

  // -- geometry -------------------------------------------------------------

  _readGeometry() {
    const c = this.canvas;
    const g = readDisplayGeometry(c);
    const old = this._geom;
    const changed = !old || old.cssW !== g.cssW || old.cssH !== g.cssH || old.dpr !== g.dpr
      || old.originX !== g.originX || old.originY !== g.originY || old.fullscreen !== g.fullscreen
      || old.viewportScale !== g.viewportScale || old.viewportLeft !== g.viewportLeft || old.viewportTop !== g.viewportTop;
    if (changed) {
      if (c.width !== g.backingW) c.width = g.backingW;
      if (c.height !== g.backingH) c.height = g.backingH;
      this._geom = g;
    }
    return changed;
  }

  // -- blocks ---------------------------------------------------------------

  _startBlock(index, now, t0) {
    if (index >= this.plan.blocks.length) return false;
    const b = this.plan.blocks[index];
    this._bi = index;
    this._block = b;
    this._blockT0 = t0;
    this._blockRealT0 = now;
    this._blockFrames = 0;
    this._segIndex = 0;
    this._spaceAt = null;
    this._shownAt = now;
    this._current = null;
    this._emit({
      t: now, type: 'block_start', block: b.id, kind: b.kind, role: b.role, index,
      nominalMs: b.durationMs, waitsForKey: b.waitsForKey, seed: this.seed, order: b.order,
      timeScale: this.timeScale, protocol: this.plan.name, version: this.plan.version,
      geometry: { ...this._geom },
    });
    return true;
  }

  _endBlock(now) {
    const b = this._block;
    this._setPrompt('', now);
    this._emit({
      t: now, type: 'block_end', block: b.id, kind: b.kind, role: b.role, index: b.index,
      frames: this._blockFrames, elapsedMs: now - this._blockRealT0,
    });
    this._doneMs += b.durationMs;
    if (this._current) this._gone = { ...this._current };
    this._current = null;
  }

  // One record that says the target is no longer on the screen (see the header).
  _logTargetGone(now) {
    const c = this._gone;
    if (!c) return;
    this._gone = null;
    if (this.onLog) {
      this.onLog({
        t: now, block: c.block, kind: c.kind, role: c.role, targetId: c.targetId,
        x: null, y: null, visible: false, phase: 'off', bg: this._block ? this._block.bg : null, prompt: '', sub: '', frame: this._frame,
      });
    }
  }

  _setPrompt(text, now) {
    if (text === this._prompt) return;
    this._prompt = text;
    this._emit({ t: now, type: 'prompt', block: this._block ? this._block.id : null, text });
  }

  _onFrame() {
    if (this._state !== 'running') return;
    this._raf = 0;
    try {
      const now = this.clock();
      this._frame += 1;
      if (this._readGeometry()) {
        this._emit({ t: now, type: 'geometry', block: this._block.id, geometry: { ...this._geom } });
      }
      // Close every block whose time is up. With a very small timeScale more
      // than one block can end inside a single display frame.
      for (;;) {
        const b = this._block;
        let next;
        if (b.waitsForKey) {
          if (this._spaceAt === null) break;
          next = now;
        } else {
          if ((now - this._blockT0) / this.timeScale < b.durationMs) break;
          next = this._blockT0 + b.durationMs * this.timeScale;
        }
        this._endBlock(now);
        if (!this._startBlock(this._bi + 1, now, next)) {
          this._logTargetGone(now);
          const summary = {
            seed: this.seed, protocol: this.plan.name, version: this.plan.version,
            startedAt: this._startedAt, endedAt: now, elapsedMs: now - this._startedAt,
            timedMs: this.plan.timedMs, timeScale: this.timeScale, frames: this._frame,
          };
          this._finish('done');
          this._resolve(summary);
          return;
        }
      }
      this._drawFrame(now);
      this._raf = requestAnimationFrame(this._onFrame);
    } catch (err) {
      this._fail(err);
    }
  }

  // -- drawing --------------------------------------------------------------

  _drawFrame(now) {
    const b = this._block;
    const g = this._geom;
    const ctx = this._ctx;
    const W = g.cssW;
    const H = g.cssH;
    const tb = Math.max(0, (now - this._blockT0) / this.timeScale);
    ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);

    let seg = null;
    let bg = b.bg;
    if (b.segments.length) {
      let i = this._segIndex;
      while (i < b.segments.length - 1 && tb >= b.segments[i].t1) i++;
      this._segIndex = i;
      seg = b.segments[i];
      bg = seg.bg;
    }
    const dark = isDark(bg);
    const ink = dark ? '#f2f2f2' : '#111111';
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    if (b.kind === 'instruction' || !seg) {
      // No target on this screen. If one was on the last, say that it is gone.
      this._logTargetGone(now);
      // Progress line along the top edge. Not drawn while a target is shown:
      // it would be a second thing that moves, close to the top row of targets.
      const frac = this.plan.timedMs > 0
        ? clamp((this._doneMs + Math.min(tb, b.durationMs)) / this.plan.timedMs, 0, 1) : 0;
      ctx.globalAlpha = 0.35;
      ctx.fillStyle = ink;
      ctx.fillRect(0, 0, W * frac, 3);
      ctx.globalAlpha = 1;
      if (b.kind === 'instruction') {
        this._setPrompt(b.text.join('\n'), now);
        this._drawInstruction(ctx, b, W, H, ink);
      } else {
        this._setPrompt(b.prompt, now);
        this._drawScreenPrompt(ctx, b, tb, W, H, ink);
      }
      return;
    }
    this._gone = null; // the next target is on: its own records take over

    // Where the target is now, in fractions of the stimulus area.
    let fx = seg.from.x;
    let fy = seg.from.y;
    let vx = 0;
    let vy = 0;
    if (seg.leg) {
      const { u, du } = legProgress(tb - seg.leg.t0, seg.leg.T, seg.leg.r);
      fx = lerp(seg.from.x, seg.to.x, u);
      fy = lerp(seg.from.y, seg.to.y, u);
      vx = ((seg.to.x - seg.from.x) * W * du * 1000) / this.timeScale;
      vy = ((seg.to.y - seg.from.y) * H * du * 1000) / this.timeScale;
    } else if (seg.to) {
      const s = clamp((tb - seg.t0) / (seg.t1 - seg.t0), 0, 1);
      const u = s * s * (3 - 2 * s);
      fx = lerp(seg.from.x, seg.to.x, u);
      fy = lerp(seg.from.y, seg.to.y, u);
    }
    // Keep the whole target on the screen whatever the window size.
    const tgt = this.plan.target;
    const margin = tgt.outerPx / 2 + 2;
    const cx = clamp(fx * W, margin, Math.max(margin, W - margin));
    const cy = clamp(fy * H, margin, Math.max(margin, H - margin));

    let pace = 0;
    if (seg.cue) {
      if (seg.phase === 'hold') {
        const s = Math.sin((2 * Math.PI * (tb - seg.cue.t0)) / seg.cue.T);
        pace = seg.cue.motion === 'yaw' ? -s : s;
      }
      this._drawCue(ctx, seg.cue.motion, cx, cy, pace, seg.phase === 'hold', ink);
    }
    if (seg.prompt) this._drawTargetPrompt(ctx, seg.prompt, cx, cy, W, H, ink, seg.cue ? 62 : 34);
    this._setPrompt(seg.prompt, now);
    this._drawTarget(ctx, cx, cy, dark, tb - seg.onset, Math.min(cx, cy, W - cx, H - cy));

    const rec = {
      t: now, block: b.id, kind: b.kind, role: b.role, targetId: seg.targetId,
      x: round2(g.originX + cx), y: round2(g.originY + cy), visible: true, phase: seg.phase,
      bg, prompt: seg.prompt, sub: seg.sub, frame: this._frame,
    };
    if (b.kind === 'pursuit') {
      rec.vx = round2(vx);
      rec.vy = round2(vy);
    }
    if (seg.cue) rec.pace = Math.round(pace * 1000) / 1000;
    this._current = {
      block: rec.block, kind: rec.kind, role: rec.role, targetId: rec.targetId,
      x: rec.x, y: rec.y, visible: true, phase: rec.phase, t: now,
    };
    this._blockFrames += 1;
    if (this.onLog) this.onLog(rec);
  }

  // Bullseye with a cross-hair after Thaler et al. 2013: a disc, a cross of the
  // opposite colour as thick as the centre dot, and the centre dot. A ring
  // shrinks onto the target at each onset to pull the eye to it. The ring is
  // never larger than the distance to the nearest screen edge (edgePx), so it
  // is a whole circle at every target, the ones in the top and bottom rows too.
  _drawTarget(ctx, cx, cy, dark, sinceOnsetMs, edgePx = Infinity) {
    const tgt = this.plan.target;
    const ro = tgt.outerPx / 2;
    const ri = tgt.innerPx / 2;
    const disc = dark ? '#ffffff' : '#000000';
    const cross = dark ? '#000000' : '#ffffff';
    if (sinceOnsetMs >= 0 && sinceOnsetMs < tgt.pulseMs) {
      const u = sinceOnsetMs / tgt.pulseMs;
      ctx.strokeStyle = disc;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(ro, Math.min(ro * lerp(tgt.pulseScale, 1, u), edgePx - 2)), 0, 2 * Math.PI);
      ctx.stroke();
    }
    ctx.fillStyle = disc;
    ctx.beginPath();
    ctx.arc(cx, cy, ro, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = cross;
    ctx.fillRect(cx - ro, cy - ri, 2 * ro, 2 * ri);
    ctx.fillRect(cx - ri, cy - ro, 2 * ri, 2 * ro);
    ctx.fillStyle = disc;
    ctx.beginPath();
    ctx.arc(cx, cy, ri, 0, 2 * Math.PI);
    ctx.fill();
  }

  // Head movement cue. The arrows do not move, so there is nothing for the eye
  // to follow: the one that is lit says which way the head should be now.
  _drawCue(ctx, motion, cx, cy, pace, active, ink) {
    const d = this.plan.target.outerPx / 2 + 34;
    const dim = 0.22;
    const level = (v) => (active ? dim + (1 - dim) * clamp(v, 0, 1) : 0.6);
    ctx.fillStyle = ink;
    ctx.strokeStyle = ink;
    if (motion === 'yaw') {
      this._drawArrow(ctx, cx - d, cy, -1, 0, level(-pace));
      this._drawArrow(ctx, cx + d, cy, 1, 0, level(pace));
    } else if (motion === 'pitch') {
      this._drawArrow(ctx, cx, cy - d, 0, -1, level(pace));
      this._drawArrow(ctx, cx, cy + d, 0, 1, level(-pace));
    } else {
      // Depth: a square frame centred on the target that grows as the head
      // should come closer.
      const half = d + 6 + 12 * pace;
      ctx.globalAlpha = active ? 0.35 + 0.65 * Math.abs(pace) : 0.6;
      ctx.lineWidth = 2;
      ctx.strokeRect(cx - half, cy - half, 2 * half, 2 * half);
    }
    ctx.globalAlpha = 1;
  }

  _drawArrow(ctx, x, y, dx, dy, alpha) {
    const len = 26;
    const head = 10;
    const px = -dy;
    const py = dx;
    const tipX = x + (dx * len) / 2;
    const tipY = y + (dy * len) / 2;
    const tailX = x - (dx * len) / 2;
    const tailY = y - (dy * len) / 2;
    const baseX = tipX - dx * head;
    const baseY = tipY - dy * head;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(tailX, tailY);
    ctx.lineTo(baseX, baseY);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(baseX + px * head * 0.8, baseY + py * head * 0.8);
    ctx.lineTo(baseX - px * head * 0.8, baseY - py * head * 0.8);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // One line of text near the target: below it, or above it near the bottom
  // edge, and never off the side of the screen.
  _drawTargetPrompt(ctx, text, cx, cy, W, H, ink, gap) {
    ctx.font = `20px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = ink;
    const half = ctx.measureText(text).width / 2 + 12;
    const off = this.plan.target.outerPx / 2 + gap + 14;
    const x = clamp(cx, half, Math.max(half, W - half));
    const y = cy + off + 16 > H ? cy - off : cy + off;
    ctx.fillText(text, x, y);
  }

  _wrap(ctx, text, maxWidth) {
    const lines = [];
    let line = '';
    for (const word of String(text).split(/\s+/)) {
      const trial = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(trial).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = trial;
      }
    }
    if (line) lines.push(line);
    return lines;
  }

  _drawInstruction(ctx, b, W, H, ink) {
    const size = clamp(Math.round(W / 58), 18, 28);
    const gap = Math.round(size * 1.5);
    ctx.font = `${size}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = ink;
    const lines = [];
    for (const sentence of b.text) {
      for (const l of this._wrap(ctx, sentence, W * 0.72)) lines.push(l);
      lines.push(null);
    }
    lines.pop();
    const footGap = Math.round(size * 2.2);
    const height = lines.reduce((h, l) => h + (l === null ? gap * 0.45 : gap), 0) + footGap;
    let y = H / 2 - height / 2 + gap / 2;
    for (const l of lines) {
      if (l === null) { y += gap * 0.45; continue; }
      ctx.fillText(l, W / 2, y);
      y += gap;
    }
    ctx.font = `${Math.round(size * 0.8)}px ${FONT}`;
    ctx.globalAlpha = 0.75;
    ctx.fillText(b.continueText, W / 2, y + footGap - gap);
    ctx.globalAlpha = 1;
  }

  // Rest and free blocks: a prompt and nothing to fixate. A free block may put
  // an arrow at the top centre, where a laptop has its camera.
  _drawScreenPrompt(ctx, b, tb, W, H, ink) {
    const size = clamp(Math.round(W / 58), 18, 28);
    ctx.font = `${size}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = ink;
    ctx.strokeStyle = ink;
    if (b.arrow === 'up') {
      const top = 14;
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(W / 2, top + 64);
      ctx.lineTo(W / 2, top + 18);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(W / 2, top);
      ctx.lineTo(W / 2 - 14, top + 22);
      ctx.lineTo(W / 2 + 14, top + 22);
      ctx.closePath();
      ctx.fill();
      if (b.prompt) ctx.fillText(b.prompt, W / 2, top + 64 + size * 1.4);
      return;
    }
    if (b.prompt) {
      const lines = this._wrap(ctx, b.prompt, W * 0.72);
      const gap = Math.round(size * 1.5);
      let y = H / 2 - ((lines.length - 1) * gap) / 2;
      for (const l of lines) {
        ctx.fillText(l, W / 2, y);
        y += gap;
      }
      if (b.countdown) {
        const left = Math.max(0, Math.ceil((b.durationMs - tb) / 1000));
        ctx.globalAlpha = 0.75;
        ctx.fillText(String(left), W / 2, y + gap * 0.4);
        ctx.globalAlpha = 1;
      }
    }
  }
}
