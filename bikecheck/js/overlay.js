import { SIDE, VIS_THRESHOLD, formatDeg } from "./metrics.js";

const BONES = [
  [11, 12],
  [11, 13], [13, 15],
  [12, 14], [14, 16],
  [11, 23], [12, 24],
  [23, 24],
  [23, 25], [25, 27], [27, 31],
  [24, 26], [26, 28], [28, 32],
];

const JOINTS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];

function visible(landmarks, index) {
  return (landmarks[index]?.visibility ?? 0) >= VIS_THRESHOLD;
}

function xy(landmarks, index, width, height) {
  const point = landmarks[index];
  return [point.x * width, point.y * height];
}

function overlaps(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function label(ctx, x, y, text, dpr, biasX, biasY, placed) {
  const fontPx = Math.round(14 * dpr);
  const pad = 3 * dpr;
  ctx.font = `500 ${fontPx}px "Cascadia Code", ui-monospace, monospace`;
  ctx.textBaseline = "alphabetic";
  const tw = ctx.measureText(text).width;
  const th = fontPx;
  const gap = th + pad * 2;
  const tries = [
    [biasX, biasY],
    [biasX, biasY + gap],
    [biasX, biasY - gap],
    [biasX + tw + pad, biasY],
    [biasX - tw - pad, biasY],
  ];
  for (const [ox, oy] of tries) {
    let left = x + ox;
    let baseline = y + oy;
    left = Math.min(Math.max(pad, left), ctx.canvas.width - tw - pad * 2);
    baseline = Math.min(Math.max(th + pad, baseline), ctx.canvas.height - pad);
    const rect = {
      left: left - pad,
      top: baseline - th,
      right: left + tw + pad,
      bottom: baseline + pad,
    };
    if (placed.some((other) => overlaps(rect, other))) continue;
    ctx.fillStyle = "#0A0A0A";
    ctx.fillRect(rect.left, rect.top, tw + pad * 2, th + pad);
    ctx.fillStyle = "#FFFFFF";
    ctx.fillText(text, left, baseline - pad * 0.2);
    placed.push(rect);
    return;
  }
}

export function drawOverlay(ctx, { landmarks, angles, side, dpr = 1 }) {
  const width = ctx.canvas.width;
  const height = ctx.canvas.height;
  ctx.clearRect(0, 0, width, height);
  if (!landmarks) return;

  ctx.lineWidth = Math.max(2, 2.25 * dpr);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#FFFFFF";
  ctx.beginPath();
  for (const [from, to] of BONES) {
    if (!visible(landmarks, from) || !visible(landmarks, to)) continue;
    const [x1, y1] = xy(landmarks, from, width, height);
    const [x2, y2] = xy(landmarks, to, width, height);
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  }
  if (visible(landmarks, 0) && (visible(landmarks, 11) || visible(landmarks, 12))) {
    const [nx, ny] = xy(landmarks, 0, width, height);
    const shoulders = [11, 12].filter((index) => visible(landmarks, index));
    const sx = shoulders.reduce((sum, index) => sum + landmarks[index].x, 0) / shoulders.length;
    const sy = shoulders.reduce((sum, index) => sum + landmarks[index].y, 0) / shoulders.length;
    ctx.moveTo(nx, ny);
    ctx.lineTo(sx * width, sy * height);
  }
  ctx.stroke();

  ctx.fillStyle = "#FFFFFF";
  const radius = Math.max(3, 3.5 * dpr);
  for (const index of JOINTS) {
    if (!visible(landmarks, index)) continue;
    const [x, y] = xy(landmarks, index, width, height);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  const spec = SIDE[side];
  if (!spec || !angles) return;
  const placed = [];
  const dist = 22 * dpr;
  const beyond = (from, to) => {
    const [x1, y1] = xy(landmarks, from, width, height);
    const [x2, y2] = xy(landmarks, to, width, height);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    return [x2 + (dx / len) * dist, y2 + (dy / len) * dist];
  };
  const stampBeyond = (from, to, value) => {
    if (!visible(landmarks, from) || !visible(landmarks, to) || !Number.isFinite(value)) return;
    const [x, y] = beyond(from, to);
    label(ctx, x, y, formatDeg(value), dpr, 0, 0, placed);
  };
  stampBeyond(spec.shoulder, spec.elbow, angles.elbow);
  stampBeyond(spec.hip, spec.knee, angles.knee);
  stampBeyond(spec.knee, spec.hip, angles.hip);
  if (Number.isFinite(angles.back) && visible(landmarks, spec.shoulder)) {
    const [sx, sy] = xy(landmarks, spec.shoulder, width, height);
    label(ctx, sx, sy, formatDeg(angles.back), dpr, 0, -28 * dpr, placed);
  }
}
