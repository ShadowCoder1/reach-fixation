// The live view: one full-window canvas with the gaze point on it.
//
// What is drawn, back to front:
//   - a mid grey background, the grey of the calibration targets, so that the
//     pupil and the light on the face are what they were when the model was
//     fitted
//   - a light grid of numbered marks to look at
//   - a dashed circle around the point: the typical error (the median error of
//     the last accuracy check, or the saved calibration's own figure until a
//     check has been run). This is the honest size of "where you are looking".
//   - the ring: the filtered point. Its radii are the filter's 1-sigma
//     uncertainty across and down, never smaller than MIN_RING_PX. That
//     uncertainty is about noise only. It knows nothing of calibration error.
//   - a small faint dot: the unfiltered point of the same frame (key R)
//   - text: what is running and what was measured (top left), a status line
//     (bottom left), the keys (bottom right)
//
// Positions arrive in CSS pixels of the display and are drawn at position
// minus the canvas origin on the display, the rule the stimulus engine logs
// its targets by (readDisplayGeometry in stimulus.js).

import { readDisplayGeometry } from '../stimulus.js?v=bb73259a83';

export const MIN_RING_PX = 12;
const MAX_RING_PX = 400;
const BG = '#808080';
const INK = '#111111';
const FAINT = 'rgba(17,17,17,0.38)';
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

// Marks: 5 columns by 4 rows, numbered along the rows. Fractions of the canvas.
export const MARKS = (() => {
  const xs = [0.1, 0.3, 0.5, 0.7, 0.9]; const ys = [0.2, 0.42, 0.64, 0.86]; // the top rows of the screen carry the text
  const out = [];
  for (const y of ys) for (const x of xs) out.push({ n: out.length + 1, x, y });
  return out;
})();

export class LiveView {
  constructor(canvas) {
    this.canvas = canvas; this.ctx = null; this.geom = null;
    this.showRaw = true;
  }

  // Size the backing store to device pixels and note where the canvas sits.
  layout() {
    const g = readDisplayGeometry(this.canvas);
    if (this.canvas.width !== g.backingW) this.canvas.width = g.backingW;
    if (this.canvas.height !== g.backingH) this.canvas.height = g.backingH;
    this.geom = g;
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    return g;
  }

  // Display position -> canvas position.
  toCanvas(p) { return { x: p.x - this.geom.originX, y: p.y - this.geom.originY }; }

  // s: {out, staleMs, typicalErrorPx, info: [lines], status, keys, flash}
  //   out: the tracker's last output (or null)
  //   staleMs: above zero when no answer has come for that long (a stalled
  //   camera or face model): the point is then drawn as held, and said to be old
  draw(s) {
    if (!this.geom) this.layout();
    const g = this.geom; const c = this.ctx; const W = g.cssW; const H = g.cssH;
    c.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
    c.fillStyle = BG; c.fillRect(0, 0, W, H);

    // Marks.
    c.lineWidth = 1; c.strokeStyle = FAINT; c.fillStyle = FAINT;
    c.font = `12px ${FONT}`; c.textAlign = 'left'; c.textBaseline = 'alphabetic';
    for (const m of MARKS) {
      const x = Math.round(m.x * W) + 0.5; const y = Math.round(m.y * H) + 0.5;
      c.beginPath(); c.moveTo(x - 7, y); c.lineTo(x + 7, y); c.moveTo(x, y - 7); c.lineTo(x, y + 7); c.stroke();
      c.fillText(String(m.n), x + 9, y - 6);
    }

    const out = s.out;
    const f = out && out.filtered ? this.toCanvas(out.filtered) : null;
    let offScreen = false;
    if (f) {
      const cx = Math.min(W, Math.max(0, f.x)); const cy = Math.min(H, Math.max(0, f.y));
      offScreen = cx !== f.x || cy !== f.y;
      const held = out.state === 'blink' || out.state === 'lost' || s.staleMs > 0;
      // Typical error.
      if (s.typicalErrorPx > 0) {
        c.save(); c.setLineDash([6, 6]); c.lineWidth = 1; c.strokeStyle = FAINT;
        c.beginPath(); c.arc(cx, cy, s.typicalErrorPx, 0, 2 * Math.PI); c.stroke(); c.restore();
      }
      // The ring.
      const rx = Math.min(MAX_RING_PX, Math.max(MIN_RING_PX, Number.isFinite(out.sigma.x) ? out.sigma.x : MAX_RING_PX));
      const ry = Math.min(MAX_RING_PX, Math.max(MIN_RING_PX, Number.isFinite(out.sigma.y) ? out.sigma.y : MAX_RING_PX));
      c.save();
      if (held || offScreen) c.setLineDash([3, 4]);
      c.lineWidth = held ? 1.5 : 2.5; c.strokeStyle = held ? FAINT : INK;
      c.beginPath(); c.ellipse(cx, cy, rx, ry, 0, 0, 2 * Math.PI); c.stroke();
      c.restore();
      c.fillStyle = held ? FAINT : INK;
      c.beginPath(); c.arc(cx, cy, 2, 0, 2 * Math.PI); c.fill();
    }
    // The unfiltered point of the same frame.
    if (this.showRaw && out && out.corrected && !out.stale && !(s.staleMs > 0)) {
      const r = this.toCanvas(out.corrected);
      if (r.x >= 0 && r.x <= W && r.y >= 0 && r.y <= H) {
        c.fillStyle = 'rgba(255,255,255,0.6)';
        c.beginPath(); c.arc(r.x, r.y, 3, 0, 2 * Math.PI); c.fill();
      }
    }

    // Text.
    c.fillStyle = INK; c.textBaseline = 'top'; c.textAlign = 'left';
    c.font = `13px ${FONT}`;
    let y = 10;
    for (const line of s.info || []) {
      for (const part of wrap(c, line, W - 24)) { c.fillText(part, 12, y); y += 16; }
    }
    c.textBaseline = 'bottom';
    c.fillText(`${s.status || ''}${offScreen ? '   the point is off the screen' : ''}${s.staleMs > 0 ? `   no new camera frame for ${(s.staleMs / 1000).toFixed(1)} s: the point is old` : ''}`, 12, H - 10);
    c.textAlign = 'right';
    c.fillText(s.keys || '', W - 12, H - 10);
    if (s.flash) {
      c.textAlign = 'center'; c.textBaseline = 'middle'; c.font = `20px ${FONT}`;
      c.fillText(s.flash, W / 2, H / 2);
    }
  }

  // Leave the canvas plain grey (between the live view and a run of targets).
  clear() {
    if (!this.geom) this.layout();
    const g = this.geom;
    this.ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
    this.ctx.fillStyle = BG; this.ctx.fillRect(0, 0, g.cssW, g.cssH);
  }
}

function wrap(c, text, maxWidth) {
  const lines = []; let line = '';
  for (const word of String(text).split(/\s+/)) {
    const trial = line ? `${line} ${word}` : word;
    if (line && c.measureText(trial).width > maxWidth) { lines.push(line); line = word; } else line = trial;
  }
  if (line) lines.push(line);
  return lines;
}
