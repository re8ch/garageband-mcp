import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ProductStore } from "./store.js";
import { GarageBandWorker } from "./worker.js";
import type { GarageBandMcpClient } from "./mcp-client.js";
import type { GarageBandJob } from "./types.js";

test("serializes 100 GarageBand writer jobs with no state overlap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "garageband-worker-"));
  const store = new ProductStore(root);
  await store.initialize();
  const now = new Date().toISOString();
  await store.putProject({ id: "p1", name: "Load", projectPath: "/tmp/example.band", createdAt: now, updatedAt: now });

  let active = 0;
  let maximum = 0;
  const fakeMcp = {
    async call(tool: string) {
      if (tool === "garageband_interface_audit") return { app: { running: true } };
      active += 1;
      maximum = Math.max(maximum, active);
      await delay(1);
      active -= 1;
      return { ok: true };
    }
  } as unknown as GarageBandMcpClient;

  for (let index = 0; index < 100; index += 1) {
    const job: GarageBandJob = {
      id: `j${index}`,
      projectId: "p1",
      operation: "edit",
      inputs: [],
      payload: { tool: "garageband_project_settings", arguments: { action: "status" } },
      status: "queued",
      executionLevel: "background_safe",
      expectedImpact: "read",
      recoverable: true,
      artifacts: [],
      checkpoints: [],
      createdAt: now,
      updatedAt: now
    };
    await store.putJob(job);
  }

  const worker = new GarageBandWorker(store, fakeMcp, "test-worker");
  await worker.initialize();
  const deadline = Date.now() + 10_000;
  while (store.listJobs().some((job) => job.status !== "succeeded")) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for queue");
    await delay(10);
  }
  assert.equal(maximum, 1);
  assert.equal(store.listJobs().length, 100);
  assert.ok(store.listJobs().every((job) => job.workerId === "test-worker"));
});
