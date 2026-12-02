// Bikefit metrics. Angles are computed in video pixels so the frame aspect
// ratio does not stretch the joint angles. Ranges are orientation, not a diagnosis.

export const VIS_THRESHOLD = 0.5;
export const SMOOTH_WINDOW = 5;
export const MIN_CADENCE_SECONDS = 5;
export const MAX_SAMPLE_SECONDS = 120;

export const LEFT_INDICES = [11, 13, 15, 23, 25, 27, 29, 31];
export const RIGHT_INDICES = [12, 14, 16, 24, 26, 28, 30, 32];

export const SIDE = {
  left: { shoulder: 11, elbow: 13, wrist: 15, hip: 23, knee: 25, ankle: 27 },
  right: { shoulder: 12, elbow: 14, wrist: 16, hip: 24, knee: 26, ankle: 28 },
};

export function jointAngle(a, b, c) {
  if (!a || !b || !c) return null;
  const abx = a.x - b.x;
  const aby = a.y - b.y;
  const cbx = c.x - b.x;
  const cby = c.y - b.y;
  const mag = Math.hypot(abx, aby) * Math.hypot(cbx, cby);
  if (mag < 1e-6) return null;
  const cos = Math.min(1, Math.max(-1, (abx * cbx + aby * cby) / mag));
  return (Math.acos(cos) * 180) / Math.PI;
}

// Angle of the hip→shoulder line against the horizontal. Upright is near 90°.
export function torsoAngle(hip, shoulder) {
  if (!hip || !shoulder) return null;
  const rise = hip.y - shoulder.y;
  const run = Math.abs(shoulder.x - hip.x);
  if (rise <= 0) return null;
  return (Math.atan2(rise, run) * 180) / Math.PI;
}

export function frameAngles(landmarks, side, width, height) {
  const spec = SIDE[side];
  if (!landmarks || !spec || !(width > 0) || !(height > 0)) {
    return { knee: null, hip: null, elbow: null, back: null };
  }
  const pt = (index) => {
    const p = landmarks[index];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    return { x: p.x * width, y: p.y * height };
  };
  const shoulder = pt(spec.shoulder);
  const elbow = pt(spec.elbow);
  const wrist = pt(spec.wrist);
  const hip = pt(spec.hip);
  const knee = pt(spec.knee);
  const ankle = pt(spec.ankle);
  return {
    knee: jointAngle(hip, knee, ankle),
    hip: jointAngle(shoulder, hip, knee),
    elbow: jointAngle(shoulder, elbow, wrist),
    back: torsoAngle(hip, shoulder),
  };
}

export function visibilitySum(samples, indices) {
  let sum = 0;
  for (const sample of samples) {
    const landmarks = sample?.landmarks;
    if (!landmarks) continue;
    for (const index of indices) sum += landmarks[index]?.visibility ?? 0;
  }
  return sum;
}

export function chooseSide(samples) {
  const left = visibilitySum(samples, LEFT_INDICES);
  const right = visibilitySum(samples, RIGHT_INDICES);
  return { side: left >= right ? "left" : "right", left, right };
}

export function isFrameUsable(landmarks, side, threshold = VIS_THRESHOLD) {
  const spec = SIDE[side];
  if (!landmarks || !spec) return false;
  for (const key of ["hip", "knee", "ankle"]) {
    if ((landmarks[spec[key]]?.visibility ?? 0) < threshold) return false;
  }
  return true;
}

// Linear percentile, same convention as numpy's default (inclusive).
export function percentile(values, p) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  const weight = rank - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

export function movingAverage(values, windowSize = SMOOTH_WINDOW) {
  const half = Math.floor(windowSize / 2);
  return values.map((_, index) => {
    let sum = 0;
    let count = 0;
    for (let cursor = index - half; cursor <= index + half; cursor += 1) {
      if (cursor >= 0 && cursor < values.length && Number.isFinite(values[cursor])) {
        sum += values[cursor];
        count += 1;
      }
    }
    return count ? sum / count : null;
  });
}

function prominence(series, index) {
  const peak = series[index];
  let leftMin = peak;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const value = series[cursor];
    if (!Number.isFinite(value) || value > peak) break;
    leftMin = Math.min(leftMin, value);
  }
  let rightMin = peak;
  for (let cursor = index + 1; cursor < series.length; cursor += 1) {
    const value = series[cursor];
    if (!Number.isFinite(value) || value > peak) break;
    rightMin = Math.min(rightMin, value);
  }
  return peak - Math.max(leftMin, rightMin);
}

// Local maxima of the window-5 smoothed knee angle.
// Separation and prominence keep a single noisy sample from counting as a pedal stroke.
// 4° is enough after a 5-sample average. At 8 fps that window is close to one
// crank turn around 90 rpm, so the smoothed peaks are much smaller than the raw swing.
export function kneePeakIndices(values, times, { minSeparation = 0.35, minProminence = 4 } = {}) {
  const smooth = movingAverage(values, SMOOTH_WINDOW);
  const peaks = [];
  for (let index = 1; index < smooth.length - 1; index += 1) {
    const value = smooth[index];
    if (!Number.isFinite(value) || !Number.isFinite(smooth[index - 1]) || !Number.isFinite(smooth[index + 1])) continue;
    if (value > smooth[index - 1] && value > smooth[index + 1] && prominence(smooth, index) >= minProminence) {
      peaks.push(index);
    }
  }
  const kept = [];
  for (const index of peaks) {
    if (!kept.length || times[index] - times[kept[kept.length - 1]] >= minSeparation) {
      kept.push(index);
    } else if (smooth[index] > smooth[kept[kept.length - 1]]) {
      kept[kept.length - 1] = index;
    }
  }
  return kept;
}

export function measurementSpan(times, fps) {
  if (!times.length || !(fps > 0)) return 0;
  if (times.length === 1) return 1 / fps;
  return times[times.length - 1] - times[0] + 1 / fps;
}

export function sampleTimes(duration, fps, maxSeconds = MAX_SAMPLE_SECONDS) {
  if (!(duration > 0) || !(fps > 0) || !Number.isFinite(duration)) {
    return { times: [], truncated: false };
  }
  const limit = Math.min(duration, maxSeconds);
  const truncated = duration > maxSeconds + 1e-3;
  const dt = 1 / fps;
  const end = Math.max(0, limit - Math.min(0.04, dt / 2));
  const times = [];
  for (let t = 0; t <= end + 1e-9; t += dt) {
    times.push(Number(Math.min(t, end).toFixed(4)));
    if (times.length >= 4000) break;
  }
  return { times, truncated };
}

export function nearestSample(samples, time) {
  if (!samples?.length) return null;
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t < time) lo = mid + 1;
    else hi = mid;
  }
  const next = samples[lo];
  const prev = samples[lo - 1];
  if (!prev) return next;
  return Math.abs(next.t - time) <= Math.abs(prev.t - time) ? next : prev;
}

export function formatDeg(value) {
  return `${Math.round(value)}°`;
}

export function formatSeconds(value) {
  return `${value.toFixed(1).replace(".", ",")} s`;
}

export function formatClock(value) {
  const total = Math.max(0, Math.round(value || 0));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function finite(values) {
  return values.filter((value) => Number.isFinite(value));
}

function rangedRow({ id, label, raw, min, max, sentence }) {
  if (!Number.isFinite(raw)) {
    return {
      id,
      label,
      display: "–",
      inRange: null,
      rangeText: `${min}–${max}°`,
      sentence: "Zu wenig sichtbare Bilder für diesen Wert.",
    };
  }
  const shown = Math.round(raw);
  let inRange = shown >= min && shown <= max;
  return {
    id,
    label,
    display: `${shown}°`,
    inRange,
    rangeText: `${min}–${max}°`,
    sentence: sentence(shown),
  };
}

function sideLine(side, left, right) {
  if (left === right) return "Beide Seiten sind gleich sichtbar. Gewertet wird die linke.";
  if (side === "left") return "Ausgewertet wird die linke Körperseite. Sie ist besser sichtbar.";
  return "Ausgewertet wird die rechte Körperseite. Sie ist besser sichtbar.";
}

export function analyze(samples, { width, height, fps, duration, truncated = false }) {
  const detected = samples.filter((sample) => sample.landmarks && sample.landmarks.length >= 33);
  const choice = chooseSide(detected);
  const kept = [];
  let dropped = 0;
  for (const sample of detected) {
    if (isFrameUsable(sample.landmarks, choice.side)) kept.push(sample);
    else dropped += 1;
  }
  const angles = kept.map((sample) => ({
    t: sample.t,
    ...frameAngles(sample.landmarks, choice.side, width, height),
  }));
  const knee = finite(angles.map((row) => row.knee));
  const hip = finite(angles.map((row) => row.hip));
  const back = finite(angles.map((row) => row.back));
  const elbow = finite(angles.map((row) => row.elbow));
  const span = measurementSpan(angles.map((row) => row.t), fps);

  const rows = [
    rangedRow({
      id: "kneeExt",
      label: "Knie gestreckt (unten)",
      raw: percentile(knee, 95),
      min: 140,
      max: 150,
      sentence: (n) => {
        if (n > 150) return `Unten ist dein Knie ${n}° gestreckt. Über 150° kann der Sattel zu hoch stehen.`;
        if (n < 140) return `Unten ist dein Knie ${n}° gestreckt. Unter 140° kann der Sattel zu tief stehen.`;
        return `Unten ist dein Knie ${n}° gestreckt. Das liegt im Richtbereich 140–150°.`;
      },
    }),
    rangedRow({
      id: "kneeFlex",
      label: "Knie gebeugt (oben)",
      raw: percentile(knee, 5),
      min: 65,
      max: 80,
      sentence: (n) => {
        if (n < 65) return `Oben ist dein Knie ${n}° gebeugt. Unter 65° kann der Sattel zu tief oder zu weit vorn stehen, oder die Kurbel ist lang.`;
        if (n > 80) return `Oben ist dein Knie ${n}° gebeugt. Über 80° bleibt das Knie oben relativ gestreckt.`;
        return `Oben ist dein Knie ${n}° gebeugt. Das liegt im Richtbereich 65–80°.`;
      },
    }),
    rangedRow({
      id: "hip",
      label: "Hüfte geschlossen",
      raw: percentile(hip, 5),
      min: 45,
      max: 70,
      sentence: (n) => {
        if (n < 45) return `Deine Hüfte schließt sich bis auf ${n}°. Unter 45° ist die Beugung sehr eng.`;
        if (n > 70) return `Deine Hüfte schließt sich bis auf ${n}°. Über 70° bleibt die Hüfte relativ offen.`;
        return `Deine Hüfte schließt sich bis auf ${n}°. Das liegt im Richtbereich 45–70°.`;
      },
    }),
    rangedRow({
      id: "back",
      label: "Rückenwinkel",
      raw: percentile(back, 50),
      min: 35,
      max: 60,
      sentence: (n) => {
        if (n < 35) return `Dein Rücken steht bei ${n}° zur Horizontalen. Unter 35° ist die Haltung sehr gestreckt.`;
        if (n > 60) return `Dein Rücken steht bei ${n}° zur Horizontalen. Über 60° sitzt du aufrechter. Bei Trailbikes ist das üblich.`;
        return `Dein Rücken steht bei ${n}° zur Horizontalen. Das liegt im Richtbereich 35–60°.`;
      },
    }),
    rangedRow({
      id: "elbow",
      label: "Ellbogen",
      raw: percentile(elbow, 50),
      min: 145,
      max: 170,
      sentence: (n) => {
        if (n > 170) return `Dein Ellbogen liegt bei ${n}°. Über 170° sind die Arme nahezu durchgestreckt.`;
        if (n < 145) return `Dein Ellbogen liegt bei ${n}°. Unter 145° ist der Arm stark gebeugt. Das Cockpit kann kurz oder tief sein.`;
        return `Dein Ellbogen liegt bei ${n}°. Das liegt im Richtbereich 145–170°.`;
      },
    }),
  ];

  const kneeSeries = angles
    .filter((row) => Number.isFinite(row.knee))
    .map((row) => ({ t: row.t, knee: row.knee }));
  let cadence;
  if (span < MIN_CADENCE_SECONDS) {
    cadence = {
      id: "cadence",
      label: "Trittfrequenz",
      display: "–",
      inRange: null,
      rangeText: "keiner",
      sentence: "Trittfrequenz erst ab 5 Sekunden Messdauer.",
    };
  } else {
    const peaks = kneePeakIndices(
      kneeSeries.map((row) => row.knee),
      kneeSeries.map((row) => row.t),
    );
    if (peaks.length < 2) {
      cadence = {
        id: "cadence",
        label: "Trittfrequenz",
        display: "–",
        inRange: null,
        rangeText: "keiner",
        sentence: "Die Trittfrequenz ließ sich aus dem Kniewinkel nicht bestimmen.",
      };
    } else {
      const start = kneeSeries[peaks[0]].t;
      const end = kneeSeries[peaks[peaks.length - 1]].t;
      const rpm = ((peaks.length - 1) / (end - start)) * 60;
      const shown = Math.round(rpm);
      cadence = {
        id: "cadence",
        label: "Trittfrequenz",
        display: `${shown} U/min`,
        inRange: null,
        rangeText: "keiner",
        sentence: `Deine Trittfrequenz liegt bei ${shown} U/min. Dafür gibt es keinen festen Richtbereich.`,
      };
    }
  }
  rows.push(cadence);

  const reportSide = detected.length
    ? sideLine(choice.side, choice.left, choice.right)
    : "Keine Körperseite erkennbar.";

  const noPerson = samples.length - detected.length;
  const parts = [`${kept.length} von ${samples.length} Bildern ausgewertet.`];
  if (dropped > 0) {
    parts.push(`${dropped} verworfen, weil Hüfte, Knie oder Knöchel unter Sichtbarkeit ${String(VIS_THRESHOLD).replace(".", ",")} lagen.`);
  }
  if (noPerson > 0) parts.push(`${noPerson} ohne erkennbare Person.`);
  if (truncated) parts.push("Ausgewertet wurden die ersten 2 Minuten.");

  const report = {
    side: choice.side,
    sideLine: reportSide,
    frameLine: parts.join(" "),
    span,
    fps,
    duration,
    truncated,
    sampledCount: samples.length,
    detectedCount: detected.length,
    keptCount: kept.length,
    droppedCount: dropped,
    rows,
    kneeSeries,
  };
  report.protocol = protocolText(report);
  return report;
}

export function protocolText(report) {
  const lines = [
    "Bikefit Check",
    "Richtwerte sind eine Orientierung, keine Diagnose.",
    "",
    report.sideLine,
    report.frameLine,
    `Messdauer: ${formatSeconds(report.span)}`,
    `Abtastrate: ${report.fps} Bilder/s`,
    "",
  ];
  for (const row of report.rows) {
    lines.push(`${row.label}: ${row.display}`);
    lines.push(`Richtbereich: ${row.rangeText}`);
    lines.push(row.sentence);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

export function kneeChartSvg(series) {
  if (!series.length) return "";
  const width = 360;
  const height = 200;
  const padL = 46;
  const padR = 8;
  const padT = 12;
  const padB = 24;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const values = series.map((row) => row.knee);
  let yMin = Math.min(50, 140, ...values);
  let yMax = Math.max(170, 150, ...values);
  const slack = Math.max(4, (yMax - yMin) * 0.06);
  yMin -= slack;
  yMax += slack;
  const yOf = (value) => padT + (1 - (value - yMin) / (yMax - yMin)) * plotH;
  const t0 = series[0].t;
  const t1 = series[series.length - 1].t;
  const xOf = (t) => padL + (t1 === t0 ? 0.5 : (t - t0) / (t1 - t0)) * plotW;
  const y140 = yOf(140);
  const y150 = yOf(150);
  const bandY = Math.min(y140, y150);
  const bandH = Math.max(1, Math.abs(y150 - y140));
  const points = series.map((row) => `${xOf(row.t).toFixed(2)},${yOf(row.knee).toFixed(2)}`).join(" ");
  const curve = series.length === 1
    ? `<circle cx="${xOf(series[0].t).toFixed(2)}" cy="${yOf(series[0].knee).toFixed(2)}" r="3" fill="currentColor" />`
    : `<polyline points="${points}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />`;
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Kniewinkel über die Zeit. Türkises Band: 140 bis 150 Grad.">
  <title>Kniewinkel</title>
  <rect class="band" x="${padL}" y="${bandY.toFixed(2)}" width="${plotW}" height="${bandH.toFixed(2)}" fill="#01cfd5" opacity="0.4"></rect>
  ${curve}
  <text x="4" y="${(y150 + 4).toFixed(1)}" font-size="11" font-family="IBM Plex Mono, ui-monospace, monospace" fill="currentColor">150°</text>
  <text x="4" y="${(y140 + 4).toFixed(1)}" font-size="11" font-family="IBM Plex Mono, ui-monospace, monospace" fill="currentColor">140°</text>
  <text x="${padL}" y="${height - 6}" font-size="11" font-family="IBM Plex Mono, ui-monospace, monospace" fill="currentColor">${formatClock(t0)}</text>
  <text x="${width - padR}" y="${height - 6}" text-anchor="end" font-size="11" font-family="IBM Plex Mono, ui-monospace, monospace" fill="currentColor">${formatClock(t1)}</text>
</svg>`;
}
