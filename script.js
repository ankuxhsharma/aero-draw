const video = document.getElementById("video");
const drawCanvas = document.getElementById("drawCanvas");
const overlayCanvas = document.getElementById("overlayCanvas");

const drawCtx = drawCanvas.getContext("2d");
const overlayCtx = overlayCanvas.getContext("2d");

const intro = document.getElementById("intro");
const startBtn = document.getElementById("startBtn");
const statusPill = document.getElementById("statusPill");
const loadingBadge = document.getElementById("loading");
const thicknessInput = document.getElementById("thickness");
const glowInput = document.getElementById("glow");
const thicknessValue = document.getElementById("thicknessValue");
const glowValue = document.getElementById("glowValue");
const swatchGrid = document.getElementById("swatchGrid");

const undoBtn = document.getElementById("undoBtn");
const clearBtn = document.getElementById("clearBtn");
const moveBtn = document.getElementById("moveBtn");
const saveBtn = document.getElementById("saveBtn");

let dpr = Math.max(1, window.devicePixelRatio || 1);

// ─── Stroke storage ───────────────────────────────────────────────────────────
// Each stroke: { color, size, glow, points[], offscreen, _offCtx }
// offscreen is a world-space canvas painted exactly once per segment.
// drawCanvas is ALWAYS cleared + all offscreens blitted each frame — no stacking ever.
let strokes = [];
let erasures = [];
let currentStroke = null;
let prevPoint = null;
let smoothBuffer = [];

// ─── Glitter ──────────────────────────────────────────────────────────────────
let particles = [];

function spawnGlitter(sx, sy, color) {
  const count = 3 + Math.floor(Math.random() * 3);
  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const speed = 0.6 + Math.random() * 2.2;
    particles.push({
      x: sx,
      y: sy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      life: 1.0,
      decay: 0.055 + Math.random() * 0.07,
      size: 1.2 + Math.random() * 2.2,
      color,
    });
  }
}

function tickParticles() {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx;
    p.y += p.vy;
    p.vy += 0.04;
    p.life -= p.decay;
    if (p.life <= 0) particles.splice(i, 1);
  }
}

function drawParticles() {
  for (const p of particles) {
    overlayCtx.save();
    overlayCtx.globalAlpha = p.life * 0.92;
    overlayCtx.shadowColor = p.color;
    overlayCtx.shadowBlur = 6;
    overlayCtx.fillStyle = p.life > 0.55 ? "#ffffff" : p.color;
    overlayCtx.beginPath();
    overlayCtx.arc(p.x, p.y, p.size * p.life, 0, Math.PI * 2);
    overlayCtx.fill();
    overlayCtx.restore();
  }
}

// ─── Scene state ──────────────────────────────────────────────────────────────
let sceneOffset = { x: 0, y: 0 };
let moveState = null;
let lastMoveRedraw = 0;

let selectedColor = "#55e7ff";
let brushSize = 3;
let glowStrength = 30;

let cameraStarted = false;
let camera = null;

let activeGesture = "idle";
let candidateGesture = "idle";
let candidateFrames = 0;

let lastCursor = null;
let lastErase = null;

drawCtx.lineCap = "round";
drawCtx.lineJoin = "round";
overlayCtx.lineCap = "round";
overlayCtx.lineJoin = "round";

// ─── Resize ───────────────────────────────────────────────────────────────────
function resizeCanvas() {
  dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = window.innerWidth;
  const h = window.innerHeight;

  for (const c of [drawCanvas, overlayCanvas]) {
    c.width = Math.floor(w * dpr);
    c.height = Math.floor(h * dpr);
    c.style.width = `${w}px`;
    c.style.height = `${h}px`;
  }

  drawCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Invalidate all offscreen caches — must rebuild at new DPR/size
  for (const s of strokes) {
    s.offscreen = null;
    s._offCtx = null;
  }

  redrawAll();
}
window.addEventListener("resize", resizeCanvas);

// ─── Helpers ──────────────────────────────────────────────────────────────────
function setStatus(icon, text) {
  statusPill.textContent = `${icon} ${text}`;
}
function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}
function lerp(a, b, t) {
  return a + (b - a) * t;
}
function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function getCoverMetrics() {
  const camW = video.videoWidth || 1280,
    camH = video.videoHeight || 720;
  const viewW = window.innerWidth,
    viewH = window.innerHeight;
  const scale = Math.max(viewW / camW, viewH / camH);
  const renderW = camW * scale,
    renderH = camH * scale;
  const offsetX = (viewW - renderW) / 2,
    offsetY = (viewH - renderH) / 2;
  return { viewW, viewH, renderW, renderH, offsetX, offsetY };
}

function mapLandmarkToScreen(lm) {
  const m = getCoverMetrics();
  return { x: m.offsetX + lm.x * m.renderW, y: m.offsetY + lm.y * m.renderH };
}

function screenToWorld(p) {
  return { x: p.x - sceneOffset.x, y: p.y - sceneOffset.y };
}
function worldToScreen(p) {
  return { x: p.x + sceneOffset.x, y: p.y + sceneOffset.y };
}

// ─── Gesture ──────────────────────────────────────────────────────────────────
function getPalmSize(lm) {
  return Math.max(
    dist(lm[5], lm[17]),
    dist(lm[0], lm[9]),
    dist(lm[0], lm[13]),
    0.001,
  );
}

function fingerExtended(lm, tip, pip, palm) {
  return (
    lm[tip].y < lm[pip].y - palm * 0.02 &&
    dist(lm[tip], lm[0]) > dist(lm[pip], lm[0]) + palm * 0.03
  );
}

function pinchRatio(lm, palm) {
  return dist(lm[4], lm[8]) / palm;
}

function classifyGesture(lm) {
  const palm = getPalmSize(lm);
  const indexUp = fingerExtended(lm, 8, 6, palm);
  const middleUp = fingerExtended(lm, 12, 10, palm);
  const ringUp = fingerExtended(lm, 16, 14, palm);
  const pinkyUp = fingerExtended(lm, 20, 18, palm);
  const pinch = pinchRatio(lm, palm);

  if (pinch < 0.34) return "move";
  if (indexUp && !middleUp && !ringUp && !pinkyUp) return "draw";
  if (indexUp && middleUp && ringUp && pinkyUp) return "erase";
  if (!indexUp && !middleUp && !ringUp && !pinkyUp) return "idle";
  return "unknown";
}

function updateStableGesture(raw) {
  if (raw === "unknown") return activeGesture;
  if (raw === candidateGesture) {
    candidateFrames++;
  } else {
    candidateGesture = raw;
    candidateFrames = 1;
  }
  const need = { draw: 2, move: 2, erase: 4, idle: 3 }[candidateGesture] || 3;
  if (candidateFrames >= need && activeGesture !== candidateGesture) {
    activeGesture = candidateGesture;
    onGestureEnter(activeGesture);
  }
  return activeGesture;
}

function onGestureEnter(g) {
  currentStroke = null;
  prevPoint = null;
  smoothBuffer = [];
  if (g !== "draw") moveState = null;
  const map = {
    move: ["🤏", "MOVING"],
    draw: ["☝️", "DRAWING"],
    erase: ["🔴", "ERASING"],
    idle: ["✊", "IDLE"],
  };
  const [icon, txt] = map[g] || ["✋", "READY"];
  setStatus(icon, txt);
}

function smoothPoint(pt) {
  smoothBuffer.push(pt);
  if (smoothBuffer.length > 3) smoothBuffer.shift(); // smaller buffer = less positional lag
  const s = smoothBuffer.reduce((a, p) => ({ x: a.x + p.x, y: a.y + p.y }), {
    x: 0,
    y: 0,
  });
  const avg = { x: s.x / smoothBuffer.length, y: s.y / smoothBuffer.length };
  // Blend toward the raw point when moving fast — prevents gaps during quick gestures
  const d = distance(avg, pt);
  const blend = Math.min(1, d / 60) * 0.65;
  return { x: lerp(avg.x, pt.x, blend), y: lerp(avg.y, pt.y, blend) };
}

// ─── Offscreen per-stroke canvas ──────────────────────────────────────────────
//
// ARCHITECTURE:
//   • Each stroke has one OffscreenCanvas in WORLD coordinates.
//   • paintSegment() writes new segments to it ONCE — shadowBlur never stacks.
//   • drawCanvas is cleared + all offscreens blitted on every draw-frame.
//     Because blit is just drawImage (GPU copy), this is fast even for many strokes.
//   • This means the main canvas always has exactly one shadow pass per segment,
//     whether drawing live or after a move/undo.

function ensureOffscreen(stroke) {
  if (stroke.offscreen) return;
  const w = Math.floor(window.innerWidth * dpr);
  const h = Math.floor(window.innerHeight * dpr);
  const oc =
    typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(w, h)
      : Object.assign(document.createElement("canvas"), {
        width: w,
        height: h,
      });
  const ctx = oc.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  stroke.offscreen = oc;
  stroke._offCtx = ctx;
}

// Paint one segment onto the stroke's offscreen — called ONCE per segment, never again.
function paintSegment(stroke, from, to) {
  ensureOffscreen(stroke);
  const ctx = stroke._offCtx;
  // Map glow 0–60 → shadowBlur 0–8 for a very tight, subtle glow
  const glow = (stroke.glow / 60) * 8;

  ctx.save();

  // Outer neon glow
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = Math.max(1, stroke.size * 0.8);
  ctx.globalAlpha = 1;
  ctx.shadowColor = stroke.color;
  ctx.shadowBlur = glow;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();

  // Bright white core — no shadow, sharp
  ctx.shadowBlur = 0;
  ctx.lineWidth = Math.max(0.5, stroke.size * 0.35);
  ctx.strokeStyle = "#ffffff";
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();

  ctx.restore();
}

// Blit one stroke's offscreen to drawCanvas with current sceneOffset.
function blitStroke(stroke) {
  if (!stroke.offscreen) {
    rebuildOffscreen(stroke);
  }
  if (!stroke.offscreen) return;
  // Reset to identity, translate by sceneOffset in physical pixels, then drawImage
  drawCtx.save();
  drawCtx.setTransform(
    1,
    0,
    0,
    1,
    Math.round(sceneOffset.x * dpr),
    Math.round(sceneOffset.y * dpr),
  );
  drawCtx.drawImage(stroke.offscreen, 0, 0);
  drawCtx.restore();
  // Re-apply the standard CSS-px transform
  drawCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

// Rebuild offscreen from all stored points — only on resize / cache miss.
function rebuildOffscreen(stroke) {
  stroke.offscreen = null;
  stroke._offCtx = null;
  if (!stroke.points || stroke.points.length < 2) return;
  for (let i = 1; i < stroke.points.length; i++) {
    paintSegment(stroke, stroke.points[i - 1], stroke.points[i]);
  }
}

// ─── Main draw canvas refresh ─────────────────────────────────────────────────
//
// Always: clear drawCanvas → blit all offscreens → apply erasures.
// Called on every draw frame AND on move/undo/clear/resize.
// Because offscreens are pre-rendered, this is just N drawImage calls — fast.
function redrawAll() {
  const w = window.innerWidth,
    h = window.innerHeight;
  drawCtx.clearRect(0, 0, w, h);
  for (const stroke of strokes) blitStroke(stroke);
  for (const er of erasures) applyEraser(er.point, er.radius);
}

// ─── Live drawing ─────────────────────────────────────────────────────────────
function startNewStroke(point) {
  currentStroke = {
    color: selectedColor,
    size: brushSize,
    glow: glowStrength,
    points: [point],
    offscreen: null,
    _offCtx: null,
  };
  strokes.push(currentStroke);
  ensureOffscreen(currentStroke);
  // Paint a dot at the start point so the very first frame is always visible
  paintSegment(currentStroke, point, { x: point.x + 0.1, y: point.y });
  prevPoint = point;
  redrawAll();
}

// Blit ONLY the current stroke on top of drawCanvas without clearing it.
// All previously completed strokes are already composited from the last redrawAll().
// This avoids clearing+reblitting N strokes every frame during live drawing.
function blitCurrentStroke() {
  if (!currentStroke?.offscreen) return;
  drawCtx.save();
  drawCtx.setTransform(
    1,
    0,
    0,
    1,
    Math.round(sceneOffset.x * dpr),
    Math.round(sceneOffset.y * dpr),
  );
  // Use destination-over so the new stroke segment composites correctly
  // over whatever erasures exist, without re-running the full erase pass
  drawCtx.drawImage(currentStroke.offscreen, 0, 0);
  drawCtx.restore();
  drawCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function addSegmentAndDraw(from, to) {
  // Jitter guard — skip if hand teleports > 120px in one frame (tracking noise)
  const d = distance(from, to);
  if (d > 120) {
    prevPoint = to; // re-anchor silently without drawing the jump
    return;
  }

  // Finer interpolation every 2px — smoother curves, fewer gaps on fast movement
  const steps = Math.max(1, Math.ceil(d / 2));
  let last = from;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const pt = { x: lerp(from.x, to.x, t), y: lerp(from.y, to.y, t) };
    paintSegment(currentStroke, last, pt); // written to offscreen ONCE, never re-rendered
    currentStroke.points.push(pt);
    last = pt;
  }

  // Composite just this stroke on top — no full canvas clear/reblit each frame
  // (The current stroke's offscreen already contains all previous segments too)
  blitCurrentStroke();
}

// ─── Eraser ───────────────────────────────────────────────────────────────────
function applyEraser(point, radius) {
  const p = worldToScreen(point);
  drawCtx.save();
  drawCtx.globalCompositeOperation = "destination-out";
  drawCtx.beginPath();
  drawCtx.arc(p.x, p.y, radius, 0, Math.PI * 2);
  drawCtx.fill();
  drawCtx.restore();
}

// ─── UI drawing ───────────────────────────────────────────────────────────────
function drawCursor(x, y, color) {
  overlayCtx.save();
  overlayCtx.shadowColor = color;
  overlayCtx.shadowBlur = 26;
  overlayCtx.beginPath();
  overlayCtx.arc(x, y, 5.5, 0, Math.PI * 2);
  overlayCtx.fillStyle = color;
  overlayCtx.fill();
  overlayCtx.shadowBlur = 0;
  overlayCtx.globalAlpha = 0.35;
  overlayCtx.lineWidth = 2;
  overlayCtx.strokeStyle = color;
  overlayCtx.beginPath();
  overlayCtx.arc(x, y, 14, 0, Math.PI * 2);
  overlayCtx.stroke();
  overlayCtx.restore();
}

function drawEraseCursor(x, y) {
  overlayCtx.save();
  overlayCtx.strokeStyle = "rgba(255,58,58,0.95)";
  overlayCtx.fillStyle = "rgba(255,58,58,0.16)";
  overlayCtx.lineWidth = 3;
  overlayCtx.shadowColor = "rgba(255,58,58,0.95)";
  overlayCtx.shadowBlur = 18;
  overlayCtx.beginPath();
  overlayCtx.arc(x, y, 28, 0, Math.PI * 2);
  overlayCtx.fill();
  overlayCtx.stroke();
  overlayCtx.restore();
}

function drawHandOverlay(lms) {
  const mapped = lms.map(mapLandmarkToScreen);
  overlayCtx.save();
  overlayCtx.globalAlpha = 0.45;
  for (const [a, b] of HAND_CONNECTIONS) {
    overlayCtx.beginPath();
    overlayCtx.moveTo(mapped[a].x, mapped[a].y);
    overlayCtx.lineTo(mapped[b].x, mapped[b].y);
    overlayCtx.strokeStyle = "rgba(255,255,255,0.65)";
    overlayCtx.lineWidth = 1.2;
    overlayCtx.stroke();
  }
  overlayCtx.restore();
  overlayCtx.save();
  overlayCtx.globalAlpha = 0.75;
  for (const p of mapped) {
    overlayCtx.beginPath();
    overlayCtx.arc(p.x, p.y, 2, 0, Math.PI * 2);
    overlayCtx.fillStyle = "rgba(255,255,255,0.95)";
    overlayCtx.fill();
  }
  overlayCtx.restore();
}

// ─── Move ─────────────────────────────────────────────────────────────────────
function startMove(x, y) {
  if (!moveState) {
    moveState = {
      startX: x,
      startY: y,
      baseX: sceneOffset.x,
      baseY: sceneOffset.y,
      sdx: 0,
      sdy: 0,
    };
    return;
  }
  const rdx = x - moveState.startX,
    rdy = y - moveState.startY;
  moveState.sdx = lerp(moveState.sdx, rdx, 0.38);
  moveState.sdy = lerp(moveState.sdy, rdy, 0.38);
  sceneOffset.x = moveState.baseX + moveState.sdx;
  sceneOffset.y = moveState.baseY + moveState.sdy;
  const now = performance.now();
  if (now - lastMoveRedraw > 16) {
    lastMoveRedraw = now;
    redrawAll();
  }
}

// ─── Hand processing ──────────────────────────────────────────────────────────
function processHand(lm) {
  const raw = classifyGesture(lm);
  const stable = updateStableGesture(raw);

  const iS = mapLandmarkToScreen(lm[8]);
  const tS = mapLandmarkToScreen(lm[4]);
  const pS = {
    x:
      [0, 5, 9, 13, 17].reduce((s, i) => s + mapLandmarkToScreen(lm[i]).x, 0) /
      5,
    y:
      [0, 5, 9, 13, 17].reduce((s, i) => s + mapLandmarkToScreen(lm[i]).y, 0) /
      5,
  };

  const wI = screenToWorld(iS);
  const wP = screenToWorld(pS);
  const wPinch = screenToWorld({ x: (iS.x + tS.x) / 2, y: (iS.y + tS.y) / 2 });

  if (stable === "move") {
    currentStroke = null;
    prevPoint = null;
    smoothBuffer = [];
    startMove(wPinch.x, wPinch.y);
    lastCursor = iS;
    lastErase = null;
    setStatus("🤏", "MOVING");
    return;
  }

  if (stable === "draw") {
    moveState = null;
    const smoothed = smoothPoint(wI);
    if (!currentStroke) {
      startNewStroke(smoothed);
    }
    // Always draw segment — prevPoint is guaranteed set by startNewStroke above
    // or from the previous frame. No else-if gap on 2nd frame.
    if (currentStroke && prevPoint) {
      addSegmentAndDraw(prevPoint, smoothed);
      const ss = worldToScreen(smoothed);
      if (Math.random() < 0.8) spawnGlitter(ss.x, ss.y, selectedColor);
      prevPoint = smoothed;
    }
    lastCursor = iS;
    lastErase = null;
    setStatus("☝️", "DRAWING");
    return;
  }

  if (stable === "erase") {
    moveState = null;
    currentStroke = null;
    prevPoint = null;
    smoothBuffer = [];
    const r = 28; // fixed medium eraser — not tied to brush size
    erasures.push({ point: wP, radius: r });
    applyEraser(wP, r);
    lastErase = pS;
    lastCursor = null;
    setStatus("🔴", "ERASING");
    return;
  }

  if (stable === "idle") {
    currentStroke = null;
    prevPoint = null;
    smoothBuffer = [];
    moveState = null;
    lastCursor = null;
    lastErase = null;
    setStatus("✊", "IDLE");
    return;
  }

  currentStroke = null;
  prevPoint = null;
  moveState = null;
  lastCursor = iS;
  lastErase = null;
  setStatus("✋", "READY");
}

// ─── Actions ──────────────────────────────────────────────────────────────────
function clearCanvas() {
  strokes = [];
  erasures = [];
  particles = [];
  currentStroke = null;
  prevPoint = null;
  smoothBuffer = [];
  redrawAll();
  setStatus("🧹", "CLEARED");
  setTimeout(() => setStatus("✋", "READY"), 700);
}

function undo() {
  strokes.pop();
  currentStroke = null;
  prevPoint = null;
  smoothBuffer = [];
  redrawAll();
  setStatus("↶", "UNDONE");
  setTimeout(() => setStatus("✋", "READY"), 700);
}

function saveImage() {
  const a = document.createElement("a");
  a.download = "neondraw.png";
  a.href = drawCanvas.toDataURL("image/png");
  a.click();
}

function resetMove() {
  sceneOffset = { x: 0, y: 0 };
  moveState = null;
  redrawAll();
  setStatus("◎", "CENTERED");
  setTimeout(() => setStatus("✋", "READY"), 700);
}

// ─── Particle logic moved to onResults to sync with overlay clear ──────────

// ─── MediaPipe ────────────────────────────────────────────────────────────────
const hands = new Hands({
  locateFile: (f) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${f}`,
});
hands.setOptions({
  maxNumHands: 1,
  modelComplexity: 1,
  minDetectionConfidence: 0.7,
  minTrackingConfidence: 0.7,
});

hands.onResults((results) => {
  const w = window.innerWidth,
    h = window.innerHeight;
  overlayCtx.clearRect(0, 0, w, h);

  if (particles.length > 0) {
    tickParticles();
    drawParticles();
  }

  if (!results.multiHandLandmarks?.length) {
    candidateGesture = "idle";
    candidateFrames = 0;
    activeGesture = "idle";
    currentStroke = null;
    prevPoint = null;
    smoothBuffer = [];
    moveState = null;
    lastCursor = null;
    lastErase = null;
    setStatus("✋", "READY");
    return;
  }

  const lm = results.multiHandLandmarks[0];
  drawHandOverlay(lm);
  processHand(lm);
  if (lastCursor) drawCursor(lastCursor.x, lastCursor.y, selectedColor);
  if (lastErase) drawEraseCursor(lastErase.x, lastErase.y);
});

// ─── Camera ───────────────────────────────────────────────────────────────────
async function initCamera() {
  if (cameraStarted) return;
  cameraStarted = true;
  loadingBadge.classList.add("show");
  setStatus("⏳", "INITIALIZING");
  camera = new Camera(video, {
    width: 1280,
    height: 720,
    onFrame: async () => {
      await hands.send({ image: video });
    },
  });
  try {
    await camera.start();
    loadingBadge.classList.remove("show");
    setStatus("✋", "READY");
  } catch (e) {
    console.error(e);
    loadingBadge.textContent = "CAMERA FAILED TO START";
    loadingBadge.classList.add("show");
  }
}

// ─── Event listeners ──────────────────────────────────────────────────────────
startBtn.addEventListener("click", async () => {
  intro.classList.add("hidden");
  await initCamera();
});

thicknessInput.addEventListener("input", () => {
  brushSize = parseInt(thicknessInput.value, 10);
  updateControlsFromUI();
});
glowInput.addEventListener("input", () => {
  glowStrength = parseInt(glowInput.value, 10);
  updateControlsFromUI();
});
swatchGrid.addEventListener("click", (e) => {
  const sw = e.target.closest(".swatch");
  if (!sw) return;
  document
    .querySelectorAll(".swatch")
    .forEach((s) => s.classList.remove("active"));
  sw.classList.add("active");
  selectedColor = sw.dataset.color;
});

undoBtn.addEventListener("click", undo);
clearBtn.addEventListener("click", clearCanvas);
moveBtn.addEventListener("click", resetMove);
saveBtn.addEventListener("click", saveImage);

function updateControlsFromUI() {
  thicknessValue.textContent = `${brushSize}px`;
  glowValue.textContent = `${Math.round((glowStrength / 60) * 100)}%`;
}

updateControlsFromUI();
resizeCanvas();
setStatus("✋", "READY");
