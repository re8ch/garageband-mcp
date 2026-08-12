import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProductStore } from "./store.js";
import type { GarageBandJob } from "./types.js";

test("persists projects and jobs atomically", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "garageband-product-store-"));
  const store = new ProductStore(root);
  await store.initialize();
  const now = new Date().toISOString();
  await store.putProject({ id: "p1", name: "Demo", createdAt: now, updatedAt: now });
  const job: GarageBandJob = {
    id: "j1",
    projectId: "p1",
    operation: "critique",
    inputs: [],
    payload: {},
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
  const disk = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")) as {
    projects: Record<string, unknown>;
    jobs: Record<string, unknown>;
  };
  assert.ok(disk.projects.p1);
  assert.ok(disk.jobs.j1);

  const reopened = new ProductStore(root);
  await reopened.initialize();
  assert.equal(reopened.getProject("p1")?.name, "Demo");
  assert.equal(reopened.getJob("j1")?.status, "queued");
});
