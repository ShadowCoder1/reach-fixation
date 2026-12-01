// What the recording page and the live page share on their setup screens: the
// camera messages, the hints beside the preview, the overlay on the preview,
// and the readings of the window. Both pages say the same thing in the same
// situation because they call the same function.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = () => performance.now();

export function screenInfo() {
  return {
    width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight,
    colorDepth: screen.colorDepth, devicePixelRatio: window.devicePixelRatio,
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    outerWidth: window.outerWidth, outerHeight: window.outerHeight,
    screenX: window.screenX, screenY: window.screenY,
    fullscreen: !!document.fullscreenElement,
    visualViewportScale: window.visualViewport ? window.visualViewport.scale : null,
    isExtended: 'isExtended' in screen ? screen.isExtended : null,
    orientation: screen.orientation ? screen.orientation.type : null,
  };
}

// Wait until the window has stopped changing (the full screen animation).
export async function settleGeometry(maxMs = 4000, stableMs = 500) {
  const read = () => [window.innerWidth, window.innerHeight, window.screenX, window.screenY, window.devicePixelRatio, !!document.fullscreenElement].join();
  let last = read(); const t0 = clock(); let since = t0;
  while (clock() - t0 < maxMs) {
    await sleep(50);
    const now = read();
    if (now !== last) { last = now; since = clock(); } else if (clock() - since >= stableMs) return { stable: true, waitedMs: Math.round(clock() - t0) };
  }
  return { stable: false, waitedMs: Math.round(clock() - t0) };
}

// One plain message per way the camera can fail to start.
//   size     the camera size asked for in the address (size=), or null
//   cannot   what the page cannot do without a camera, in its own words
export function cameraErrorText(err, { size = null, cannot = 'nothing can be recorded' } = {}) {
  const msg = String(err && err.message || err || '');
  if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
    if (/system/i.test(msg)) return 'macOS is blocking the camera for Chrome. Open System Settings, Privacy and Security, Camera, switch it on for Google Chrome, restart Chrome and come back to this page.';
    return `Camera permission was refused, so ${cannot}. Click the camera symbol at the right end of the address bar, choose to always allow this page, then click "Turn camera on" again.`;
  }
  if (err.name === 'NotFoundError') return 'No camera was found on this computer. Plug one in, or open the lid of the laptop, then click "Turn camera on" again.';
  if (err.name === 'NotReadableError' || err.name === 'AbortError') return 'The camera did not start. Another program is probably using it (a video call, Photo Booth, another browser tab). Close that program, then click "Turn camera on" again.';
  if (err.name === 'OverconstrainedError') return size ? `${msg} Remove size= from the address to let the page pick the largest size.` : 'The camera refused every picture size that was asked for. Pick another camera in the list, or restart the camera.';
  if (err.name === 'NoPictureError') return 'The camera is on but no picture arrives. Another program may be holding it, a phone picked as the camera may not be ready, or the camera is covered by a system setting. Close other programs that use the camera, or pick another camera in the list, then click "Turn camera on" again.';
  if (err.name === 'FaceModelError') return /WebGL2/.test(msg) ? msg : `The face model did not start, so ${cannot}: ${msg} Reload the page. If it happens again, restart Chrome. The camera itself is not the problem.`;
  return `The camera did not start: ${msg}`;
}

// The list of cameras in a <select>.
export function fillCameraSelect(sel, cams, pick) {
  sel.innerHTML = '';
  for (const c of cams) {
    const o = document.createElement('option');
    o.value = c.deviceId; o.textContent = `${c.label || 'camera'}${c.virtual ? ' (virtual)' : ''}`;
    if (pick && c.deviceId === pick.deviceId) o.selected = true;
    sel.appendChild(o);
  }
  sel.disabled = cams.length < 2;
}

// The eye band and the eye points on the camera preview. cap: the light
// record of the last frame (see Pipeline.onCap in capture.js).
export function drawCameraOverlay(cv, cap) {
  if (!cap) return;
  if (cv.width !== cap.w || cv.height !== cap.h) { cv.width = cap.w; cv.height = cap.h; }
  const g = cv.getContext('2d');
  g.clearRect(0, 0, cv.width, cv.height);
  const lw = Math.max(1, cap.w / 480);
  if (cap.band[2]) {
    g.strokeStyle = '#00c000'; g.lineWidth = 1.5 * lw;
    g.strokeRect(cap.band[0], cap.band[1], cap.band[2], cap.band[3]);
  }
  g.fillStyle = '#ffd000';
  for (let k = 0; k + 1 < cap.pts.length; k += 2) g.fillRect(cap.pts[k] - lw, cap.pts[k + 1] - lw, 2 * lw, 2 * lw);
}

// lines: [{text, level}] with level 'ok', 'note' or 'warn'.
export function setLines(ul, lines) {
  ul.innerHTML = '';
  for (const line of lines) { const li = document.createElement('li'); li.className = line.level; li.textContent = line.text; ul.appendChild(li); }
}

// Where the face sits in the picture, from the eye corners of the last frame.
// pts: right eye outer and inner corner, left eye inner and outer corner (x, y each).
export function positionHints(cap) {
  const out = [];
  if (!cap || !cap.face || cap.pts.length < 8) return out;
  const p = cap.pts;
  const cx = (p[0] + p[2] + p[4] + p[6]) / 4 / cap.w; const cy = (p[1] + p[3] + p[5] + p[7]) / 4 / cap.h;
  const roll = Math.atan2(p[7] - p[1], p[6] - p[0]) * 180 / Math.PI;
  if (Math.abs(cx - 0.5) > 0.18) out.push({ text: 'Your face is to one side of the picture. Sit in front of the middle of the screen.', level: 'warn' });
  if (cy > 0.65) out.push({ text: 'Your eyes are low in the picture. Tilt the screen back or sit up.', level: 'warn' });
  else if (cy < 0.15) out.push({ text: 'Your eyes are close to the top edge of the picture. Tilt the screen forward or sit lower.', level: 'warn' });
  if (Math.abs(roll) > 8) out.push({ text: `Your head is tilted by ${Math.abs(roll).toFixed(0)} degrees. Hold it level.`, level: 'warn' });
  if (!out.length) out.push({ text: 'Your face is well placed in the picture.', level: 'ok' });
  return out;
}

// Things about the window and the camera settings worth a line on the setup
// screen. source: the open camera (see openCamera in capture.js), or null.
export function pageHints(source) {
  const out = [];
  // Chrome reports the system's background blur for cameras that have it.
  if (source && source.track && source.track.getSettings().backgroundBlur === true) out.push({ text: 'Background blur (the macOS Portrait effect) is on for this camera. Switch it off in the camera menu of the menu bar.', level: 'warn' });
  if (screen.isExtended) out.push({ text: 'More than one display is connected. Keep this window on the display that carries the camera.', level: 'note' });
  // At 100% zoom a Chrome window is as wide inside as outside (when no side panel is open).
  const zoom = window.outerWidth / window.innerWidth;
  if (zoom > 1.04 || zoom < 0.96) out.push({ text: `The page looks zoomed (about ${(100 * zoom).toFixed(0)}%), or a side panel is open. Press Cmd and 0 to set the zoom to 100% and close side panels.`, level: 'note' });
  return out;
}

// A two-column table: rows [[name, value], ...].
export function fillTable(t, rows) {
  t.innerHTML = '';
  for (const [k, v] of rows) { const tr = t.insertRow(); tr.insertCell().textContent = k; tr.insertCell().textContent = v; }
}
