// Centre-out reaching with enforced fixation, without the page: the screen
// geometry, the trial list, the trial state machine, the fixation rule and
// the data. task.js feeds it mouse movement, gaze points, keys and the time,
// and draws what view() says. Nothing here touches the document, so the whole
// task can be run on made-up input (app/src/reach/test).
//
// The trial follows OnPoint (Tsay, Lee, Ivry and Avraham 2021): the cursor is
// brought into a start ring in the middle, held there for 500 ms, a target
// appears on a ring around it, the hand moves through it, the cursor freezes at
// the target distance for 100 ms, and after another second it reappears near the
// middle. Everything is drawn about twice OnPoint's size: the circles and the cursor
// twice, the target distance 1.8 times (twice would be off the screen); the mouse
// moves the cursor 1.8 times as far, so the reach of the hand stays OnPoint's. Angles are in degrees, counter-clockwise from
// "right", as in OnPoint. Feedback is the hand ("veridical"), a fixed path
// next to the target whatever the hand does ("clamp"), or nothing ("none").
//
// Fixation. The start ring is the fixation mark. A trial starts only when the
// gaze point has rested on the mark through the hold, and that resting place
// is the trial's own zero. From target onset to the end of the feedback the
// trial is stopped and repeated later in the same cycle when
//   - the gaze point (median of the last seven trusted points) has gone further
//     from that zero than the window, in any direction, and has stayed out for
//     100 ms (fixRule 'toward': only the part towards the target counts), and no
//     blink follows within 120 ms, or
//   - no face has been seen for 0.6 s, or the eyes stay shut for 1.5 s.
// Points during a blink and 150 ms either side are not trusted. A blink is an
// eyelid figure of 0.5 or more (Fovea's tracker), or with saccade.js a frame
// weight under 0.2: on the two recorded sessions 98-100% of frames with the lids
// half shut or more scored under 0.2, open eyes 0.36 to 0.48. The tracker
// answers about a tenth of a second late, so a trial stays open to this rule
// until every picture taken during it, and for 150 ms after it, has been answered.
// Set on three recordings of one person (lab/experiments/reach_fixation_rules.py):
// with a window of 0.6 of the target distance none of 105 steady fixations was
// stopped, and all 55 looks as far as the target were caught, as were glances of
// 200 ms (OnPoint's target distance, a quarter of the screen height: the limits
// below are fractions of it, and were not enlarged with the game). The 'toward' rule saw only 4 in 10 looks when the target could be in any
// of the eight directions. The space bar check lets the gaze point be a little off the
// middle (0.6 of that distance), as a webcam tracker is; from then on the
// task measures from where the gaze point landed, not from the middle itself.
// Blind field (for cortically blind participants): with config.field (RH, LH: right or left hemianopia; RUQ, LUQ,
// RLQ, LLQ: a quadrantanopia) the targets are half in the blind field and half at their mirror places across the
// vertical meridian, none on the meridians (22.5 degrees of polar angle away at least) unless config.meridian adds
// them, and a beep says when a target has appeared. With config.view (px per cm, viewing distance) and eccDeg the
// target distance, the sizes and the fixation window are set in degrees of visual angle.
// Rest breaks come every breakEveryMs, and every recalEveryMs a break has the dots again (drift).
// Before the reaches there are two practice parts, with the gaze point shown: the
// participant looks at each of the eight targets (a check that the tracker sees it),
// and then keeps the eyes on the middle while they appear.
// Times are milliseconds on the page clock (performance.now()).

export const DEFAULTS = {
  targets: [0, 45, 90, 135, 180, 225, 270, 315],
  blocks: [
    { name: 'baseline', feedback: 'veridical', cycles: 3 },
    { name: 'clamp', feedback: 'clamp', cycles: 20 },
    { name: 'aftereffect', feedback: 'none', cycles: 3 },
  ],
  clampDeg: 15,          // size of the clamp
  clampSign: 0,          // 1 counter-clockwise, -1 clockwise, 0 drawn at random
  holdMs: 500, feedbackMs: 100, itiMs: 1000, tooSlowMs: 300, tooSlowShowMs: 1500, abortShowMs: 1500,
  noMoveMs: 5000, maxMoveMs: 4000, searchHintMs: 4000, lookHintMs: 1500, driftAfterMs: 6000,
  fixWindow: 0.6,        // fixation window during a trial, as a fraction of a quarter of the screen height (OnPoint's target distance), like the other gaze limits
  fixRule: 'any',        // 'any': a shift of the gaze point in any direction stops a trial; 'toward': only a shift towards the target
  sustainMs: 100,        // how long the gaze point has to stay out of the window
  enforce: true,         // false: fixation is measured and stored but never stops a trial
  medianN: 7, maxAgeMs: 350, minSamples: 3, confirmMs: 120, postMs: 150, closeMs: 750,
  blinkThreshold: 0.5, minWeight: 0.2, blinkPadMs: 150, lostMs: 600, closedMs: 1500, minHold: 4,
  holdWindow: 0.5, holdMaxSpread: 0.25, // the hold: the gaze point rests this close to the zero, and scatters this little
  // the space bar check: the gaze point of the last second is this close to the middle and scatters this little; failsBeforeRecal failures in a row ask for the dots again
  driftRate: 0.15, driftCap: 0.5, driftMeasureMs: 1000, driftMaxOffset: 0.6, driftMaxSpread: 0.3, failsBeforeRecal: 3,
  // practice: a target counts as looked at once the gaze point is nearest to it of the eight and over half way out for
  // lookDwellMs (given up after lookMaxMs); then it stays green for foundMs. lookNeed: how many of the eight pass the check.
  lookDwellMs: 300, lookMaxMs: 4000, foundMs: 500, lookNeed: 0.75, lookGlideMs: 0,
  // then each target is shown for stayMs with the eyes to stay on the middle, stayTries times at most, stayGapMs after it
  stayMs: 1500, stayGapMs: 800, stayTries: 3,
  // maxRecalibrations: how often the task may ask for the dots again (0: never; the zero is then taken from the
  // space bar check after failsBeforeRecal tries). giveUp: with no dots left, eyes not seen at the space bar check
  // end the task (true) or the participant is asked again (false).
  abortsBeforeReminder: 4, maxAttempts: 8, maxRecalibrations: 4, giveUp: true,
  // blind field and degrees (see the top): field null | 'RH' | 'LH' | 'RUQ' | 'LUQ' | 'RLQ' | 'LLQ'; fields: target angle -> 'blind' | 'seen' | 'meridian'
  field: null, fields: null, meridian: false, sparingDeg: 0, view: null, eccDeg: null, sizeDeg: 2, windowDeg: 3, goBeep: false,
  // distanceCheck: the page measures the viewing distance again before a planned calibration (said on the rest screen)
  distanceCheck: false,
  breakEveryMs: 5 * 60000, recalEveryMs: 10 * 60000, // a rest break after this long; the dots again at a break after this long (0: never)
  colors: { background: '#000000', start: '#ffffff', target: '#0000ff', cursor: '#ffffff', text: '#ffffff', warn: '#ff0000', gaze: '#ffcc00', found: '#00c000' },
};

export function mulberry32(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// unit is OnPoint's target distance, a quarter of the screen height: the gaze limits are fractions of it. The game
// is drawn larger: circles and cursor twice, the target distance as far as fits (1.8 times), and the cursor moves
// gain times as far as the mouse, so the hand's own reach keeps its size and its time.
// In degrees (cfg.view and cfg.eccDeg): the target distance, the target and ring size and the fixation window are
// set in degrees of visual angle at the middle of the screen (unit is then the window over fixWindow, so every gaze
// limit keeps its proportion to the window); the hand's reach stays OnPoint's. fits: every target is on the screen.
export function geometry(W, H, cfg = {}) {
  const hand = Math.min(W, H) / 4; const v = cfg.view;
  const base = { W, H, cx: W / 2, cy: H / 2, font: Math.round(H / 25) };
  let g;
  if (v && v.pxPerCm > 0 && v.distCm > 0 && cfg.eccDeg > 0) {
    const px = (deg) => v.distCm * Math.tan(deg * Math.PI / 180) * v.pxPerCm;
    const dist = px(cfg.eccDeg); const r = Math.max(6, Math.round(px((cfg.sizeDeg || 2) / 2)));
    g = { ...base, unit: px(cfg.windowDeg || 3) / (cfg.fixWindow || 0.6), dist, gain: dist / hand, startR: r, targetR: r, cursorR: Math.max(4, Math.round(r * 5.25 / 9)), pxPerDeg: px(1), degrees: true };
  } else {
    const unit = hand; const dist = 1.8 * unit; const r = Math.round(unit * 9 / 80);
    g = { ...base, unit, dist, gain: dist / unit, startR: r, targetR: r, cursorR: Math.round(unit * 5.25 / 80), degrees: false };
  }
  g.maxDist = maxDistance(g, cfg.targets || DEFAULTS.targets); g.fits = g.dist <= g.maxDist;
  return g;
}

// The largest target distance at which every target is on the screen with 8 px to spare.
export function maxDistance(g, angles) {
  let m = Infinity;
  for (const a of angles) {
    const c = Math.abs(Math.cos(a * Math.PI / 180)); const s = Math.abs(Math.sin(a * Math.PI / 180));
    if (c > 1e-9) m = Math.min(m, (g.W / 2 - g.targetR - 8) / c);
    if (s > 1e-9) m = Math.min(m, (g.H / 2 - g.targetR - 8) / s);
  }
  return m;
}

// The targets for a blind field: half in it, half at the mirror places in the seen field (across the vertical
// meridian), 22.5 degrees of polar angle from every meridian; meridian: also the vertical meridian (border) targets.
export function targetSet(field, meridian = false) {
  if (!field) return { targets: [...DEFAULTS.targets], fields: null };
  if (!['RH', 'LH', 'RUQ', 'LUQ', 'RLQ', 'LLQ'].includes(field)) throw new Error(`unknown field ${field}`);
  const norm = (a) => ((a % 360) + 360) % 360;
  const hemi = field.length === 2; const upper = field[1] === 'U';
  let blind = hemi ? [22.5, 67.5, -22.5, -67.5] : upper ? [22.5, 45, 67.5] : [-22.5, -45, -67.5];
  if (field[0] === 'L') blind = blind.map((a) => 180 - a);
  blind = blind.map(norm);
  const fields = {};
  for (const a of blind) { fields[a] = 'blind'; fields[norm(180 - a)] = 'seen'; }
  if (meridian) for (const a of hemi ? [90, 270] : [upper ? 90 : 270]) fields[a] = 'meridian';
  return { targets: Object.keys(fields).map(Number).sort((a, b) => a - b), fields };
}

export function buildTrials(cfg, rnd) {
  const list = []; let cycle = 0;
  cfg.blocks.forEach((b, bi) => {
    for (let c = 0; c < b.cycles; c++) {
      const order = [...cfg.targets];
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      for (const a of order) list.push({ block: bi, blockName: b.name, cycle, target: a, field: cfg.fields ? (cfg.fields[a] ?? null) : null, feedback: b.feedback, clamp: b.feedback === 'clamp' ? (b.clampDeg ?? cfg.clampDeg) * cfg.clampSign : 0 });
      cycle++;
    }
  });
  return list;
}

const median = (a) => { const b = [...a].sort((x, y) => x - y); const n = b.length; return n % 2 ? b[n >> 1] : (b[n / 2 - 1] + b[n / 2]) / 2; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrap180 = (d) => { let a = ((d + 180) % 360 + 360) % 360 - 180; if (a === -180) a = 180; return a; };
const r1 = (v) => Math.round(v * 10) / 10;
// The median of the numbers in a list (others left out), to 0.1; null when there are none.
function medianOf(list) {
  const v = list.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? r1(v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
}

// The gaze points of the last seconds and which of them can be trusted.
// x, y are px from the fixation mark (x to the right, y down), as the tracker
// gave them. t is when the picture was taken, at is when its answer arrived.
export class Fixation {
  constructor(o) { this.o = o; this.reset(); }
  reset() { this.buf = []; this.lastSeenAt = null; this.lastValidAt = null; this.lastBlinkAt = -Infinity; this.newestT = -Infinity; }
  push(s) {
    const o = this.o;
    const seen = !!s.face;
    // A blink: Fovea's eyelid figure, or saccade.js's frame weight, which falls under 0.2 with the lids coming down.
    const blinking = (typeof s.blink === 'number' && s.blink >= o.blinkThreshold) || (typeof s.weight === 'number' && s.weight < o.minWeight);
    if (seen) this.lastSeenAt = s.at;
    if (blinking) {
      this.lastBlinkAt = s.at;
      // The lids were already coming down: the points just before are not trusted either.
      for (let i = this.buf.length - 1; i >= 0 && s.at - this.buf[i].at <= o.blinkPadMs; i--) this.buf[i].ok = false;
    }
    const ok = seen && !blinking && Number.isFinite(s.x) && Number.isFinite(s.y) && s.at - this.lastBlinkAt > o.blinkPadMs;
    if (ok) this.lastValidAt = s.at;
    this.buf.push({ t: s.t, at: s.at, x: ok ? s.x : (Number.isFinite(s.x) ? s.x : null), y: ok ? s.y : (Number.isFinite(s.y) ? s.y : null), ok, face: seen, blink: typeof s.blink === 'number' ? s.blink : null, weight: typeof s.weight === 'number' ? s.weight : null, d: Number.isFinite(s.dist) ? s.dist : null });
    if (s.t > this.newestT) this.newestT = s.t;
    while (this.buf.length && s.at - this.buf[0].at > 9000) this.buf.shift();
  }
  // Median of the last few trusted points taken up to tCap, or null when there are too few.
  medianAt(tCap = Infinity) {
    const o = this.o; const xs = []; const ys = []; let newest = null;
    for (let i = this.buf.length - 1; i >= 0 && xs.length < o.medianN; i--) {
      const b = this.buf[i];
      if (b.t > tCap) continue;
      if (newest === null) newest = b.t;
      if (newest - b.t > o.maxAgeMs) break;
      if (b.ok) { xs.push(b.x); ys.push(b.y); }
    }
    if (xs.length < o.minSamples) return null;
    return { x: median(xs), y: median(ys), n: xs.length };
  }
  // How many answers arrived in the last ms, and how many of them found a face.
  count(at, ms) {
    let frames = 0; let face = 0;
    for (let i = this.buf.length - 1; i >= 0 && at - this.buf[i].at <= ms; i--) { frames++; if (this.buf[i].face) face++; }
    return { frames, face };
  }
  // The trusted points whose answers arrived in the last ms: where they sit and how far they scatter.
  // any: every point with a face and a gaze point, trusted or not.
  over(at, ms, any = false) {
    const xs = []; const ys = [];
    for (let i = this.buf.length - 1; i >= 0 && at - this.buf[i].at <= ms; i--) {
      const b = this.buf[i];
      if (b.ok || (any && b.face && b.x !== null && b.y !== null)) { xs.push(b.x); ys.push(b.y); }
    }
    if (!xs.length) return { n: 0, x: null, y: null, spread: null };
    const x = median(xs); const y = median(ys);
    return { n: xs.length, x, y, spread: median(xs.map((v, i) => Math.hypot(v - x, ys[i] - y))) };
  }
}

const WORDS = {
  fix_away: 'Keep your eyes on the middle circle',
  fix_lost: 'The camera could not see your eyes. Face the screen',
  eyes_closed: 'Keep your eyes open',
  no_move: 'Start moving as soon as the target appears',
  no_move_beep: 'Start moving as soon as you hear the beep',
  no_reach: 'Move all the way out, past the target',
};
const LOOK = 'Look at the middle circle and press the space bar.';
const CHECK_NOTES = {
  nopictures: 'The camera has stopped. Close any other program that uses the camera, then press the space bar again.',
  noface: 'The camera cannot see your face. Sit facing the screen, then press the space bar again.',
  unseen: 'The camera could not see your eyes well. Face the screen, keep your eyes open, and press the space bar again.',
  unsteady: 'Keep your head still, look at the middle circle, and press the space bar again.',
  away: 'Your eyes did not seem to be on the middle circle. Look at it and press the space bar again.',
};

export class ReachCore {
  constructor({ width, height, config = {}, seed = null, now = 0 }) {
    this.cfg = { ...DEFAULTS, ...config, colors: { ...DEFAULTS.colors, ...(config.colors || {}) } };
    this.seed = seed === null ? (Math.random() * 2 ** 31) | 0 : seed;
    this.rnd = mulberry32(this.seed);
    if (this.cfg.clampSign !== 1 && this.cfg.clampSign !== -1) this.cfg.clampSign = this.rnd() < 0.5 ? 1 : -1;
    this.g = geometry(width, height, this.cfg);
    this.win = this.cfg.fixWindow * this.g.unit;
    this.fix = new Fixation(this.cfg);
    this.queue = buildTrials(this.cfg, this.rnd).map((t, i) => ({ ...t, index: i, attempts: 0 }));
    this.planned = this.queue.length;
    this.block = -1; this.tr = null; this.closing = null;
    this.trials = []; this.events = []; this.sounds = []; this.request = null;
    this.hand = { x: this.g.cx, y: this.g.cy }; this.handAt = now;
    this.off = { x: 0, y: 0 }; this.offRef = { x: 0, y: 0 };
    this.t0 = now; this.done = 0; this.attempt = 0;
    this.consecAborts = 0; this.driftFails = 0; this.recals = 0; this.wantDrift = false; this.forcedZero = null;
    this.check = null; this.lookRuns = []; this.stayRun = null; this.prac = null;
    this.breakAt = now; this.calAt = now; this.restRecal = false; this.recalWhy = null;
    this._screen('welcome', now);
  }

  // The window changed size: the layout follows. An open trial is put back.
  resize(width, height, at = 0) {
    if (this.g && this.g.W === width && this.g.H === height) return;
    const old = this.g;
    this.g = geometry(width, height, this.cfg); this.win = this.cfg.fixWindow * this.g.unit;
    if (old) {
      this.hand.x += this.g.cx - old.cx; this.hand.y += this.g.cy - old.cy;
      this.events.push({ t: Math.round(at - this.t0), type: 'resize', width, height });
      if (this.tr && this.tr.tTarget !== undefined) this._drop('resized', at);
    }
  }

  // ---- input

  key(k, at) {
    if (this.phase !== 'screen') return;
    const s = this.screen;
    if (k === 'c' && this.cfg.maxRecalibrations > 0 && s.kind !== 'done' && s.kind !== 'failed' && s.kind !== 'paused') { this._askRecalibration(at, 'key'); return; }
    if (k !== ' ') return;
    if (s.kind === 'recal') { this._askRecalibration(at, 'screen'); return; }
    if (s.kind === 'small' && !this.g.fits) return;
    if (s.kind === 'rest' && this.restRecal) { if (!this.closing) this._askRecalibration(at, 'scheduled'); return; }
    if (s.kind === 'done' || s.kind === 'failed' || s.kind === 'paused') return;
    this.phase = 'measure'; this.measureAt = at;
  }

  move(dx, dy, at) {
    const g = this.g; const h = this.hand;
    const px = h.x; const py = h.y; const pt = this.handAt;
    h.x = clamp(h.x + g.gain * dx, g.cursorR, g.W - g.cursorR); h.y = clamp(h.y + g.gain * dy, g.cursorR, g.H - g.cursorR);
    this.handAt = at;
    const r = Math.hypot(h.x - g.cx, h.y - g.cy);
    const tr = this.tr;
    if (this.phase === 'search') {
      if (r <= g.startR) { this.phase = 'hold'; this.holdAt = at; this.holdBadAt = null; }
    } else if (this.phase === 'hold') {
      if (r > g.startR) this.phase = 'search';
    } else if (this.phase === 'target') {
      this._path(tr, at);
      if (r > g.startR) { this.phase = 'moving'; tr.rt = at - tr.tTarget; tr.moveAt = at; }
    } else if (this.phase === 'moving') {
      this._path(tr, at);
      if (r >= g.dist) {
        // Where the hand crossed the target distance, between the last two mouse positions.
        const r0 = Math.hypot(px - g.cx, py - g.cy);
        const f = r > r0 ? clamp((g.dist - r0) / (r - r0), 0, 1) : 1;
        const x = px + f * (h.x - px); const y = py + f * (h.y - py);
        tr.mt = pt + f * (at - pt) - tr.moveAt;
        tr.handAngle = (Math.atan2(g.cy - y, x - g.cx) * 180 / Math.PI + 360) % 360;
        tr.handRel = wrap180(tr.handAngle - tr.plan.target);
        tr.cursorAngle = tr.plan.feedback === 'veridical' ? tr.handAngle : tr.plan.feedback === 'clamp' ? ((tr.plan.target + tr.plan.clamp) % 360 + 360) % 360 : null;
        this.phase = 'feedback'; this.fbAt = at; this.sounds.push('done');
      }
    }
  }

  // A gaze answer. x, y in px of the window (null when there is none), blink 0 to 1 (eyelid) or weight 0 to 1 (saccade.js), face found or not.
  gaze(s) {
    const g = this.g;
    this.fix.push({ t: s.t, at: s.at, x: Number.isFinite(s.x) ? s.x - g.cx : null, y: Number.isFinite(s.y) ? s.y - g.cy : null, blink: s.blink, weight: s.weight, face: s.face, dist: s.dist });
    if (this.tr && this.tr.tTarget !== undefined) this._watch(this.tr, s.at);
    if (this.closing) this._close(s.at);
  }

  tick(at) {
    const cfg = this.cfg; const tr = this.tr;
    if (this.phase === 'measure') { if (at - this.measureAt >= cfg.driftMeasureMs) this._measured(at); }
    else if (this.phase === 'look') this._look(at);
    else if (this.phase === 'stay') this._stay(at);
    else if (this.phase === 'hold') this._hold(at);
    else if (this.phase === 'target') { if (at - tr.tTarget > cfg.noMoveMs) this._abort('no_move', at, tr); else this._lost(at); }
    else if (this.phase === 'moving') { if (at - tr.moveAt > cfg.maxMoveMs) this._abort('no_reach', at, tr); else this._lost(at); }
    else if (this.phase === 'feedback') { this._lost(at); if (this.phase === 'feedback' && at - this.fbAt >= cfg.feedbackMs) this._endReach(at); }
    else if (this.phase === 'iti') { if (at - this.itiAt >= cfg.itiMs) this._next(at); }
    else if (this.phase === 'slow') { if (at - this.msgAt >= cfg.tooSlowShowMs) this._next(at); }
    else if (this.phase === 'abort') { if (at - this.msgAt >= cfg.abortShowMs) this._next(at); }
    if (this.tr && this.tr.tTarget !== undefined) this._watch(this.tr, at);
    if (this.closing) this._close(at);
  }

  // The pointer was let go (Escape, another window). An open trial is put back.
  pause(at) {
    if (this.phase === 'screen' && (this.screen.kind === 'paused' || this.screen.kind === 'done' || this.screen.kind === 'failed')) return;
    if (this.tr) this._drop('paused', at);
    this.pausedFrom = this.phase === 'screen' || this.phase === 'measure' || this.phase === 'look' || this.phase === 'stay' ? this.screen : null;
    this.events.push({ t: Math.round(at - this.t0), type: 'pause' });
    this.phase = 'screen'; this.screen = { kind: 'paused', lines: ['Paused.'], prompt: 'Click to continue.' };
  }
  // A new viewing distance (measured again at a planned calibration, with the task closed): the layout is drawn for it.
  setView(view, at = 0) {
    this.cfg.view = view; const old = this.g;
    this.g = geometry(old.W, old.H, this.cfg); this.win = this.cfg.fixWindow * this.g.unit;
    this.hand = { x: this.g.cx, y: this.g.cy };
    this.events.push({ t: Math.round(at - this.t0), type: 'view', distCm: r1(view.distCm), pxPerDeg: this.g.pxPerDeg ? r1(this.g.pxPerDeg) : null });
  }
  resume(at) {
    if (this.phase !== 'screen' || this.screen.kind !== 'paused') return;
    if (this.pausedFrom) { this.screen = this.pausedFrom; this.pausedFrom = null; } else this._next(at);
  }

  // The page has calibrated again.
  recalibrated(at) {
    this.fix.reset(); this.off = { x: 0, y: 0 }; this.offRef = { x: 0, y: 0 }; this.forcedZero = null; this.driftFails = 0; this.recals++;
    this.events.push({ t: Math.round(at - this.t0), type: 'recalibrated' });
    this.request = null; this.calAt = at; this.breakAt = at; this.restRecal = false;
    this._screen(!(this.check && this.check.passed) ? 'welcomeAgain' : !this.stayRun ? 'stay' : this.queue.length && this.queue[0].block !== this.block ? 'block' : 'drift', at);
  }

  takeSounds() { const s = this.sounds; this.sounds = []; return s; }
  takeRequest() { const r = this.request; this.request = null; return r; }

  // ---- screens

  _screen(kind, at, note = null) {
    const b = this.queue.length ? this.cfg.blocks[this.queue[0].block] : null;
    const nBlocks = this.cfg.blocks.length;
    let lines = []; let prompt = LOOK;
    const blindNote = this.cfg.goBeep ? ['A beep means a target has appeared. You may not see some targets: then move to where you think it is, or guess.'] : [];
    if (kind === 'welcome' || kind === 'welcomeAgain') {
      lines = ['First, a short practice for your eyes.', this.cfg.lookGlideMs ? 'A blue target will move out from the middle circle. Follow it with your eyes and keep looking at it.' : 'A blue target will appear. Look at it.', 'A yellow ring shows where the camera thinks you are looking. The target turns green when your eyes reach it.'];
    } else if (kind === 'stay') {
      lines = ['Now do NOT look at the targets.', 'Keep your eyes on the middle circle, even when a target appears.' + (this.cfg.goBeep ? ' You will hear a beep each time. You may not see every target.' : ''), 'The yellow ring should stay on the middle circle.'];
    } else if (kind === 'block') {
      const head = `Part ${this.queue[0].block + 1} of ${nBlocks}`;
      const eyes = 'Keep your eyes on the middle circle the whole time. If they move away, that try is done again later.';
      // The first part says how a trial starts and that the eyes are still followed, whatever its feedback.
      const first = this.done === 0; const now = first ? '' : 'From now on ';
      const start = first ? ['Move the white dot into the middle circle and hold it there until a blue target appears.'] : [];
      const ring = first ? ['The yellow ring is gone now, but the camera still follows your eyes.'] : [];
      if (b.feedback === 'veridical') lines = [head, ...(first ? start : ['The white dot follows your hand again.']), ...blindNote, 'Move the mouse quickly, straight out through the target.', eyes, ...ring];
      else if (b.feedback === 'clamp') lines = [head, ...start, `${now ? 'From now on the' : 'The'} white dot does not follow your hand. It always goes off to one side.`, 'Ignore the white dot. Move your hand quickly, straight out through the blue target.', ...blindNote, eyes, ...ring];
      else lines = [head, ...start, `${now ? 'From now on the' : 'The'} white dot is hidden while you move.`, 'Move your hand quickly, straight out through the blue target.', ...blindNote, eyes, ...ring];
      if (this.done > 0) lines.splice(1, 0, 'You can rest for a moment before you go on.');
    } else if (kind === 'small') {
      lines = ['The window is too small to show all the targets.']; prompt = 'Press the space bar to go back to full screen.';
    } else if (kind === 'rest') {
      lines = ['Time for a short rest. Rest your eyes and your hand.', this.restRecal ? `Then ${this.cfg.distanceCheck ? 'the distance check and ' : ''}the dots come once more, to keep the eye tracking accurate. Try to keep your head where it is.` : 'Try to keep your head where it is.'];
      if (this.restRecal) prompt = 'Press the space bar when you are ready.';
    } else if (kind === 'drift') {
      lines = ['Keep your eyes on the middle circle while you move.'];
    } else if (kind === 'recal') {
      lines = ['The eye tracking has to be set up again. It takes about half a minute: follow the dot with your eyes.']; prompt = 'Press the space bar.';
    } else if (kind === 'done') {
      lines = ['Finished. Thank you.']; prompt = null;
    } else if (kind === 'failed') {
      lines = ['The eye tracking is not working well enough on this computer, so the task has to stop here.', 'Thank you.']; prompt = null;
    }
    this.phase = 'screen'; this.screen = { kind, lines, prompt, note };
    if (at !== undefined) this.events.push({ t: Math.round(at - this.t0), type: 'screen', kind });
  }

  _askRecalibration(at, why) {
    this.recalWhy = why;
    this.events.push({ t: Math.round(at - this.t0), type: 'recalibration_asked', why });
    this.request = 'recalibrate';
    this.screen = { kind: 'recal', lines: ['One moment.'], prompt: null, note: null };
  }

  // The space bar was pressed with the eyes on the mark: where does the tracker put them?
  _measured(at) {
    const cfg = this.cfg; const g = this.g; const s = this.screen;
    const f = this.fix.over(at, cfg.driftMeasureMs - 100);
    // Off the middle by more than driftMaxOffset: measured from the middle, or from a zero taken after failed tries.
    const ref = this.forcedZero || { x: 0, y: 0 };
    const c = this.fix.count(at, cfg.driftMeasureMs - 100);
    const why = f.n < cfg.minHold ? (c.frames < 2 ? 'nopictures' : c.face < cfg.minHold ? 'noface' : 'unseen') : f.spread > cfg.driftMaxSpread * g.unit ? 'unsteady' : Math.hypot(f.x - ref.x, f.y - ref.y) > cfg.driftMaxOffset * g.unit ? 'away' : null;
    const ok = !why;
    this.events.push({ t: Math.round(at - this.t0), type: 'drift_check', ok, why, n: f.n, frames: c.frames, face: c.face, x: f.x === null ? null : r1(f.x), y: f.y === null ? null : r1(f.y), spread: f.spread === null ? null : r1(f.spread) });
    if (!ok) {
      this.driftFails++;
      if (this.driftFails >= cfg.failsBeforeRecal && this.recals < cfg.maxRecalibrations) { this.driftFails = 0; this._screen('recal', at); return; }
      if (this.driftFails >= cfg.failsBeforeRecal) {
        // Calibrated again as often as allowed. A steady gaze point in an odd place is taken as the zero (any
        // gaze point when giveUp is off); no steady gaze point at all means the tracker does not work here, and the
        // task ends, or with giveUp off the participant is asked again.
        this.driftFails = 0;
        if (f.n >= cfg.minHold && (f.spread <= cfg.driftMaxSpread * g.unit || !cfg.giveUp)) { this.events.push({ t: Math.round(at - this.t0), type: 'drift_check_forced' }); this.off = { x: f.x, y: f.y }; this.offRef = { x: f.x, y: f.y }; this.forcedZero = { x: f.x, y: f.y }; }
        else if (!cfg.giveUp) {
          // The face is there but its points were not trusted (taken for blinks): the points are used as they are.
          const a = this.fix.over(at, cfg.driftMeasureMs - 100, true);
          if (a.n < cfg.minHold) { this.phase = 'screen'; this.screen = { ...s, note: CHECK_NOTES[why] }; return; }
          this.events.push({ t: Math.round(at - this.t0), type: 'drift_check_forced', untrusted: true, n: a.n });
          this.off = { x: a.x, y: a.y }; this.offRef = { x: a.x, y: a.y }; this.forcedZero = { x: a.x, y: a.y };
        }
        else { this.failed = true; this.events.push({ t: Math.round(at - this.t0), type: 'tracking_failed' }); this._screen('failed', at); return; }
      } else { this.phase = 'screen'; this.screen = { ...s, note: CHECK_NOTES[why] }; return; }
    } else { this.driftFails = 0; this.off = { x: f.x, y: f.y }; this.offRef = { x: f.x, y: f.y }; }
    this.consecAborts = 0; this.wantDrift = false;
    if (s.kind === 'welcome' || s.kind === 'welcomeAgain') { this._practice('look', at); return; }
    if (s.kind === 'stay') { this._practice('stay', at); return; }
    if (s.kind === 'block') this.block = this.queue[0].block;
    if (s.kind === 'block' || s.kind === 'rest') this.breakAt = at;
    this._next(at);
  }

  // ---- practice, with the gaze point shown

  _practice(kind, at) {
    const order = [...this.cfg.targets];
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(this.rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    this.prac = { order, i: 0, attempt: 1, at, sub: 'on', rows: [] };
    this.phase = kind;
    if (kind === 'stay') this._stayTarget(at);
  }

  // The eyes go to each target: does the gaze point get there?
  _look(at) {
    const cfg = this.cfg; const g = this.g; const p = this.prac; const a = p.order[p.i];
    const from = (f) => { // the gaze point from the middle, as shown: how far out and how far off the target's direction
      const dx = f.x - this.off.x; const dy = f.y - this.off.y; const t = a * Math.PI / 180;
      return { dx, dy, moved: Math.hypot(dx, dy), dir: wrap180(Math.atan2(-dy, dx) * 180 / Math.PI - a), error: Math.hypot(dx - g.dist * Math.cos(t), dy + g.dist * Math.sin(t)) };
    };
    if (p.sub === 'on') {
      const m = this._gazeNow(at); const k = m ? from(m) : null;
      const there = k && k.moved > g.dist / 2 && Math.abs(k.dir) <= this._lookTolerance();
      if (!there) p.inAt = null; else if (p.inAt === null || p.inAt === undefined) p.inAt = at;
      if (there && at - p.inAt >= cfg.lookDwellMs) { p.sub = 'found'; p.foundAt = at; p.took = p.inAt - p.at; this.sounds.push('done'); return; }
      if (at - p.at < cfg.lookMaxMs) return;
    } else if (at - p.foundAt < cfg.foundMs) return;
    const f = this.fix.over(at, cfg.foundMs); const k = f.n ? from(f) : null; const seen = p.sub === 'found';
    p.rows.push({ angle: a, field: cfg.fields ? (cfg.fields[a] ?? null) : null, seen, tookMs: seen ? Math.round(p.took) : null, n: f.n, dx: k ? r1(k.dx) : null, dy: k ? r1(k.dy) : null, movedPx: k ? r1(k.moved) : null, directionError: k ? r1(k.dir) : null, errorPx: k ? r1(k.error) : null });
    p.i++; p.sub = 'on'; p.at = at; p.inAt = null;
    if (p.i < p.order.length) return;
    const seenN = p.rows.filter((r) => r.seen).length;
    const need = Math.ceil(cfg.lookNeed * p.order.length);
    this.check = { t: Math.round(at - this.t0), targetDistancePx: r1(g.dist), zero: { x: r1(this.off.x), y: r1(this.off.y) }, rows: p.rows, seen: seenN, needed: need, passed: seenN >= need };
    this.lookRuns.push(this.check); this.prac = null;
    this.events.push({ t: this.check.t, type: 'look_check', passed: this.check.passed, seen: seenN });
    if (!this.check.passed && this.recals < cfg.maxRecalibrations) this._screen('recal', at); else this._screen('stay', at);
  }

  // How far off a target's direction the gaze point may be and still count as on it: half the smallest gap between
  // targets, and never less than 22.5 degrees (half the gap of eight).
  _lookTolerance() {
    const a = [...this.cfg.targets].sort((x, y) => x - y); let gap = 360;
    for (let i = 0; i < a.length; i++) gap = Math.min(gap, ((a[(i + 1) % a.length] - a[i]) + 360) % 360 || 360);
    return Math.max(22.5, gap / 2);
  }

  // The eyes stay on the middle while each target shows; the rule of the reaches decides. A look away is told, and
  // the target comes again.
  _stayTarget(at) {
    const p = this.prac; p.at = at; p.sub = 'on';
    if (this.cfg.goBeep) this.sounds.push('go');
    p.tr = { plan: { target: p.order[p.i] }, tTarget: at, base: { ...this.off }, cand: null, outAt: null, evalT: -Infinity, maxDev: 0, maxToward: 0 };
  }

  _stay(at) {
    const cfg = this.cfg; const p = this.prac; const tr = p.tr;
    if (p.sub === 'told') { if (at - p.toldAt >= cfg.abortShowMs) this._stayTarget(at); return; }
    const broke = this._broke(tr, at);
    if (p.sub === 'on' && at - p.at >= cfg.stayMs) { p.sub = 'gap'; tr.tEnd = at; }
    if (!broke && (p.sub !== 'gap' || at - tr.tEnd < cfg.stayGapMs || tr.cand)) return;
    const n = this.fix.buf.filter((b) => b.ok && b.t >= tr.tTarget && b.t <= (tr.tEnd ?? at)).length;
    const held = !broke && n >= cfg.minSamples;
    p.rows.push({ angle: p.order[p.i], field: cfg.fields ? (cfg.fields[p.order[p.i]] ?? null) : null, attempt: p.attempt, held, points: n, maxDevPx: r1(tr.maxDev), breakAtMs: broke ? Math.round(tr.cand.from - tr.tTarget) : null });
    if (!held) {
      this.sounds.push('abort'); this.message = { text: n >= cfg.minSamples ? WORDS.fix_away : WORDS.fix_lost, warn: true };
      if (p.attempt < cfg.stayTries) { p.attempt++; p.sub = 'told'; p.toldAt = at; return; }
    }
    p.i++; p.attempt = 1;
    if (p.i < p.order.length) { this._stayTarget(at); return; }
    this.stayRun = { t: Math.round(at - this.t0), windowPx: r1(this.win), rows: p.rows, held: p.rows.filter((r) => r.held).length, targets: p.order.length };
    this.events.push({ t: this.stayRun.t, type: 'stay_practice', held: this.stayRun.held });
    this.prac = null; this._next(at);
  }

  // The gaze point as it is now, or null when the last answer is old or cannot be trusted.
  _gazeNow(at) {
    const last = this.fix.buf[this.fix.buf.length - 1];
    return last && at - last.at < 500 ? this.fix.medianAt() : null;
  }

  // ---- trials

  _next(at) {
    if (!this.queue.length) {
      if (this.closing) { this.phase = 'wait'; return; }
      this._screen('done', at); this.events.push({ t: Math.round(at - this.t0), type: 'done' }); return;
    }
    if (!this.g.fits) { this._screen('small', at); return; } // the window was made smaller than the targets need
    const newBlock = this.queue[0].block !== this.block;
    const restDue = this.cfg.breakEveryMs > 0 && at - this.breakAt >= this.cfg.breakEveryMs;
    const recalDue = this.cfg.recalEveryMs > 0 && at - this.calAt >= this.cfg.recalEveryMs;
    if (recalDue && (newBlock || restDue)) { this.restRecal = true; this._screen('rest', at); return; }
    if (newBlock) { this._screen('block', at); return; }
    if (restDue) { this._screen('rest', at); return; }
    if (this.wantDrift) { this.wantDrift = false; this._screen('drift', at); return; }
    const g = this.g; const plan = this.queue.shift();
    plan.attempts++;
    this.tr = { plan, attempt: ++this.attempt, tStart: at, path: [] };
    // The cursor comes back near the middle, as in OnPoint: three to six start radii away.
    const a = this.rnd() * 2 * Math.PI; const d = g.startR * (3 + 3 * this.rnd());
    this.hand = { x: g.cx + d * Math.cos(a), y: g.cy + d * Math.sin(a) };
    this.phase = 'search';
  }

  _hold(at) {
    const cfg = this.cfg; const tr = this.tr;
    if (at - this.holdAt < cfg.holdMs) return;
    const f = this.fix.over(at, cfg.holdMs);
    const resting = f.n >= cfg.minHold && f.spread <= cfg.holdMaxSpread * this.g.unit && Math.hypot(f.x - this.off.x, f.y - this.off.y) <= cfg.holdWindow * this.g.unit;
    if (!resting && cfg.enforce) {
      if (this.holdBadAt === null) this.holdBadAt = at;
      if (at - this.holdBadAt > cfg.driftAfterMs) { // the mark is being looked at, by all appearances, and the tracker says otherwise
        tr.plan.attempts--; this.queue.unshift(tr.plan); this.tr = null; this.attempt--;
        this._screen('drift', at);
      }
      return;
    }
    tr.tTarget = at; tr.searchMs = at - tr.tStart;
    tr.base = resting ? { x: f.x, y: f.y, n: f.n, spread: f.spread } : null;
    tr.off = { ...this.off }; tr.cand = null; tr.outAt = null; tr.evalT = -Infinity; tr.maxDev = 0; tr.maxToward = 0;
    if (resting) {
      // The tracker's zero creeps as the head settles: follow it slowly, and ask for a fresh look when it has gone far.
      this.off.x += cfg.driftRate * (f.x - this.off.x); this.off.y += cfg.driftRate * (f.y - this.off.y);
      if (Math.hypot(this.off.x - this.offRef.x, this.off.y - this.offRef.y) > cfg.driftCap * this.g.unit) this.wantDrift = true;
    }
    this.phase = 'target';
    if (cfg.goBeep) this.sounds.push('go');
  }

  _path(tr, at) { if (tr.path.length < 500) tr.path.push([Math.round(at - tr.tTarget), r1(this.hand.x - this.g.cx), r1(this.hand.y - this.g.cy)]); }

  _watch(tr, at) {
    if (tr.outcome || tr.unwatched || !this._broke(tr, at)) return;
    tr.breakAt = Math.round(tr.cand.from - tr.tTarget); tr.breakPx = r1(tr.candPx);
    if (this.cfg.enforce) this._abort('fix_away', at, tr); else { tr.unwatched = true; tr.cand = null; }
  }

  // The fixation rule on the pictures taken during this trial: true once the eyes have left for certain.
  _broke(tr, at) {
    const cfg = this.cfg;
    if (!tr.base) return false;
    const tMax = tr.tEnd === undefined ? Infinity : tr.tEnd + cfg.postMs;
    if (tr.cand) {
      if (this.fix.newestT < tr.cand.t + cfg.confirmMs && at < tr.cand.at + cfg.confirmMs + 300) return false;
      const m = this.fix.medianAt(tr.cand.t);
      const dev = m ? this._score(tr, m) : 0;
      if (m && dev > this.win) { tr.candPx = dev; return true; }
      tr.cand = null; tr.outAt = null;
    }
    for (const b of this.fix.buf) {
      if (!b.ok || b.t <= tr.evalT || b.t < tr.tTarget || b.t > tMax + cfg.sustainMs) continue;
      tr.evalT = b.t;
      const m = this.fix.medianAt(b.t);
      if (!m) continue;
      const dev = this._score(tr, m);
      if (b.t <= tMax) {
        tr.maxDev = Math.max(tr.maxDev, Math.hypot(m.x - tr.base.x, m.y - tr.base.y));
        tr.maxToward = Math.max(tr.maxToward, this._toward(tr, m));
      }
      if (dev <= this.win) { tr.outAt = null; continue; }
      if (tr.outAt === null) { if (b.t > tMax) continue; tr.outAt = b.t; }
      if (b.t - tr.outAt >= cfg.sustainMs) { tr.cand = { t: b.t, at, from: tr.outAt }; break; }
    }
    return false;
  }

  // How far the gaze point has gone from where it rested: in any direction, or towards the target.
  _score(tr, m) { return this.cfg.fixRule === 'any' ? Math.hypot(m.x - tr.base.x, m.y - tr.base.y) : this._toward(tr, m); }

  _toward(tr, m) {
    const a = tr.plan.target * Math.PI / 180;
    return (m.x - tr.base.x) * Math.cos(a) - (m.y - tr.base.y) * Math.sin(a);
  }

  _lost(at) {
    const cfg = this.cfg; const fx = this.fix;
    if (!cfg.enforce) return;
    if (fx.lastSeenAt === null || at - fx.lastSeenAt > cfg.lostMs) this._abort('fix_lost', at, this.tr);
    else if (fx.lastValidAt === null || at - fx.lastValidAt > cfg.closedMs) this._abort('eyes_closed', at, this.tr);
  }

  _endReach(at) {
    const tr = this.tr; this.tr = null;
    tr.tEnd = at; tr.tooSlow = tr.mt > this.cfg.tooSlowMs;
    if (this.closing) { const c = this.closing; this.closing = null; this._store(c.tr, 'ok'); this.done++; this.consecAborts = 0; } // never two open at once
    this.closing = { tr, until: at + this.cfg.closeMs };
    if (tr.tooSlow) { this.phase = 'slow'; this.msgAt = at; this.message = { text: 'Too slow', warn: true }; } else { this.phase = 'iti'; this.itiAt = at; }
  }

  // A finished reach stays open until every picture taken during it has been answered.
  _close(at) {
    const c = this.closing; const tr = c.tr;
    this._watch(tr, at);
    if (tr.outcome) { if (this.closing === c) this.closing = null; return; }
    if (tr.cand && at < c.until + 600) return;
    if (this.fix.newestT <= tr.tEnd + this.cfg.postMs + (tr.outAt ? this.cfg.sustainMs : 0) && at < c.until) return;
    this.closing = null;
    this._store(tr, 'ok');
    this.done++; this.consecAborts = 0;
    if (this.phase === 'wait') this._next(at);
  }

  // The trial is stopped, the participant is told why, and the trial comes again later in its cycle.
  _abort(reason, at, tr) {
    if (tr.tEnd === undefined) tr.tEnd = at;
    if (this.tr === tr) this.tr = null;
    else if (this.tr) this._drop('superseded', at); // the next trial had begun its search: it goes back to the front
    if (this.closing && this.closing.tr === tr) this.closing = null;
    this._store(tr, reason);
    this._requeue(tr.plan, at);
    this.consecAborts++;
    if (this.consecAborts >= this.cfg.abortsBeforeReminder) this.wantDrift = true;
    this.sounds.push('abort');
    this.phase = 'abort'; this.msgAt = at; this.message = { text: WORDS[reason === 'no_move' && this.cfg.goBeep ? 'no_move_beep' : reason], warn: true };
  }

  // Put an open trial back without a message (pause, window resized).
  _drop(reason, at) {
    const tr = this.tr; this.tr = null;
    if (tr.tTarget === undefined) { tr.plan.attempts--; this.attempt--; this.queue.unshift(tr.plan); return; }
    tr.tEnd = at; this._store(tr, reason); this._requeue(tr.plan, at);
  }

  _requeue(plan, at) {
    if (plan.attempts >= this.cfg.maxAttempts) { this.events.push({ t: Math.round(at - this.t0), type: 'trial_given_up', index: plan.index }); return; }
    let k = 0;
    while (k < this.queue.length && this.queue[k].block === plan.block && this.queue[k].cycle === plan.cycle) k++;
    this.queue.splice(k === 0 ? 0 : 1 + Math.floor(this.rnd() * k), 0, plan);
  }

  _store(tr, outcome) {
    const p = tr.plan; tr.outcome = outcome;
    const started = tr.tTarget !== undefined;
    const pts = started ? this.fix.buf.filter((b) => b.t >= tr.tTarget - 500 && b.t <= tr.tEnd + 250) : [];
    const inTrial = pts.filter((b) => b.t >= tr.tTarget && b.t <= tr.tEnd);
    this.trials.push({
      attempt: tr.attempt, index: p.index, block: p.block, blockName: p.blockName, cycle: p.cycle, attemptOfTrial: p.attempts,
      target: p.target, field: p.field ?? null, feedback: p.feedback, clamp: p.clamp, outcome,
      tTarget: started ? Math.round(tr.tTarget - this.t0) : null, searchMs: started ? Math.round(tr.searchMs) : null,
      rt: tr.rt === undefined ? null : Math.round(tr.rt), mt: tr.mt === undefined ? null : r1(tr.mt),
      handAngle: tr.handAngle === undefined ? null : Math.round(tr.handAngle * 100) / 100, handRel: tr.handRel === undefined ? null : Math.round(tr.handRel * 100) / 100,
      cursorAngle: tr.cursorAngle === undefined || tr.cursorAngle === null ? null : Math.round(tr.cursorAngle * 100) / 100,
      tooSlow: !!tr.tooSlow, durationMs: started ? Math.round(tr.tEnd - tr.tTarget) : null,
      viewDistCm: this.cfg.view ? r1(this.cfg.view.distCm) : null, headDistCm: medianOf(inTrial.map((b) => b.d)),
      fix: {
        windowPx: r1(this.win), base: tr.base ? { x: r1(tr.base.x), y: r1(tr.base.y), n: tr.base.n, spread: r1(tr.base.spread) } : null,
        zero: tr.off ? { x: r1(tr.off.x), y: r1(tr.off.y) } : null, maxDevPx: tr.maxDev === undefined ? null : r1(tr.maxDev), maxTowardPx: tr.maxToward === undefined ? null : r1(tr.maxToward), rule: this.cfg.fixRule,
        breakAtMs: tr.breakAt ?? null, breakPx: tr.breakPx ?? null, points: inTrial.length, trusted: inTrial.filter((b) => b.ok).length,
      },
      // gaze: [ms from target onset, x, y (px from the middle, y down), trusted 1/0, eyelid closure 0 to 1, saccade.js frame weight 0 to 1]; hand: [ms, x, y]
      gaze: pts.map((b) => [Math.round(b.t - tr.tTarget), b.x === null ? null : Math.round(b.x), b.y === null ? null : Math.round(b.y), b.ok ? 1 : 0, b.blink === null ? null : Math.round(b.blink * 100) / 100, b.weight === null || b.weight === undefined ? null : Math.round(b.weight * 1000) / 1000]),
      hand: tr.path,
    });
  }

  // ---- what the page draws

  view(at) {
    const g = this.g; const tr = this.tr; const h = this.hand;
    const v = { phase: this.phase, ring: true, filled: false, cursor: null, target: null, found: false, gaze: null, lines: null, prompt: null, note: null, message: null, hint: null, progress: this.planned ? this.done / this.planned : 0 };
    const inStart = Math.hypot(h.x - g.cx, h.y - g.cy) <= g.startR;
    const at2 = (deg, r) => ({ x: g.cx + r * Math.cos(deg * Math.PI / 180), y: g.cy - r * Math.sin(deg * Math.PI / 180) });
    if (this.phase === 'screen') { v.lines = this.screen.lines; v.prompt = this.screen.prompt; v.note = this.screen.note; v.ring = this.screen.kind !== 'done' && this.screen.kind !== 'failed' && this.screen.kind !== 'paused'; }
    else if (this.phase === 'look' || this.phase === 'stay') {
      const p = this.prac;
      // look, with lookGlideMs: the target moves out from the middle, so that the eyes can follow it into a blind field
      const k = this.phase === 'look' && p.sub === 'on' && this.cfg.lookGlideMs > 0 ? clamp((at - p.at) / this.cfg.lookGlideMs, 0, 1) : 1;
      if (p.sub === 'on' || p.sub === 'found') { v.target = at2(p.order[p.i], g.dist * (k < 1 ? k * k * (3 - 2 * k) : 1)); v.found = p.sub === 'found'; }
      if (p.sub === 'told') v.message = this.message;
      v.hint = this.phase === 'look' ? 'Look at the target' : 'Keep your eyes on the middle circle';
      const m = this._gazeNow(at);
      if (m) v.gaze = { x: clamp(g.cx + m.x - this.off.x, g.startR, g.W - g.startR), y: clamp(g.cy + m.y - this.off.y, g.startR, g.H - g.startR) }; // always on the screen
    }
    else if (this.phase === 'search') { v.cursor = { ...h }; if (at - tr.tStart > this.cfg.searchHintMs) v.hint = 'Move the cursor into the middle circle'; }
    else if (this.phase === 'hold') { v.filled = true; v.cursor = { ...h }; if (this.holdBadAt !== null && at - this.holdBadAt > this.cfg.lookHintMs) v.hint = 'Look at the middle circle'; }
    else if (this.phase === 'target') { v.filled = inStart; v.target = at2(tr.plan.target, g.dist); v.cursor = { ...h }; }
    else if (this.phase === 'moving') {
      v.target = at2(tr.plan.target, g.dist);
      const r = Math.hypot(h.x - g.cx, h.y - g.cy);
      if (tr.plan.feedback === 'veridical') v.cursor = { ...h };
      else if (tr.plan.feedback === 'clamp') v.cursor = at2(tr.plan.target + tr.plan.clamp, r);
    } else if (this.phase === 'feedback') {
      v.target = at2(tr.plan.target, g.dist);
      if (tr.cursorAngle !== null) v.cursor = at2(tr.cursorAngle, g.dist);
    } else if (this.phase === 'slow' || this.phase === 'abort') v.message = this.message;
    return v;
  }

  // ---- the data

  summary() {
    const ok = this.trials.filter((t) => t.outcome === 'ok');
    const count = (o) => this.trials.filter((t) => t.outcome === o).length;
    const med = (a) => (a.length ? Math.round(median(a) * 10) / 10 : null);
    const blocks = this.cfg.blocks.map((b, i) => {
      const rows = ok.filter((t) => t.block === i);
      const rel = rows.map((t) => t.handRel);
      const byField = this.cfg.fields ? Object.fromEntries(['blind', 'seen', 'meridian'].map((f) => { const r = rows.filter((t) => t.field === f).map((t) => t.handRel); return [f, { reaches: r.length, meanHandAngle: r.length ? Math.round(r.reduce((x, y) => x + y, 0) / r.length * 100) / 100 : null }]; }).filter(([, v]) => v.reaches)) : undefined;
      return { name: b.name, feedback: b.feedback, reaches: rows.length, byField, meanHandAngle: rel.length ? Math.round(rel.reduce((s, v) => s + v, 0) / rel.length * 100) / 100 : null, medianRt: med(rows.map((t) => t.rt)), medianMt: med(rows.map((t) => t.mt)) };
    });
    return {
      planned: this.planned, completed: ok.length, attempts: this.trials.length,
      stopped: { eyesMoved: count('fix_away'), eyesNotSeen: count('fix_lost'), eyesClosed: count('eyes_closed'), noMovement: count('no_move'), noReach: count('no_reach') },
      ended: this.failed ? 'tracking_failed' : this.phase === 'screen' && this.screen.kind === 'done' ? 'finished' : 'left',
      tooSlow: ok.filter((t) => t.tooSlow).length, recalibrations: this.recals, rests: this.events.filter((e) => e.type === 'screen' && e.kind === 'rest').length, lookCheckPassed: this.check ? this.check.passed : null, blocks,
    };
  }

  data() {
    const { colors, ...cfg } = this.cfg;
    return {
      format: 'reach-fixation-1',
      notes: [
        'geometry.unit is a quarter of the smaller window side (OnPoint\'s target distance): the gaze limits in config are fractions of it. The cursor moves geometry.gain times as far as the mouse, and hand positions are in px of the cursor. After a reach the cursor stays at the endpoint for config.feedbackMs and comes back config.itiMs later.',
        'practice.look: the eyes were sent to each target with the gaze point shown; a row is seen when the gaze point got there, errorPx is its distance from the target, tookMs when it arrived. practice.stay: the eyes were to stay on the middle while each target showed; held is the fixation rule of the reaches.',
        'field (with config.field set): blind, seen (the mirror place across the vertical meridian) or meridian. With config.view, geometry is in degrees of visual angle: geometry.pxPerDeg at the middle of the screen, config.eccDeg the target distance, config.sizeDeg the target diameter, config.windowDeg the fixation window.',
        'Angles in degrees, counter-clockwise from right (OnPoint). handRel is the hand angle minus the target angle where the hand crossed the target distance. clamp is the angle of the cursor path minus the target angle.',
        'outcome ok is a completed reach. fix_away, fix_lost, eyes_closed, no_move and no_reach stopped the trial, and it was given again later in the same cycle (attemptOfTrial counts).',
        'fix.base is where the gaze point rested during the hold (px from the middle of the screen, x right, y down). The trial was stopped when the median of the last gaze points (config.medianN of them) stayed further than fix.windowPx from it for config.sustainMs, in any direction (config.fixRule any; toward: only towards the target), up to config.postMs after the reach. fix.breakAtMs is when it left. maxDevPx is the largest distance in any direction, maxTowardPx the largest towards the target.',
        'view_dist_cm / viewDistCm: the viewing distance the trial was drawn for (the blind-spot test of the page, or the distance asked for). head_dist_cm / headDistCm: the distance during the trial from the size of the face in the camera picture (median over the trial), scaled to the distance at the last calibration that followed a blind-spot test; null without one.',
        'gaze rows: ms from target onset, x, y in px from the middle of the screen, trusted (0 during blinks, within config.blinkPadMs of one, and when no face was found), eyelid closure (Fovea tracker; null with saccade.js), frame weight (saccade.js; a blink is a weight under config.minWeight). hand rows: ms from target onset, x, y in px from the middle.',
      ],
      seed: this.seed, config: { ...cfg, colors }, geometry: this.g, clampSign: this.cfg.clampSign,
      practice: { look: this.check, stay: this.stayRun, lookRuns: this.lookRuns }, summary: this.summary(), events: this.events, trials: this.trials,
    };
  }
}

// One row per attempt, with OnPoint's column names beside the fixation columns.
export function toCsv(data, meta = {}) {
  const cols = ['id', 'trialNum', 'attempt', 'block', 'cycle', 'target_angle', 'target_field', 'trial_type', 'rotation', 'hand_fb_angle', 'hand_angle_rel', 'cursor_angle', 'rt', 'mt', 'search_time', 'reach_feedback', 'outcome', 'attempt_of_trial', 'view_dist_cm', 'head_dist_cm',
    'fix_window_px', 'fix_base_x', 'fix_base_y', 'fix_max_dev_px', 'fix_max_toward_px', 'fix_break_ms', 'gaze_points', 'gaze_trusted'];
  const rows = [cols.join(',')];
  for (const t of data.trials) {
    const type = t.feedback === 'veridical' ? 'online_fb' : t.feedback === 'clamp' ? 'clamped_fb' : 'no_fb';
    const v = [meta.id ?? '', t.index + 1, t.attempt, t.blockName, t.cycle + 1, t.target, t.field ?? '', type, t.clamp, t.handAngle, t.handRel, t.cursorAngle, t.rt, t.mt, t.searchMs, t.outcome === 'ok' ? (t.tooSlow ? 'too_slow' : 'good_reach') : '', t.outcome, t.attemptOfTrial, t.viewDistCm, t.headDistCm,
      t.fix.windowPx, t.fix.base ? t.fix.base.x : '', t.fix.base ? t.fix.base.y : '', t.fix.maxDevPx, t.fix.maxTowardPx, t.fix.breakAtMs, t.fix.points, t.fix.trusted];
    rows.push(v.map((x) => (x === null || x === undefined ? '' : String(x))).join(','));
  }
  return rows.join('\n') + '\n';
}
