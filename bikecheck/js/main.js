import { FilesetResolver, PoseLandmarker } from "../vendor/mediapipe/vision_bundle.mjs";
import {
  analyze,
  formatClock,
  frameAngles,
  kneeChartSvg,
  nearestSample,
  sampleTimes,
} from "./metrics.js";
import { drawOverlay } from "./overlay.js";

// Module 2 Bunny Hop, 3 Manual und 4 Wheelie sind auf dem Startschirm nur markiert.
// Live-Kamera und Audio-Ansagen kommen mit diesen Modulen, nicht hier.

const $ = (id) => document.getElementById(id);
const THEME_KEY = "bikecheck-theme";

const home = $("home");
const fit = $("fit");
const video = $("video");
const canvas = $("canvas");
const ctx = canvas.getContext("2d");

let objectUrl = "";
let landmarker = null;
let delegate = "";
let runToken = 0;
let report = null;
let overlaySamples = [];
let side = "left";
let raf = 0;
let scrubbing = false;
let loopOn = false;

function theme() {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function applyTheme(next) {
  if (next === "dark") document.documentElement.dataset.theme = "dark";
  else document.documentElement.removeAttribute("data-theme");
  document.querySelector('meta[name="theme-color"]').content = next === "dark" ? "#000000" : "#fffaef";
  const button = $("theme");
  button.textContent = next === "dark" ? "Hell" : "Dunkel";
  button.setAttribute("aria-pressed", next === "dark" ? "true" : "false");
  try { localStorage.setItem(THEME_KEY, next); } catch { /* private mode */ }
}

function showError(message) {
  const node = $("error");
  if (!message) {
    node.hidden = true;
    node.textContent = "";
    return;
  }
  node.hidden = false;
  node.textContent = message;
}

function selectedFps() {
  const checked = document.querySelector('input[name="fps"]:checked');
  return Number(checked?.value || 8);
}

function seek(target) {
  const time = Math.min(Math.max(target, 0), Math.max(0, (video.duration || 0) - 0.001));
  if (Math.abs(video.currentTime - time) < 0.0005 && video.readyState >= 2) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(done, 1500);
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener("seeked", done);
    };
    video.addEventListener("seeked", done);
    try {
      video.currentTime = time;
    } catch {
      done();
    }
  });
}

async function waitForPresentedFrame() {
  if (typeof video.requestVideoFrameCallback === "function") {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 120);
      video.requestVideoFrameCallback(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return;
  }
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

async function waitUntilReady() {
  if (video.readyState >= 1 && video.videoWidth > 0 && Number.isFinite(video.duration)) return;
  await new Promise((resolve, reject) => {
    const ok = () => {
      if (video.videoWidth > 0 && Number.isFinite(video.duration)) {
        cleanup();
        resolve();
      }
    };
    const bad = () => {
      cleanup();
      reject(new Error("Dieses Video kann der Browser nicht abspielen. In Safari auf dem iPhone gehen auch .mov-Dateien."));
    };
    const cleanup = () => {
      video.removeEventListener("loadedmetadata", ok);
      video.removeEventListener("loadeddata", ok);
      video.removeEventListener("error", bad);
    };
    video.addEventListener("loadedmetadata", ok);
    video.addEventListener("loadeddata", ok);
    video.addEventListener("error", bad);
  });
}

function wasmBase() {
  return new URL("../vendor/mediapipe/wasm", import.meta.url).href;
}

function modelUrl() {
  return new URL("../models/pose_landmarker_full.task", import.meta.url).href;
}

async function createLandmarker(nextDelegate) {
  const vision = await FilesetResolver.forVisionTasks(wasmBase());
  const created = await PoseLandmarker.createFromOptions(vision, {
    baseOptions: { modelAssetPath: modelUrl(), delegate: nextDelegate },
    runningMode: "IMAGE",
    numPoses: 1,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  delegate = nextDelegate;
  document.documentElement.dataset.delegate = nextDelegate;
  return created;
}

async function ensureLandmarker() {
  if (landmarker) return landmarker;
  const prefer = new URLSearchParams(location.search).get("delegate");
  const order = prefer === "cpu" ? ["CPU"] : prefer === "gpu" ? ["GPU"] : ["GPU", "CPU"];
  let lastError = null;
  for (const name of order) {
    try {
      landmarker = await createLandmarker(name);
      return landmarker;
    } catch (error) {
      lastError = error;
      landmarker = null;
    }
  }
  throw lastError || new Error("Modell");
}

async function fallbackToCpu() {
  if (delegate === "CPU") return false;
  try { landmarker?.close?.(); } catch { /* already gone */ }
  landmarker = null;
  landmarker = await createLandmarker("CPU");
  return true;
}

function cloneLandmarks(result) {
  const pose = result?.landmarks?.[0];
  if (!pose || pose.length < 33) return null;
  return pose.map((point) => ({
    x: point.x,
    y: point.y,
    z: point.z,
    visibility: point.visibility ?? 0,
  }));
}

function syncCanvasSize() {
  const rect = video.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.round(rect.width * dpr);
  const height = Math.round(rect.height * dpr);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

function drawCurrent() {
  syncCanvasSize();
  if (!overlaySamples.length || !video.videoWidth) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  const sample = nearestSample(overlaySamples, video.currentTime);
  if (!sample?.landmarks) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  const dpr = canvas.clientWidth ? canvas.width / canvas.clientWidth : 1;
  drawOverlay(ctx, {
    landmarks: sample.landmarks,
    angles: frameAngles(sample.landmarks, side, video.videoWidth, video.videoHeight),
    side,
    dpr,
  });
}

function updateClock() {
  $("time").textContent = `${formatClock(video.currentTime)} / ${formatClock(video.duration)}`;
  if (!scrubbing) $("scrub").value = String(video.currentTime || 0);
}

function loop() {
  if (!loopOn) return;
  drawCurrent();
  updateClock();
  raf = requestAnimationFrame(loop);
}

function startLoop() {
  loopOn = true;
  cancelAnimationFrame(raf);
  loop();
}

function stopLoop() {
  loopOn = false;
  cancelAnimationFrame(raf);
}

function renderReport(next) {
  report = next;
  $("side-line").textContent = next.sideLine;
  $("frame-line").textContent = `${next.frameLine} Messdauer ${next.span.toFixed(1).replace(".", ",")} s.`;
  const metrics = $("metrics");
  metrics.replaceChildren();
  for (const row of next.rows) {
    const article = document.createElement("article");
    article.className = "metric";
    const dot = document.createElement("span");
    dot.className = "dot";
    if (row.inRange === true) {
      dot.classList.add("dot-in");
      dot.setAttribute("aria-label", "Im Richtbereich");
    } else if (row.inRange === false) {
      dot.classList.add("dot-out");
      dot.setAttribute("aria-label", "Außerhalb des Richtbereichs");
    } else {
      dot.setAttribute("aria-label", "Kein Ampelwert");
    }
    const copy = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = row.label;
    const sentence = document.createElement("p");
    sentence.className = "sentence";
    sentence.textContent = row.sentence;
    const range = document.createElement("p");
    range.className = "range";
    range.textContent = `Richtbereich: ${row.rangeText}`;
    copy.append(title, sentence, range);
    const value = document.createElement("p");
    value.className = "value";
    value.textContent = row.display;
    article.append(dot, copy, value);
    metrics.append(article);
  }
  $("chart").innerHTML = kneeChartSvg(next.kneeSeries) || "<p>Kein Kniewinkel vorhanden.</p>";
  $("results").hidden = false;
  $("copy-status").textContent = "";
}

async function copyProtocol() {
  if (!report?.protocol) return;
  const text = report.protocol;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.append(area);
    area.select();
    try { copied = document.execCommand("copy"); } catch { copied = false; }
    area.remove();
  }
  $("copy-status").textContent = copied
    ? "Kopiert."
    : "Kopieren ist hier blockiert. Markiere das Protokoll und kopiere es von Hand.";
}

async function runAnalysis() {
  const token = ++runToken;
  showError("");
  $("results").hidden = true;
  video.pause();
  $("cancel").hidden = false;
  $("analyze").disabled = true;
  $("progress").hidden = false;
  $("play").disabled = true;
  stopLoop();
  overlaySamples = [];
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  try {
    await waitUntilReady();
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      throw new Error("Die Videolänge lässt sich nicht lesen.");
    }
    $("status").textContent = "Modell wird geladen …";
    $("bar").style.width = "0%";
    await ensureLandmarker();
    if (token !== runToken) return;

    const fps = selectedFps();
    const { times, truncated } = sampleTimes(video.duration, fps);
    if (!times.length) throw new Error("Das Video ist zu kurz.");
    const samples = [];
    let switched = false;

    for (let index = 0; index < times.length; index += 1) {
      if (token !== runToken) return;
      $("status").textContent = `Bild ${index + 1} von ${times.length}`;
      $("bar").style.width = `${Math.round((index / times.length) * 100)}%`;
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (token !== runToken) return;
      await seek(times[index]);
      await waitForPresentedFrame();
      let landmarks = null;
      try {
        landmarks = cloneLandmarks(landmarker.detect(video));
      } catch (error) {
        if (!switched && delegate !== "CPU") {
          switched = true;
          $("status").textContent = "GPU nicht verfügbar, rechne auf der CPU …";
          await fallbackToCpu();
          landmarks = cloneLandmarks(landmarker.detect(video));
        } else {
          throw error;
        }
      }
      samples.push({ t: times[index], landmarks });
    }

    if (token !== runToken) return;
    const next = analyze(samples, {
      width: video.videoWidth,
      height: video.videoHeight,
      fps,
      duration: video.duration,
      truncated,
    });
    side = next.side;
    overlaySamples = samples.filter((sample) => sample.landmarks);
    $("bar").style.width = "100%";
    $("status").textContent = next.detectedCount
      ? "Fertig."
      : "Fertig. In den Bildern war keine Person zuverlässig zu sehen.";
    renderReport(next);
    await seek(0);
    $("scrub").max = String(video.duration);
    $("scrub").value = "0";
    $("play").disabled = false;
    $("play").textContent = "Abspielen";
    startLoop();
    $("results").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    if (token !== runToken) return;
    showError(error?.message || "Die Auswertung ist fehlgeschlagen.");
    $("status").textContent = "";
  } finally {
    if (token === runToken) {
      $("cancel").hidden = true;
      $("analyze").disabled = !video.src;
      $("play").disabled = !overlaySamples.length;
    }
  }
}

function resetPlayback() {
  stopLoop();
  overlaySamples = [];
  report = null;
  $("results").hidden = true;
  $("transport").hidden = true;
  $("chart").innerHTML = "";
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}

$("theme").addEventListener("click", () => {
  applyTheme(theme() === "dark" ? "light" : "dark");
});

$("open-bikefit").addEventListener("click", () => {
  home.hidden = true;
  fit.hidden = false;
});

$("back").addEventListener("click", () => {
  runToken += 1;
  video.pause();
  fit.hidden = true;
  home.hidden = false;
});

$("file").addEventListener("change", async () => {
  const file = $("file").files?.[0];
  runToken += 1;
  showError("");
  resetPlayback();
  $("analyze").disabled = true;
  if (!file) {
    $("file-name").textContent = "";
    $("stage").hidden = true;
    return;
  }
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(file);
  $("file-name").textContent = file.name;
  video.src = objectUrl;
  video.load();
  $("stage").hidden = false;
  $("transport").hidden = false;
  try {
    await waitUntilReady();
    $("scrub").max = String(video.duration);
    $("analyze").disabled = false;
    updateClock();
    syncCanvasSize();
  } catch (error) {
    showError(error.message);
    $("analyze").disabled = true;
  }
});

$("analyze").addEventListener("click", () => {
  runAnalysis();
});

$("cancel").addEventListener("click", () => {
  runToken += 1;
  $("cancel").hidden = true;
  $("analyze").disabled = !video.src;
  $("status").textContent = "Abgebrochen.";
  $("play").disabled = !overlaySamples.length;
});

$("play").addEventListener("click", async () => {
  if (video.paused) {
    try { await video.play(); } catch { /* gesture or decode */ }
  } else {
    video.pause();
  }
});

video.addEventListener("play", () => { $("play").textContent = "Pause"; });
video.addEventListener("pause", () => { $("play").textContent = "Abspielen"; });
video.addEventListener("ended", () => { $("play").textContent = "Abspielen"; });

$("scrub").addEventListener("pointerdown", () => { scrubbing = true; });
$("scrub").addEventListener("pointerup", () => { scrubbing = false; });
$("scrub").addEventListener("input", () => {
  video.currentTime = Number($("scrub").value);
  updateClock();
  drawCurrent();
});

$("copy").addEventListener("click", () => { copyProtocol(); });

new ResizeObserver(() => drawCurrent()).observe($("stage"));
applyTheme(theme());
