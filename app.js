(() => {
  /** @type {HTMLCanvasElement} */
  const canvas = document.getElementById("board");
  const ctx = canvas.getContext("2d", { alpha: true, desynchronized: true });
  const boardFrame = canvas.closest(".boardFrame");

  const toolChalkBtn = document.getElementById("toolChalk");
  const toolEraserBtn = document.getElementById("toolEraser");
  const toolHandBtn = document.getElementById("toolHand");
  const palette = document.getElementById("palette");
  const colorPicker = document.getElementById("colorPicker");
  const chalkSize = document.getElementById("chalkSize");
  const chalkSizeOut = document.getElementById("chalkSizeOut");
  const eraserSize = document.getElementById("eraserSize");
  const eraserSizeOut = document.getElementById("eraserSizeOut");
  const undoBtn = document.getElementById("undo");
  const redoBtn = document.getElementById("redo");
  const clearBtn = document.getElementById("clear");
  const saveBtn = document.getElementById("save");
  const saveSvgBtn = document.getElementById("saveSvg");
  const fullscreenBtn = document.getElementById("fullscreen");
  const zoomInBtn = document.getElementById("zoomIn");
  const zoomOutBtn = document.getElementById("zoomOut");
  const zoomResetBtn = document.getElementById("zoomReset");
  const saveProjectBtn = document.getElementById("saveProject");
  const loadProjectInput = document.getElementById("loadProject");
  const stageHint = document.getElementById("stageHint");
  const cursorPreview = document.getElementById("cursorPreview");

  const state = {
    tool: "chalk", // 'chalk' | 'eraser' | 'hand'
    color: "#f7f7f7",
    chalkSize: Number(chalkSize.value),
    eraserSize: Number(eraserSize.value),
    drawing: false,
    last: null,
    hintHidden: false,
    spaceDown: false,
    panning: false,
    panLast: null,
    view: { x: 0, y: 0, scale: 1 },
    currentStroke: null,
  };

  const STORAGE_KEY = "blackboard.project.v1";
  const SCALE_LIMITS = { min: 0.02, max: 60 }; // practically "infinite"
  const REBASE_THRESHOLD = 2_000_000; // world units; keep coordinates numerically stable
  const EXPORT_MAX_PX = 8192; // safe-ish cap for most browsers/GPUs

  /** @type {{type:'chalk'|'eraser', color?:string, size:number, points:{x:number,y:number,p:number}[]}[]} */
  let strokes = [];
  /** @type {typeof strokes} */
  let redoStack = [];

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function nowIso() {
    return new Date().toISOString().replace(/[:.]/g, "-");
  }

  function boardRect() {
    return canvas.getBoundingClientRect();
  }

  function screenToWorld(clientX, clientY) {
    const rect = boardRect();
    const dpr = window.devicePixelRatio || 1;
    const sx = (clientX - rect.left) * dpr;
    const sy = (clientY - rect.top) * dpr;
    return { x: (sx - state.view.x) / state.view.scale, y: (sy - state.view.y) / state.view.scale };
  }

  function worldToScreen(x, y) {
    return { x: x * state.view.scale + state.view.x, y: y * state.view.scale + state.view.y };
  }

  function applyViewTransform(targetCtx) {
    targetCtx.setTransform(state.view.scale, 0, 0, state.view.scale, state.view.x, state.view.y);
  }

  function rebaseIfNeeded() {
    // If coordinates grow too large, precision drops; shift everything back near origin.
    const b = strokesBounds();
    const tooFar =
      Math.abs(b.minX) > REBASE_THRESHOLD ||
      Math.abs(b.minY) > REBASE_THRESHOLD ||
      Math.abs(b.maxX) > REBASE_THRESHOLD ||
      Math.abs(b.maxY) > REBASE_THRESHOLD;
    if (!tooFar) return;

    // Shift so that bounds center moves near (0,0)
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;

    for (const s of strokes) {
      for (const p of s.points) {
        p.x -= cx;
        p.y -= cy;
      }
    }

    // Keep the same on-screen view by updating view translation accordingly.
    // screen = world*scale + view => after world' = world - c, we need view' = view + c*scale
    state.view.x += cx * state.view.scale;
    state.view.y += cy * state.view.scale;
  }

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));

    if (canvas.width === w && canvas.height === h) return;

    // Preserve drawing when resizing
    const prev = document.createElement("canvas");
    prev.width = canvas.width || 1;
    prev.height = canvas.height || 1;
    prev.getContext("2d").drawImage(canvas, 0, 0);

    canvas.width = w;
    canvas.height = h;

    // Keep current view centered
    if (state.view.x === 0 && state.view.y === 0) {
      state.view.x = canvas.width * 0.05;
      state.view.y = canvas.height * 0.10;
    }
    redraw();
  }

  function setTool(nextTool) {
    state.tool = nextTool;
    toolChalkBtn.classList.toggle("is-active", nextTool === "chalk");
    toolEraserBtn.classList.toggle("is-active", nextTool === "eraser");
    toolHandBtn?.classList.toggle("is-active", nextTool === "hand");
    toolChalkBtn.setAttribute("aria-selected", nextTool === "chalk" ? "true" : "false");
    toolEraserBtn.setAttribute("aria-selected", nextTool === "eraser" ? "true" : "false");
    toolHandBtn?.setAttribute("aria-selected", nextTool === "hand" ? "true" : "false");
    updateCursorPreviewVisibility();
  }

  function setColor(hex) {
    state.color = hex;
    colorPicker.value = hex;
    for (const btn of palette.querySelectorAll(".swatch")) {
      btn.classList.toggle("is-active", (btn.dataset.color || "").toLowerCase() === hex.toLowerCase());
      btn.style.setProperty("--c", btn.dataset.color);
    }
  }

  function setChalkSize(v) {
    state.chalkSize = Number(v);
    chalkSize.value = String(state.chalkSize);
    chalkSizeOut.value = String(state.chalkSize);
    chalkSizeOut.textContent = String(state.chalkSize);
  }

  function setEraserSize(v) {
    state.eraserSize = Number(v);
    eraserSize.value = String(state.eraserSize);
    eraserSizeOut.value = String(state.eraserSize);
    eraserSizeOut.textContent = String(state.eraserSize);
    updateCursorPreviewSize();
  }

  function updateCursorPreviewVisibility() {
    if (!cursorPreview) return;
    const visible = state.tool === "eraser";
    cursorPreview.classList.toggle("is-visible", visible);
    if (!visible) cursorPreview.style.transform = "translate(-100px, -100px)";
  }

  function updateCursorPreviewSize() {
    if (!cursorPreview) return;
    const px = Math.max(8, state.eraserSize * state.view.scale);
    cursorPreview.style.width = `${px}px`;
    cursorPreview.style.height = `${px}px`;
  }

  function updateCursorPreviewPosition(clientX, clientY) {
    if (!cursorPreview) return;
    if (state.tool !== "eraser") return;
    const rect = boardRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const w = cursorPreview.offsetWidth || 0;
    const h = cursorPreview.offsetHeight || 0;
    cursorPreview.style.transform = `translate(${x - w / 2}px, ${y - h / 2}px)`;
  }

  function canvasPointFromEvent(e) {
    const w = screenToWorld(e.clientX, e.clientY);
    const pressure = typeof e.pressure === "number" && e.pressure > 0 ? e.pressure : 0.5;
    return { x: w.x, y: w.y, pressure };
  }

  // --- Chalk brush (imperfect, dusty) ---
  function drawChalkSegment(a, b, color, baseSize, pressure) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.0001) return;

    const p = clamp(pressure, 0.08, 1);
    const size = baseSize * (0.55 + 0.95 * p);

    // Stroke direction & perpendicular (for rough edges)
    const ang = Math.atan2(dy, dx);
    const nx = -Math.sin(ang);
    const ny = Math.cos(ang);

    // More speed => more gaps, less opacity
    const speed = dist;
    const gapProb = clamp(0.03 + speed / 700, 0.03, 0.22);

    const steps = clamp(Math.max(1, Math.floor(dist / 1.05)), 1, 900);
    const grains = Math.max(14, Math.floor(size * 2.2));

    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // 1) Base "compressed chalk" layer: slightly broken edges
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.62 + 0.18 * p;
    ctx.lineWidth = size;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();

    // 2) Edge roughness: two offset lighter strokes
    ctx.globalAlpha = 0.16 + 0.08 * p;
    ctx.lineWidth = Math.max(1, size * 0.72);
    const edgeOffset = size * (0.24 + Math.random() * 0.18);
    ctx.beginPath();
    ctx.moveTo(a.x + nx * edgeOffset, a.y + ny * edgeOffset);
    ctx.lineTo(b.x + nx * edgeOffset, b.y + ny * edgeOffset);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(a.x - nx * edgeOffset, a.y - ny * edgeOffset);
    ctx.lineTo(b.x - nx * edgeOffset, b.y - ny * edgeOffset);
    ctx.stroke();

    // 3) Powder grains: lots of tiny dots/short streaks with gaps
    ctx.fillStyle = color;
    for (let i = 0; i < steps; i++) {
      if (Math.random() < gapProb) continue;
      const t = i / steps;
      const x = a.x + dx * t;
      const y = a.y + dy * t;

      const edge = (Math.random() - 0.5) * (size * 1.15);
      const along = (Math.random() - 0.5) * (size * 0.35);
      const px = x + nx * edge + Math.cos(ang) * along;
      const py = y + ny * edge + Math.sin(ang) * along;

      const local = Math.random();
      const r = Math.max(0.35, (size * 0.10 + size * 0.18 * local) * (0.75 + 0.55 * p));
      const a1 = (0.05 + 0.11 * Math.random()) * (0.75 + 0.6 * p);
      ctx.globalAlpha = a1;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();

      // occasional chalk "flake" streak
      if (Math.random() < 0.10) {
        ctx.globalAlpha = (0.06 + 0.08 * Math.random()) * (0.7 + 0.7 * p);
        ctx.lineWidth = Math.max(0.7, r * (0.55 + Math.random() * 0.9));
        const len = size * (0.18 + Math.random() * 0.35);
        const j = (Math.random() - 0.5) * size * 0.22;
        ctx.beginPath();
        ctx.moveTo(px - Math.cos(ang) * len * 0.5 + nx * j, py - Math.sin(ang) * len * 0.5 + ny * j);
        ctx.lineTo(px + Math.cos(ang) * len * 0.5 + nx * j, py + Math.sin(ang) * len * 0.5 + ny * j);
        ctx.stroke();
      }
    }

    // 4) Soft bloom (chalk haze)
    ctx.globalAlpha = 0.07 + 0.06 * p;
    ctx.lineWidth = size * 1.85;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();

    // 5) Extra dust burst (concentrated, like real chalk)
    ctx.globalAlpha = 0.06 + 0.06 * p;
    const dustCount = Math.floor(grains * (0.25 + 0.2 * p));
    for (let k = 0; k < dustCount; k++) {
      const t = Math.random();
      const x = a.x + dx * t;
      const y = a.y + dy * t;
      const spread = size * (0.9 + Math.random() * 1.1);
      const px = x + (Math.random() - 0.5) * spread;
      const py = y + (Math.random() - 0.5) * spread;
      const r = Math.max(0.35, size * 0.06 * Math.random());
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  function eraseSegment(a, b, baseSize, pressure) {
    const size = baseSize * (0.8 + 0.9 * clamp(pressure, 0.1, 1));
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.strokeStyle = "rgba(0,0,0,1)";
    ctx.lineWidth = size;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();
  }

  function redraw() {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();

    // Render all strokes in order
    ctx.save();
    applyViewTransform(ctx);
    for (const s of strokes) {
      if (s.type === "eraser") {
        // eraser needs destination-out; handled by eraseSegment which sets composite op
        for (let i = 1; i < s.points.length; i++) eraseSegment(s.points[i - 1], s.points[i], s.size, s.points[i].p);
      } else {
        for (let i = 1; i < s.points.length; i++) drawChalkSegment(s.points[i - 1], s.points[i], s.color, s.size, s.points[i].p);
      }
    }
    ctx.restore();
  }

  function hideHintSoon() {
    if (state.hintHidden) return;
    state.hintHidden = true;
    stageHint.style.opacity = "0";
  }

  function onPointerDown(e) {
    e.preventDefault();
    hideHintSoon();
    canvas.setPointerCapture(e.pointerId);
    if (state.tool === "hand" || state.spaceDown || e.button === 1 || (e.pointerType === "mouse" && e.buttons === 4)) {
      state.panning = true;
      state.panLast = { x: e.clientX, y: e.clientY };
      return;
    }
    state.drawing = true;
    const p = canvasPointFromEvent(e);
    state.last = p;
    state.currentStroke = {
      type: state.tool,
      color: state.tool === "chalk" ? state.color : undefined,
      size: state.tool === "chalk" ? state.chalkSize : state.eraserSize,
      points: [{ x: p.x, y: p.y, p: p.pressure }],
    };
  }

  function onPointerMove(e) {
    e.preventDefault();
    updateCursorPreviewPosition(e.clientX, e.clientY);
    if (state.panning && state.panLast) {
      const dx = (e.clientX - state.panLast.x) * (window.devicePixelRatio || 1);
      const dy = (e.clientY - state.panLast.y) * (window.devicePixelRatio || 1);
      state.view.x += dx;
      state.view.y += dy;
      state.panLast = { x: e.clientX, y: e.clientY };
      redraw();
      return;
    }
    if (!state.drawing || !state.last || !state.currentStroke) return;

    const p = canvasPointFromEvent(e);

    // A tiny bit of smoothing
    const mid = { x: (state.last.x + p.x) / 2, y: (state.last.y + p.y) / 2, pressure: p.pressure };
    if (state.tool === "eraser") {
      ctx.save();
      applyViewTransform(ctx);
      eraseSegment(state.last, mid, state.eraserSize, p.pressure);
      eraseSegment(mid, p, state.eraserSize, p.pressure);
      ctx.restore();
    } else {
      ctx.save();
      applyViewTransform(ctx);
      drawChalkSegment(state.last, mid, state.color, state.chalkSize, p.pressure);
      drawChalkSegment(mid, p, state.color, state.chalkSize, p.pressure);
      ctx.restore();
    }
    state.currentStroke.points.push({ x: p.x, y: p.y, p: p.pressure });
    state.last = p;
  }

  function onPointerUp(e) {
    e.preventDefault();
    if (state.panning) {
      state.panning = false;
      state.panLast = null;
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch (_) {}
      return;
    }
    if (!state.drawing) return;
    state.drawing = false;
    state.last = null;
    if (state.currentStroke && state.currentStroke.points.length > 1) {
      strokes.push(state.currentStroke);
      redoStack = [];
      rebaseIfNeeded();
      autosave();
    }
    state.currentStroke = null;
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch (_) {}
  }

  function clearBoard() {
    strokes = [];
    redoStack = [];
    autosave();
    redraw();
  }

  function autosave() {
    try {
      const project = {
        v: 1,
        savedAt: new Date().toISOString(),
        view: state.view,
        strokes,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
    } catch (_) {}
    updateUndoRedoState();
  }

  function tryLoadAutosave() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (!p || p.v !== 1 || !Array.isArray(p.strokes)) return;
      strokes = p.strokes;
      redoStack = [];
      if (p.view && typeof p.view.scale === "number") state.view = p.view;
      redraw();
      updateUndoRedoState();
    } catch (_) {}
  }

  function updateUndoRedoState() {
    if (undoBtn) undoBtn.disabled = strokes.length === 0;
    if (redoBtn) redoBtn.disabled = redoStack.length === 0;
  }

  function undo() {
    if (strokes.length === 0) return;
    redoStack.push(strokes.pop());
    autosave();
    redraw();
  }

  function redo() {
    if (redoStack.length === 0) return;
    strokes.push(redoStack.pop());
    autosave();
    redraw();
  }

  function setFullscreen() {
    const el = boardFrame || document.documentElement;
    if (!document.fullscreenElement) el.requestFullscreen?.();
    else document.exitFullscreen?.();
  }

  function zoomAt(clientX, clientY, factor) {
    const dpr = window.devicePixelRatio || 1;
    const rect = boardRect();
    const sx = (clientX - rect.left) * dpr;
    const sy = (clientY - rect.top) * dpr;
    const before = { x: (sx - state.view.x) / state.view.scale, y: (sy - state.view.y) / state.view.scale };
    state.view.scale = clamp(state.view.scale * factor, SCALE_LIMITS.min, SCALE_LIMITS.max);
    const after = { x: before.x * state.view.scale + state.view.x, y: before.y * state.view.scale + state.view.y };
    state.view.x += sx - after.x;
    state.view.y += sy - after.y;
    redraw();
    autosave();
    updateCursorPreviewSize();
  }

  function resetView() {
    state.view = { x: canvas.width * 0.05, y: canvas.height * 0.10, scale: 1 };
    redraw();
    autosave();
    updateCursorPreviewSize();
  }

  function strokesBounds() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of strokes) {
      for (const p of s.points) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
      }
    }
    if (!isFinite(minX)) return { minX: 0, minY: 0, maxX: 1000, maxY: 700 };
    // padding by biggest size
    const pad = Math.max(20, ...strokes.map((s) => s.size || 0)) * 1.8;
    return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
  }

  function exportProjectJson() {
    const project = { v: 1, savedAt: new Date().toISOString(), view: state.view, strokes };
    const blob = new Blob([JSON.stringify(project)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `blackboard-project-${nowIso()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function loadProjectFromFile(file) {
    const fr = new FileReader();
    fr.onload = () => {
      try {
        const p = JSON.parse(String(fr.result || ""));
        if (!p || p.v !== 1 || !Array.isArray(p.strokes)) throw new Error("bad project");
        strokes = p.strokes;
        redoStack = [];
        if (p.view && typeof p.view.scale === "number") state.view = p.view;
        autosave();
        redraw();
      } catch (_) {}
    };
    fr.readAsText(file);
  }

  function svgPathFromPoints(points) {
    if (!points || points.length === 0) return "";
    if (points.length === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
    // Quadratic smoothing
    let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
    for (let i = 1; i < points.length - 1; i++) {
      const c = points[i];
      const n = points[i + 1];
      const mx = (c.x + n.x) / 2;
      const my = (c.y + n.y) / 2;
      d += ` Q ${c.x.toFixed(2)} ${c.y.toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`;
    }
    const last = points[points.length - 1];
    d += ` L ${last.x.toFixed(2)} ${last.y.toFixed(2)}`;
    return d;
  }

  function exportSvg() {
    rebaseIfNeeded();
    const b = strokesBounds();
    const w = Math.max(1, b.maxX - b.minX);
    const h = Math.max(1, b.maxY - b.minY);

    const chalkPaths = [];
    const eraserPaths = [];

    for (const s of strokes) {
      const d = svgPathFromPoints(s.points);
      if (!d) continue;
      if (s.type === "eraser") {
        eraserPaths.push(
          `<path d="${d}" fill="none" stroke="#000" stroke-width="${(s.size * 1.02).toFixed(2)}" stroke-linecap="round" stroke-linejoin="round" />`
        );
      } else {
        const c = s.color || "#f7f7f7";
        chalkPaths.push(
          `<path d="${d}" fill="none" stroke="${c}" stroke-width="${s.size.toFixed(2)}" stroke-linecap="round" stroke-linejoin="round" filter="url(#chalk)" opacity="0.96" />`
        );
      }
    }

    const svg =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w.toFixed(0)}" height="${h.toFixed(0)}" viewBox="${b.minX.toFixed(
        2
      )} ${b.minY.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)}">\n` +
      `  <defs>\n` +
      `    <filter id="chalk" x="-20%" y="-20%" width="140%" height="140%">\n` +
      `      <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="2" result="noise"/>\n` +
      `      <feDisplacementMap in="SourceGraphic" in2="noise" scale="1.35" xChannelSelector="R" yChannelSelector="G"/>\n` +
      `      <feGaussianBlur stdDeviation="0.18"/>\n` +
      `    </filter>\n` +
      `    <mask id="eraseMask">\n` +
      `      <rect x="${b.minX.toFixed(2)}" y="${b.minY.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" fill="#fff"/>\n` +
      `      ${eraserPaths.join("\n      ")}\n` +
      `    </mask>\n` +
      `  </defs>\n` +
      `  <rect x="${b.minX.toFixed(2)}" y="${b.minY.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" fill="#000"/>\n` +
      `  <g mask="url(#eraseMask)">\n` +
      `    ${chalkPaths.join("\n    ")}\n` +
      `  </g>\n` +
      `</svg>\n`;

    const blob = new Blob([svg], { type: "image/svg+xml" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `blackboard-${nowIso()}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function exportPng() {
    // Export includes a baked blackboard background for "photo-like" result.
    // We export "content bounds" but cap output size to avoid browser canvas limits.
    const b = strokesBounds();
    const rawW = Math.ceil(Math.max(1, b.maxX - b.minX));
    const rawH = Math.ceil(Math.max(1, b.maxY - b.minY));
    const scale = Math.min(1, EXPORT_MAX_PX / rawW, EXPORT_MAX_PX / rawH);
    const w = Math.max(1, Math.floor(rawW * scale));
    const h = Math.max(1, Math.floor(rawH * scale));

    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const octx = out.getContext("2d");

    // Pure black base (as requested) + subtle grayscale noise
    octx.fillStyle = "#000000";
    octx.fillRect(0, 0, w, h);

    // Fast tiled noise texture (avoids per-pixel on huge exports)
    const noiseTile = document.createElement("canvas");
    noiseTile.width = 220;
    noiseTile.height = 220;
    const nctx = noiseTile.getContext("2d");
    const img = nctx.createImageData(noiseTile.width, noiseTile.height);
    for (let i = 0; i < img.data.length; i += 4) {
      const n = (Math.random() * 26) | 0;
      img.data[i] = n;
      img.data[i + 1] = n;
      img.data[i + 2] = n;
      img.data[i + 3] = 22;
    }
    nctx.putImageData(img, 0, 0);
    octx.save();
    octx.globalAlpha = 0.55;
    octx.fillStyle = octx.createPattern(noiseTile, "repeat");
    octx.fillRect(0, 0, w, h);
    octx.restore();

    // Draw strokes in world coordinates into export canvas
    octx.save();
    // world -> pixels with offset + export scale
    octx.setTransform(scale, 0, 0, scale, -b.minX * scale, -b.minY * scale);
    for (const s of strokes) {
      if (s.type === "eraser") {
        for (let i = 1; i < s.points.length; i++) {
          // reuse eraseSegment but on export ctx
          octx.save();
          octx.globalCompositeOperation = "destination-out";
          octx.strokeStyle = "rgba(0,0,0,1)";
          octx.lineWidth = s.size;
          octx.lineCap = "round";
          octx.lineJoin = "round";
          octx.beginPath();
          octx.moveTo(s.points[i - 1].x, s.points[i - 1].y);
          octx.lineTo(s.points[i].x, s.points[i].y);
          octx.stroke();
          octx.restore();
        }
      } else {
        // Inline chalk render on export context (keeps texture-like look)
        function drawChalkSegmentOnExport(a, b, color, baseSize, pressure) {
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 0.0001) return;
          const p = clamp(pressure, 0.08, 1);
          const size = baseSize * (0.55 + 0.95 * p);
          const ang = Math.atan2(dy, dx);
          const nx = -Math.sin(ang);
          const ny = Math.cos(ang);
          const speed = dist;
          const gapProb = clamp(0.03 + speed / 700, 0.03, 0.22);
          const steps = clamp(Math.max(1, Math.floor(dist / 1.05)), 1, 900);
          const grains = Math.max(14, Math.floor(size * 2.2));

          octx.save();
          octx.globalCompositeOperation = "source-over";
          octx.lineCap = "round";
          octx.lineJoin = "round";
          octx.strokeStyle = color;
          octx.globalAlpha = 0.62 + 0.18 * p;
          octx.lineWidth = size;
          octx.beginPath();
          octx.moveTo(a.x, a.y);
          octx.lineTo(b.x, b.y);
          octx.stroke();

          octx.globalAlpha = 0.16 + 0.08 * p;
          octx.lineWidth = Math.max(1, size * 0.72);
          const edgeOffset = size * (0.24 + Math.random() * 0.18);
          octx.beginPath();
          octx.moveTo(a.x + nx * edgeOffset, a.y + ny * edgeOffset);
          octx.lineTo(b.x + nx * edgeOffset, b.y + ny * edgeOffset);
          octx.stroke();
          octx.beginPath();
          octx.moveTo(a.x - nx * edgeOffset, a.y - ny * edgeOffset);
          octx.lineTo(b.x - nx * edgeOffset, b.y - ny * edgeOffset);
          octx.stroke();

          octx.fillStyle = color;
          for (let i = 0; i < steps; i++) {
            if (Math.random() < gapProb) continue;
            const t = i / steps;
            const x = a.x + dx * t;
            const y = a.y + dy * t;
            const edge = (Math.random() - 0.5) * (size * 1.15);
            const along = (Math.random() - 0.5) * (size * 0.35);
            const px = x + nx * edge + Math.cos(ang) * along;
            const py = y + ny * edge + Math.sin(ang) * along;
            const local = Math.random();
            const r = Math.max(0.35, (size * 0.10 + size * 0.18 * local) * (0.75 + 0.55 * p));
            const a1 = (0.05 + 0.11 * Math.random()) * (0.75 + 0.6 * p);
            octx.globalAlpha = a1;
            octx.beginPath();
            octx.arc(px, py, r, 0, Math.PI * 2);
            octx.fill();
          }
          octx.globalAlpha = 0.07 + 0.06 * p;
          octx.lineWidth = size * 1.85;
          octx.beginPath();
          octx.moveTo(a.x, a.y);
          octx.lineTo(b.x, b.y);
          octx.stroke();

          octx.globalAlpha = 0.06 + 0.06 * p;
          const dustCount = Math.floor(grains * (0.25 + 0.2 * p));
          for (let k = 0; k < dustCount; k++) {
            const t = Math.random();
            const x = a.x + dx * t;
            const y = a.y + dy * t;
            const spread = size * (0.9 + Math.random() * 1.1);
            const px = x + (Math.random() - 0.5) * spread;
            const py = y + (Math.random() - 0.5) * spread;
            const r = Math.max(0.35, size * 0.06 * Math.random());
            octx.beginPath();
            octx.arc(px, py, r, 0, Math.PI * 2);
            octx.fill();
          }
          octx.restore();
        }

        for (let i = 1; i < s.points.length; i++) {
          drawChalkSegmentOnExport(s.points[i - 1], s.points[i], s.color || "#f7f7f7", s.size, s.points[i].p);
        }
      }
    }
    octx.restore();

    try {
      const url = out.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = `blackboard-${nowIso()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (_) {
      // Fallback: export current viewport (always bounded)
      const vp = document.createElement("canvas");
      vp.width = canvas.width;
      vp.height = canvas.height;
      const vctx = vp.getContext("2d");
      vctx.fillStyle = "#000";
      vctx.fillRect(0, 0, vp.width, vp.height);
      vctx.drawImage(canvas, 0, 0);
      const url = vp.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = `blackboard-viewport-${nowIso()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  // --- UI wiring ---
  toolChalkBtn.addEventListener("click", () => setTool("chalk"));
  toolEraserBtn.addEventListener("click", () => setTool("eraser"));
  toolHandBtn?.addEventListener("click", () => setTool("hand"));

  palette.addEventListener("click", (e) => {
    const btn = e.target.closest(".swatch");
    if (!btn) return;
    const c = btn.dataset.color;
    if (!c) return;
    setTool("chalk");
    setColor(c);
  });

  colorPicker.addEventListener("input", () => {
    setTool("chalk");
    setColor(colorPicker.value);
    for (const btn of palette.querySelectorAll(".swatch")) btn.classList.remove("is-active");
  });

  chalkSize.addEventListener("input", () => setChalkSize(chalkSize.value));
  eraserSize.addEventListener("input", () => setEraserSize(eraserSize.value));
  undoBtn?.addEventListener("click", () => undo());
  redoBtn?.addEventListener("click", () => redo());
  clearBtn.addEventListener("click", () => clearBoard());
  saveBtn.addEventListener("click", () => exportPng());
  saveSvgBtn?.addEventListener("click", () => exportSvg());
  fullscreenBtn?.addEventListener("click", () => setFullscreen());
  zoomInBtn?.addEventListener("click", () => zoomAt(boardRect().left + boardRect().width / 2, boardRect().top + boardRect().height / 2, 1.18));
  zoomOutBtn?.addEventListener("click", () => zoomAt(boardRect().left + boardRect().width / 2, boardRect().top + boardRect().height / 2, 1 / 1.18));
  zoomResetBtn?.addEventListener("click", () => resetView());
  saveProjectBtn?.addEventListener("click", () => exportProjectJson());
  loadProjectInput?.addEventListener("change", () => {
    const f = loadProjectInput.files && loadProjectInput.files[0];
    if (f) loadProjectFromFile(f);
    loadProjectInput.value = "";
  });

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("pointerleave", onPointerUp);
  canvas.addEventListener("pointerenter", (e) => updateCursorPreviewPosition(e.clientX, e.clientY));

  // Prevent scroll-to-zoom gestures from interfering on touch devices
  document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1 / 1.12 : 1.12;
      zoomAt(e.clientX, e.clientY, factor);
    },
    { passive: false }
  );

  window.addEventListener("keydown", (e) => {
    if (e.code === "Space") state.spaceDown = true;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (mod && (e.key === "y" || e.key === "Y")) {
      e.preventDefault();
      redo();
    } else if (mod && (e.key === "s" || e.key === "S")) {
      e.preventDefault();
      exportPng();
    }
  });
  window.addEventListener("keyup", (e) => {
    if (e.code === "Space") state.spaceDown = false;
  });

  document.addEventListener("fullscreenchange", () => {
    if (!fullscreenBtn) return;
    fullscreenBtn.textContent = document.fullscreenElement ? "退出全屏" : "全屏";
  });

  // Init
  setTool("chalk");
  setColor(state.color);
  setChalkSize(state.chalkSize);
  setEraserSize(state.eraserSize);
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);

  if (boardFrame && "ResizeObserver" in window) {
    const ro = new ResizeObserver(() => resizeCanvas());
    ro.observe(boardFrame);
  }

  // initial view + restore project
  tryLoadAutosave();
  if (strokes.length === 0) resetView();
  updateUndoRedoState();
  updateCursorPreviewVisibility();
  updateCursorPreviewSize();
})();

