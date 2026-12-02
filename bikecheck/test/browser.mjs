// Headless check of the Bikefit flow. The sample clip is not committed.
// Source: Mixkit 50960, "A young woman training in the stationary bike",
// free Mixkit license, side view on a trainer. Downloaded at test time.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
const puppeteer = (await import(process.env.PUPPETEER_CORE || "puppeteer-core")).default;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sample = "/tmp/bikecheck-sample.mp4";
const sourceClip = process.env.BIKECHECK_SOURCE || "/tmp/clips/mk-50960.mp4";
const mixkit = "https://assets.mixkit.co/videos/50960/50960-720.mp4";
const chrome = process.env.CHROME || "/usr/local/bin/google-chrome";
const shots = process.env.BIKECHECK_SHOTS || "/opt/cursor/artifacts";

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".task": "application/octet-stream",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

function ensureSample() {
  if (fs.existsSync(sample) && fs.statSync(sample).size > 100000) return;
  let source = sourceClip;
  if (!fs.existsSync(source)) {
    source = "/tmp/mk-50960.mp4";
    const download = spawnSync("curl", ["-fL", "--retry", "3", "-o", source, mixkit], { stdio: "inherit" });
    if (download.status !== 0) throw new Error("Sample video could not be downloaded");
  }
  const trimmed = spawnSync("ffmpeg", [
    "-y", "-ss", "1", "-t", "8", "-i", source,
    "-an", "-vf", "scale=640:-2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    sample,
  ], { stdio: "inherit" });
  if (trimmed.status !== 0) throw new Error("ffmpeg could not trim the sample");
}

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const rel = decodeURIComponent(url.pathname);
    let file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
      file = path.join(file, "index.html");
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const type = types[path.extname(file)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
  throw new Error(message);
}

ensureSample();
const server = await startServer();
const { port } = server.address();
const origin = `http://127.0.0.1:${port}`;
const external = [];

try {
  const wasm = await fetch(`${origin}/bikecheck/vendor/mediapipe/wasm/vision_wasm_internal.wasm`, { method: "HEAD" });
  const task = await fetch(`${origin}/bikecheck/models/pose_landmarker_full.task`, { method: "HEAD" });
  if (!wasm.headers.get("content-type")?.includes("application/wasm")) fail(`wasm mime ${wasm.headers.get("content-type")}`);
  if (!task.headers.get("content-type")?.includes("application/octet-stream")) fail(`task mime ${task.headers.get("content-type")}`);

  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    protocolTimeout: 300000,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(180000);
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const context = browser.defaultBrowserContext();
  await context.overridePermissions(origin, ["clipboard-read", "clipboard-write"]);
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol === "blob:" || url.protocol === "data:") return;
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") external.push(request.url());
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") console.log("PAGE", msg.text());
  });
  page.on("pageerror", (error) => console.log("PAGEERROR", error.message));

  await page.goto(`${origin}/bikecheck/?delegate=cpu`, { waitUntil: "networkidle0" });
  const modules = await page.$$eval(".module", (nodes) => nodes.map((node) => node.innerText.replace(/\s+/g, " ").trim()));
  if (modules.length !== 4) fail(`expected 4 modules, got ${modules.length}`);
  if (!modules[0].includes("Bikefit Check")) fail(modules.join(" | "));
  for (const name of ["Bunny Hop", "Manual", "Wheelie"]) {
    const row = modules.find((text) => text.includes(name));
    if (!row || !row.includes("kommt bald")) fail(`missing kommt bald: ${modules.join(" | ")}`);
  }

  fs.mkdirSync(shots, { recursive: true });
  await page.click("#open-bikefit");
  await page.screenshot({ path: path.join(shots, "bikecheck-start.png"), fullPage: true });
  const input = await page.$("#file");
  await input.uploadFile(sample);
  await page.waitForFunction(() => !document.querySelector("#analyze").disabled);
  await page.click("#analyze");
  const started = Date.now();
  const ticker = setInterval(async () => {
    try {
      const text = await page.$eval("#status", (el) => el.textContent);
      console.log(`t=${Math.round((Date.now() - started) / 1000)}s ${text}`);
    } catch { /* navigation */ }
  }, 5000);
  try {
    await page.waitForSelector("#results:not([hidden])", { timeout: 180000 });
  } finally {
    clearInterval(ticker);
  }
  await page.waitForFunction(() => {
    const node = document.querySelector("canvas");
    if (!node?.width) return false;
    const data = node.getContext("2d").getImageData(0, 0, node.width, node.height).data;
    for (let i = 3; i < data.length; i += 16) {
      if (data[i] > 200 && data[i - 3] > 230 && data[i - 2] > 230 && data[i - 1] > 230) return true;
    }
    return false;
  }, { timeout: 8000 });

  const summary = await page.evaluate(() => ({
    disclaimer: document.querySelector("#disclaimer").textContent,
    side: document.querySelector("#side-line").textContent,
    frames: document.querySelector("#frame-line").textContent,
    delegate: document.documentElement.dataset.delegate,
    rows: [...document.querySelectorAll(".metric")].map((row) => ({
      label: row.querySelector("h3").textContent,
      value: row.querySelector(".value").textContent,
      sentence: row.querySelector(".sentence").textContent,
      range: row.querySelector(".range").textContent,
      dot: row.querySelector(".dot").className,
    })),
    band: !!document.querySelector("#chart .band"),
    copy: document.querySelector("#copy").textContent,
  }));
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.disclaimer.includes("keine Diagnose")) fail("disclaimer missing");
  if (summary.rows.length !== 6) fail(`rows ${summary.rows.length}`);
  for (const row of summary.rows) {
    if (row.sentence.length < 20) fail(`short sentence ${row.label}`);
    if (!row.range.startsWith("Richtbereich:")) fail(`range ${row.range}`);
  }
  if (!summary.rows.some((row) => row.dot.includes("dot-in") || row.dot.includes("dot-out"))) {
    fail("no traffic light");
  }
  if (!summary.band) fail("knee band missing");
  if (summary.delegate !== "CPU") fail(`delegate ${summary.delegate}`);

  await page.click("#copy");
  await page.waitForFunction(() => document.querySelector("#copy-status").textContent.includes("Kopiert"));
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  if (!copied.includes("Bikefit Check") || !copied.includes("Knie gestreckt")) fail("clipboard incomplete");

  await page.evaluate(() => {
  const node = document.querySelector("#video");
  node.currentTime = Math.min(2, node.duration / 2);
});
await page.waitForFunction(() => !document.querySelector("#video").seeking);
await page.evaluate(() => document.querySelector("#stage").scrollIntoView({ block: "center" }));
await new Promise((resolve) => setTimeout(resolve, 300));
await page.screenshot({ path: path.join(shots, "bikecheck-overlay.png") });
await page.evaluate(() => document.querySelector("#results").scrollIntoView({ block: "start" }));
await new Promise((resolve) => setTimeout(resolve, 200));
await page.screenshot({ path: path.join(shots, "bikecheck-result.png") });

  if (external.length) fail(`external requests: ${external.join(", ")}`);
  await browser.close();
  console.log("browser test ok");
} finally {
  server.close();
}
