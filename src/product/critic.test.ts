import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { critiqueAudio } from "./critic.js";

const exec = promisify(execFile);

test("produces stable structured critique dimensions for valid audio", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "garageband-critic-"));
  const audioPath = path.join(root, "tone.wav");
  await exec("/opt/homebrew/bin/ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-ac", "2", "-ar", "44100", audioPath
  ]);
  const report = await critiqueAudio(audioPath);
  assert.equal(report.schemaVersion, "1.0");
  assert.equal(report.dimensions.length, 8);
  assert.ok(report.dimensions.every((dimension) => dimension.score >= 0 && dimension.score <= 100));
  assert.match(report.summaryZh, /维度/);
  assert.equal(report.technical.channels, 2);
});
