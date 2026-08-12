#!/usr/bin/env node
import { appendFile, mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { classifyOperation, executionCatalog, expectedImpact } from "./execution.js";
import { assetFromPath, copyAssetIsolated, writeBase64Asset } from "./files.js";
import { GarageBandMcpClient } from "./mcp-client.js";
import { ProductStore } from "./store.js";
import { critiqueFeedbackRecord } from "./critic.js";
import type { GarageBandJob, JobOperation, ProductEvent, ProjectRecord } from "./types.js";
import { GarageBandWorker, newJobId } from "./worker.js";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultDataRoot = path.resolve(currentDirectory, "..", "..", ".garageband-product");
const dataRoot = process.env.GARAGEBAND_PRODUCT_DATA ?? defaultDataRoot;
const host = process.env.GARAGEBAND_PRODUCT_HOST ?? "127.0.0.1";
const port = Number(process.env.GARAGEBAND_PRODUCT_PORT ?? 47821);
const token = process.env.GARAGEBAND_PRODUCT_TOKEN;

const store = new ProductStore(dataRoot);
const mcp = new GarageBandMcpClient();
const worker = new GarageBandWorker(store, mcp);
const sockets = new Map<WebSocket, string | undefined>();

function send(response: ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body, null, 2);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": "no-store"
  });
  response.end(data);
}

async function readJson(request: IncomingMessage, maxBytes = 64 * 1024 * 1024) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {} as Record<string, unknown>;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function authorize(request: IncomingMessage) {
  if (!token) return true;
  return request.headers.authorization === `Bearer ${token}`;
}

function naturalCommand(instructions: string) {
  const text = instructions.trim().toLowerCase();
  const bpm = /(?:bpm|速度|节拍)[^\d]{0,8}(\d{2,3})/iu.exec(text)?.[1];
  if (bpm) return { tool: "garageband_project_settings", arguments: { action: "set_tempo", value: Number(bpm) } };
  if (/停止|stop/u.test(text)) return { tool: "garageband_control_bar", arguments: { action: "press", control: "stop" } };
  if (/播放|play/u.test(text)) return { tool: "garageband_control_bar", arguments: { action: "press", control: "play" } };
  if (/录音|record/u.test(text)) return { tool: "garageband_control_bar", arguments: { action: "press", control: "record" } };
  throw Object.assign(new Error("Natural-language command is not in the deterministic v1 command set; send a semantic tool and arguments"), {
    statusCode: 422
  });
}

async function createJob(
  projectId: string,
  operation: JobOperation,
  payload: Record<string, unknown>,
  instructions?: string
) {
  if (!store.getProject(projectId)) throw Object.assign(new Error(`Project not found: ${projectId}`), { statusCode: 404 });
  const now = new Date().toISOString();
  const job: GarageBandJob = {
    id: newJobId(),
    projectId,
    operation,
    inputs: [],
    instructions,
    payload,
    status: "queued",
    executionLevel: classifyOperation(operation, payload),
    expectedImpact: expectedImpact(operation),
    recoverable: operation !== "edit" || payload.allowDestructive !== true,
    artifacts: [],
    checkpoints: [],
    createdAt: now,
    updatedAt: now
  };
  await store.putJob(job);
  worker.enqueue(job);
  return job;
}

async function route(request: IncomingMessage, response: ServerResponse) {
  if (!authorize(request)) return send(response, 401, { error: "Unauthorized" });
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const method = request.method ?? "GET";

  if (method === "GET" && url.pathname === "/health") {
    return send(response, 200, { ok: true, worker: worker.record() });
  }
  if (method === "GET" && url.pathname === "/workers") {
    return send(response, 200, { workers: [worker.record()] });
  }
  if (method === "GET" && url.pathname === "/execution-levels") {
    return send(response, 200, { tools: executionCatalog() });
  }
  if (method === "GET" && url.pathname === "/projects") {
    return send(response, 200, { projects: store.listProjects() });
  }
  if (method === "POST" && url.pathname === "/projects") {
    const body = await readJson(request);
    const id = randomUUID();
    const now = new Date().toISOString();
    const name = String(body.name ?? `Project-${id.slice(0, 8)}`).replace(/[/:]/g, "-");
    const project: ProjectRecord = { id, name, createdAt: now, updatedAt: now };
    if (body.sourcePath) {
      const projectDirectory = path.join(store.projectsRoot, id);
      project.projectPath = await copyAssetIsolated(String(body.sourcePath), projectDirectory);
    }
    await store.putProject(project);
    const job = await createJob(id, "create", { templateId: body.templateId ?? "", overwrite: false });
    return send(response, 202, { project, job });
  }

  const jobMatch = /^\/jobs\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && jobMatch) {
    const job = store.getJob(jobMatch[1]);
    return job ? send(response, 200, job) : send(response, 404, { error: "Job not found" });
  }

  const commandMatch = /^\/projects\/([^/]+)\/commands$/.exec(url.pathname);
  if (method === "POST" && commandMatch) {
    const body = await readJson(request);
    const instructions = body.instructions ? String(body.instructions) : undefined;
    const command = body.tool
      ? { tool: String(body.tool), arguments: (body.arguments as Record<string, unknown> | undefined) ?? {} }
      : naturalCommand(instructions ?? "");
    const job = await createJob(commandMatch[1], "edit", command, instructions);
    return send(response, 202, job);
  }

  const importMatch = /^\/projects\/([^/]+)\/imports$/.exec(url.pathname);
  if (method === "POST" && importMatch) {
    const body = await readJson(request);
    const staging = path.join(store.root, "uploads", randomUUID());
    let sourcePath = body.sourcePath ? String(body.sourcePath) : "";
    if (!sourcePath && body.dataBase64 && body.fileName) {
      sourcePath = await writeBase64Asset(String(body.dataBase64), String(body.fileName), staging);
    }
    if (!sourcePath) throw Object.assign(new Error("sourcePath or fileName+dataBase64 is required"), { statusCode: 400 });
    const job = await createJob(importMatch[1], "import", { sourcePath });
    job.inputs.push(await assetFromPath(sourcePath, "other"));
    await store.putJob(job);
    return send(response, 202, job);
  }

  const exportMatch = /^\/projects\/([^/]+)\/exports$/.exec(url.pathname);
  if (method === "POST" && exportMatch) {
    const body = await readJson(request);
    const job = await createJob(exportMatch[1], "export", {
      format: body.format ?? "WAVE",
      fileName: body.fileName,
      waitMs: body.waitMs
    });
    return send(response, 202, job);
  }

  const critiqueMatch = /^\/projects\/([^/]+)\/critiques$/.exec(url.pathname);
  if (method === "POST" && critiqueMatch) {
    const body = await readJson(request);
    const sourcePath = String(body.sourcePath ?? "");
    if (!sourcePath) throw Object.assign(new Error("sourcePath is required"), { statusCode: 400 });
    const job = await createJob(critiqueMatch[1], "critique", { sourcePath });
    job.inputs.push(await assetFromPath(sourcePath, "audio"));
    await store.putJob(job);
    return send(response, 202, job);
  }

  const feedbackMatch = /^\/critiques\/([^/]+)\/feedback$/.exec(url.pathname);
  if (method === "POST" && feedbackMatch) {
    const body = await readJson(request);
    const record = critiqueFeedbackRecord(feedbackMatch[1], body.accurate === true, body.preference ? String(body.preference) : undefined);
    await mkdir(path.join(store.root, "feedback"), { recursive: true });
    await appendFile(path.join(store.root, "feedback", "critique.jsonl"), `${JSON.stringify(record)}\n`);
    return send(response, 201, record);
  }

  return send(response, 404, { error: "Not found" });
}

const server = createServer((request, response) => {
  void route(request, response).catch((error: Error & { statusCode?: number }) => {
    send(response, error.statusCode ?? 500, { error: error.message });
  });
});

const webSockets = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, socket, head) => {
  if (!authorize(request)) return socket.destroy();
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const match = /^\/sessions\/([^/]+)$/.exec(url.pathname);
  if (!match) return socket.destroy();
  webSockets.handleUpgrade(request, socket, head, (client) => {
    sockets.set(client, match[1]);
    client.send(JSON.stringify({ type: "worker.updated", at: new Date().toISOString(), data: worker.record() }));
    client.on("close", () => sockets.delete(client));
  });
});

worker.on("event", (event: ProductEvent) => {
  const data = JSON.stringify(event);
  for (const [socket, projectId] of sockets) {
    if (socket.readyState === WebSocket.OPEN && (!event.projectId || event.projectId === projectId)) socket.send(data);
  }
});

await store.initialize();
await worker.initialize();
server.listen(port, host, () => {
  console.log(JSON.stringify({ ok: true, service: "garageband-product", host, port, workerId: worker.id, dataRoot }));
});

async function shutdown() {
  server.close();
  for (const socket of sockets.keys()) socket.close();
  await mcp.close();
}

process.on("SIGINT", () => void shutdown().finally(() => process.exit(0)));
process.on("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
