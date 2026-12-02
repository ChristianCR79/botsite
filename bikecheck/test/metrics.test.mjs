import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  LEFT_INDICES,
  RIGHT_INDICES,
  VIS_THRESHOLD,
  analyze,
  chooseSide,
  frameAngles,
  isFrameUsable,
  jointAngle,
  kneeChartSvg,
  kneePeakIndices,
  measurementSpan,
  nearestSample,
  percentile,
  sampleTimes,
  torsoAngle,
} from "../js/metrics.js";

function blankPose() {
  return Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0 }));
}

test("joint angle uses the interior angle at the vertex", () => {
  const right = jointAngle({ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 10 });
  assert.ok(Math.abs(right - 90) < 1e-6);
  const straight = jointAngle({ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 });
  assert.ok(Math.abs(straight - 180) < 1e-6);
});

test("torso angle is measured against the horizontal in image coordinates", () => {
  assert.ok(Math.abs(torsoAngle({ x: 0, y: 100 }, { x: 100, y: 0 }) - 45) < 1e-6);
  assert.ok(Math.abs(torsoAngle({ x: 0, y: 100 }, { x: 0, y: 0 }) - 90) < 1e-6);
  assert.equal(torsoAngle({ x: 0, y: 0 }, { x: 10, y: 10 }), null);
});

test("pixel coordinates change the angle when the frame is not square", () => {
  const landmarks = blankPose();
  landmarks[23] = { x: 0.2, y: 0.2, visibility: 1 };
  landmarks[25] = { x: 0.5, y: 0.5, visibility: 1 };
  landmarks[27] = { x: 0.8, y: 0.3, visibility: 1 };
  const pixels = frameAngles(landmarks, "left", 200, 100).knee;
  const normalized = jointAngle(
    { x: 0.2, y: 0.2 },
    { x: 0.5, y: 0.5 },
    { x: 0.8, y: 0.3 },
  );
  const expected = jointAngle(
    { x: 40, y: 20 },
    { x: 100, y: 50 },
    { x: 160, y: 30 },
  );
  assert.ok(Math.abs(pixels - expected) < 1e-6);
  assert.ok(Math.abs(pixels - normalized) > 1);
});

test("the camera-facing side is the one with the higher visibility sum", () => {
  const pose = blankPose();
  for (const index of LEFT_INDICES) pose[index].visibility = 0.2;
  for (const index of RIGHT_INDICES) pose[index].visibility = 0.9;
  assert.equal(chooseSide([{ landmarks: pose }]).side, "right");
  assert.equal(isFrameUsable(pose, "right", VIS_THRESHOLD), true);
  pose[26].visibility = 0.2;
  assert.equal(isFrameUsable(pose, "right"), false);
});

test("low visibility at hip, knee or ankle drops the frame from the protocol", () => {
  const good = blankPose();
  for (const index of LEFT_INDICES) good[index] = { x: 0.4, y: 0.4, visibility: 0.95 };
  good[11] = { x: 0.3, y: 0.2, visibility: 0.95 };
  good[23] = { x: 0.35, y: 0.45, visibility: 0.95 };
  good[25] = { x: 0.5, y: 0.7, visibility: 0.95 };
  good[27] = { x: 0.4, y: 0.9, visibility: 0.95 };
  const bad = structuredClone(good);
  bad[25].visibility = 0.1;
  const report = analyze(
    [
      { t: 0, landmarks: good },
      { t: 0.125, landmarks: bad },
      { t: 0.25, landmarks: null },
    ],
    { width: 200, height: 100, fps: 8, duration: 1 },
  );
  assert.equal(report.side, "left");
  assert.equal(report.keptCount, 1);
  assert.equal(report.droppedCount, 1);
  assert.equal(report.detectedCount, 2);
  assert.match(report.frameLine, /unter Sichtbarkeit 0,5/);
  assert.match(report.protocol, /keine Diagnose/);
  assert.match(report.rows.find((row) => row.id === "cadence").sentence, /erst ab 5 Sekunden/);
});

test("percentiles, cadence peaks and the knee band follow the spec", () => {
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 48);
  assert.equal(percentile([10, 20, 30, 40, 50], 5), 12);
  const fps = 8;
  const duration = 8;
  const times = [];
  const knee = [];
  for (let t = 0; t < duration; t += 1 / fps) {
    times.push(t);
    knee.push(110 + 40 * Math.cos((2 * Math.PI * 90 * t) / 60));
  }
  const peaks = kneePeakIndices(knee, times);
  assert.ok(peaks.length >= 8);
  const rpm = ((peaks.length - 1) / (times[peaks.at(-1)] - times[peaks[0]])) * 60;
  assert.ok(rpm > 80 && rpm < 100, `rpm ${rpm}`);
  assert.ok(measurementSpan(times, fps) >= 5);

  const samples = times.map((t, index) => {
    const pose = blankPose();
    for (const point of pose) point.visibility = 1;
    const desired = knee[index];
    const kneePx = { x: 320, y: 200 };
    const anklePx = { x: 320, y: 300 };
    const rad = ((180 - desired) * Math.PI) / 180;
    const hipPx = { x: kneePx.x + Math.sin(rad) * 110, y: kneePx.y - Math.cos(rad) * 110 };
    const put = (pointIndex, point) => {
      pose[pointIndex] = { x: point.x / 640, y: point.y / 360, visibility: 1 };
    };
    put(23, hipPx);
    put(25, kneePx);
    put(27, anklePx);
    put(11, { x: hipPx.x - 30, y: hipPx.y - 90 });
    put(13, { x: hipPx.x + 50, y: hipPx.y - 10 });
    put(15, { x: hipPx.x + 120, y: hipPx.y });
    return { t, landmarks: pose };
  });
  const report = analyze(samples, { width: 640, height: 360, fps, duration });
  assert.equal(report.rows.length, 6);
  for (const row of report.rows) {
    assert.ok(row.sentence.length > 20, row.id);
    assert.ok(row.rangeText, row.id);
  }
  assert.match(report.rows.find((row) => row.id === "cadence").display, /U\/min/);
  const svg = kneeChartSvg(report.kneeSeries);
  assert.match(svg, /#4CAF50/);
  assert.match(svg, /class="band"/);
  assert.equal(sampleTimes(1, 8).times.length, 8);
  assert.equal(sampleTimes(200, 1).truncated, true);
  assert.equal(nearestSample([{ t: 0 }, { t: 0.5 }, { t: 1 }], 0.4).t, 0.5);
});
