import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, stat, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { critiqueAudio } from "./critic.js";
import { artifactFromPath, copyAssetIsolated, writeJsonArtifact } from "./files.js";
import { GarageBandMcpClient } from "./mcp-client.js";
import { semanticToolAllowlist } from "./execution.js";
import { ProductStore } from "./store.js";
import type { GarageBandJob, JobCheckpoint, ProductEvent, WorkerRecord } from "./types.js";

export class GarageBandWorker extends EventEmitter {
  readonly id: string;
  private readonly queue: string[] = [];
  private running = false;
  private activeJobId?: string;
  private readonly backgroundJobs = new Set<string>();
  private audit?: unknown;

  constructor(
    private readonly store: ProductStore,
    private readonly mcp: GarageBandMcpClient,
    id = process.env.GARAGEBAND_WORKER_ID ?? `${os.hostname()}-${process.pid}`
  ) {
    super();
    this.id = id;
  }

  async initialize() {
    this.audit = await this.mcp.call("garageband_interface_audit", {
      includeSession: true,
      includeMenuSummary: false,
      maxDepth: 3
    }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
    for (const job of this.store.listJobs().filter((candidate) => candidate.status === "queued" || candidate.status === "running")) {
      job.status = "queued";
      job.workerId = undefined;
      await this.store.putJob(job);
      if (job.operation === "critique") this.startBackground(job);
      else this.queue.push(job.id);
    }
    this.emitWorker();
    void this.drain();
  }

  record(): WorkerRecord {
    return {
      id: this.id,
      hostname: os.hostname(),
      status: this.running || this.backgroundJobs.size > 0 ? "busy" : "online",
      activeJobId: this.activeJobId,
      queueLength: this.queue.length,
      capabilities: ["create", "edit", "import", "export", "critique", "single_writer_lease", "mcp_stdio"],
      garageBand: this.audit,
      updatedAt: new Date().toISOString()
    };
  }

  enqueue(job: GarageBandJob) {
    if (job.operation === "critique") {
      this.startBackground(job);
      return;
    }
    this.queue.push(job.id);
    this.emitWorker();
    void this.drain();
  }

  private startBackground(job: GarageBandJob) {
    this.backgroundJobs.add(job.id);
    this.emitWorker();
    void this.run(job).finally(() => {
      this.backgroundJobs.delete(job.id);
      this.emitWorker();
    });
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const id = this.queue.shift()!;
        const job = this.store.getJob(id);
        if (!job || job.status !== "queued") continue;
        this.activeJobId = id;
        this.emitWorker();
        await this.run(job);
      }
    } finally {
      this.activeJobId = undefined;
      this.running = false;
      this.emitWorker();
    }
  }

  private async run(job: GarageBandJob) {
    job.status = "running";
    job.workerId = this.id;
    await this.checkpoint(job, "lease_acquired", "Worker obtained the exclusive GarageBand writer lease.");
    try {
      await this.preflight(job);
      const result = await this.execute(job);
      await this.checkpoint(job, "operation_complete", "GarageBand operation completed.", result);
      job.status = "succeeded";
      job.updatedAt = new Date().toISOString();
      await this.store.putJob(job);
      this.emitJob(job);
    } catch (error) {
      job.status = "failed";
      job.error = error instanceof Error ? error.message : String(error);
      job.updatedAt = new Date().toISOString();
      await this.checkpoint(job, "failed", job.error);
    }
  }

  private async preflight(job: GarageBandJob) {
    const disk = await statfs(this.store.root);
    const availableBytes = disk.bavail * disk.bsize;
    if (availableBytes < 1024 * 1024 * 1024) throw new Error("Less than 1 GiB disk space available");
    if (job.operation !== "critique") {
      this.audit = await this.mcp.call("garageband_interface_audit", {
        includeSession: true,
        includeMenuSummary: false,
        maxDepth: 3
      });
    }
    await this.checkpoint(job, "preflight", "Worker, GarageBand, disk and session preflight passed.", {
      availableBytes,
      audit: this.audit
    });
  }

  private async execute(job: GarageBandJob) {
    const jobDirectory = this.store.jobDirectory(job.id);
    const inputDirectory = path.join(jobDirectory, "inputs");
    const artifactDirectory = path.join(jobDirectory, "artifacts");
    await Promise.all([mkdir(inputDirectory, { recursive: true }), mkdir(artifactDirectory, { recursive: true })]);
    const project = this.store.getProject(job.projectId);
    if (!project) throw new Error(`Project not found: ${job.projectId}`);

    if (job.operation === "create") {
      if (project.projectPath) {
        return this.mcp.call("garageband_project_workflow", {
          action: "open_project",
          projectPath: project.projectPath,
          waitMs: 30_000
        });
      }
      const templateId = String(job.payload.templateId ?? "");
      const targetPath = path.join(this.store.projectsRoot, project.id, `${project.name}.band`);
      const created = await this.mcp.call("garageband_project_templates", {
        action: "instantiate",
        templateId,
        targetPath,
        allowWrite: true
      });
      project.projectPath = targetPath;
      project.updatedAt = new Date().toISOString();
      await this.store.putProject(project);
      await this.mcp.call("garageband_project_workflow", { action: "open_project", projectPath: targetPath, waitMs: 30_000 });
      return created;
    }

    if (job.operation === "edit") {
      const tool = String(job.payload.tool ?? "");
      if (!semanticToolAllowlist.has(tool)) throw new Error(`Tool is not allowed by the product API: ${tool}`);
      return this.mcp.call(tool, (job.payload.arguments as Record<string, unknown> | undefined) ?? {});
    }

    if (job.operation === "import") {
      const sourcePath = String(job.payload.sourcePath ?? job.inputs[0]?.path ?? "");
      if (!sourcePath) throw new Error("Import sourcePath is required");
      const allowedExtensions = new Set([".mid", ".midi", ".wav", ".wave", ".aif", ".aiff", ".mp3", ".caf", ".m4a", ".aac"]);
      const extension = path.extname(sourcePath).toLowerCase();
      if (!allowedExtensions.has(extension)) throw new Error(`Unsupported or unsafe import extension: ${extension || "(none)"}`);
      const sourceInfo = await stat(sourcePath);
      if (!sourceInfo.isFile()) throw new Error("Import source must be a regular file");
      if (sourceInfo.size > 2 * 1024 * 1024 * 1024) throw new Error("Import source exceeds the 2 GiB product limit");
      const isolated = await copyAssetIsolated(sourcePath, inputDirectory);
      const media = await this.mcp.call("garageband_media_file", { action: "inspect", filePath: isolated });
      await this.checkpoint(job, "media_validated", "Import media passed GarageBand preflight.", media);
      return this.mcp.call("garageband_import_workflow", {
        action: "import",
        filePath: isolated,
        projectPath: project.projectPath,
        allowDialog: true,
        waitMs: 30_000
      });
    }

    if (job.operation === "export") {
      const format = String(job.payload.format ?? "WAVE").toUpperCase();
      if (!["WAVE", "AIFF", "MP3", "AAC"].includes(format)) throw new Error(`Unsupported export format: ${format}`);
      const extension: Record<string, string> = { WAVE: "wav", AIFF: "aiff", MP3: "mp3", AAC: "m4a" };
      const outPath = path.join(artifactDirectory, String(job.payload.fileName ?? `${project.name}.${extension[format]}`));
      const result = await this.mcp.call("garageband_export_workflow", {
        action: "export_format",
        outPath,
        format,
        waitMs: Number(job.payload.waitMs ?? 120_000)
      });
      const audio = await artifactFromPath(outPath, "audio");
      const quality = await critiqueAudio(outPath);
      const duration = Number(quality.technical.duration ?? 0);
      if (!Number.isFinite(duration) || duration <= 0) throw new Error("Exported audio is not decodable or has zero duration");
      job.artifacts.push(audio);
      const manifest = {
        schemaVersion: "1.0",
        jobId: job.id,
        projectId: job.projectId,
        projectPath: project.projectPath,
        format,
        sourceProjectVersion: project.updatedAt,
        garageBand: this.audit,
        output: audio,
        quality: quality.technical,
        exportEvidence: result,
        createdAt: new Date().toISOString()
      };
      const manifestPath = await writeJsonArtifact(path.join(artifactDirectory, `${path.basename(outPath)}.manifest.json`), manifest);
      job.artifacts.push(await artifactFromPath(manifestPath, "manifest"));
      return { result, manifest };
    }

    const sourcePath = String(job.payload.sourcePath ?? job.inputs[0]?.path ?? "");
    if (!sourcePath) throw new Error("Critique sourcePath is required");
    const report = await critiqueAudio(sourcePath);
    const reportPath = await writeJsonArtifact(path.join(artifactDirectory, `${path.basename(sourcePath)}.critique.json`), report);
    job.artifacts.push(await artifactFromPath(reportPath, "critique"));
    return report;
  }

  private async checkpoint(job: GarageBandJob, phase: string, message: string, evidence?: unknown) {
    const checkpoint: JobCheckpoint = { at: new Date().toISOString(), phase, message, evidence };
    job.checkpoints.push(checkpoint);
    job.updatedAt = checkpoint.at;
    await this.store.putJob(job);
    this.emitJob(job);
  }

  private emitJob(job: GarageBandJob) {
    const event: ProductEvent = {
      type: "job.updated",
      projectId: job.projectId,
      jobId: job.id,
      at: new Date().toISOString(),
      data: job
    };
    this.emit("event", event);
  }

  private emitWorker() {
    const event: ProductEvent = { type: "worker.updated", at: new Date().toISOString(), data: this.record() };
    this.emit("event", event);
  }
}

export function newJobId() {
  return randomUUID();
}
