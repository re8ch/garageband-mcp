#!/usr/bin/env node
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { requireOk, runNative } from "./native.js";
import { writeMidiFile } from "./midi.js";

const APP_ID = "com.apple.garageband10";
const execFile = promisify(execFileCallback);
const axSelectorSchema = {
  path: z.string().optional().describe("Dot-separated child index path from garageband_ax_snapshot, e.g. '0.2.1'."),
  titleContains: z.string().optional().describe("Fallback selector: title, description, or value contains this text."),
  role: z.string().optional().describe("Fallback selector: AX role such as AXButton, AXTextField, AXSlider."),
  maxDepth: z.number().int().min(1).max(16).optional()
};

function jsonText(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }]
  };
}

async function callNative(args: string[], input?: unknown) {
  return jsonText(requireOk(await runNative(args, input)));
}

async function nativeData<T = unknown>(args: string[], input?: unknown): Promise<T> {
  return requireOk<T>(await runNative<T>(args, input));
}

function normalizeMenuPath(pathOrId: string | string[]): string[] {
  if (Array.isArray(pathOrId)) return pathOrId;
  return pathOrId
    .split(">")
    .map((part) => part.trim())
    .filter(Boolean);
}

type GarageBandTrack = {
  number?: number;
  name?: string;
  description?: string;
  path?: string;
  position?: { x: number; y: number };
  size?: { width: number; height: number };
};

type GarageBandRegion = {
  index: number;
  name?: string;
  path?: string;
  position?: { x: number; y: number };
  size?: { width: number; height: number };
};

type LibraryItem = {
  index: number;
  name: string;
  rawName: string;
  path?: string;
  position: { x: number; y: number };
  size: { width: number; height: number };
};

type GarageBandMenuCommand = {
  id: string;
  enabled?: boolean;
  title?: string;
  path?: string[];
  menuItemMark?: string;
  shortcut?: unknown;
  actions?: string[];
};

type CommandRisk = {
  opensDialog: boolean;
  destructive: boolean;
  stateChanging: boolean;
  reasons: string[];
};

type AXMatch = {
  path?: string;
  role?: string;
  title?: string;
  value?: unknown;
  description?: string;
  identifier?: string;
  enabled?: boolean;
  actions?: string[];
  position?: { x: number; y: number };
  size?: { width: number; height: number };
  children?: AXMatch[];
};

type CGWindow = {
  id?: number;
  title?: string;
  alpha?: number;
  layer?: number;
  ownerPID?: number;
  bounds?: {
    X?: number;
    Y?: number;
    Width?: number;
    Height?: number;
  };
};

function axLabel(match: AXMatch) {
  const value = typeof match.value === "string" || typeof match.value === "number" ? String(match.value) : "";
  return match.title || match.description || value || match.identifier || "";
}

function compactAXMatches(matches: AXMatch[], limit = 30) {
  return matches.slice(0, limit).map((match) => ({
    path: match.path,
    role: match.role,
    label: axLabel(match),
    title: match.title,
    value: match.value,
    description: match.description,
    identifier: match.identifier,
    position: match.position,
    size: match.size
  }));
}

function countAXNodes(node: unknown): number {
  if (!node || typeof node !== "object") return 0;
  const children = Array.isArray((node as { children?: unknown[] }).children) ? (node as { children: unknown[] }).children : [];
  let count = 1;
  for (const child of children) {
    count += countAXNodes(child);
  }
  return count;
}

function topAXChildren(node: unknown) {
  if (!node || typeof node !== "object") return [];
  const children = Array.isArray((node as { children?: unknown[] }).children) ? (node as { children: AXMatch[] }).children : [];
  return children.slice(0, 20).map((child) => ({
    path: child.path,
    role: child.role,
    label: axLabel(child),
    title: child.title,
    description: child.description,
    size: child.size,
    position: child.position
  }));
}

function flattenAXNodes(node: unknown): AXMatch[] {
  if (!node || typeof node !== "object") return [];
  const current = node as AXMatch;
  const children = Array.isArray(current.children) ? current.children : [];
  return [current, ...children.flatMap((child) => flattenAXNodes(child))];
}

function inventoryAXNode(node: AXMatch) {
  return {
    path: node.path,
    role: node.role,
    label: axLabel(node),
    title: node.title,
    description: node.description,
    identifier: node.identifier,
    value: node.value,
    enabled: node.enabled,
    actions: node.actions ?? [],
    position: node.position,
    size: node.size
  };
}

function isWritableAXNode(node: AXMatch) {
  const writableRoles = new Set(["AXTextField", "AXTextArea", "AXSlider", "AXIncrementor", "AXComboBox", "AXPopUpButton", "AXCheckBox"]);
  return Boolean(node.path && (writableRoles.has(node.role ?? "") || node.value !== undefined));
}

async function getUIInventory(input: { maxDepth?: number; query?: string; role?: string; includeAll?: boolean; limit?: number }) {
  const snapshot = await nativeData<AXMatch>(["ax-snapshot", APP_ID, String(input.maxDepth ?? 8)]);
  const nodes = flattenAXNodes(snapshot);
  const query = (input.query ?? "").toLowerCase().trim();
  const role = (input.role ?? "").trim();
  const limit = input.limit ?? 200;
  const filtered = nodes.filter((node) => {
    if (role && node.role !== role) return false;
    if (query) {
      const text = `${axLabel(node)} ${node.role ?? ""} ${node.identifier ?? ""} ${node.path ?? ""}`.toLowerCase();
      if (!text.includes(query)) return false;
    }
    return true;
  });
  const actionable = filtered.filter((node) => node.path && (node.actions?.length ?? 0) > 0);
  const writable = filtered.filter(isWritableAXNode);
  const roleCounts = nodes.reduce<Record<string, number>>((counts, node) => {
    const key = node.role ?? "(unknown)";
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
  const actionCounts = nodes.reduce<Record<string, number>>((counts, node) => {
    for (const action of node.actions ?? []) {
      counts[action] = (counts[action] ?? 0) + 1;
    }
    return counts;
  }, {});

  return {
    maxDepth: input.maxDepth ?? 8,
    query,
    role: role || undefined,
    totalNodes: nodes.length,
    matchedNodes: filtered.length,
    roleCounts,
    actionCounts,
    actionableCount: actionable.length,
    writableCount: writable.length,
    actionable: actionable.slice(0, limit).map(inventoryAXNode),
    writable: writable.slice(0, limit).map(inventoryAXNode),
    all: input.includeAll ? filtered.slice(0, limit).map(inventoryAXNode) : undefined,
    truncated: filtered.length > limit || actionable.length > limit || writable.length > limit
  };
}

async function safeNativeData<T>(args: string[], input?: unknown): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    return { ok: true, data: await nativeData<T>(args, input) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function findAXMatches(selector: { titleContains?: string; role?: string; maxDepth?: number; limit?: number }) {
  const result = await safeNativeData<{ matches: AXMatch[]; count?: number }>(["ax-find", APP_ID], selector);
  return result.ok ? result.data.matches ?? [] : [];
}

function labelsInclude(labels: string[], fragments: string[]) {
  return fragments.some((fragment) => labels.some((label) => label.toLowerCase().includes(fragment.toLowerCase())));
}

async function getProjectSessionStatus() {
  const [windowsResult, snapshotResult, axWindows, buttons, staticTexts, tracksResult] = await Promise.all([
    safeNativeData<{ count: number; windows: CGWindow[] }>(["windows", APP_ID]),
    safeNativeData<unknown>(["ax-snapshot", APP_ID, "3"]),
    findAXMatches({ role: "AXWindow", maxDepth: 8, limit: 50 }),
    findAXMatches({ role: "AXButton", maxDepth: 10, limit: 120 }),
    findAXMatches({ role: "AXStaticText", maxDepth: 10, limit: 160 }),
    getVisibleTracks().then(
      (tracks) => ({ ok: true as const, data: tracks }),
      (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
    )
  ]);

  const windows = windowsResult.ok ? windowsResult.data.windows ?? [] : [];
  const tracks = tracksResult.ok ? tracksResult.data : [];
  const labels = [...buttons, ...staticTexts, ...axWindows].map(axLabel).filter(Boolean);
  const visibleWindowTitles = windows.map((window) => window.title ?? "").filter(Boolean);
  const axWindowTitles = axWindows.map(axLabel).filter(Boolean);
  const projectTitles = [...axWindowTitles, ...visibleWindowTitles].filter((title) => title && !["Open", "Save", "Export"].includes(title));
  const hasProjectControls =
    tracks.length > 0 ||
    labelsInclude(labels, ["Tempo", "Time Signature", "Key Signature", "Track 1", "Library", "Smart Controls"]) ||
    projectTitles.some((title) => title.toLowerCase().endsWith(".band") || title.toLowerCase().includes(" - garageband"));
  const hasChooserControls = labelsInclude(labels, [
    "New Project",
    "Empty Project",
    "Project Templates",
    "Open an existing project",
    "Choose",
    "Recent",
    "Lesson Store"
  ]);
  const hasDialogControls = labelsInclude(labels, ["Cancel", "Open", "Save", "Export", "Don't Save"]);
  const axNodeCount = snapshotResult.ok ? countAXNodes(snapshotResult.data) : 0;
  const hasOnlyMenuBar = windows.length > 0 && axWindows.length === 0 && buttons.length === 0 && staticTexts.length === 0 && axNodeCount > 0;

  let state: "project" | "chooser" | "dialog" | "menu_bar_only" | "no_windows" | "unknown" = "unknown";
  if (hasProjectControls) state = "project";
  else if (hasChooserControls) state = "chooser";
  else if (hasDialogControls) state = "dialog";
  else if (hasOnlyMenuBar) state = "menu_bar_only";
  else if (windows.length === 0 && axWindows.length === 0) state = "no_windows";

  return {
    state,
    projectReady: state === "project",
    currentProjectTitle: projectTitles[0],
    diagnostics: {
      windowsError: windowsResult.ok ? undefined : windowsResult.error,
      snapshotError: snapshotResult.ok ? undefined : snapshotResult.error,
      tracksError: tracksResult.ok ? undefined : tracksResult.error,
      axNodeCount,
      topAXChildren: snapshotResult.ok ? topAXChildren(snapshotResult.data) : []
    },
    windows: {
      count: windows.length,
      items: windows
    },
    axWindows: {
      count: axWindows.length,
      items: compactAXMatches(axWindows, 20)
    },
    buttons: {
      count: buttons.length,
      items: compactAXMatches(buttons, 40)
    },
    staticTexts: {
      count: staticTexts.length,
      items: compactAXMatches(staticTexts, 50)
    },
    tracks: {
      count: tracks.length,
      items: tracks
    }
  };
}

async function waitForProjectSession(targetStates: string[], timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let last = await getProjectSessionStatus();
  while (Date.now() <= deadline) {
    last = await getProjectSessionStatus();
    if (targetStates.includes(last.state)) {
      return { found: true, state: last.state, status: last };
    }
    await sleepMs(500);
  }
  return { found: false, state: last.state, status: last };
}

async function getVisibleTracks(): Promise<GarageBandTrack[]> {
  const found = await nativeData<{
    matches: Array<{ description?: string; position?: { x: number; y: number }; size?: { width: number; height: number }; path?: string; role?: string }>;
  }>(["ax-find", APP_ID], { titleContains: "Track ", maxDepth: 12, limit: 200 });

  return found.matches
    .filter((match) => match.role === "AXLayoutItem" && match.description?.startsWith("Track "))
    .map((match) => {
      const parsed = /^Track\s+(\d+)\s+[“"](.*)[”"]$/.exec(match.description ?? "");
      return {
        number: parsed ? Number.parseInt(parsed[1], 10) : undefined,
        name: parsed?.[2],
        description: match.description,
        path: match.path,
        position: match.position,
        size: match.size
      };
    })
    .filter((track, index, all) => track.number && all.findIndex((other) => other.number === track.number) === index);
}

async function selectTrack(trackNumber: number) {
  const tracks = await getVisibleTracks();
  const track = tracks.find((candidate) => candidate.number === trackNumber);
  if (!track?.position || !track.size) {
    throw new Error(`Track not found or has no geometry: ${trackNumber}`);
  }
  return nativeData(["mouse-click"], {
    x: track.position.x + Math.min(80, track.size.width / 2),
    y: track.position.y + Math.min(30, track.size.height / 2),
    button: "left",
    clicks: 1
  });
}

async function getVisibleRegions(nameContains = ""): Promise<GarageBandRegion[]> {
  const result = await nativeData<{
    matches: Array<{ description?: string; role?: string; path?: string; position?: { x: number; y: number }; size?: { width: number; height: number } }>;
  }>(["ax-find", APP_ID], { titleContains: nameContains, role: "AXLayoutItem", maxDepth: 14, limit: 500 });

  const candidates = result.matches.filter((match) => {
    if (!match.description || match.description.startsWith("Track ")) return false;
    if (!match.position || !match.size) return false;
    return match.position.x > 700 && match.size.height <= 80 && match.size.width >= 5;
  });

  return candidates.map((match, index) => ({
    index: index + 1,
    name: match.description,
    path: match.path,
    position: match.position,
    size: match.size
  }));
}

function cleanLibraryName(value: string): string {
  return value.replace(/^downloadable\s+/i, "").trim();
}

async function getVisibleLibraryItems() {
  const result = await nativeData<{
    matches: Array<{ value?: string; title?: string; description?: string; role?: string; path?: string; position?: { x: number; y: number }; size?: { width: number; height: number } }>;
  }>(["ax-find", APP_ID], { titleContains: "", role: "AXStaticText", maxDepth: 14, limit: 1000 });

  const categories: LibraryItem[] = [];
  const patches: LibraryItem[] = [];

  for (const match of result.matches) {
    const rawName = match.value || match.title || match.description;
    if (!rawName || !match.position || !match.size) continue;
    const { x, y } = match.position;
    if (y < 360 || y > 980) continue;

    const item = {
      index: 0,
      name: cleanLibraryName(rawName),
      rawName,
      path: match.path,
      position: match.position,
      size: match.size
    };

    if (x >= 50 && x < 230) categories.push(item);
    if (x >= 230 && x < 460) patches.push(item);
  }

  categories.forEach((item, index) => (item.index = index + 1));
  patches.forEach((item, index) => (item.index = index + 1));
  return { categories, patches };
}

async function clickLibraryItem(item: LibraryItem) {
  return nativeData(["mouse-click"], {
    x: item.position.x + Math.min(item.size.width / 2, 80),
    y: item.position.y + item.size.height / 2,
    button: "left",
    clicks: 1
  });
}

async function findFirstAX(selector: { titleContains?: string; role?: string; maxDepth?: number }) {
  const result = await nativeData<{ matches: Array<{ path?: string; value?: unknown; role?: string; description?: string; title?: string }> }>(
    ["ax-find", APP_ID],
    { ...selector, limit: 10 }
  );
  const match = result.matches?.[0];
  if (!match?.path) {
    throw new Error(`AX element not found: ${JSON.stringify(selector)}`);
  }
  return match;
}

async function sleepMs(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function waitForFile(filePath: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const info = await stat(filePath);
      if (info.isFile() && info.size > 0) return { path: filePath, size: info.size };
    } catch {
      // Keep waiting.
    }
    await sleepMs(500);
  }
  throw new Error(`Timed out waiting for exported file: ${filePath}`);
}

async function waitForPath(filePath: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const info = await stat(filePath);
      return { path: filePath, size: info.size, isDirectory: info.isDirectory(), isFile: info.isFile() };
    } catch {
      // Keep waiting.
    }
    await sleepMs(500);
  }
  throw new Error(`Timed out waiting for path: ${filePath}`);
}

async function waitForAnyFile(filePaths: string[], timeoutMs: number) {
  const uniquePaths = [...new Set(filePaths)];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    for (const filePath of uniquePaths) {
      try {
        const info = await stat(filePath);
        if (info.isFile() && info.size > 0) return { path: filePath, size: info.size };
      } catch {
        // Keep waiting.
      }
    }
    await sleepMs(500);
  }
  throw new Error(`Timed out waiting for exported file in: ${uniquePaths.join(", ")}`);
}

async function waitForAnyPath(filePaths: string[], timeoutMs: number) {
  const uniquePaths = [...new Set(filePaths)];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    for (const filePath of uniquePaths) {
      try {
        const info = await stat(filePath);
        return { path: filePath, size: info.size, isDirectory: info.isDirectory(), isFile: info.isFile() };
      } catch {
        // Keep waiting.
      }
    }
    await sleepMs(500);
  }
  throw new Error(`Timed out waiting for path in: ${uniquePaths.join(", ")}`);
}

function imageInfoFromBytes(buffer: Buffer) {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return {
      format: "png",
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20)
    };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        return {
          format: "jpeg",
          width: buffer.readUInt16BE(offset + 7),
          height: buffer.readUInt16BE(offset + 5)
        };
      }
      offset += 2 + length;
    }
    return { format: "jpeg" };
  }
  return { format: "unknown" };
}

function byteSample(buffer: Buffer) {
  if (buffer.length === 0) return { uniqueByteValues: 0, averageByte: 0 };
  const step = Math.max(1, Math.floor(buffer.length / 4096));
  const values = new Set<number>();
  let sum = 0;
  let count = 0;
  for (let index = 0; index < buffer.length; index += step) {
    const value = buffer[index];
    values.add(value);
    sum += value;
    count += 1;
  }
  return {
    uniqueByteValues: values.size,
    averageByte: count > 0 ? sum / count : 0,
    sampledBytes: count
  };
}

async function inspectImageFile(filePath: string) {
  const info = await stat(filePath);
  const buffer = await readFile(filePath);
  return {
    path: filePath,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    ...imageInfoFromBytes(buffer),
    sample: byteSample(buffer)
  };
}

function defaultScreenshotPath() {
  return path.join(process.cwd(), "out", `garageband-visual-${Date.now()}.png`);
}

async function getVisualState(input: { action: string; outPath?: string; titleContains?: string }) {
  const windows = await nativeData<{ count: number; windows: CGWindow[] }>(["windows", APP_ID]);
  if (input.action === "windows") {
    return { windows };
  }

  const outPath = path.resolve(input.outPath ?? defaultScreenshotPath());
  await mkdir(path.dirname(outPath), { recursive: true });
  const screenshot = await safeNativeData<{ path: string; window: CGWindow; width?: number; height?: number }>(["screenshot", APP_ID], {
    outPath,
    titleContains: input.titleContains ?? ""
  });
  if (!screenshot.ok) {
    return {
      windows,
      capture: {
        ok: false,
        requestedPath: outPath,
        titleContains: input.titleContains ?? "",
        error: screenshot.error
      },
      visual: {
        nonEmptyFile: false,
        hasDimensions: false,
        likelyNonBlank: false
      }
    };
  }
  const image = await inspectImageFile(screenshot.data.path);
  return {
    windows,
    screenshot: screenshot.data,
    image,
    visual: {
      nonEmptyFile: image.size > 0,
      hasDimensions: Boolean(image.width && image.height),
      likelyNonBlank: image.sample.uniqueByteValues > 8
    }
  };
}

async function waitForProjectPackage(projectPath: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const root = await stat(projectPath);
      const projectData = await stat(path.join(projectPath, "Alternatives", "000", "ProjectData"));
      if (root.isDirectory() && projectData.isFile() && projectData.size > 0) {
        return { path: projectPath, size: root.size, isDirectory: true, projectDataSize: projectData.size };
      }
    } catch {
      // Keep waiting.
    }
    await sleepMs(500);
  }
  throw new Error(`Timed out waiting for GarageBand project package: ${projectPath}`);
}

function mediaKind(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if ([".aif", ".aiff", ".wav", ".caf", ".mp3", ".m4a"].includes(extension)) return "audio";
  if ([".mov", ".mp4", ".m4v"].includes(extension)) return "movie";
  if ([".mid", ".midi"].includes(extension)) return "midi";
  if ([".jpg", ".jpeg", ".png", ".tif", ".tiff"].includes(extension)) return "image";
  if (extension === ".plist") return "plist";
  return "other";
}

const soundLibraryKindSchema = z.enum([
  "all",
  "audio_sample",
  "instrument",
  "preset",
  "lesson",
  "chord_trainer",
  "database",
  "tag",
  "plist",
  "other"
]);

const appBundleResourceKindSchema = z.enum([
  "all",
  "localization",
  "nib",
  "plist",
  "strings",
  "patch",
  "plugin_setting",
  "template",
  "apple_loop_index",
  "image",
  "audio",
  "midi",
  "database",
  "other"
]);

const localizedResourceKindSchema = z.enum(["all", "strings", "stringsdict", "plist"]);
const bundledComponentKindSchema = z.enum(["all", "framework", "midi_device_plugin", "appex", "spotlight_importer", "other"]);
const preferenceKeyKindSchema = z.enum(["all", "audio", "midi", "library", "loop", "project", "recent", "ui", "export", "automation", "other"]);
const spotlightSearchKindSchema = z.enum(["garageband_project", "garageband_template", "garageband_lesson", "logic_project", "audio", "movie", "any_garageband"]);
const helpResourceKindSchema = z.enum(["all", "help_menu", "quick_help", "quick_help_default", "overlay_help", "whats_new", "html"]);
const nibResourceKindSchema = z.enum(["all", "share_export", "preferences", "editor", "track", "lesson", "transport", "movie", "library", "panel", "other"]);
const musicAppResourceKindSchema = z.enum(["all", "mapping", "image", "pdf", "asset_catalog", "plist", "localized", "binary", "other"]);
const patchLibraryKindSchema = z.enum(["all", "patch", "channel_strip", "plugin_setting", "au_preset"]);
const assetCatalogAssetTypeSchema = z.enum(["all", "Image", "Color", "Vector", "Data", "MultiSized Image", "PackedImage", "RawData", "other"]);
const userStateRootKindSchema = z.enum([
  "all",
  "container",
  "application_support",
  "audio_music_apps",
  "saved_state",
  "cache",
  "logs",
  "preferences",
  "recent_items",
  "projects",
  "other"
]);
const userStateResourceKindSchema = z.enum(["all", "plist", "database", "project", "audio", "midi", "movie", "image", "text", "log", "preset", "directory", "other"]);
const projectDataActionSchema = z.enum(["inspect", "schema", "search", "diff", "extract", "experimental_patch"]);
const workflowTrackTypeSchema = z.enum(["software_instrument", "drummer", "audio_mic_line", "audio_guitar_bass"]);
const exportFormatSchema = z.enum(["AAC", "MP3", "AIFF", "WAVE"]);
const capabilityMapActionSchema = z.enum(["summary", "surfaces", "unfinished", "recipes"]);

type SqliteRow = Record<string, unknown>;

function defaultGarageBandAppPath() {
  return "/Applications/GarageBand.app";
}

function appleLoopRootPaths() {
  const home = process.env.HOME ?? "";
  return [
    home ? path.join(home, "Library", "Audio", "Apple Loops") : "",
    "/Library/Audio/Apple Loops",
    "/System/Library/Audio/Apple Loops"
  ].filter(Boolean);
}

function garageBandAppPaths(appPath?: string) {
  const root = path.resolve(appPath ?? defaultGarageBandAppPath());
  return {
    root,
    contents: path.join(root, "Contents"),
    infoPlist: path.join(root, "Contents", "Info.plist"),
    resources: path.join(root, "Contents", "Resources"),
    macOS: path.join(root, "Contents", "MacOS"),
    frameworks: path.join(root, "Contents", "Frameworks"),
    plugins: path.join(root, "Contents", "PlugIns"),
    library: path.join(root, "Contents", "Library")
  };
}

function loopsDatabasePath() {
  const home = process.env.HOME ?? "";
  return home ? path.join(home, "Music", "Audio Music Apps", "Databases", "LoopsDatabaseV10.db") : "";
}

function soundLibraryRootPaths() {
  const home = process.env.HOME ?? "";
  return [
    home ? path.join(home, "Library", "Application Support", "GarageBand") : "",
    "/Library/Application Support/GarageBand",
    home ? path.join(home, "Music", "Audio Music Apps") : "",
    "/Library/Application Support/Logic"
  ].filter(Boolean);
}

function projectDiscoveryRootPaths() {
  const home = process.env.HOME ?? "";
  return [
    home ? path.join(home, "Music", "GarageBand") : "",
    home ? path.join(home, "Documents") : "",
    home ? path.join(home, "Desktop") : "",
    path.join(process.cwd(), "out")
  ].filter(Boolean);
}

function projectTemplateRootPath(appPath?: string) {
  return path.join(garageBandAppPaths(appPath).resources, "Project Templates");
}

function preferenceRootPaths() {
  const home = process.env.HOME ?? "";
  return [
    home ? path.join(home, "Library", "Preferences") : "",
    "/Library/Preferences"
  ].filter(Boolean);
}

function preferenceDirectRootPaths() {
  const home = process.env.HOME ?? "";
  return [
    ...preferenceRootPaths(),
    home ? path.join(home, "Library", "Containers", "com.apple.garageband10", "Data", "Library", "Preferences") : "",
    home ? path.join(home, "Library", "Containers", "com.apple.garageband", "Data", "Library", "Preferences") : ""
  ].filter(Boolean);
}

function preferenceCandidateDomains() {
  return [
    "com.apple.garageband10",
    "com.apple.garageband",
    "com.apple.garageband10.LSSharedFileList",
    "com.apple.MusicApps",
    "com.apple.logic10",
    "com.apple.logic.pro",
    "com.apple.logic.pro.cs",
    "com.apple.logic.pro.LSSharedFileList"
  ];
}

function soundLibraryAssetKind(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if ([".caf", ".wav", ".aif", ".aiff", ".mp3", ".m4a"].includes(extension)) return "audio_sample";
  if ([".exs", ".samplerinstrument"].includes(extension)) return "instrument";
  if ([".aupreset", ".patch", ".cst", ".pst", ".channelstrip"].includes(extension)) return "preset";
  if (extension === ".mwand") return "lesson";
  if (extension === ".chtr") return "chord_trainer";
  if ([".db", ".sqlite", ".sqlite3"].includes(extension)) return "database";
  if ([".tagset", ".tagpool"].includes(extension)) return "tag";
  if (extension === ".plist") return "plist";
  return "other";
}

function shouldIndexSoundLibraryPath(filePath: string) {
  if (!path.extname(filePath)) return false;
  return soundLibraryAssetKind(filePath) !== "other" || [".aaz"].includes(path.extname(filePath).toLowerCase());
}

function garageBandProjectKind(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".band" || extension === ".gbproj") return "project";
  if (extension === ".mwand") return "lesson";
  return "other";
}

function isGarageBandProjectPackage(filePath: string) {
  return garageBandProjectKind(filePath) !== "other";
}

async function projectDiscoveryRoots() {
  return Promise.all(
    projectDiscoveryRootPaths().map(async (root) => {
      const info = await stat(root).catch(() => undefined);
      return {
        path: root,
        exists: Boolean(info?.isDirectory()),
        type: info?.isDirectory() ? "directory" : info?.isFile() ? "file" : undefined,
        modifiedAt: info?.mtime.toISOString()
      };
    })
  );
}

async function projectDiscoveryEntry(root: string, absolutePath: string, includePlists = false) {
  const info = await stat(absolutePath);
  const kind = garageBandProjectKind(absolutePath);
  const projectDataCandidates = [
    "Alternatives/000/ProjectData",
    "projectData",
    "projectData.plist"
  ];
  const required = await Promise.all(
    projectDataCandidates.map(async (relativePath) => {
      const candidate = path.join(absolutePath, relativePath);
      const candidateInfo = await stat(candidate).catch(() => undefined);
      return {
        relativePath,
        exists: Boolean(candidateInfo?.isFile()),
        size: candidateInfo?.size
      };
    })
  );
  const projectInformationPath = path.join(absolutePath, "Resources", "ProjectInformation.plist");
  const projectInformationInfo = await stat(projectInformationPath).catch(() => undefined);
  return {
    name: path.basename(absolutePath),
    path: absolutePath,
    root,
    relativePath: path.relative(root, absolutePath) || ".",
    kind,
    extension: path.extname(absolutePath).toLowerCase(),
    isPackage: info.isDirectory(),
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    hasProjectData: required.some((item) => item.exists),
    projectData: required.filter((item) => item.exists),
    hasProjectInformationPlist: Boolean(projectInformationInfo?.isFile()),
    projectInformationSize: projectInformationInfo?.size,
    projectInformation:
      includePlists && projectInformationInfo?.isFile() ? await maybeReadPlist(projectInformationPath) : undefined
  };
}

async function searchGarageBandProjects(options: {
  query?: string;
  rootPath?: string;
  roots?: string[];
  maxDepth?: number;
  limit?: number;
  includePlists?: boolean;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  const roots = options.roots?.length
    ? options.roots.map((root) => path.resolve(root))
    : options.rootPath
      ? [path.resolve(options.rootPath)]
      : (await projectDiscoveryRoots()).filter((root) => root.exists).map((root) => root.path);
  const maxDepth = options.maxDepth ?? 5;
  const limit = options.limit ?? 100;
  const projects: Awaited<ReturnType<typeof projectDiscoveryEntry>>[] = [];

  async function walk(root: string, current: string, depth: number) {
    if (projects.length >= limit || depth > maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (projects.length >= limit) return;
      if (entry.name === ".DS_Store") continue;
      const absolutePath = path.join(current, entry.name);
      const relativePath = path.relative(root, absolutePath);
      const haystack = `${entry.name} ${relativePath}`.toLowerCase();

      if (entry.isDirectory() && isGarageBandProjectPackage(absolutePath)) {
        if (!query || haystack.includes(query)) {
          projects.push(await projectDiscoveryEntry(root, absolutePath, options.includePlists ?? false));
        }
        continue;
      }

      if (entry.isDirectory()) {
        await walk(root, absolutePath, depth + 1);
      } else if (entry.isFile() && isGarageBandProjectPackage(absolutePath) && (!query || haystack.includes(query))) {
        projects.push(await projectDiscoveryEntry(root, absolutePath, options.includePlists ?? false));
      }
    }
  }

  for (const root of roots) {
    if (projects.length >= limit) break;
    const info = await stat(root).catch(() => undefined);
    if (info?.isDirectory()) {
      if (isGarageBandProjectPackage(root) && (!query || path.basename(root).toLowerCase().includes(query))) {
        projects.push(await projectDiscoveryEntry(path.dirname(root), root, options.includePlists ?? false));
      } else {
        await walk(root, root, 1);
      }
    }
  }

  projects.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
  return {
    query,
    roots,
    count: projects.length,
    truncated: projects.length >= limit,
    projects
  };
}

async function inspectDiscoveredProject(projectPath: string, options: { includePlists?: boolean; maxDepth?: number; limit?: number }) {
  const resolved = path.resolve(projectPath);
  const info = await stat(resolved);
  if (!info.isDirectory()) throw new Error(`GarageBand project path is not a package directory: ${resolved}`);
  const kind = garageBandProjectKind(resolved);
  if (kind === "project") {
    return inspectProjectPackage(resolved, options);
  }
  const files = await walkPackage(resolved, { maxDepth: options.maxDepth ?? 4, limit: options.limit ?? 500 });
  const plistFiles = files.filter((entry) => entry.type === "file" && entry.relativePath.endsWith(".plist"));
  return {
    ...(await projectDiscoveryEntry(path.dirname(resolved), resolved, options.includePlists ?? false)),
    files,
    plists: {
      count: plistFiles.length,
      files: plistFiles
    },
    fileCountSampled: files.length,
    truncated: files.length >= (options.limit ?? 500)
  };
}

function templateDisplayNameFromFileName(fileName: string) {
  return path.basename(fileName, ".band").replace(/^\d+\s+/, "");
}

function templateSortKey(fileName: string) {
  return Number.parseInt(/^(\d+)/.exec(fileName)?.[1] ?? "9999", 10);
}

function countArrayValue(value: unknown) {
  return Array.isArray(value) ? value.length : 0;
}

async function projectTemplateEntry(root: string, templatePath: string, locale = "en", includePlists = false) {
  const info = await stat(templatePath);
  const infoStringsPath = path.join(templatePath, "Contents", "Resources", `${locale}.lproj`, "InfoPlist.strings");
  const fallbackInfoStringsPath = path.join(templatePath, "Contents", "Resources", "en.lproj", "InfoPlist.strings");
  const infoStrings = await maybeReadPlist(infoStringsPath);
  const fallbackInfoStrings = infoStrings.ok ? infoStrings : await maybeReadPlist(fallbackInfoStringsPath);
  const localized = fallbackInfoStrings.ok ? (fallbackInfoStrings.value as Record<string, unknown>) : {};
  const projectInformationPath = path.join(templatePath, "Resources", "ProjectInformation.plist");
  const projectInformation = await maybeReadPlist(projectInformationPath);
  const projectInfoValue = projectInformation.ok ? (projectInformation.value as Record<string, unknown>) : {};
  const metadataPath = path.join(templatePath, "Alternatives", "000", "MetaData.plist");
  const metadata = await maybeReadPlist(metadataPath);
  const metadataValue = metadata.ok ? (metadata.value as Record<string, unknown>) : {};
  const thumbnailPath = path.join(templatePath, "Contents", "Resources", "template.tif");
  const thumbnailInfo = await stat(thumbnailPath).catch(() => undefined);
  const projectDataInfo = await stat(path.join(templatePath, "Alternatives", "000", "ProjectData")).catch(() => undefined);

  return {
    id: path.basename(templatePath, ".band"),
    displayName: localized.CFBundleDisplayName ?? templateDisplayNameFromFileName(path.basename(templatePath)),
    description: localized.TemplateDescription,
    fileName: path.basename(templatePath),
    path: templatePath,
    root,
    relativePath: path.relative(root, templatePath),
    group: path.dirname(path.relative(root, templatePath)),
    sortKey: templateSortKey(path.basename(templatePath)),
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    tempo: metadataValue.BeatsPerMinute,
    tracks: metadataValue.NumberOfTracks,
    sampleRate: metadataValue.SampleRate,
    key: metadataValue.SongKey,
    keySignature: metadataValue.SongGenderKey,
    timeSignature:
      metadataValue.SongSignatureNumerator && metadataValue.SongSignatureDenominator
        ? `${metadataValue.SongSignatureNumerator}/${metadataValue.SongSignatureDenominator}`
        : undefined,
    dependencies: {
      audioFiles: countArrayValue(metadataValue.AudioFiles),
      alchemyFiles: countArrayValue(metadataValue.AlchemyFiles),
      impulseResponses: countArrayValue(metadataValue.ImpulsResponsesFiles),
      samplerInstruments: countArrayValue(metadataValue.SamplerInstrumentsFiles),
      ultrabeatFiles: countArrayValue(metadataValue.UltrabeatFiles),
      playbackFiles: countArrayValue(metadataValue.PlaybackFiles),
      quicksamplerFiles: countArrayValue(metadataValue.QuicksamplerFiles)
    },
    projectInformation: {
      ok: projectInformation.ok,
      path: projectInformationPath,
      bundleVersion: projectInfoValue.BundleVersion,
      lastSavedFrom: projectInfoValue.LastSavedFrom,
      projectAssetFlags: projectInfoValue.projectAssetFlags,
      raw: includePlists && projectInformation.ok ? projectInformation.value : undefined,
      error: projectInformation.ok ? undefined : projectInformation.error
    },
    metadata: {
      ok: metadata.ok,
      path: metadataPath,
      raw: includePlists && metadata.ok ? metadata.value : undefined,
      error: metadata.ok ? undefined : metadata.error
    },
    thumbnail: {
      path: thumbnailPath,
      exists: Boolean(thumbnailInfo?.isFile()),
      size: thumbnailInfo?.size,
      modifiedAt: thumbnailInfo?.mtime.toISOString()
    },
    projectData: {
      path: path.join(templatePath, "Alternatives", "000", "ProjectData"),
      exists: Boolean(projectDataInfo?.isFile()),
      size: projectDataInfo?.size
    }
  };
}

async function listProjectTemplates(options: { appPath?: string; locale?: string; query?: string; includePlists?: boolean; limit?: number }) {
  const root = projectTemplateRootPath(options.appPath);
  const query = (options.query ?? "").toLowerCase().trim();
  const limit = options.limit ?? 100;
  const templates: Awaited<ReturnType<typeof projectTemplateEntry>>[] = [];
  const groups = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const group of groups.sort((a, b) => a.name.localeCompare(b.name))) {
    if (templates.length >= limit) break;
    if (!group.isDirectory()) continue;
    const groupPath = path.join(root, group.name);
    const entries = await readdir(groupPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => templateSortKey(a.name) - templateSortKey(b.name) || a.name.localeCompare(b.name))) {
      if (templates.length >= limit) break;
      if (!entry.isDirectory() || !entry.name.endsWith(".band")) continue;
      const templatePath = path.join(groupPath, entry.name);
      const haystack = `${entry.name} ${group.name}`.toLowerCase();
      const template = await projectTemplateEntry(root, templatePath, options.locale ?? "en", options.includePlists ?? false);
      const extendedHaystack = `${haystack} ${template.displayName ?? ""} ${template.description ?? ""}`.toLowerCase();
      if (!query || extendedHaystack.includes(query)) {
        templates.push(template);
      }
    }
  }
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    root,
    locale: options.locale ?? "en",
    query,
    count: templates.length,
    truncated: templates.length >= limit,
    templates
  };
}

async function inspectProjectTemplate(options: { appPath?: string; templatePath?: string; templateId?: string; locale?: string; includePlists?: boolean; maxDepth?: number; limit?: number }) {
  const root = projectTemplateRootPath(options.appPath);
  const templatePath = options.templatePath
    ? resolveInsideRoot(root, path.relative(root, path.resolve(options.templatePath)))
    : options.templateId
      ? resolveInsideRoot(root, path.join("NewProject", options.templateId.endsWith(".band") ? options.templateId : `${options.templateId}.band`))
      : "";
  if (!templatePath) throw new Error("templatePath or templateId is required for inspect");
  const entry = await projectTemplateEntry(root, templatePath, options.locale ?? "en", options.includePlists ?? true);
  const packageInspection = await inspectProjectPackage(templatePath, {
    includePlists: options.includePlists ?? false,
    maxDepth: options.maxDepth ?? 4,
    limit: options.limit ?? 500
  });
  return { ...entry, packageInspection };
}

async function instantiateProjectTemplate(options: { appPath?: string; templatePath?: string; templateId?: string; targetPath: string; overwrite?: boolean; allowWrite?: boolean }) {
  if (!options.allowWrite) throw new Error("allowWrite=true is required for instantiate because it copies a template project package");
  const root = projectTemplateRootPath(options.appPath);
  const source = options.templatePath
    ? resolveInsideRoot(root, path.relative(root, path.resolve(options.templatePath)))
    : options.templateId
      ? resolveInsideRoot(root, path.join("NewProject", options.templateId.endsWith(".band") ? options.templateId : `${options.templateId}.band`))
      : "";
  if (!source) throw new Error("templatePath or templateId is required for instantiate");
  const sourceInfo = await stat(source);
  if (!sourceInfo.isDirectory()) throw new Error(`Template is not a package directory: ${source}`);
  const target = path.resolve(options.targetPath);
  if (!target.toLowerCase().endsWith(".band")) throw new Error("targetPath must end with .band");
  const existing = await stat(target).catch(() => undefined);
  if (existing && !options.overwrite) throw new Error(`Target already exists: ${target}`);
  if (existing && options.overwrite) await rm(target, { recursive: true, force: true });
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, preserveTimestamps: true });
  return {
    source: await projectTemplateEntry(root, source, "en", false),
    target: await projectDiscoveryEntry(path.dirname(target), target, false),
    note: "Created by copying GarageBand's bundled template package. Private ProjectData was not edited."
  };
}

function bundledComponentRoots(appPath?: string) {
  const paths = garageBandAppPaths(appPath);
  return [
    { kind: "framework" as const, root: paths.frameworks },
    { kind: "midi_device_plugin" as const, root: path.join(paths.plugins, "MIDI Device Plug-ins") },
    { kind: "appex" as const, root: paths.plugins },
    { kind: "spotlight_importer" as const, root: path.join(paths.library, "Spotlight") }
  ];
}

function bundledComponentKind(filePath: string) {
  const lower = path.basename(filePath).toLowerCase();
  if (lower.endsWith(".framework")) return "framework";
  if (lower.endsWith(".appex")) return "appex";
  if (lower.endsWith(".mdimporter")) return "spotlight_importer";
  if (lower.endsWith(".bundle")) return "midi_device_plugin";
  return "other";
}

function componentInfoPlistPath(componentPath: string) {
  return path.join(componentPath, "Contents", "Info.plist");
}

function componentExecutablePath(componentPath: string, infoPlist: Record<string, unknown>) {
  const executableName = typeof infoPlist.CFBundleExecutable === "string" ? infoPlist.CFBundleExecutable : "";
  return executableName ? path.join(componentPath, "Contents", "MacOS", executableName) : undefined;
}

function summarizeComponentInfoPlist(value: unknown) {
  const plist = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const extension = plist.NSExtension && typeof plist.NSExtension === "object" ? (plist.NSExtension as Record<string, unknown>) : undefined;
  const extensionAttributes =
    extension?.NSExtensionAttributes && typeof extension.NSExtensionAttributes === "object"
      ? (extension.NSExtensionAttributes as Record<string, unknown>)
      : undefined;
  const documentTypes = Array.isArray(plist.CFBundleDocumentTypes)
    ? (plist.CFBundleDocumentTypes as Record<string, unknown>[]).map(simplifyDocumentType)
    : undefined;
  const importedTypes = Array.isArray(plist.UTImportedTypeDeclarations)
    ? (plist.UTImportedTypeDeclarations as Record<string, unknown>[]).map(simplifyUtiDeclaration)
    : undefined;
  const exportedTypes = Array.isArray(plist.UTExportedTypeDeclarations)
    ? (plist.UTExportedTypeDeclarations as Record<string, unknown>[]).map(simplifyUtiDeclaration)
    : undefined;
  return {
    bundleIdentifier: plist.CFBundleIdentifier,
    name: plist.CFBundleName,
    displayName: plist.CFBundleDisplayName,
    executable: plist.CFBundleExecutable,
    packageType: plist.CFBundlePackageType,
    shortVersion: plist.CFBundleShortVersionString,
    bundleVersion: plist.CFBundleVersion,
    minimumSystemVersion: plist.LSMinimumSystemVersion,
    extensionPointIdentifier: extension?.NSExtensionPointIdentifier,
    extensionPrincipalClass: extension?.NSExtensionPrincipalClass,
    supportedContentTypes: extensionAttributes?.QLSupportedContentTypes,
    importedTypes,
    exportedTypes,
    documentTypes,
    assetMappingFile: plist.MAAssetMappingFile,
    assetManagerClass: plist.MAAssetManagerClass,
    rawKeys: Object.keys(plist).sort()
  };
}

async function bundledComponentEntry(componentPath: string, includeInfoPlist = false) {
  const info = await stat(componentPath);
  const infoPlistPath = componentInfoPlistPath(componentPath);
  const infoPlist = await maybeReadPlist(infoPlistPath);
  const plistValue = infoPlist.ok ? (infoPlist.value as Record<string, unknown>) : {};
  const executablePath = componentExecutablePath(componentPath, plistValue);
  const executableInfo = executablePath ? await stat(executablePath).catch(() => undefined) : undefined;
  return {
    name: path.basename(componentPath, path.extname(componentPath)),
    fileName: path.basename(componentPath),
    path: componentPath,
    kind: bundledComponentKind(componentPath),
    extension: path.extname(componentPath).toLowerCase(),
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    infoPlist: {
      path: infoPlistPath,
      ok: infoPlist.ok,
      error: infoPlist.ok ? undefined : infoPlist.error,
      summary: infoPlist.ok ? summarizeComponentInfoPlist(infoPlist.value) : undefined,
      raw: includeInfoPlist && infoPlist.ok ? infoPlist.value : undefined
    },
    executable: executablePath
      ? {
          path: executablePath,
          exists: Boolean(executableInfo?.isFile()),
          size: executableInfo?.size,
          modifiedAt: executableInfo?.mtime.toISOString()
        }
      : undefined
  };
}

async function listBundledComponents(options: {
  appPath?: string;
  kind?: z.infer<typeof bundledComponentKindSchema>;
  query?: string;
  includeInfoPlist?: boolean;
  limit?: number;
}) {
  const paths = garageBandAppPaths(options.appPath);
  const kind = options.kind ?? "all";
  const query = (options.query ?? "").toLowerCase().trim();
  const limit = options.limit ?? 200;
  const components: Awaited<ReturnType<typeof bundledComponentEntry>>[] = [];
  const roots = await Promise.all(
    bundledComponentRoots(options.appPath).map(async (root) => {
      const rootInfo = await stat(root.root).catch(() => undefined);
      return {
        ...root,
        exists: Boolean(rootInfo?.isDirectory()),
        modifiedAt: rootInfo?.mtime.toISOString()
      };
    })
  );

  for (const root of roots) {
    if (!root.exists || components.length >= limit) continue;
    const entries = await readdir(root.root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (components.length >= limit) break;
      if (!entry.isDirectory()) continue;
      const componentPath = path.join(root.root, entry.name);
      const componentKind = bundledComponentKind(componentPath);
      const matchesKind = kind === "all" || componentKind === kind;
      const haystack = `${entry.name} ${componentKind} ${path.relative(paths.root, componentPath)}`.toLowerCase();
      const matchesQuery = !query || haystack.includes(query);
      if (componentKind !== "other" && matchesKind && matchesQuery) {
        components.push(await bundledComponentEntry(componentPath, options.includeInfoPlist ?? false));
      }
    }
  }

  return {
    appPath: paths.root,
    roots,
    kind,
    query,
    count: components.length,
    truncated: components.length >= limit,
    byKind: components.reduce<Record<string, number>>((counts, component) => {
      counts[component.kind] = (counts[component.kind] ?? 0) + 1;
      return counts;
    }, {}),
    components
  };
}

async function inspectBundledComponent(options: {
  appPath?: string;
  componentPath?: string;
  name?: string;
  includeInfoPlist?: boolean;
  maxDepth?: number;
  limit?: number;
}) {
  const paths = garageBandAppPaths(options.appPath);
  let componentPath = options.componentPath
    ? resolveInsideRoot(paths.root, path.relative(paths.root, path.resolve(options.componentPath)))
    : "";
  if (!componentPath && options.name) {
    const listed = await listBundledComponents({ appPath: options.appPath, query: options.name, includeInfoPlist: false, limit: 500 });
    const exact = listed.components.find((component) => component.name === options.name || component.fileName === options.name);
    componentPath = exact?.path ?? listed.components[0]?.path ?? "";
  }
  if (!componentPath) throw new Error("componentPath or name is required for inspect");
  const entry = await bundledComponentEntry(componentPath, options.includeInfoPlist ?? true);
  const files = await walkPackage(componentPath, { maxDepth: options.maxDepth ?? 3, limit: options.limit ?? 300 });
  const plistFiles = files.filter((file) => file.type === "file" && file.relativePath.endsWith(".plist"));
  return {
    ...entry,
    files,
    plists: {
      count: plistFiles.length,
      files: plistFiles
    },
    fileCountSampled: files.length,
    truncated: files.length >= (options.limit ?? 300),
    note: "Read-only app-bundle component inspection. Frameworks, extensions, importers, and MIDI device plug-ins are not loaded or modified."
  };
}

function controlSurfaceRoot(appPath?: string) {
  return path.join(garageBandAppPaths(appPath).plugins, "MIDI Device Plug-ins");
}

function summarizeControlSurfaceStrings(lines: string[]) {
  const unique = [...new Set(lines.map((line) => line.trim()).filter((line) => line.length > 2))];
  return unique
    .filter((line) => /[A-Za-z/]/.test(line))
    .filter((line) => /control|surface|transport|fader|knob|button|track|marker|record|play|stop|cycle|click|\/cs\/|logic|remote|icontrol/i.test(line))
    .slice(0, 200);
}

async function controlSurfaceBundleEntry(bundlePath: string, includeStrings = false) {
  const infoPath = path.join(bundlePath, "Contents", "Info.plist");
  const plist = await maybeReadPlist(infoPath);
  const info = plist.ok ? (plist.value as Record<string, unknown>) : {};
  const executableName = typeof info.CFBundleExecutable === "string" ? info.CFBundleExecutable : path.basename(bundlePath, ".bundle");
  const executablePath = path.join(bundlePath, "Contents", "MacOS", executableName);
  const resourcesPath = path.join(bundlePath, "Contents", "Resources");
  const [bundleInfo, executableInfo, resourceEntries] = await Promise.all([
    stat(bundlePath),
    stat(executablePath).catch(() => undefined),
    readdir(resourcesPath, { withFileTypes: true }).catch(() => [])
  ]);
  const strings = includeStrings && executableInfo?.isFile() ? await nibPrintableStrings(executablePath, 5000).catch(() => undefined) : undefined;
  const resources = await Promise.all(
    resourceEntries
      .filter((entry) => entry.isFile())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const filePath = path.join(resourcesPath, entry.name);
        const info = await stat(filePath);
        return {
          fileName: entry.name,
          path: filePath,
          extension: path.extname(entry.name).toLowerCase(),
          size: info.size,
          modifiedAt: info.mtime.toISOString(),
          mediaKind: mediaKind(filePath)
        };
      })
  );
  return {
    name: path.basename(bundlePath, ".bundle"),
    fileName: path.basename(bundlePath),
    path: bundlePath,
    size: bundleInfo.size,
    modifiedAt: bundleInfo.mtime.toISOString(),
    infoPlist: {
      path: infoPath,
      ok: plist.ok,
      error: plist.ok ? undefined : plist.error
    },
    identity: {
      bundleIdentifier: info.CFBundleIdentifier,
      bundleName: info.CFBundleName,
      executable: info.CFBundleExecutable,
      packageType: info.CFBundlePackageType,
      signature: info.CFBundleSignature,
      shortVersion: info.CFBundleShortVersionString,
      bundleVersion: info.CFBundleVersion,
      minimumSystemVersion: info.LSMinimumSystemVersion,
      getInfoString: info.CFBundleGetInfoString
    },
    executable: {
      path: executablePath,
      exists: Boolean(executableInfo?.isFile()),
      size: executableInfo?.size,
      modifiedAt: executableInfo?.mtime.toISOString()
    },
    resourcesPath,
    resourceCount: resources.length,
    resources,
    stringSummary: strings ? summarizeControlSurfaceStrings(strings.lines) : undefined
  };
}

async function controlSurfaceBundles(options: { appPath?: string; query?: string; includeStrings?: boolean; limit?: number } = {}) {
  const root = controlSurfaceRoot(options.appPath);
  const query = (options.query ?? "").toLowerCase().trim();
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const bundles = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (bundles.length >= limit) break;
    if (!entry.isDirectory() || !entry.name.endsWith(".bundle")) continue;
    const bundlePath = path.join(root, entry.name);
    const bundle = await controlSurfaceBundleEntry(bundlePath, options.includeStrings ?? false);
    const haystack = `${bundle.name} ${bundle.fileName} ${bundle.identity.bundleIdentifier ?? ""} ${bundle.identity.bundleName ?? ""} ${bundle.stringSummary?.join(" ") ?? ""}`.toLowerCase();
    if (!query || haystack.includes(query)) bundles.push(bundle);
  }
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    root,
    query,
    count: bundles.length,
    truncated: bundles.length >= limit,
    bundles
  };
}

async function controlSurfacesStatus(appPath?: string) {
  const root = controlSurfaceRoot(appPath);
  const info = await stat(root).catch(() => undefined);
  const bundles = info?.isDirectory() ? await controlSurfaceBundles({ appPath, includeStrings: false }) : undefined;
  return {
    appPath: garageBandAppPaths(appPath).root,
    root,
    exists: Boolean(info?.isDirectory()),
    count: bundles?.count ?? 0,
    bundles: bundles?.bundles.map((bundle) => ({
      name: bundle.name,
      bundleIdentifier: bundle.identity.bundleIdentifier,
      executable: bundle.identity.executable,
      resourceCount: bundle.resourceCount,
      version: bundle.identity.shortVersion
    })) ?? [],
    note: "Read-only discovery of GarageBand bundled MIDI Device Plug-ins/control surfaces. Loading, pairing, or using hardware/control apps still happens through GarageBand and the OS."
  };
}

async function inspectControlSurface(options: { appPath?: string; name?: string; bundlePath?: string; includeStrings?: boolean; includeRawInfoPlist?: boolean }) {
  const root = controlSurfaceRoot(options.appPath);
  let bundlePath = options.bundlePath ? resolveInsideRoot(root, path.relative(root, path.resolve(options.bundlePath))) : "";
  if (!bundlePath) {
    const bundles = await controlSurfaceBundles({ appPath: options.appPath, query: options.name, includeStrings: false, limit: 20 });
    const exact = bundles.bundles.find((bundle) => bundle.name === options.name || bundle.fileName === options.name || bundle.identity.bundleIdentifier === options.name);
    const selected = exact ?? bundles.bundles[0];
    if (!selected) throw new Error(`Control surface bundle not found: ${options.name ?? ""}`);
    bundlePath = selected.path;
  }
  const bundle = await controlSurfaceBundleEntry(bundlePath, options.includeStrings ?? true);
  const rawInfoPlist = options.includeRawInfoPlist ? await maybeReadPlist(path.join(bundlePath, "Contents", "Info.plist")) : undefined;
  return {
    ...bundle,
    rawInfoPlist: rawInfoPlist?.ok ? rawInfoPlist.value : undefined
  };
}

type UserStateRootDefinition = {
  kind: z.infer<typeof userStateRootKindSchema>;
  label: string;
  path: string;
};

function userStateRootDefinitions(): UserStateRootDefinition[] {
  const home = process.env.HOME ?? "";
  const roots: UserStateRootDefinition[] = [
    { kind: "container", label: "GarageBand 10 Sandbox Container", path: home ? path.join(home, "Library", "Containers", "com.apple.garageband10") : "" },
    { kind: "container", label: "Legacy GarageBand Sandbox Container", path: home ? path.join(home, "Library", "Containers", "com.apple.garageband") : "" },
    {
      kind: "preferences",
      label: "GarageBand Container Preferences",
      path: home ? path.join(home, "Library", "Containers", "com.apple.garageband10", "Data", "Library", "Preferences") : ""
    },
    { kind: "application_support", label: "User GarageBand Application Support", path: home ? path.join(home, "Library", "Application Support", "GarageBand") : "" },
    { kind: "application_support", label: "User Logic Application Support", path: home ? path.join(home, "Library", "Application Support", "Logic") : "" },
    { kind: "audio_music_apps", label: "User Audio Music Apps", path: home ? path.join(home, "Music", "Audio Music Apps") : "" },
    { kind: "projects", label: "User GarageBand Projects", path: home ? path.join(home, "Music", "GarageBand") : "" },
    { kind: "saved_state", label: "GarageBand Saved Application State", path: home ? path.join(home, "Library", "Saved Application State", "com.apple.garageband10.savedState") : "" },
    { kind: "cache", label: "GarageBand User Cache", path: home ? path.join(home, "Library", "Caches", "com.apple.garageband10") : "" },
    { kind: "cache", label: "GarageBand Container Cache", path: home ? path.join(home, "Library", "Containers", "com.apple.garageband10", "Data", "Library", "Caches") : "" },
    { kind: "logs", label: "GarageBand Logs", path: home ? path.join(home, "Library", "Logs", "GarageBand") : "" },
    { kind: "preferences", label: "User Preferences", path: home ? path.join(home, "Library", "Preferences") : "" },
    { kind: "recent_items", label: "Shared File Lists", path: home ? path.join(home, "Library", "Application Support", "com.apple.sharedfilelist") : "" },
    {
      kind: "recent_items",
      label: "Application Recent Documents",
      path: home ? path.join(home, "Library", "Application Support", "com.apple.sharedfilelist", "com.apple.LSSharedFileList.ApplicationRecentDocuments") : ""
    }
  ];
  return roots.filter((root) => root.path);
}

function userStateResourceKind(filePath: string, isDirectory = false): z.infer<typeof userStateResourceKindSchema> {
  const extension = path.extname(filePath).toLowerCase();
  if (isDirectory && [".band", ".gbproj", ".mwand"].includes(extension)) return "project";
  if (isDirectory && extension === ".patch") return "preset";
  if (isDirectory) return "directory";
  if ([".plist", ".sfl", ".sfl2", ".sfl3"].includes(extension)) return "plist";
  if ([".db", ".sqlite", ".sqlite3"].includes(extension)) return "database";
  if ([".band", ".gbproj", ".mwand"].includes(extension)) return "project";
  if ([".caf", ".wav", ".aif", ".aiff", ".mp3", ".m4a"].includes(extension)) return "audio";
  if ([".mid", ".midi"].includes(extension)) return "midi";
  if ([".mov", ".mp4", ".m4v"].includes(extension)) return "movie";
  if ([".jpg", ".jpeg", ".png", ".tif", ".tiff", ".heic"].includes(extension)) return "image";
  if ([".txt", ".md", ".json", ".xml", ".strings", ".csv"].includes(extension)) return "text";
  if ([".log", ".crash", ".ips"].includes(extension)) return "log";
  if ([".patch", ".cst", ".pst", ".aupreset", ".channelstrip"].includes(extension)) return "preset";
  return "other";
}

async function userStateRoots(kind: z.infer<typeof userStateRootKindSchema> = "all") {
  const definitions = userStateRootDefinitions().filter((root) => kind === "all" || root.kind === kind);
  return Promise.all(
    definitions.map(async (root) => {
      const info = await stat(root.path).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
      );
      const entries = info.ok && info.value.isDirectory()
        ? await readdir(root.path, { withFileTypes: true }).then(
            (value) => ({ ok: true as const, value }),
            (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
          )
        : undefined;
      return {
        ...root,
        exists: info.ok,
        type: info.ok ? (info.value.isDirectory() ? "directory" : info.value.isFile() ? "file" : "other") : undefined,
        size: info.ok ? info.value.size : undefined,
        modifiedAt: info.ok ? info.value.mtime.toISOString() : undefined,
        enumerable: entries?.ok ?? false,
        immediateChildCount: entries?.ok ? entries.value.length : undefined,
        sampleChildren: entries?.ok ? entries.value.map((entry) => entry.name).filter((name) => name !== ".DS_Store").sort((a, b) => a.localeCompare(b)).slice(0, 40) : undefined,
        accessError: !info.ok ? info.error : entries && !entries.ok ? entries.error : undefined
      };
    })
  );
}

function userStateKnownRootForPath(filePath: string, roots = userStateRootDefinitions()) {
  const resolved = path.resolve(filePath);
  return roots
    .map((root) => ({ ...root, path: path.resolve(root.path) }))
    .filter((root) => resolved === root.path || resolved.startsWith(root.path + path.sep))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

function assertUserStatePath(filePath: string) {
  const resolved = path.resolve(filePath);
  const root = userStateKnownRootForPath(resolved);
  if (!root) throw new Error(`Path must be inside a standard GarageBand user-state root: ${resolved}`);
  return { resolved, root };
}

async function userStateEntry(root: UserStateRootDefinition, absolutePath: string, type: "file" | "directory") {
  const info = await stat(absolutePath);
  const resourceKind = userStateResourceKind(absolutePath, type === "directory");
  return {
    name: path.basename(absolutePath, path.extname(absolutePath)),
    fileName: path.basename(absolutePath),
    path: absolutePath,
    root: root.path,
    rootLabel: root.label,
    rootKind: root.kind,
    relativePath: path.relative(root.path, absolutePath) || ".",
    type,
    resourceKind,
    extension: path.extname(absolutePath).toLowerCase(),
    size: info.size,
    modifiedAt: info.mtime.toISOString()
  };
}

function userStateShouldIndex(root: UserStateRootDefinition, absolutePath: string, isDirectory: boolean, includeDirectories: boolean, query: string) {
  const basename = path.basename(absolutePath);
  if (basename === ".DS_Store") return false;
  const resourceKind = userStateResourceKind(absolutePath, isDirectory);
  if (root.kind === "preferences" && !isDirectory) return preferenceLooksRelevant(basename);
  if (root.kind === "recent_items" && !isDirectory) return resourceKind === "plist" && (/garageband|logic/i.test(basename) || Boolean(query));
  if (isDirectory) return includeDirectories || resourceKind === "project" || resourceKind === "preset";
  return resourceKind !== "other" || Boolean(query);
}

async function searchUserState(options: {
  kind?: z.infer<typeof userStateRootKindSchema>;
  resourceKind?: z.infer<typeof userStateResourceKindSchema>;
  query?: string;
  rootPath?: string;
  includeDirectories?: boolean;
  maxDepth?: number;
  limit?: number;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  const resourceKind = options.resourceKind ?? "all";
  const maxDepth = Math.min(Math.max(options.maxDepth ?? 5, 1), 16);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 5000);
  const includeDirectories = options.includeDirectories ?? false;
  const roots = options.rootPath
    ? (() => {
        const { resolved, root } = assertUserStatePath(options.rootPath);
        return [{ ...root, path: resolved }];
      })()
    : userStateRootDefinitions().filter((root) => !options.kind || options.kind === "all" || root.kind === options.kind);
  const results: Awaited<ReturnType<typeof userStateEntry>>[] = [];
  const accessErrors: Array<{ root: string; path: string; error: string }> = [];

  async function walk(root: UserStateRootDefinition, current: string, depth: number) {
    if (results.length >= limit || depth > maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
    );
    if (!entries.ok) {
      accessErrors.push({ root: root.label, path: current, error: entries.error });
      return;
    }

    for (const entry of entries.value.sort((a, b) => a.name.localeCompare(b.name))) {
      if (results.length >= limit) return;
      const absolutePath = path.join(current, entry.name);
      const isDirectory = entry.isDirectory();
      const currentKind = userStateResourceKind(absolutePath, isDirectory);
      const relativePath = path.relative(root.path, absolutePath);
      const haystack = `${root.label} ${root.kind} ${entry.name} ${relativePath} ${currentKind}`.toLowerCase();
      const matchesQuery = !query || haystack.includes(query);
      const matchesKind = resourceKind === "all" || currentKind === resourceKind;
      if (userStateShouldIndex(root, absolutePath, isDirectory, includeDirectories, query) && matchesQuery && matchesKind) {
        results.push(await userStateEntry(root, absolutePath, isDirectory ? "directory" : "file"));
      }
      if (isDirectory && !entry.isSymbolicLink()) {
        await walk(root, absolutePath, depth + 1);
      }
    }
  }

  for (const root of roots) {
    if (results.length >= limit) break;
    const info = await stat(root.path).catch(() => undefined);
    if (info?.isDirectory()) {
      if (includeDirectories && (!query || `${root.label} ${root.path}`.toLowerCase().includes(query))) {
        results.push(await userStateEntry(root, root.path, "directory"));
      }
      await walk(root, root.path, 1);
    } else if (!info) {
      accessErrors.push({ root: root.label, path: root.path, error: "not found or not accessible" });
    }
  }

  results.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
  return {
    query,
    kind: options.kind ?? "all",
    resourceKind,
    roots: roots.map((root) => ({ kind: root.kind, label: root.label, path: root.path })),
    count: results.length,
    truncated: results.length >= limit,
    accessErrors,
    items: results
  };
}

async function sqliteDatabaseSummary(filePath: string, limit = 200) {
  const maxRows = Math.min(Math.max(limit, 1), 500);
  const sql = `select type, name, tbl_name as tableName from sqlite_master where type in ('table','view','index','trigger') order by type, name limit ${maxRows}`;
  return execFile("/usr/bin/sqlite3", ["-readonly", "-json", filePath, sql], { maxBuffer: 10 * 1024 * 1024 }).then(
    ({ stdout }) => {
      const rows = stdout.trim() ? JSON.parse(stdout) : [];
      return {
        ok: true as const,
        sqlite3: "/usr/bin/sqlite3",
        count: rows.length,
        truncated: rows.length >= maxRows,
        objects: rows
      };
    },
    (error) => ({ ok: false as const, sqlite3: "/usr/bin/sqlite3", error: error instanceof Error ? error.message : String(error) })
  );
}

async function readTextPreview(filePath: string, maxBytes = 32768) {
  const bytes = Math.min(Math.max(maxBytes, 512), 131072);
  const { stdout } = await execFile("/usr/bin/head", ["-c", String(bytes), filePath], {
    maxBuffer: bytes + 1024,
    encoding: "utf8"
  });
  return {
    bytes,
    text: stdout,
    truncated: Buffer.byteLength(stdout) >= bytes
  };
}

async function inspectUserStateItem(options: { filePath: string; includeRaw?: boolean; includeStrings?: boolean; maxDepth?: number; limit?: number }) {
  const { resolved, root } = assertUserStatePath(options.filePath);
  const info = await stat(resolved);
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 5000);
  const base = await userStateEntry(root, resolved, info.isDirectory() ? "directory" : "file");

  if (info.isDirectory()) {
    if (base.resourceKind === "project") {
      return inspectDiscoveredProject(resolved, { includePlists: options.includeRaw ?? false, maxDepth: options.maxDepth ?? 4, limit });
    }
    if (base.resourceKind === "preset") {
      return inspectPatchLibraryItem({ filePath: resolved, includeRaw: options.includeRaw ?? false, limit });
    }
    const children = await readdir(resolved, { withFileTypes: true }).then(
      (entries) =>
        entries
          .filter((entry) => entry.name !== ".DS_Store")
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, limit)
          .map((entry) => ({
            name: entry.name,
            type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
            resourceKind: userStateResourceKind(path.join(resolved, entry.name), entry.isDirectory())
          })),
      (error) => ({ error: error instanceof Error ? error.message : String(error) })
    );
    return { ...base, childSample: children, note: "Read-only GarageBand user-state directory inspection." };
  }

  if (base.resourceKind === "plist") {
    const parsed = await maybeReadPlist(resolved);
    return {
      ...base,
      plist: parsed.ok
        ? {
            ok: true,
            flattened: flattenPreferenceValue(parsed.value, { includeValues: options.includeRaw ?? false, limit }),
            raw: options.includeRaw ? parsed.value : undefined
          }
        : parsed,
      strings: !parsed.ok && (options.includeStrings ?? false) ? await nibPrintableStrings(resolved, limit).catch(() => undefined) : undefined
    };
  }

  if (base.resourceKind === "database") {
    return { ...base, sqlite: await sqliteDatabaseSummary(resolved, limit) };
  }

  if (["audio", "midi", "movie", "image"].includes(base.resourceKind)) {
    return { ...base, media: await inspectMediaFile(resolved, options.includeRaw ?? false) };
  }

  if (base.resourceKind === "preset") {
    return { ...base, preset: await inspectPatchPresetFile(resolved, options.includeRaw ?? false, limit) };
  }

  if (base.resourceKind === "text" || base.resourceKind === "log") {
    return { ...base, preview: await readTextPreview(resolved, Math.min(limit * 256, 131072)) };
  }

  const buffer = await execFile("/usr/bin/head", ["-c", "256", resolved], { encoding: "buffer", maxBuffer: 1024 }).then(({ stdout }) => stdout as Buffer);
  return {
    ...base,
    binaryHeader: {
      ascii: buffer.toString("ascii").replace(/[^\x20-\x7e]/g, "."),
      hex: buffer.toString("hex").match(/.{1,2}/g)?.join(" ")
    },
    strings: options.includeStrings ? await nibPrintableStrings(resolved, limit).catch(() => undefined) : undefined
  };
}

async function userStateStatus() {
  const roots = await userStateRoots("all");
  const existingRoots = roots.filter((root) => root.exists);
  const summary = roots.reduce<Record<string, { roots: number; existing: number; enumerable: number }>>((counts, root) => {
    const bucket = counts[root.kind] ?? { roots: 0, existing: 0, enumerable: 0 };
    bucket.roots += 1;
    if (root.exists) bucket.existing += 1;
    if (root.enumerable) bucket.enumerable += 1;
    counts[root.kind] = bucket;
    return counts;
  }, {});
  return {
    home: process.env.HOME,
    rootCount: roots.length,
    existingRootCount: existingRoots.length,
    byKind: summary,
    roots,
    note: "Read-only GarageBand user-state discovery across sandbox containers, Application Support, Audio Music Apps, projects, preferences, caches, logs, saved state, and shared file lists. macOS privacy may make some existing roots non-enumerable."
  };
}

function preferenceDomainFromFile(filePath: string) {
  return path.basename(filePath, ".plist");
}

function preferenceLooksRelevant(fileName: string) {
  return /garageband|logic|musicapps|music\.apps/i.test(fileName);
}

function preferenceRootIsEnumerable(root: string) {
  return preferenceRootPaths().includes(path.resolve(root));
}

function preferenceValueKind(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function classifyPreferenceKey(keyPath: string) {
  const lower = keyPath.toLowerCase();
  if (/audio|input|output|device|sample|latency|buffer/.test(lower)) return "audio";
  if (/midi|keyboard|controller|control surface|musical typing/.test(lower)) return "midi";
  if (/library|patch|sound|instrument|preset/.test(lower)) return "library";
  if (/loop|apple loop|loopbrowser/.test(lower)) return "loop";
  if (/project|song|document|template|icloud|autosave/.test(lower)) return "project";
  if (/recent|history|last|opened|path|url|file/.test(lower)) return "recent";
  if (/window|view|browser|editor|inspector|zoom|layout|toolbar|touchbar|display/.test(lower)) return "ui";
  if (/export|share|bounce|mixdown/.test(lower)) return "export";
  if (/automation|appleevent|privacy|permission/.test(lower)) return "automation";
  return "other";
}

function preferencePrimitivePreview(value: unknown, includeValues: boolean) {
  if (!includeValues) {
    if (typeof value === "string") return { valueKind: "string", length: value.length };
    return { valueKind: preferenceValueKind(value) };
  }
  if (typeof value === "string") {
    return {
      valueKind: "string",
      value,
      length: value.length
    };
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return { valueKind: preferenceValueKind(value), value };
  }
  return { valueKind: preferenceValueKind(value) };
}

function flattenPreferenceValue(value: unknown, options: { includeValues?: boolean; limit?: number }) {
  const rows: Array<{ key: string; keyKind: string; valueKind: string; value?: unknown; length?: number; childCount?: number }> = [];
  const limit = options.limit ?? 1000;
  function visit(current: unknown, keyPath: string) {
    if (rows.length >= limit) return;
    if (Array.isArray(current)) {
      rows.push({ key: keyPath || ".", keyKind: classifyPreferenceKey(keyPath), valueKind: "array", childCount: current.length });
      current.forEach((item, index) => visit(item, keyPath ? `${keyPath}.${index}` : String(index)));
      return;
    }
    if (current && typeof current === "object") {
      const entries = Object.entries(current as Record<string, unknown>);
      rows.push({ key: keyPath || ".", keyKind: classifyPreferenceKey(keyPath), valueKind: "object", childCount: entries.length });
      for (const [key, child] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
        if (rows.length >= limit) return;
        visit(child, keyPath ? `${keyPath}.${key}` : key);
      }
      return;
    }
    rows.push({
      key: keyPath || ".",
      keyKind: classifyPreferenceKey(keyPath),
      ...preferencePrimitivePreview(current, options.includeValues ?? false)
    });
  }
  visit(value, "");
  return { rows, truncated: rows.length >= limit };
}

async function preferenceRoots() {
  return Promise.all(
    preferenceDirectRootPaths().map(async (root) => {
      const info = await stat(root).catch(() => undefined);
      return {
        path: root,
        exists: Boolean(info?.isDirectory()),
        enumerable: preferenceRootIsEnumerable(root),
        modifiedAt: info?.mtime.toISOString()
      };
    })
  );
}

async function preferenceFileEntry(root: string, filePath: string, includeSummary = true) {
  const info = await stat(filePath);
  const parsed = includeSummary && preferenceRootIsEnumerable(root) ? await maybeReadPlist(filePath) : undefined;
  const value = parsed?.ok && parsed.value && typeof parsed.value === "object" ? (parsed.value as Record<string, unknown>) : {};
  const topLevelKeys = Object.keys(value).sort();
  return {
    domain: preferenceDomainFromFile(filePath),
    fileName: path.basename(filePath),
    path: filePath,
    root,
    relativePath: path.relative(root, filePath),
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    readable: preferenceRootIsEnumerable(root),
    parse: parsed
      ? {
          ok: parsed.ok,
          error: parsed.ok ? undefined : parsed.error
        }
      : undefined,
    keyCount: parsed?.ok ? topLevelKeys.length : undefined,
    byKeyKind: parsed?.ok
      ? topLevelKeys.reduce<Record<string, number>>((counts, key) => {
          const kind = classifyPreferenceKey(key);
          counts[kind] = (counts[kind] ?? 0) + 1;
          return counts;
        }, {})
      : undefined,
    topLevelKeys: parsed?.ok ? topLevelKeys.slice(0, 200) : undefined,
    truncatedTopLevelKeys: parsed?.ok ? topLevelKeys.length > 200 : undefined
  };
}

async function discoverPreferenceFiles(options: { query?: string; includeSummary?: boolean; limit?: number } = {}) {
  const query = (options.query ?? "").toLowerCase().trim();
  const limit = options.limit ?? 200;
  const roots = await preferenceRoots();
  const candidates = new Map<string, { root: string; path: string }>();
  for (const root of roots.filter((item) => item.exists)) {
    if (root.enumerable) {
      const entries = await readdir(root.path, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".plist")) continue;
        if (!preferenceLooksRelevant(entry.name)) continue;
        const filePath = path.join(root.path, entry.name);
        candidates.set(filePath, { root: root.path, path: filePath });
      }
    }
    for (const domain of preferenceCandidateDomains()) {
      const filePath = path.join(root.path, `${domain}.plist`);
      const info = await stat(filePath).catch(() => undefined);
      if (info?.isFile()) {
        candidates.set(filePath, { root: root.path, path: filePath });
      }
    }
  }

  const files = [];
  for (const candidate of [...candidates.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (files.length >= limit) break;
    const haystack = `${path.basename(candidate.path)} ${candidate.path}`.toLowerCase();
    if (query && !haystack.includes(query)) continue;
    files.push(await preferenceFileEntry(candidate.root, candidate.path, options.includeSummary ?? true));
  }
  return {
    roots,
    candidateDomains: preferenceCandidateDomains(),
    query,
    count: files.length,
    truncated: files.length >= limit,
    files
  };
}

function isAllowedPreferencePath(filePath: string) {
  const resolved = path.resolve(filePath);
  return preferenceDirectRootPaths().some((root) => {
    const resolvedRoot = path.resolve(root);
    return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
  }) && path.basename(resolved).endsWith(".plist") && preferenceLooksRelevant(path.basename(resolved));
}

async function readPreferenceFile(options: {
  domain?: string;
  filePath?: string;
  includeValues?: boolean;
  includeRaw?: boolean;
  limit?: number;
}) {
  let filePath = options.filePath ? path.resolve(options.filePath) : "";
  if (!filePath && options.domain) {
    const discovered = await discoverPreferenceFiles({ query: options.domain, includeSummary: false, limit: 200 });
    const exact = discovered.files.find((file) => file.domain === options.domain || file.fileName === `${options.domain}.plist`);
    filePath = exact?.path ?? "";
  }
  if (!filePath) throw new Error("domain or filePath is required");
  if (!isAllowedPreferencePath(filePath)) {
    throw new Error(`Preference path must be a GarageBand/Logic plist under a standard Preferences root: ${filePath}`);
  }
  const root = preferenceDirectRootPaths().find((candidate) => {
    const resolvedRoot = path.resolve(candidate);
    return filePath.startsWith(resolvedRoot + path.sep);
  }) ?? path.dirname(filePath);
  const entry = await preferenceFileEntry(root, filePath, true);
  if (!preferenceRootIsEnumerable(root)) {
    return {
      ...entry,
      flattened: undefined,
      raw: undefined,
      note: "This GarageBand/Logic preference file is in a container Preferences directory that can block normal file reads on this machine. The tool reports stat metadata only and skips parsing to avoid hanging the MCP server."
    };
  }
  const parsed = await maybeReadPlist(filePath);
  const flattened = parsed.ok ? flattenPreferenceValue(parsed.value, { includeValues: options.includeValues ?? false, limit: options.limit ?? 1000 }) : undefined;
  return {
    ...entry,
    flattened,
    raw: options.includeRaw && parsed.ok ? parsed.value : undefined,
    note: "Read-only plist inspection of GarageBand/Logic-related user defaults. Values can include local file paths or recents; includeValues/includeRaw control how much is returned."
  };
}

async function searchPreferences(options: {
  query?: string;
  kind?: z.infer<typeof preferenceKeyKindSchema>;
  domain?: string;
  filePath?: string;
  includeValues?: boolean;
  limit?: number;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  if (!query) throw new Error("query is required for search");
  const limit = options.limit ?? 200;
  const files = options.domain || options.filePath
    ? [(await readPreferenceFile({ domain: options.domain, filePath: options.filePath, includeValues: options.includeValues ?? true, limit: 5000 }))]
    : (await discoverPreferenceFiles({ includeSummary: false, limit: 500 })).files;
  const matches: Array<{ domain: string; fileName: string; path: string; key: string; keyKind: string; valueKind: string; value?: unknown; length?: number; childCount?: number }> = [];
  for (const file of files) {
    if (matches.length >= limit) break;
    const inspected = await readPreferenceFile({ filePath: file.path, includeValues: options.includeValues ?? true, limit: 5000 });
    const rows = inspected.flattened?.rows ?? [];
    for (const row of rows) {
      if (matches.length >= limit) break;
      const matchesKind = !options.kind || options.kind === "all" || row.keyKind === options.kind;
      const haystack = `${row.key} ${row.keyKind} ${row.valueKind} ${options.includeValues ? String(row.value ?? "") : ""}`.toLowerCase();
      if (matchesKind && haystack.includes(query)) {
        matches.push({
          domain: inspected.domain,
          fileName: inspected.fileName,
          path: inspected.path,
          ...row
        });
      }
    }
  }
  return {
    query,
    kind: options.kind ?? "all",
    searchedFileCount: files.length,
    count: matches.length,
    truncated: matches.length >= limit,
    matches
  };
}

function appBundleResourceKind(filePath: string, root: string) {
  const extension = path.extname(filePath).toLowerCase();
  const relativePath = path.relative(root, filePath);
  const parts = relativePath.split(path.sep).filter(Boolean);
  if (parts.some((part) => part.endsWith(".lproj"))) return "localization";
  if (parts[0] === "Project Templates" || extension === ".bandtemplate") return "template";
  if (parts[0] === "AppleLoopsIndex") return "apple_loop_index";
  if (parts[0] === "Patches" || extension === ".patch") return "patch";
  if (parts[0] === "Plug-In Settings Internal" || extension === ".pst" || extension === ".cst" || extension === ".aupreset") return "plugin_setting";
  if (extension === ".nib") return "nib";
  if (extension === ".plist") return "plist";
  if (extension === ".strings" || extension === ".stringsdict") return "strings";
  if ([".png", ".jpg", ".jpeg", ".tif", ".tiff", ".icns", ".pdf"].includes(extension)) return "image";
  if ([".caf", ".wav", ".aif", ".aiff", ".mp3", ".m4a"].includes(extension)) return "audio";
  if ([".mid", ".midi"].includes(extension)) return "midi";
  if ([".db", ".gchdb"].includes(extension)) return "database";
  return "other";
}

function resolveInsideRoot(root: string, candidate: string) {
  const resolved = path.resolve(root, candidate);
  const normalizedRoot = path.resolve(root);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    throw new Error(`Path escapes root: ${candidate}`);
  }
  return resolved;
}

async function appBundleResourceEntry(resourcesRoot: string, absolutePath: string, type: "file" | "directory") {
  const info = await stat(absolutePath);
  return {
    name: path.basename(absolutePath, path.extname(absolutePath)),
    fileName: path.basename(absolutePath),
    path: absolutePath,
    relativePath: path.relative(resourcesRoot, absolutePath) || ".",
    type,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    extension: type === "file" ? path.extname(absolutePath).toLowerCase() : undefined,
    resourceKind: appBundleResourceKind(absolutePath, resourcesRoot)
  };
}

async function searchAppBundleResources(options: {
  appPath?: string;
  query?: string;
  kind?: z.infer<typeof appBundleResourceKindSchema>;
  maxDepth?: number;
  limit?: number;
  includeDirectories?: boolean;
}) {
  const paths = garageBandAppPaths(options.appPath);
  const resourcesInfo = await stat(paths.resources).catch(() => undefined);
  if (!resourcesInfo?.isDirectory()) throw new Error(`GarageBand resources directory not found: ${paths.resources}`);
  const query = (options.query ?? "").toLowerCase().trim();
  const kind = options.kind ?? "all";
  const maxDepth = options.maxDepth ?? 4;
  const limit = options.limit ?? 200;
  const includeDirectories = options.includeDirectories ?? true;
  const resources: Awaited<ReturnType<typeof appBundleResourceEntry>>[] = [];

  async function walk(current: string, depth: number) {
    if (resources.length >= limit || depth > maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (resources.length >= limit) return;
      if (entry.name === ".DS_Store") continue;
      const absolutePath = path.join(current, entry.name);
      const relativePath = path.relative(paths.resources, absolutePath);
      const resourceKind = appBundleResourceKind(absolutePath, paths.resources);
      const matchesKind = kind === "all" || resourceKind === kind;
      const matchesQuery = !query || `${entry.name} ${relativePath}`.toLowerCase().includes(query);

      if (entry.isDirectory()) {
        if (includeDirectories && matchesKind && matchesQuery) {
          resources.push(await appBundleResourceEntry(paths.resources, absolutePath, "directory"));
        }
        await walk(absolutePath, depth + 1);
      } else if (entry.isFile() && matchesKind && matchesQuery) {
        resources.push(await appBundleResourceEntry(paths.resources, absolutePath, "file"));
      }
    }
  }

  await walk(paths.resources, 1);
  return {
    appPath: paths.root,
    resourcesPath: paths.resources,
    query,
    kind,
    count: resources.length,
    truncated: resources.length >= limit,
    resources
  };
}

function simplifyDocumentType(type: Record<string, unknown>) {
  return {
    name: type.CFBundleTypeName,
    role: type.CFBundleTypeRole,
    handlerRank: type.LSHandlerRank,
    extensions: type.CFBundleTypeExtensions,
    osTypes: type.CFBundleTypeOSTypes,
    contentTypes: type.LSItemContentTypes,
    isPackage: type.LSTypeIsPackage,
    documentClass: type.NSDocumentClass,
    persistentStoreType: type.NSPersistentStoreTypeKey
  };
}

function simplifyUtiDeclaration(type: Record<string, unknown>) {
  const tags = (type.UTTypeTagSpecification ?? {}) as Record<string, unknown>;
  return {
    identifier: type.UTTypeIdentifier,
    description: type.UTTypeDescription,
    conformsTo: type.UTTypeConformsTo,
    extensions: tags["public.filename-extension"],
    mimeTypes: tags["public.mime-type"],
    osTypes: tags["com.apple.ostype"],
    icon: type.UTTypeIconFile
  };
}

function keyCommandsPaths(appPath?: string) {
  const paths = garageBandAppPaths(appPath);
  return {
    ...paths,
    keyCommands: path.join(paths.resources, "Key Commands"),
    touchBarAssignments: path.join(paths.resources, "DefaultTouchBarAssignments.plist")
  };
}

function xmlPlistString(xml: string, key: string) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<key>${escaped}</key>\\s*<string>([\\s\\S]*?)</string>`).exec(xml);
  return match?.[1]?.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function xmlPlistData(xml: string, key: string) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<key>${escaped}</key>\\s*<data>([\\s\\S]*?)</data>`).exec(xml)?.[1]?.replace(/\s+/g, "");
}

function xmlPlistDict(xml: string, key: string) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<key>${escaped}</key>\\s*<dict>([\\s\\S]*?)</dict>`).exec(xml)?.[1];
}

function xmlDecode(value: string) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function parseSimpleXmlPlistDict(xml: string) {
  const values: Record<string, unknown> = {};
  const pattern = /<key>([\s\S]*?)<\/key>\s*(<string>[\s\S]*?<\/string>|<true\/>|<false\/>|<array>[\s\S]*?<\/array>)/g;
  for (const match of xml.matchAll(pattern)) {
    const key = xmlDecode(match[1]);
    const rawValue = match[2];
    if (rawValue === "<true/>") {
      values[key] = true;
    } else if (rawValue === "<false/>") {
      values[key] = false;
    } else if (rawValue.startsWith("<string>")) {
      values[key] = xmlDecode(rawValue.replace(/^<string>/, "").replace(/<\/string>$/, ""));
    } else if (rawValue.startsWith("<array>")) {
      values[key] = [...rawValue.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((item) => xmlDecode(item[1]));
    }
  }
  return values;
}

function parseStringDictXml(xml: string) {
  const values: Record<string, string> = {};
  const pattern = /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g;
  for (const match of xml.matchAll(pattern)) {
    const key = xmlDecode(match[1]);
    const value = xmlDecode(match[2]);
    values[key] = value;
  }
  return values;
}

function parseIntegerDictXml(xml: string) {
  const values: Record<string, number> = {};
  const pattern = /<key>([\s\S]*?)<\/key>\s*<integer>(-?\d+)<\/integer>/g;
  for (const match of xml.matchAll(pattern)) {
    const key = match[1].replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    values[key] = Number.parseInt(match[2], 10);
  }
  return values;
}

function bufferSummary(buffer: Buffer, includeRaw = false) {
  return {
    bytes: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    headerHex: buffer.subarray(0, Math.min(buffer.length, 64)).toString("hex").match(/.{1,2}/g)?.join(" "),
    rawBase64: includeRaw ? buffer.toString("base64") : undefined
  };
}

async function listKeyCommandProfiles(appPath?: string) {
  const paths = keyCommandsPaths(appPath);
  const entries = await readdir(paths.keyCommands, { withFileTypes: true }).catch(() => []);
  const profiles = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".logikcs"))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const filePath = path.join(paths.keyCommands, entry.name);
        const info = await stat(filePath);
        return {
          name: path.basename(entry.name, ".logikcs"),
          fileName: entry.name,
          path: filePath,
          size: info.size,
          modifiedAt: info.mtime.toISOString()
        };
      })
  );
  return { appPath: paths.root, keyCommandsPath: paths.keyCommands, count: profiles.length, profiles };
}

async function inspectKeyCommandProfile(options: { appPath?: string; profile?: string; filePath?: string; includeRaw?: boolean }) {
  const paths = keyCommandsPaths(options.appPath);
  const profileName = options.profile ?? "Default";
  const absolutePath = options.filePath
    ? resolveInsideRoot(paths.keyCommands, path.relative(paths.keyCommands, path.resolve(options.filePath)))
    : resolveInsideRoot(paths.keyCommands, profileName.endsWith(".logikcs") ? profileName : `${profileName}.logikcs`);
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`Key command profile is not a file: ${absolutePath}`);
  const xml = await readFile(absolutePath, "utf8");
  const data = xmlPlistData(xml, "LogicBinaryPreferences");
  const binary = data ? Buffer.from(data, "base64") : undefined;
  return {
    appPath: paths.root,
    profile: path.basename(absolutePath, ".logikcs"),
    fileName: path.basename(absolutePath),
    path: absolutePath,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    content: xmlPlistString(xml, "Content"),
    version: xmlPlistString(xml, "Version"),
    logicBinaryPreferences: binary ? bufferSummary(binary, options.includeRaw ?? false) : undefined,
    rawXml: options.includeRaw ? xml : undefined,
    note: "The actual key-command assignments are stored by GarageBand/Logic in the opaque LogicBinaryPreferences data blob. This tool reports metadata and a stable hash rather than editing or guessing the private format."
  };
}

async function inspectTouchBarAssignments(options: { appPath?: string; query?: string; includeRaw?: boolean; includeInflated?: boolean }) {
  const paths = keyCommandsPaths(options.appPath);
  const info = await stat(paths.touchBarAssignments);
  const xml = await readFile(paths.touchBarAssignments, "utf8");
  const shortNames = parseStringDictXml(xmlPlistDict(xml, "KeyCommandShortNames") ?? "");
  const colors = parseIntegerDictXml(xmlPlistDict(xml, "KeyCommandColors") ?? "");
  const data = xmlPlistData(xml, "TouchBarAssignments");
  const compressed = data ? Buffer.from(data, "base64") : undefined;
  let inflated: Buffer | undefined;
  let inflateError: string | undefined;
  if (compressed) {
    try {
      inflated = inflateSync(compressed);
    } catch (error) {
      inflateError = error instanceof Error ? error.message : String(error);
    }
  }
  const query = (options.query ?? "").toLowerCase().trim();
  const commandIds = [...new Set([...Object.keys(colors), ...Object.keys(shortNames)])].sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  const commands = commandIds
    .map((id) => ({ id, shortName: shortNames[id], color: colors[id] }))
    .filter((command) => !query || `${command.id} ${command.shortName ?? ""} ${command.color ?? ""}`.toLowerCase().includes(query));
  return {
    appPath: paths.root,
    path: paths.touchBarAssignments,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    commandCount: commands.length,
    commands,
    touchBarAssignments: {
      compressed: compressed ? bufferSummary(compressed, options.includeRaw ?? false) : undefined,
      inflated: inflated ? bufferSummary(inflated, options.includeInflated ?? false) : undefined,
      inflateError
    },
    rawXml: options.includeRaw ? xml : undefined,
    note: "TouchBarAssignments is a compressed opaque assignment blob; KeyCommandShortNames and KeyCommandColors provide readable command-id metadata."
  };
}

function localizedResourceKind(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".strings") return "strings";
  if (extension === ".stringsdict") return "stringsdict";
  if (extension === ".plist") return "plist";
  return "other";
}

async function localizedResourceLocales(appPath?: string) {
  const paths = garageBandAppPaths(appPath);
  const entries = await readdir(paths.resources, { withFileTypes: true }).catch(() => []);
  const locales = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name.endsWith(".lproj"))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const locale = entry.name.replace(/\.lproj$/, "");
        const root = path.join(paths.resources, entry.name);
        const files = await readdir(root, { withFileTypes: true }).catch(() => []);
        const structuredFiles = files.filter((file) => file.isFile() && ["strings", "stringsdict", "plist"].includes(localizedResourceKind(file.name)));
        return {
          locale,
          directory: entry.name,
          path: root,
          structuredFileCount: structuredFiles.length
        };
      })
  );
  return { appPath: paths.root, resourcesPath: paths.resources, count: locales.length, locales };
}

async function localizedResourceFiles(options: { appPath?: string; locale?: string; kind?: z.infer<typeof localizedResourceKindSchema> }) {
  const paths = garageBandAppPaths(options.appPath);
  const locale = options.locale ?? "en";
  const kind = options.kind ?? "all";
  const root = path.join(paths.resources, `${locale}.lproj`);
  const rootInfo = await stat(root).catch(() => undefined);
  if (!rootInfo?.isDirectory()) throw new Error(`GarageBand locale resources not found: ${root}`);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .filter((entry) => {
        const resourceKind = localizedResourceKind(entry.name);
        return resourceKind !== "other" && (kind === "all" || resourceKind === kind);
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const absolutePath = path.join(root, entry.name);
        const info = await stat(absolutePath);
        return {
          locale,
          fileName: entry.name,
          path: absolutePath,
          relativePath: path.relative(paths.resources, absolutePath),
          kind: localizedResourceKind(entry.name),
          size: info.size,
          modifiedAt: info.mtime.toISOString()
        };
      })
  );
  return { appPath: paths.root, locale, kind, count: files.length, files };
}

function flattenLocalizedValue(value: unknown, prefix = "", limit = 10000) {
  const rows: Array<{ key: string; value: string }> = [];
  function visit(current: unknown, keyPath: string) {
    if (rows.length >= limit) return;
    if (typeof current === "string" || typeof current === "number" || typeof current === "boolean") {
      rows.push({ key: keyPath || ".", value: String(current) });
      return;
    }
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, keyPath ? `${keyPath}.${index}` : String(index)));
      return;
    }
    if (current && typeof current === "object") {
      for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
        visit(child, keyPath ? `${keyPath}.${key}` : key);
        if (rows.length >= limit) return;
      }
    }
  }
  visit(value, prefix);
  return { count: rows.length, rows, truncated: rows.length >= limit };
}

async function readLocalizedResource(options: {
  appPath?: string;
  locale?: string;
  fileName?: string;
  relativePath?: string;
  flatten?: boolean;
  limit?: number;
}) {
  const paths = garageBandAppPaths(options.appPath);
  const locale = options.locale ?? "en";
  const localeRoot = path.join(paths.resources, `${locale}.lproj`);
  const absolutePath = options.relativePath
    ? resolveInsideRoot(paths.resources, options.relativePath)
    : options.fileName
      ? resolveInsideRoot(localeRoot, options.fileName)
      : "";
  if (!absolutePath) throw new Error("fileName or relativePath is required for read");
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`Localized resource is not a file: ${absolutePath}`);
  const kind = localizedResourceKind(absolutePath);
  if (!["strings", "stringsdict", "plist"].includes(kind)) throw new Error(`Unsupported localized resource kind: ${kind}`);
  const parsed = await maybeReadPlist(absolutePath);
  const flattened = options.flatten && parsed.ok ? flattenLocalizedValue(parsed.value, "", options.limit ?? 5000) : undefined;
  return {
    appPath: paths.root,
    locale,
    fileName: path.basename(absolutePath),
    path: absolutePath,
    relativePath: path.relative(paths.resources, absolutePath),
    kind,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    parsed,
    flattened
  };
}

async function searchLocalizedResources(options: {
  appPath?: string;
  locale?: string;
  query?: string;
  fileName?: string;
  kind?: z.infer<typeof localizedResourceKindSchema>;
  limit?: number;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  if (!query) throw new Error("query is required for search");
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const files = await localizedResourceFiles({ appPath: options.appPath, locale: options.locale, kind: options.kind });
  const selectedFiles = options.fileName ? files.files.filter((file) => file.fileName === options.fileName) : files.files;
  const matches: Array<{ locale: string; fileName: string; relativePath: string; kind: string; key: string; value: string }> = [];
  for (const file of selectedFiles) {
    if (matches.length >= limit) break;
    const parsed = await maybeReadPlist(file.path);
    if (!parsed.ok) continue;
    const flattened = flattenLocalizedValue(parsed.value, "", 10000);
    for (const row of flattened.rows) {
      if (matches.length >= limit) break;
      if (`${row.key} ${row.value}`.toLowerCase().includes(query)) {
        matches.push({
          locale: file.locale,
          fileName: file.fileName,
          relativePath: file.relativePath,
          kind: file.kind,
          key: row.key,
          value: row.value
        });
      }
    }
  }
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    locale: options.locale ?? "en",
    query,
    fileName: options.fileName,
    kind: options.kind ?? "all",
    searchedFileCount: selectedFiles.length,
    count: matches.length,
    truncated: matches.length >= limit,
    matches
  };
}

function helpResourceKind(fileName: string) {
  if (fileName === "HelpMenu.plist") return "help_menu";
  if (fileName === "QuickHelp.plist") return "quick_help";
  if (fileName === "QuickHelpDefault.plist") return "quick_help_default";
  if (fileName === "OverlayHelp.plist") return "overlay_help";
  if (fileName === "WhatsNew.html") return "whats_new";
  if (fileName.endsWith(".html")) return "html";
  return "other";
}

function helpResourceLocaleRoot(appPath: string | undefined, locale: string) {
  return path.join(garageBandAppPaths(appPath).resources, `${locale}.lproj`);
}

function nibResourceKind(fileName: string) {
  const name = fileName.toLowerCase();
  if (/(share|export|saveas|itunes|voice|media\s*browser|mediabrowser)/.test(name)) return "share_export";
  if (/(prefs|preferences)/.test(name)) return "preferences";
  if (/(editor|inspector|automation|piano|smartcontrols|smart-controls)/.test(name)) return "editor";
  if (/(track|newtrack|headerconfig)/.test(name)) return "track";
  if (/(lesson|mentor|chord|tuner|assessment|ltp)/.test(name)) return "lesson";
  if (/(transport|signature|metronome|progress)/.test(name)) return "transport";
  if (name.includes("movie")) return "movie";
  if (/(library|loop)/.test(name)) return "library";
  if (/(alert|panel|welcome|splash|about|download|conflict|feedback|pathselect|async)/.test(name)) return "panel";
  return "other";
}

function nibResourceLocaleRoot(appPath: string | undefined, locale: string) {
  return path.join(garageBandAppPaths(appPath).resources, `${locale}.lproj`);
}

function summarizeNibStrings(lines: string[]) {
  const unique = [...new Set(lines.map((line) => line.trim()).filter(Boolean))];
  const classNames = unique
    .filter((line) => /^[A-Z][A-Za-z0-9_]+$/.test(line) && /[a-z]/.test(line))
    .filter((line) => /(Controller|View|Window|Cell|Panel|Inspector|Document|Manager|Delegate)$/.test(line))
    .filter((line) => !line.startsWith("NS") && !line.startsWith("IB") && !line.startsWith("UI"))
    .slice(0, 80);
  const titlesAndKeys = unique
    .filter((line) => /(\.title|Title|Button|Label|Menu|Format|Rate|Quality|Export|Share|Save|AIFF|WAVE|AAC|MP3)/i.test(line))
    .filter((line) => !line.startsWith("NS") && !line.startsWith("IB"))
    .slice(0, 120);
  const humanText = unique
    .filter((line) => /[a-zA-Z]/.test(line) && (line.includes(" ") || /^[A-Z0-9]{2,8}$/.test(line)))
    .filter((line) => !line.startsWith("NS") && !line.startsWith("IB"))
    .slice(0, 120);
  return { classNames, titlesAndKeys, humanText };
}

async function nibPrintableStrings(filePath: string, limit = 5000) {
  const { stdout } = await execFile("/usr/bin/strings", ["-a", filePath], { maxBuffer: 8 * 1024 * 1024 });
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 1)
    .slice(0, limit);
  return {
    count: lines.length,
    truncated: lines.length >= limit,
    lines
  };
}

async function nibResourceFiles(options: {
  appPath?: string;
  locale?: string;
  kind?: z.infer<typeof nibResourceKindSchema>;
  query?: string;
  limit?: number;
}) {
  const kind = options.kind ?? "all";
  const query = (options.query ?? "").toLowerCase().trim();
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 5000);
  const locales = options.locale ? [{ locale: options.locale, path: nibResourceLocaleRoot(options.appPath, options.locale) }] : (await localizedResourceLocales(options.appPath)).locales;
  const paths = garageBandAppPaths(options.appPath);
  const files: Array<{
    locale: string;
    fileName: string;
    name: string;
    path: string;
    relativePath: string;
    kind: string;
    size: number;
    modifiedAt: string;
  }> = [];
  for (const locale of locales) {
    if (files.length >= limit) break;
    const entries = await readdir(locale.path, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= limit) break;
      if (!entry.isFile() || !entry.name.endsWith(".nib")) continue;
      const resourceKind = nibResourceKind(entry.name);
      const filePath = path.join(locale.path, entry.name);
      const relativePath = path.relative(paths.resources, filePath);
      if (kind !== "all" && resourceKind !== kind) continue;
      if (query && !`${entry.name} ${relativePath} ${resourceKind} ${locale.locale}`.toLowerCase().includes(query)) continue;
      const info = await stat(filePath);
      files.push({
        locale: locale.locale,
        fileName: entry.name,
        name: path.basename(entry.name, ".nib"),
        path: filePath,
        relativePath,
        kind: resourceKind,
        size: info.size,
        modifiedAt: info.mtime.toISOString()
      });
    }
  }
  return {
    appPath: paths.root,
    resourcesPath: paths.resources,
    locale: options.locale ?? "all",
    kind,
    query,
    count: files.length,
    truncated: files.length >= limit,
    files
  };
}

async function nibResourcesStatus(appPath?: string) {
  const [locales, files] = await Promise.all([localizedResourceLocales(appPath), nibResourceFiles({ appPath, limit: 5000 })]);
  const byKind = files.files.reduce<Record<string, number>>((counts, file) => {
    counts[file.kind] = (counts[file.kind] ?? 0) + 1;
    return counts;
  }, {});
  const byLocale = files.files.reduce<Record<string, number>>((counts, file) => {
    counts[file.locale] = (counts[file.locale] ?? 0) + 1;
    return counts;
  }, {});
  return {
    appPath: garageBandAppPaths(appPath).root,
    localeCount: locales.count,
    nibCount: files.count,
    byKind,
    byLocale,
    note: "Compiled .nib files cannot be opened by modern ibtool, so this tool uses read-only file metadata plus printable string extraction for controller names, title keys, and visible option labels."
  };
}

async function inspectNibResource(options: {
  appPath?: string;
  locale?: string;
  fileName?: string;
  relativePath?: string;
  filePath?: string;
  includeStrings?: boolean;
  limit?: number;
}) {
  const paths = garageBandAppPaths(options.appPath);
  let absolutePath: string;
  if (options.filePath) {
    absolutePath = resolveInsideRoot(paths.resources, options.filePath);
  } else if (options.relativePath) {
    absolutePath = resolveInsideRoot(paths.resources, options.relativePath);
  } else if (options.fileName) {
    const files = await nibResourceFiles({ appPath: options.appPath, locale: options.locale ?? "Base", query: options.fileName, limit: 1000 });
    const found = files.files.find((file) => file.fileName === options.fileName || file.name === options.fileName || file.relativePath === options.fileName);
    if (!found) throw new Error(`NIB resource not found: ${options.fileName}`);
    absolutePath = found.path;
  } else {
    throw new Error("filePath, relativePath, or fileName is required for inspect");
  }
  if (!absolutePath.endsWith(".nib")) throw new Error(`Expected a .nib file: ${absolutePath}`);
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`NIB resource is not a file: ${absolutePath}`);
  const strings = await nibPrintableStrings(absolutePath, options.limit ?? 5000);
  return {
    appPath: paths.root,
    fileName: path.basename(absolutePath),
    name: path.basename(absolutePath, ".nib"),
    path: absolutePath,
    relativePath: path.relative(paths.resources, absolutePath),
    locale: path.basename(path.dirname(absolutePath), ".lproj"),
    kind: nibResourceKind(path.basename(absolutePath)),
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    strings: {
      count: strings.count,
      truncated: strings.truncated,
      summary: summarizeNibStrings(strings.lines),
      lines: options.includeStrings ? strings.lines : undefined
    }
  };
}

async function searchNibResources(options: {
  appPath?: string;
  locale?: string;
  query?: string;
  kind?: z.infer<typeof nibResourceKindSchema>;
  limit?: number;
  includeMatches?: boolean;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  if (!query) throw new Error("query is required for search");
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const files = await nibResourceFiles({ appPath: options.appPath, locale: options.locale, kind: options.kind, limit: 5000 });
  const matches: Array<{
    locale: string;
    fileName: string;
    kind: string;
    relativePath: string;
    matchCount: number;
    matches?: string[];
  }> = [];
  for (const file of files.files) {
    if (matches.length >= limit) break;
    const printable = await nibPrintableStrings(file.path, 10000).catch(() => ({ lines: [] as string[] }));
    const matchingLines = printable.lines.filter((line) => line.toLowerCase().includes(query));
    if (matchingLines.length > 0 || `${file.fileName} ${file.relativePath} ${file.kind}`.toLowerCase().includes(query)) {
      matches.push({
        locale: file.locale,
        fileName: file.fileName,
        kind: file.kind,
        relativePath: file.relativePath,
        matchCount: matchingLines.length,
        matches: options.includeMatches ? matchingLines.slice(0, 40) : matchingLines.slice(0, 8)
      });
    }
  }
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    locale: options.locale ?? "all",
    kind: options.kind ?? "all",
    query,
    searchedFileCount: files.count,
    count: matches.length,
    truncated: matches.length >= limit,
    matches
  };
}

function stripHtmlToText(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

async function helpResourceFiles(options: { appPath?: string; locale?: string; kind?: z.infer<typeof helpResourceKindSchema> }) {
  const locale = options.locale ?? "en";
  const kind = options.kind ?? "all";
  const root = helpResourceLocaleRoot(options.appPath, locale);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .filter((entry) => {
        const resourceKind = helpResourceKind(entry.name);
        return resourceKind !== "other" && (kind === "all" || resourceKind === kind);
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const filePath = path.join(root, entry.name);
        const info = await stat(filePath);
        return {
          locale,
          fileName: entry.name,
          path: filePath,
          relativePath: path.relative(garageBandAppPaths(options.appPath).resources, filePath),
          kind: helpResourceKind(entry.name),
          size: info.size,
          modifiedAt: info.mtime.toISOString()
        };
      })
  );
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    locale,
    root,
    kind,
    count: files.length,
    files
  };
}

async function helpResourcesStatus(appPath?: string) {
  const appPaths = garageBandAppPaths(appPath);
  const plist = await maybeReadPlist(appPaths.infoPlist);
  const infoPlist = plist.ok ? (plist.value as Record<string, unknown>) : {};
  const locales = await localizedResourceLocales(appPath);
  const summaries = await Promise.all(
    locales.locales.map(async (locale) => {
      const files = await helpResourceFiles({ appPath, locale: locale.locale }).catch(() => ({ count: 0, files: [] as Array<{ kind: string }> }));
      const byKind = files.files.reduce<Record<string, number>>((counts, file) => {
        counts[file.kind] = (counts[file.kind] ?? 0) + 1;
        return counts;
      }, {});
      return {
        locale: locale.locale,
        path: locale.path,
        helpFileCount: files.count,
        byKind
      };
    })
  );
  return {
    appPath: appPaths.root,
    helpBook: {
      folder: infoPlist.CFBundleHelpBookFolder ?? "garageband.help",
      name: infoPlist.CFBundleHelpBookName ?? "com.apple.garageband10.help",
      projectIdentifier: infoPlist.HPDHelpProjectIdentifier ?? "garageband",
      infoPlistOk: plist.ok
    },
    localeCount: summaries.length,
    locales: summaries
  };
}

async function readHelpResource(options: {
  appPath?: string;
  locale?: string;
  fileName?: string;
  kind?: z.infer<typeof helpResourceKindSchema>;
  flatten?: boolean;
  includeRaw?: boolean;
  limit?: number;
}) {
  const locale = options.locale ?? "en";
  const files = await helpResourceFiles({ appPath: options.appPath, locale, kind: options.kind });
  const file = options.fileName
    ? files.files.find((candidate) => candidate.fileName === options.fileName)
    : files.files.find((candidate) => options.kind && options.kind !== "all" ? candidate.kind === options.kind : candidate.fileName === "HelpMenu.plist");
  if (!file) throw new Error(`Help resource not found for locale=${locale}, fileName=${options.fileName ?? ""}, kind=${options.kind ?? "all"}`);
  if (file.fileName.endsWith(".html")) {
    const html = await readFile(file.path, "utf8");
    return {
      ...file,
      text: stripHtmlToText(html),
      rawHtml: options.includeRaw ? html : undefined
    };
  }
  const parsed = await maybeReadPlist(file.path);
  const flattened = options.flatten && parsed.ok ? flattenLocalizedValue(parsed.value, "", options.limit ?? 5000) : undefined;
  return {
    ...file,
    parsed,
    flattened,
    raw: options.includeRaw && parsed.ok ? parsed.value : undefined
  };
}

async function searchHelpResources(options: {
  appPath?: string;
  locale?: string;
  query?: string;
  kind?: z.infer<typeof helpResourceKindSchema>;
  limit?: number;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  if (!query) throw new Error("query is required for search");
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const files = await helpResourceFiles({ appPath: options.appPath, locale: options.locale, kind: options.kind });
  const matches: Array<{ locale: string; fileName: string; kind: string; relativePath: string; key?: string; value: string }> = [];
  for (const file of files.files) {
    if (matches.length >= limit) break;
    if (file.fileName.endsWith(".html")) {
      const text = stripHtmlToText(await readFile(file.path, "utf8"));
      if (text.toLowerCase().includes(query)) {
        matches.push({ locale: file.locale, fileName: file.fileName, kind: file.kind, relativePath: file.relativePath, value: text.slice(0, 1000) });
      }
      continue;
    }
    const parsed = await maybeReadPlist(file.path);
    if (!parsed.ok) continue;
    const flattened = flattenLocalizedValue(parsed.value, "", 10000);
    for (const row of flattened.rows) {
      if (matches.length >= limit) break;
      if (`${row.key} ${row.value}`.toLowerCase().includes(query)) {
        matches.push({
          locale: file.locale,
          fileName: file.fileName,
          kind: file.kind,
          relativePath: file.relativePath,
          key: row.key,
          value: row.value
        });
      }
    }
  }
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    locale: options.locale ?? "en",
    kind: options.kind ?? "all",
    query,
    searchedFileCount: files.files.length,
    count: matches.length,
    truncated: matches.length >= limit,
    matches
  };
}

async function appBundleInfo(appPath?: string, includeRaw = false) {
  const paths = garageBandAppPaths(appPath);
  const [rootInfo, contentsInfo, resourcesInfo, info] = await Promise.all([
    stat(paths.root).catch(() => undefined),
    stat(paths.contents).catch(() => undefined),
    stat(paths.resources).catch(() => undefined),
    maybeReadPlist(paths.infoPlist)
  ]);
  const plist = info.ok ? (info.value as Record<string, unknown>) : {};
  const executableName = typeof plist.CFBundleExecutable === "string" ? plist.CFBundleExecutable : "GarageBand";
  const executablePath = path.join(paths.macOS, executableName);
  const executableInfo = await stat(executablePath).catch(() => undefined);
  const documentTypes = Array.isArray(plist.CFBundleDocumentTypes) ? (plist.CFBundleDocumentTypes as Record<string, unknown>[]).map(simplifyDocumentType) : [];
  const exportedTypes = Array.isArray(plist.UTExportedTypeDeclarations) ? (plist.UTExportedTypeDeclarations as Record<string, unknown>[]).map(simplifyUtiDeclaration) : [];
  const importedTypes = Array.isArray(plist.UTImportedTypeDeclarations) ? (plist.UTImportedTypeDeclarations as Record<string, unknown>[]).map(simplifyUtiDeclaration) : [];

  return {
    path: paths.root,
    exists: Boolean(rootInfo?.isDirectory()),
    contentsExists: Boolean(contentsInfo?.isDirectory()),
    resourcesExists: Boolean(resourcesInfo?.isDirectory()),
    infoPlist: {
      path: paths.infoPlist,
      ok: info.ok,
      error: info.ok ? undefined : info.error
    },
    identity: {
      bundleIdentifier: plist.CFBundleIdentifier,
      name: plist.CFBundleName,
      displayName: plist.CFBundleDisplayName,
      shortVersion: plist.CFBundleShortVersionString,
      getInfoString: plist.CFBundleGetInfoString,
      minimumSystemVersion: plist.LSMinimumSystemVersion,
      category: plist.LSApplicationCategoryType,
      appleScriptEnabled: plist.NSAppleScriptEnabled
    },
    executable: {
      path: executablePath,
      exists: Boolean(executableInfo?.isFile()),
      size: executableInfo?.size,
      modifiedAt: executableInfo?.mtime.toISOString()
    },
    capabilities: {
      documentTypeCount: documentTypes.length,
      exportedTypeCount: exportedTypes.length,
      importedTypeCount: importedTypes.length,
      ubiquitousContainers: plist.NSUbiquitousContainers ? Object.keys(plist.NSUbiquitousContainers as Record<string, unknown>) : [],
      audioUnitResourceBundleIds: {
        default: plist.MADefaultResourceBundleID,
        app: plist.MAApplicationResourceBundleID
      },
      usageDescriptions: {
        appleEvents: plist.NSAppleEventsUsageDescription,
        motion: plist.NSMotionUsageDescription
      }
    },
    documentTypes,
    exportedTypes,
    importedTypes: importedTypes.slice(0, includeRaw ? importedTypes.length : 40),
    rawInfoPlist: includeRaw && info.ok ? plist : undefined
  };
}

function parseCodesignDetails(output: string, includeRaw = false) {
  const details: Record<string, unknown> = {};
  const authorities: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes("=")) continue;
    const [key, ...rest] = trimmed.split("=");
    const value = rest.join("=");
    if (key === "Authority") {
      authorities.push(value);
    } else {
      details[key] = value;
    }
  }
  return {
    executable: details.Executable,
    identifier: details.Identifier,
    format: details.Format,
    codeDirectory: details["CodeDirectory v"],
    cdHash: details.CDHash,
    teamIdentifier: details.TeamIdentifier,
    runtimeVersion: details["Runtime Version"],
    sealedResources: details["Sealed Resources version"],
    authorities,
    raw: includeRaw ? details : undefined
  };
}

function summarizeEntitlements(entitlements: Record<string, unknown>) {
  return {
    applicationIdentifier: entitlements["com.apple.application-identifier"],
    sandboxed: entitlements["com.apple.security.app-sandbox"] === true,
    appleEvents: entitlements["com.apple.security.automation.apple-events"] === true,
    audioInput: entitlements["com.apple.security.device.audio-input"] === true,
    microphone: entitlements["com.apple.security.device.microphone"] === true,
    musicLibraryReadWrite: entitlements["com.apple.security.assets.music.read-write"] === true,
    userSelectedFilesReadWrite: entitlements["com.apple.security.files.user-selected.read-write"] === true,
    networkClient: entitlements["com.apple.security.network.client"] === true,
    networkServer: entitlements["com.apple.security.network.server"] === true,
    print: entitlements["com.apple.security.print"] === true,
    audioUnitHostException: entitlements["com.apple.security.temporary-exception.audio-unit-host"] === true,
    clearLibraryValidation: entitlements["com.apple.private.security.clear-library-validation"] === true,
    allowUnsignedExecutableMemory: entitlements["com.apple.security.cs.allow-unsigned-executable-memory"] === true,
    iCloudContainers: entitlements["com.apple.developer.icloud-container-identifiers"],
    iCloudServices: entitlements["com.apple.developer.icloud-services"],
    appleEventsTemporaryExceptions: entitlements["com.apple.security.temporary-exception.apple-events"],
    absolutePathReadWriteExceptions: entitlements["com.apple.security.temporary-exception.files.absolute-path.read-write"]
  };
}

function usageDescriptionsFromInfoPlist(plist: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(plist)
      .filter(([key]) => key.endsWith("UsageDescription"))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, value])
  );
}

async function codesignEntitlements(appPath?: string, includeRaw = false) {
  const paths = garageBandAppPaths(appPath);
  const { stdout, stderr } = await execFile("/usr/bin/codesign", ["-d", "--entitlements", ":-", "--xml", paths.root], {
    maxBuffer: 10 * 1024 * 1024
  });
  const entitlements = parseSimpleXmlPlistDict(stdout);
  return {
    appPath: paths.root,
    count: Object.keys(entitlements).length,
    summary: summarizeEntitlements(entitlements),
    entitlements,
    rawXml: includeRaw ? stdout : undefined,
    stderr: includeRaw ? stderr : undefined
  };
}

async function codesignSignature(appPath?: string, includeRaw = false) {
  const paths = garageBandAppPaths(appPath);
  try {
    const { stdout, stderr } = await execFile("/usr/bin/codesign", ["-dv", "--verbose=4", paths.root], { maxBuffer: 10 * 1024 * 1024 });
    const output = stderr || stdout;
    return { appPath: paths.root, parsed: parseCodesignDetails(output, includeRaw), raw: includeRaw ? output : undefined };
  } catch (error) {
    const stderr = typeof (error as { stderr?: unknown }).stderr === "string" ? ((error as { stderr: string }).stderr) : "";
    const stdout = typeof (error as { stdout?: unknown }).stdout === "string" ? ((error as { stdout: string }).stdout) : "";
    const output = stderr || stdout;
    return {
      appPath: paths.root,
      parsed: parseCodesignDetails(output, includeRaw),
      raw: includeRaw ? output : undefined
    };
  }
}

async function appExtendedAttributes(appPath?: string, includeValues = false) {
  const paths = garageBandAppPaths(appPath);
  const list = await execFile("/usr/bin/xattr", [paths.root], { maxBuffer: 1024 * 1024 }).catch((error) => ({
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error)
  }));
  const names = list.stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  const values: Record<string, string> = {};
  if (includeValues) {
    for (const name of names) {
      const value = await execFile("/usr/bin/xattr", ["-p", name, paths.root], { maxBuffer: 1024 * 1024 }).catch(() => undefined);
      if (value?.stdout) values[name] = value.stdout.trim();
    }
  }
  return {
    appPath: paths.root,
    count: names.length,
    names,
    quarantine: includeValues ? values["com.apple.quarantine"] : names.includes("com.apple.quarantine"),
    values: includeValues ? values : undefined
  };
}

async function securityProfile(options: { appPath?: string; includeRaw?: boolean; includeXattrValues?: boolean }) {
  const paths = garageBandAppPaths(options.appPath);
  const info = await maybeReadPlist(paths.infoPlist);
  const plist = info.ok ? (info.value as Record<string, unknown>) : {};
  const [signature, entitlements, xattrs] = await Promise.all([
    codesignSignature(options.appPath, options.includeRaw ?? false).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    codesignEntitlements(options.appPath, options.includeRaw ?? false).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    appExtendedAttributes(options.appPath, options.includeXattrValues ?? false).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))
  ]);
  return {
    appPath: paths.root,
    bundleIdentifier: plist.CFBundleIdentifier,
    identity: {
      name: plist.CFBundleName,
      displayName: plist.CFBundleDisplayName,
      shortVersion: plist.CFBundleShortVersionString,
      minimumSystemVersion: plist.LSMinimumSystemVersion,
      category: plist.LSApplicationCategoryType
    },
    signature,
    entitlements,
    privacyUsageDescriptions: usageDescriptionsFromInfoPlist(plist),
    ubiquitousContainers: plist.NSUbiquitousContainers,
    extendedAttributes: xattrs,
    note: "Read-only security and permission-surface inspection. This reports declared capabilities and code-signing metadata; actual TCC grants still depend on macOS privacy settings and user prompts."
  };
}

function launchServicesRegisterPath() {
  return "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
}

function parseLaunchServicesBlock(block: string) {
  const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const values: Record<string, string> = {};
  for (const line of lines) {
    const match = /^([^:]+):\s+(.+)$/.exec(line);
    if (match) values[match[1].trim()] = match[2].trim();
  }
  const first = lines[0] ?? "";
  return {
    kind: first.startsWith("bundle id:") ? "bundle" : first.startsWith("type id:") ? "type" : first.startsWith("claim id:") ? "claim" : "other",
    id: values["bundle id"] ?? values["type id"] ?? values["claim id"],
    bundle: values.bundle,
    identifier: values.identifier,
    uti: values.uti,
    localizedName: values.localizedNames ?? values.localizedDescription,
    rank: values.rank,
    roles: values.roles,
    bindings: values.bindings,
    tags: values.tags,
    conformsTo: values["conforms to"],
    flags: values.flags,
    delegate: values.delegate,
    pluginIdentifiers: values["plugin Identifiers"],
    claimedUTIs: values["claimed UTIs"],
    raw: block.trim()
  };
}

async function launchServicesDumpBlocks(options: { query?: string; limit?: number; includeRaw?: boolean }) {
  const lsregister = launchServicesRegisterPath();
  const query = (options.query ?? "garageband").toLowerCase().trim();
  const limit = options.limit ?? 50;
  const result = await execFile(lsregister, ["-dump"], { maxBuffer: 80 * 1024 * 1024 }).then(
    ({ stdout }) => ({ ok: true as const, stdout }),
    (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
  );
  if (!result.ok) return { lsregister, query, count: 0, blocks: [], error: result.error };
  const blocks = result.stdout
    .split(/^-{20,}\s*$/m)
    .map((block) => block.trim())
    .filter(Boolean)
    .filter((block) => !query || block.toLowerCase().includes(query))
    .slice(0, limit)
    .map((block) => {
      const parsed = parseLaunchServicesBlock(block);
      return options.includeRaw ? parsed : { ...parsed, raw: undefined };
    });
  return {
    lsregister,
    query,
    count: blocks.length,
    truncated: blocks.length >= limit,
    blocks
  };
}

async function launchServicesStatus(appPath?: string) {
  const paths = garageBandAppPaths(appPath);
  const info = await appBundleInfo(appPath, false);
  const lsregisterInfo = await stat(launchServicesRegisterPath()).catch(() => undefined);
  const database = await launchServicesDumpBlocks({ query: "com.apple.garageband10", limit: 20, includeRaw: false });
  return {
    appPath: paths.root,
    lsregister: {
      path: launchServicesRegisterPath(),
      exists: Boolean(lsregisterInfo?.isFile())
    },
    appBundle: {
      identity: info.identity,
      documentTypeCount: info.documentTypes.length,
      exportedTypeCount: info.exportedTypes.length,
      importedTypeCount: info.importedTypes.length,
      documentTypes: info.documentTypes
    },
    database: {
      ok: !("error" in database),
      count: database.count,
      bundleBlocks: database.blocks.filter((block) => block.kind === "bundle").length,
      typeBlocks: database.blocks.filter((block) => block.kind === "type").length,
      claimBlocks: database.blocks.filter((block) => block.kind === "claim").length,
      error: "error" in database ? database.error : undefined
    }
  };
}

async function launchServicesDocumentTypes(appPath?: string, includeDatabase = false) {
  const info = await appBundleInfo(appPath, false);
  const database = includeDatabase
    ? await launchServicesDumpBlocks({ query: "com.apple.garageband", limit: 100, includeRaw: false })
    : undefined;
  return {
    appPath: info.path,
    identity: info.identity,
    documentTypes: info.documentTypes,
    exportedTypes: info.exportedTypes,
    importedTypes: info.importedTypes,
    launchServices: database
  };
}

async function inspectLaunchServicesFile(filePath: string) {
  const metadata = await spotlightMetadata(filePath, [
    "kMDItemFSName",
    "kMDItemKind",
    "kMDItemContentType",
    "kMDItemContentTypeTree"
  ], false);
  const contentType = typeof metadata.metadata?.kMDItemContentType === "string" ? metadata.metadata.kMDItemContentType : "";
  const extension = path.extname(filePath).replace(/^\./, "").toLowerCase();
  const query = contentType || extension || path.basename(filePath);
  const matches = await launchServicesDumpBlocks({ query, limit: 50, includeRaw: false });
  return {
    path: path.resolve(filePath),
    extension,
    spotlight: metadata,
    query,
    launchServices: matches,
    garageBandRelated:
      matches.blocks.some((block) => `${block.bundle ?? ""} ${block.identifier ?? ""} ${block.uti ?? ""} ${block.bindings ?? ""}`.toLowerCase().includes("garageband")) ||
      contentType.toLowerCase().includes("garageband")
  };
}

async function inspectAppBundleResource(options: { appPath?: string; relativePath?: string; filePath?: string; includeRaw?: boolean }) {
  const paths = garageBandAppPaths(options.appPath);
  const absolutePath = options.filePath
    ? resolveInsideRoot(paths.root, path.relative(paths.root, path.resolve(options.filePath)))
    : options.relativePath
      ? resolveInsideRoot(paths.resources, options.relativePath)
      : "";
  if (!absolutePath) throw new Error("relativePath or filePath is required for inspect_resource");
  const info = await stat(absolutePath);
  const root = absolutePath.startsWith(paths.resources + path.sep) ? paths.resources : paths.root;
  const type = info.isDirectory() ? "directory" : "file";
  const base = type === "directory"
    ? await appBundleResourceEntry(root, absolutePath, "directory")
    : await appBundleResourceEntry(root, absolutePath, "file");

  if (info.isDirectory()) {
    const entries = await readdir(absolutePath, { withFileTypes: true }).catch(() => []);
    return {
      ...base,
      childCount: entries.length,
      children: entries.slice(0, 200).map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other"
      })),
      truncated: entries.length > 200
    };
  }

  const extension = path.extname(absolutePath).toLowerCase();
  if (extension === ".plist") {
    return { ...base, plist: await maybeReadPlist(absolutePath) };
  }
  if ([".caf", ".wav", ".aif", ".aiff", ".mp3", ".m4a", ".mid", ".midi", ".png", ".jpg", ".jpeg", ".tif", ".tiff"].includes(extension)) {
    return { ...base, media: await inspectMediaFile(absolutePath, options.includeRaw ?? false) };
  }
  const buffer = await readFile(absolutePath);
  const header = buffer.subarray(0, Math.min(buffer.length, 96));
  return {
    ...base,
    binaryHeader: {
      ascii: header.toString("ascii").replace(/[^\x20-\x7e]/g, "."),
      hex: header.toString("hex").match(/.{1,2}/g)?.join(" ")
    }
  };
}

function musicAppResourceKind(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  const fileName = path.basename(filePath);
  const parts = filePath.split(path.sep);
  if (parts.some((part) => part.endsWith(".lproj"))) return "localized";
  if (/Mapping.*\.plist$/i.test(fileName)) return "mapping";
  if (extension === ".car") return "asset_catalog";
  if ([".png", ".jpg", ".jpeg", ".tif", ".tiff", ".icns"].includes(extension)) return "image";
  if (extension === ".pdf") return "pdf";
  if (extension === ".plist") return "plist";
  if (extension) return "binary";
  return "other";
}

function musicAppResourceFrameworkNames(plist: Record<string, unknown>) {
  const ids = [
    plist.MADefaultResourceBundleID,
    plist.MAApplicationResourceBundleID,
    "com.apple.music.apps.MAResourcesPlugInsShared"
  ].filter((value): value is string => typeof value === "string");
  return [...new Set(ids.map((id) => id.split(".").pop()).filter((name): name is string => Boolean(name)))];
}

async function musicAppResourceFrameworks(appPath?: string) {
  const paths = garageBandAppPaths(appPath);
  const appInfo = await maybeReadPlist(paths.infoPlist);
  const plist = appInfo.ok ? (appInfo.value as Record<string, unknown>) : {};
  const names = musicAppResourceFrameworkNames(plist);
  const frameworks = await Promise.all(
    names.map(async (name) => {
      const frameworkPath = path.join(paths.frameworks, `${name}.framework`);
      const resourcesPath = path.join(frameworkPath, "Resources");
      const [frameworkInfo, resourcesInfo, infoPlist] = await Promise.all([
        stat(frameworkPath).catch(() => undefined),
        stat(resourcesPath).catch(() => undefined),
        maybeReadPlist(path.join(resourcesPath, "Info.plist"))
      ]);
      const info = infoPlist.ok ? (infoPlist.value as Record<string, unknown>) : {};
      const mappingFileName = typeof info.MAAssetMappingFile === "string" ? `${info.MAAssetMappingFile}.plist` : undefined;
      const entries = resourcesInfo?.isDirectory() ? await readdir(resourcesPath, { withFileTypes: true }).catch(() => []) : [];
      const topLevelCounts = entries.reduce<Record<string, number>>((counts, entry) => {
        const kind = entry.isDirectory() ? "directory" : musicAppResourceKind(path.join(resourcesPath, entry.name));
        counts[kind] = (counts[kind] ?? 0) + 1;
        return counts;
      }, {});
      return {
        name,
        path: frameworkPath,
        exists: Boolean(frameworkInfo?.isDirectory()),
        resourcesPath,
        resourcesExists: Boolean(resourcesInfo?.isDirectory()),
        identity: {
          bundleIdentifier: info.CFBundleIdentifier,
          bundleName: info.CFBundleName,
          shortVersion: info.CFBundleShortVersionString,
          bundleVersion: info.CFBundleVersion,
          assetManagerClass: info.MAAssetManagerClass,
          assetMappingFile: info.MAAssetMappingFile,
          revisionTrain: info.RevisionTrain
        },
        mappingPath: mappingFileName ? path.join(resourcesPath, mappingFileName) : undefined,
        topLevelCount: entries.length,
        topLevelCounts
      };
    })
  );
  return {
    appPath: paths.root,
    declaredBundleIds: {
      default: plist.MADefaultResourceBundleID,
      app: plist.MAApplicationResourceBundleID,
      plugInsShared: "com.apple.music.apps.MAResourcesPlugInsShared"
    },
    count: frameworks.length,
    frameworks
  };
}

async function walkMusicAppResourceFiles(options: {
  appPath?: string;
  framework?: string;
  query?: string;
  kind?: z.infer<typeof musicAppResourceKindSchema>;
  maxDepth?: number;
  limit?: number;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  const kind = options.kind ?? "all";
  const maxDepth = Math.min(Math.max(options.maxDepth ?? 3, 1), 12);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 5000);
  const frameworkInfo = await musicAppResourceFrameworks(options.appPath);
  const selected = frameworkInfo.frameworks.filter((framework) => !options.framework || framework.name === options.framework || framework.identity.bundleIdentifier === options.framework);
  const resources: Array<{
    framework: string;
    fileName: string;
    path: string;
    relativePath: string;
    kind: string;
    size: number;
    modifiedAt: string;
    extension: string;
  }> = [];

  async function walk(framework: string, root: string, current: string, depth: number) {
    if (resources.length >= limit || depth > maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (resources.length >= limit) return;
      if (entry.name === ".DS_Store") continue;
      const absolutePath = path.join(current, entry.name);
      const relativePath = path.relative(root, absolutePath);
      const resourceKind = entry.isDirectory() ? "other" : musicAppResourceKind(absolutePath);
      const matchesKind = kind === "all" || resourceKind === kind;
      const matchesQuery = !query || `${framework} ${entry.name} ${relativePath} ${resourceKind}`.toLowerCase().includes(query);
      if (entry.isDirectory()) {
        await walk(framework, root, absolutePath, depth + 1);
      } else if (entry.isFile() && matchesKind && matchesQuery) {
        const info = await stat(absolutePath);
        resources.push({
          framework,
          fileName: entry.name,
          path: absolutePath,
          relativePath,
          kind: resourceKind,
          size: info.size,
          modifiedAt: info.mtime.toISOString(),
          extension: path.extname(entry.name).toLowerCase()
        });
      }
    }
  }

  for (const framework of selected) {
    if (resources.length >= limit) break;
    if (framework.resourcesExists) await walk(framework.name, framework.resourcesPath, framework.resourcesPath, 1);
  }
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    framework: options.framework ?? "all",
    kind,
    query,
    maxDepth,
    count: resources.length,
    truncated: resources.length >= limit,
    resources
  };
}

async function musicAppResourcesStatus(appPath?: string) {
  const frameworks = await musicAppResourceFrameworks(appPath);
  const byFramework = await Promise.all(
    frameworks.frameworks.map(async (framework) => {
      if (!framework.resourcesExists) return { name: framework.name, exists: framework.exists, resourceCount: 0, byKind: {} };
      const files = await walkMusicAppResourceFiles({ appPath, framework: framework.name, maxDepth: 8, limit: 5000 });
      const byKind = files.resources.reduce<Record<string, number>>((counts, file) => {
        counts[file.kind] = (counts[file.kind] ?? 0) + 1;
        return counts;
      }, {});
      return {
        name: framework.name,
        exists: framework.exists,
        identity: framework.identity,
        resourceCount: files.count,
        truncated: files.truncated,
        byKind,
        mappingPath: framework.mappingPath
      };
    })
  );
  return {
    appPath: frameworks.appPath,
    declaredBundleIds: frameworks.declaredBundleIds,
    frameworkCount: frameworks.count,
    frameworks: byFramework,
    note: "Read-only inspection of GarageBand's bundled Apple Music Apps resource frameworks (MAResources, MAResourcesGB, and MAResourcesPlugInsShared)."
  };
}

async function inspectMusicAppResource(options: {
  appPath?: string;
  framework?: string;
  relativePath?: string;
  filePath?: string;
  includeRaw?: boolean;
  flatten?: boolean;
  limit?: number;
}) {
  const frameworks = await musicAppResourceFrameworks(options.appPath);
  const selected = options.framework
    ? frameworks.frameworks.find((framework) => framework.name === options.framework || framework.identity.bundleIdentifier === options.framework)
    : undefined;
  const roots = (selected ? [selected] : frameworks.frameworks).filter((framework) => framework.resourcesExists);
  let absolutePath = "";
  let frameworkName = selected?.name;
  if (options.filePath) {
    const resolved = path.resolve(options.filePath);
    const root = roots.find((framework) => resolved === framework.resourcesPath || resolved.startsWith(framework.resourcesPath + path.sep));
    if (!root) throw new Error(`filePath must be inside a GarageBand Music Apps resource framework: ${options.filePath}`);
    absolutePath = resolved;
    frameworkName = root.name;
  } else if (options.relativePath) {
    const root = selected ?? roots[0];
    if (!root) throw new Error("No Music Apps resource framework found");
    absolutePath = resolveInsideRoot(root.resourcesPath, options.relativePath);
    frameworkName = root.name;
  } else {
    throw new Error("relativePath or filePath is required for inspect");
  }
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`Music Apps resource path is not a file: ${absolutePath}`);
  const root = roots.find((framework) => framework.name === frameworkName);
  const base = {
    appPath: frameworks.appPath,
    framework: frameworkName,
    fileName: path.basename(absolutePath),
    path: absolutePath,
    relativePath: root ? path.relative(root.resourcesPath, absolutePath) : path.basename(absolutePath),
    kind: musicAppResourceKind(absolutePath),
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    extension: path.extname(absolutePath).toLowerCase()
  };
  if (base.kind === "mapping" || base.kind === "plist") {
    const plist = await maybeReadPlist(absolutePath);
    return {
      ...base,
      plist,
      flattened: options.flatten && plist.ok ? flattenLocalizedValue(plist.value, "", options.limit ?? 5000) : undefined,
      raw: options.includeRaw && plist.ok ? plist.value : undefined
    };
  }
  if (base.kind === "image") {
    return { ...base, media: await inspectMediaFile(absolutePath, options.includeRaw ?? false) };
  }
  const buffer = await readFile(absolutePath);
  const header = buffer.subarray(0, Math.min(buffer.length, 96));
  return {
    ...base,
    binaryHeader: {
      ascii: header.toString("ascii").replace(/[^\x20-\x7e]/g, "."),
      hex: header.toString("hex").match(/.{1,2}/g)?.join(" ")
    }
  };
}

async function musicAppResourceMapping(options: {
  appPath?: string;
  framework?: string;
  query?: string;
  flatten?: boolean;
  includeRaw?: boolean;
  limit?: number;
}) {
  const frameworks = await musicAppResourceFrameworks(options.appPath);
  const query = (options.query ?? "").toLowerCase().trim();
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 5000);
  const selected = frameworks.frameworks.filter((framework) => !options.framework || framework.name === options.framework || framework.identity.bundleIdentifier === options.framework);
  const mappings = [];
  for (const framework of selected) {
    if (!framework.mappingPath) continue;
    const parsed = await maybeReadPlist(framework.mappingPath);
    const flattened = parsed.ok ? flattenLocalizedValue(parsed.value, "", 50000).rows : [];
    const rows = query ? flattened.filter((row) => `${row.key} ${row.value}`.toLowerCase().includes(query)).slice(0, limit) : flattened.slice(0, limit);
    mappings.push({
      framework: framework.name,
      path: framework.mappingPath,
      ok: parsed.ok,
      error: parsed.ok ? undefined : parsed.error,
      totalFlattenedRows: flattened.length,
      query,
      count: rows.length,
      truncated: rows.length >= limit,
      rows: options.flatten ?? true ? rows : undefined,
      raw: options.includeRaw && parsed.ok ? parsed.value : undefined
    });
  }
  return {
    appPath: frameworks.appPath,
    framework: options.framework ?? "all",
    query,
    count: mappings.length,
    mappings
  };
}

function sqliteLiteral(value: string) {
  return `'${value.replace(/'/g, "''")}'`;
}

async function runLoopsDatabaseQuery<T extends SqliteRow = SqliteRow>(sql: string, databasePath = loopsDatabasePath()): Promise<T[]> {
  if (!databasePath) throw new Error("HOME is not set, so the Audio Music Apps loops database path cannot be resolved");
  const resolvedPath = path.resolve(databasePath);
  const info = await stat(resolvedPath).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`Loops database not found: ${resolvedPath}`);
  const { stdout } = await execFile("/usr/bin/sqlite3", ["-readonly", "-json", resolvedPath, sql], {
    maxBuffer: 20 * 1024 * 1024
  });
  const trimmed = stdout.trim();
  return trimmed ? JSON.parse(trimmed) : [];
}

async function loopsDatabaseInfo(databasePath = loopsDatabasePath()) {
  const resolvedPath = databasePath ? path.resolve(databasePath) : "";
  const info = resolvedPath ? await stat(resolvedPath).catch(() => undefined) : undefined;
  return {
    path: resolvedPath,
    exists: Boolean(info?.isFile()),
    size: info?.size,
    modifiedAt: info?.mtime.toISOString(),
    sqlite3: "/usr/bin/sqlite3"
  };
}

async function loopsDatabaseStatus(databasePath?: string) {
  const info = await loopsDatabaseInfo(databasePath);
  if (!info.exists) return info;
  const [counts] = await runLoopsDatabaseQuery<{
    loops: number;
    keywords: number;
    jamPacks: number;
    userRatings: number;
    taggingCacheTables: number;
  }>(
    `select
      (select count(*) from Loops) as loops,
      (select count(*) from Keywords) as keywords,
      (select count(*) from JamPacks) as jamPacks,
      (select count(*) from UserData) as userRatings,
      (select count(*) from sqlite_master where type = 'table' and name like 'tagging_cache_%') as taggingCacheTables`,
    info.path
  );
  return {
    ...info,
    counts,
    tables: ["Loops", "LoopsKeywords", "Keywords", "Tagging", "JamPacks", "JamPackLoopRelation", "LoopsMetaInfos", "UserData", "LoopsLoudnessV4"]
  };
}

async function searchLoopsDatabase(options: {
  query?: string;
  instrumentType?: string;
  genre?: string;
  collection?: string;
  author?: string;
  tempoMin?: number;
  tempoMax?: number;
  hasMidi?: boolean;
  limit?: number;
  databasePath?: string;
}) {
  const where = ["1 = 1"];
  const query = (options.query ?? "").trim();
  if (query) {
    const pattern = sqliteLiteral(`%${query}%`);
    where.push(`lower(coalesce(l.fileName, '') || ' ' || coalesce(l.title, '') || ' ' || coalesce(l.theme, '') || ' ' || coalesce(l.collection, '') || ' ' || coalesce(l.author, '') || ' ' || coalesce(l.comment, '') || ' ' || coalesce(lk.instrumentType, '') || ' ' || coalesce(lk.instrumentSubType, '') || ' ' || coalesce(lk.genre, '') || ' ' || coalesce(lk.descriptors, '')) like lower(${pattern})`);
  }
  if (options.instrumentType) where.push(`lower(coalesce(lk.instrumentType, '')) = lower(${sqliteLiteral(options.instrumentType)})`);
  if (options.genre) where.push(`lower(coalesce(lk.genre, '')) = lower(${sqliteLiteral(options.genre)})`);
  if (options.collection) where.push(`lower(coalesce(l.collection, '')) = lower(${sqliteLiteral(options.collection)})`);
  if (options.author) where.push(`lower(coalesce(l.author, '')) = lower(${sqliteLiteral(options.author)})`);
  if (options.tempoMin !== undefined) where.push(`l.tempo >= ${Math.trunc(options.tempoMin)}`);
  if (options.tempoMax !== undefined) where.push(`l.tempo <= ${Math.trunc(options.tempoMax)}`);
  if (options.hasMidi !== undefined) where.push(`l.hasMidi = ${options.hasMidi ? 1 : 0}`);
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);

  const loops = await runLoopsDatabaseQuery(
    `select
      cast(l.id as text) as id,
      l.fileURL,
      l.fileName,
      coalesce(l.title, l.fileName) as title,
      l.tempo,
      l.key,
      l.keyType,
      l.numberOfBeats,
      l.timeSignatureTop,
      l.timeSignatureBottom,
      l.lengthInSeconds,
      l.fileType,
      l.hasMidi,
      l.theme,
      l.collection,
      l.author,
      lk.instrumentType,
      lk.instrumentSubType,
      lk.genre,
      lk.descriptors,
      group_concat(distinct jp.jamPackName) as jamPacks
    from Loops l
    left join LoopsKeywords lk on lk.loopId = l.id
    left join JamPackLoopRelation jlr on jlr.loopId = l.id
    left join JamPacks jp on jp.identifier = jlr.jamPackId
    where ${where.join(" and ")}
    group by l.id
    order by l.fileName collate nocase
    limit ${limit}`,
    options.databasePath
  );

  return {
    database: await loopsDatabaseInfo(options.databasePath),
    query,
    filters: {
      instrumentType: options.instrumentType,
      genre: options.genre,
      collection: options.collection,
      author: options.author,
      tempoMin: options.tempoMin,
      tempoMax: options.tempoMax,
      hasMidi: options.hasMidi
    },
    count: loops.length,
    truncated: loops.length >= limit,
    loops
  };
}

async function loopsDatabaseKeywords(options: { query?: string; categoryId?: number; limit?: number; databasePath?: string }) {
  const where = ["1 = 1"];
  if (options.query) where.push(`lower(k.name) like lower(${sqliteLiteral(`%${options.query.trim()}%`)})`);
  if (options.categoryId !== undefined) where.push(`k.categoryId = ${Math.trunc(options.categoryId)}`);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const keywords = await runLoopsDatabaseQuery(
    `select
      k.id,
      k.name,
      k.categoryId,
      kd.count as loopCount
    from Keywords k
    left join keyword_distribution kd on kd.keywordId = k.id
    where ${where.join(" and ")}
    order by k.categoryId, k.name collate nocase
    limit ${limit}`,
    options.databasePath
  );
  return { database: await loopsDatabaseInfo(options.databasePath), count: keywords.length, truncated: keywords.length >= limit, keywords };
}

async function loopsDatabaseJamPacks(options: { query?: string; limit?: number; databasePath?: string }) {
  const where = ["1 = 1"];
  if (options.query) where.push(`lower(jp.jamPackName || ' ' || coalesce(jp.manufacturer, '') || ' ' || jp.identifier) like lower(${sqliteLiteral(`%${options.query.trim()}%`)})`);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const jamPacks = await runLoopsDatabaseQuery(
    `select
      jp.identifier,
      jp.jamPackName,
      jp.manufacturer,
      jp.isVirtualJamPack,
      count(jlr.loopId) as loopCount
    from JamPacks jp
    left join JamPackLoopRelation jlr on jlr.jamPackId = jp.identifier
    where ${where.join(" and ")}
    group by jp.identifier
    order by jp.jamPackName collate nocase
    limit ${limit}`,
    options.databasePath
  );
  return { database: await loopsDatabaseInfo(options.databasePath), count: jamPacks.length, truncated: jamPacks.length >= limit, jamPacks };
}

async function inspectLoopsDatabaseEntry(options: { loopId?: string; fileName?: string; databasePath?: string }) {
  const where = options.loopId
    ? `cast(l.id as text) = ${sqliteLiteral(options.loopId)}`
    : options.fileName
      ? `l.fileName = ${sqliteLiteral(options.fileName)}`
      : "";
  if (!where) throw new Error("loopId or fileName is required for inspect");

  const [loop] = await runLoopsDatabaseQuery(
    `select
      cast(l.id as text) as id,
      l.fileURL,
      l.fileName,
      l.key,
      l.numberOfBeats,
      l.timeSignatureTop,
      l.timeSignatureBottom,
      l.tempo,
      l.keyType,
      l.fileType,
      l.hasMidi,
      l.theme,
      l.collection,
      l.comment,
      l.copyright,
      l.author,
      l.title,
      l.isWebLoop,
      l.lengthInSeconds,
      l.instrumentTypeId,
      l.instrumentSubTypeId,
      l.genreId,
      l.singleEnsembleKeywordId,
      l.partFillKeywordId,
      l.acousticElectricKeywordId,
      l.dryProcessedKeywordId,
      l.cleanDistortedKeywordId,
      l.cheerfulDarkKeywordId,
      l.relaxedIntenseKeywordId,
      l.groovingArrhythmicKeywordId,
      l.melodicDissonantKeywordId,
      l.contentIdentifier,
      l.chineseTranscript,
      l.originalFilename,
      l.patchInfo,
      l.gbLoopType,
      l.hasChords,
      lk.instrumentType,
      lk.instrumentSubType,
      lk.genre,
      lk.descriptors,
      ud.isFavorite,
      ud.rating,
      ud.userComment,
      loud.integratedLoudness,
      loud.globalMaxTruePeak,
      loud.targetIntegratedLoudness
    from Loops l
    left join LoopsKeywords lk on lk.loopId = l.id
    left join UserData ud on ud.loopId = l.id
    left join LoopsLoudnessV4 loud on loud.filename = l.fileName
    where ${where}
    limit 1`,
    options.databasePath
  );
  if (!loop) throw new Error(`Loop database entry not found: ${options.loopId ?? options.fileName}`);
  const id = String(loop.id);
  const [metaInfos, jamPacks] = await Promise.all([
    runLoopsDatabaseQuery(
      `select stringValue, doubleValue, integerValue, type
      from LoopsMetaInfos
      where cast(loopId as text) = ${sqliteLiteral(id)}
      order by type, stringValue
      limit 200`,
      options.databasePath
    ),
    runLoopsDatabaseQuery(
      `select jp.identifier, jp.jamPackName, jp.manufacturer, jp.isVirtualJamPack
      from JamPacks jp
      join JamPackLoopRelation jlr on jlr.jamPackId = jp.identifier
      where cast(jlr.loopId as text) = ${sqliteLiteral(id)}
      order by jp.jamPackName collate nocase`,
      options.databasePath
    )
  ]);
  return {
    database: await loopsDatabaseInfo(options.databasePath),
    loop,
    metaInfos,
    jamPacks
  };
}

async function soundLibraryRoots() {
  return Promise.all(
    soundLibraryRootPaths().map(async (root) => {
      const info = await stat(root).catch(() => undefined);
      return {
        path: root,
        exists: Boolean(info?.isDirectory()),
        type: info?.isDirectory() ? "directory" : info?.isFile() ? "file" : undefined,
        modifiedAt: info?.mtime.toISOString()
      };
    })
  );
}

async function soundLibraryEntry(root: string, absolutePath: string, type: "file" | "directory") {
  const info = await stat(absolutePath);
  const relativePath = path.relative(root, absolutePath);
  const parts = relativePath.split(path.sep).filter(Boolean);
  return {
    name: path.basename(absolutePath, path.extname(absolutePath)),
    fileName: path.basename(absolutePath),
    path: absolutePath,
    root,
    relativePath: relativePath || ".",
    type,
    vendor: parts[0],
    collection: parts.length > 2 ? parts[1] : undefined,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    extension: type === "file" ? path.extname(absolutePath).toLowerCase() : undefined,
    assetKind: type === "file" ? soundLibraryAssetKind(absolutePath) : "other",
    mediaKind: type === "file" ? mediaKind(absolutePath) : undefined
  };
}

async function searchSoundLibrary(options: {
  query?: string;
  kind?: z.infer<typeof soundLibraryKindSchema>;
  rootPath?: string;
  maxDepth?: number;
  limit?: number;
  includeDirectories?: boolean;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  const kind = options.kind ?? "all";
  const roots = options.rootPath ? [path.resolve(options.rootPath)] : (await soundLibraryRoots()).filter((root) => root.exists).map((root) => root.path);
  const maxDepth = options.maxDepth ?? 7;
  const limit = options.limit ?? 100;
  const includeDirectories = options.includeDirectories ?? false;
  const results: Awaited<ReturnType<typeof soundLibraryEntry>>[] = [];

  async function walk(root: string, current: string, depth: number) {
    if (results.length >= limit || depth > maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (results.length >= limit) return;
      if (entry.name === ".DS_Store") continue;
      const absolutePath = path.join(current, entry.name);
      const relativePath = path.relative(root, absolutePath);
      const haystack = `${entry.name} ${relativePath}`.toLowerCase();
      const matchesQuery = !query || haystack.includes(query);

      if (entry.isDirectory()) {
        if (includeDirectories && matchesQuery) {
          results.push(await soundLibraryEntry(root, absolutePath, "directory"));
        }
        await walk(root, absolutePath, depth + 1);
      } else if (entry.isFile() && shouldIndexSoundLibraryPath(absolutePath)) {
        const assetKind = soundLibraryAssetKind(absolutePath);
        const matchesKind = kind === "all" || assetKind === kind;
        if (matchesKind && matchesQuery) {
          results.push(await soundLibraryEntry(root, absolutePath, "file"));
        }
      }
    }
  }

  for (const root of roots) {
    if (results.length >= limit) break;
    const info = await stat(root).catch(() => undefined);
    if (info?.isDirectory()) {
      await walk(root, root, 1);
    }
  }

  return {
    query,
    kind,
    roots,
    count: results.length,
    truncated: results.length >= limit,
    assets: results
  };
}

async function inspectSoundLibraryAsset(filePath: string, includeRaw = false) {
  const absolutePath = path.resolve(filePath);
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`Sound Library asset path is not a file: ${absolutePath}`);

  const roots = await soundLibraryRoots();
  const root = roots
    .filter((candidate) => candidate.exists)
    .map((candidate) => candidate.path)
    .sort((a, b) => b.length - a.length)
    .find((candidate) => absolutePath === candidate || absolutePath.startsWith(candidate + path.sep));
  const base = {
    ...(await soundLibraryEntry(root ?? path.dirname(absolutePath), absolutePath, "file")),
    root,
    recognizedBySoundLibrary: shouldIndexSoundLibraryPath(absolutePath)
  };
  const assetKind = soundLibraryAssetKind(absolutePath);

  if (assetKind === "audio_sample") {
    const inspected = await inspectAppleLoop(absolutePath, includeRaw);
    return { ...base, afinfo: inspected.afinfo, spotlight: inspected.spotlight, raw: inspected.raw };
  }

  if (assetKind === "plist") {
    return { ...base, plist: await maybeReadPlist(absolutePath) };
  }

  if (assetKind === "database" || assetKind === "tag" || path.extname(absolutePath).toLowerCase() === ".aaz") {
    const buffer = await readFile(absolutePath);
    const header = buffer.subarray(0, Math.min(buffer.length, 64));
    return {
      ...base,
      binaryHeader: {
        ascii: header.toString("ascii").replace(/[^\x20-\x7e]/g, "."),
        hex: header.toString("hex").match(/.{1,2}/g)?.join(" ")
      }
    };
  }

  return base;
}

function patchLibraryRootPaths(appPath?: string) {
  const paths = garageBandAppPaths(appPath);
  const home = process.env.HOME ?? "";
  return [
    { source: "app", label: "App Patches", path: path.join(paths.resources, "Patches") },
    { source: "app", label: "App Default Patches", path: path.join(paths.resources, "Default Patches") },
    { source: "app", label: "App Plug-In Settings Internal", path: path.join(paths.resources, "Plug-In Settings Internal") },
    { source: "system", label: "System GarageBand Support", path: "/Library/Application Support/GarageBand" },
    { source: "system", label: "System Logic Support", path: "/Library/Application Support/Logic" },
    { source: "user", label: "User Audio Music Apps", path: home ? path.join(home, "Music", "Audio Music Apps") : "" },
    { source: "user", label: "User GarageBand Support", path: home ? path.join(home, "Library", "Application Support", "GarageBand") : "" },
    { source: "user", label: "User Logic Support", path: home ? path.join(home, "Library", "Application Support", "Logic") : "" }
  ].filter((root) => root.path);
}

function patchLibraryKind(filePath: string, isDirectory = false) {
  const extension = path.extname(filePath).toLowerCase();
  if (isDirectory && extension === ".patch") return "patch";
  if (extension === ".cst" || extension === ".channelstrip") return "channel_strip";
  if (extension === ".pst") return "plugin_setting";
  if (extension === ".aupreset") return "au_preset";
  return "other";
}

function patchLibraryCategory(root: string, absolutePath: string) {
  const relativePath = path.relative(root, absolutePath);
  const parts = relativePath.split(path.sep).filter(Boolean);
  const leafIsPatch = parts[parts.length - 1]?.endsWith(".patch");
  const categoryParts = leafIsPatch || path.extname(absolutePath) ? parts.slice(0, -1) : parts;
  return {
    relativePath,
    category: categoryParts.join("/"),
    topCategory: categoryParts[0],
    subCategory: categoryParts.length > 1 ? categoryParts[categoryParts.length - 1] : undefined
  };
}

async function patchLibraryRoots(appPath?: string) {
  return Promise.all(
    patchLibraryRootPaths(appPath).map(async (root) => {
      const info = await stat(root.path).catch(() => undefined);
      return {
        ...root,
        exists: Boolean(info?.isDirectory()),
        modifiedAt: info?.mtime.toISOString()
      };
    })
  );
}

async function patchLibraryEntry(root: Awaited<ReturnType<typeof patchLibraryRoots>>[number], absolutePath: string, type: "file" | "directory") {
  const info = await stat(absolutePath);
  const category = patchLibraryCategory(root.path, absolutePath);
  return {
    name: path.basename(absolutePath, path.extname(absolutePath)),
    fileName: path.basename(absolutePath),
    path: absolutePath,
    root: root.path,
    rootLabel: root.label,
    source: root.source,
    relativePath: category.relativePath,
    type,
    kind: patchLibraryKind(absolutePath, type === "directory"),
    category: category.category,
    topCategory: category.topCategory,
    subCategory: category.subCategory,
    size: info.size,
    modifiedAt: info.mtime.toISOString()
  };
}

async function searchPatchLibrary(options: {
  appPath?: string;
  rootPath?: string;
  query?: string;
  kind?: z.infer<typeof patchLibraryKindSchema>;
  source?: string;
  maxDepth?: number;
  limit?: number;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  const kind = options.kind ?? "all";
  const maxDepth = Math.min(Math.max(options.maxDepth ?? 8, 1), 16);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 5000);
  const roots = options.rootPath
    ? [{ source: "custom", label: "Custom Root", path: path.resolve(options.rootPath), exists: true, modifiedAt: undefined }]
    : (await patchLibraryRoots(options.appPath)).filter((root) => root.exists && (!options.source || options.source === "all" || root.source === options.source));
  const patches: Awaited<ReturnType<typeof patchLibraryEntry>>[] = [];

  async function walk(root: Awaited<ReturnType<typeof patchLibraryRoots>>[number], current: string, depth: number) {
    if (patches.length >= limit || depth > maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (patches.length >= limit) return;
      if (entry.name === ".DS_Store") continue;
      const absolutePath = path.join(current, entry.name);
      const entryKind = patchLibraryKind(absolutePath, entry.isDirectory());
      const category = patchLibraryCategory(root.path, absolutePath);
      const haystack = `${root.label} ${root.source} ${entry.name} ${category.relativePath} ${category.category} ${entryKind}`.toLowerCase();
      const matchesKind = kind === "all" || entryKind === kind;
      const matchesQuery = !query || haystack.includes(query);
      if (entry.isDirectory()) {
        if (entryKind === "patch" && matchesKind && matchesQuery) {
          patches.push(await patchLibraryEntry(root, absolutePath, "directory"));
        }
        await walk(root, absolutePath, depth + 1);
      } else if (entry.isFile() && entryKind !== "other" && matchesKind && matchesQuery) {
        patches.push(await patchLibraryEntry(root, absolutePath, "file"));
      }
    }
  }

  for (const root of roots) {
    if (patches.length >= limit) break;
    const info = await stat(root.path).catch(() => undefined);
    if (info?.isDirectory()) await walk(root, root.path, 1);
  }
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    query,
    kind,
    source: options.source ?? "all",
    roots,
    count: patches.length,
    truncated: patches.length >= limit,
    patches
  };
}

function summarizePatchData(value: unknown) {
  const plist = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const channels = Array.isArray(plist.channels) ? (plist.channels as Record<string, unknown>[]) : [];
  return {
    versionPatches: plist.VersionPatches,
    channelCount: channels.length,
    channels: channels.slice(0, 20).map((channel) => ({
      name: channel.Channel_name,
      category: channel.Channel_chaStrCategory,
      filename: channel.Filename,
      root: channel.Root,
      instID: channel.Channel_instID,
      trackIcon: channel.Track_icon,
      outputIndex: channel.Channel_outputIndex,
      sendCount: Array.isArray(channel.Channel_sends) ? channel.Channel_sends.length : undefined,
      sends: Array.isArray(channel.Channel_sends)
        ? (channel.Channel_sends as Record<string, unknown>[]).slice(0, 8).map((send) => ({
            auxTag: send.auxTag,
            sendVolume: send.sendVolume,
            sendMode: send.sendMode,
            sendOutputIndex: send.sendOutputIndex,
            sendIsMuted: send.sendIsMuted
          }))
        : undefined
    }))
  };
}

function summarizePresetStrings(lines: string[]) {
  const unique = [
    ...new Set(
      lines
        .map((line) => line.trim().replace(/^[^A-Za-z0-9#]+/, "").replace(/[_\\]+$/g, ""))
        .filter((line) => line.length > 2)
    )
  ];
  return unique
    .filter((line) => /[A-Za-z]/.test(line))
    .filter((line) => !/^\$|^NS\.|^__|^\d+$|^bplist|^\w?\$|^[A-Z]{3,}$|^k[A-Z][A-Za-z0-9_]+$/.test(line))
    .filter((line) => !/NS(KeyedArchiver|Object|Array|Dictionary|Color|White)|NSMutable|NSObject|\$objects|\$archiver|\$classname|\$classes/.test(line))
    .sort((a, b) => {
      const score = (line: string) => {
        if (/(Smart Knob|Drive|Reverb|Chorus|Tremolo|Treble|Bass|Ambience|Bell|Piano|Synth|Organ|Guitar|Drum|Strings|Horn|Vocal|Patch)/i.test(line)) return 0;
        if (line.includes(" ")) return 1;
        if (/^[A-Z][a-z]/.test(line)) return 2;
        return 3;
      };
      return score(a) - score(b) || a.localeCompare(b);
    })
    .slice(0, 120);
}

async function inspectPatchPresetFile(filePath: string, includeRaw = false, limit = 5000) {
  const absolutePath = path.resolve(filePath);
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`Patch preset path is not a file: ${absolutePath}`);
  const parsed = await maybeReadPlist(absolutePath);
  const buffer = await readFile(absolutePath);
  const header = buffer.subarray(0, Math.min(buffer.length, 96));
  const strings = await nibPrintableStrings(absolutePath, limit).catch(() => ({ count: 0, truncated: false, lines: [] as string[] }));
  return {
    path: absolutePath,
    fileName: path.basename(absolutePath),
    kind: patchLibraryKind(absolutePath, false),
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    plist: parsed.ok ? parsed : undefined,
    binaryHeader: parsed.ok
      ? undefined
      : {
          ascii: header.toString("ascii").replace(/[^\x20-\x7e]/g, "."),
          hex: header.toString("hex").match(/.{1,2}/g)?.join(" ")
        },
    stringSummary: summarizePresetStrings(strings.lines),
    strings: includeRaw ? strings : undefined
  };
}

async function inspectPatchLibraryItem(options: { appPath?: string; filePath?: string; query?: string; includeRaw?: boolean; limit?: number }) {
  let targetPath = options.filePath ? path.resolve(options.filePath) : "";
  if (!targetPath) {
    const found = await searchPatchLibrary({ appPath: options.appPath, query: options.query, limit: 1 });
    if (!found.patches[0]) throw new Error(`Patch not found for query: ${options.query ?? ""}`);
    targetPath = found.patches[0].path;
  }
  const info = await stat(targetPath);
  const roots = await patchLibraryRoots(options.appPath);
  const root = roots
    .filter((candidate) => candidate.exists)
    .sort((a, b) => b.path.length - a.path.length)
    .find((candidate) => targetPath === candidate.path || targetPath.startsWith(candidate.path + path.sep)) ?? {
      source: "custom",
      label: "Custom Root",
      path: path.dirname(targetPath),
      exists: true,
      modifiedAt: undefined
    };

  if (info.isDirectory()) {
    const base = await patchLibraryEntry(root, targetPath, "directory");
    if (base.kind !== "patch") throw new Error(`Expected a .patch package: ${targetPath}`);
    const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
    const dataPlistPath = path.join(targetPath, "data.plist");
    const rootCstPath = path.join(targetPath, "#Root.cst");
    const data = await maybeReadPlist(dataPlistPath);
    const rootCst = await stat(rootCstPath).then(
      () => inspectPatchPresetFile(rootCstPath, options.includeRaw ?? false, options.limit ?? 5000),
      () => undefined
    );
    return {
      ...base,
      childCount: entries.length,
      children: entries.map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other" })).slice(0, 200),
      dataPlist: data.ok
        ? {
            path: dataPlistPath,
            summary: summarizePatchData(data.value),
            raw: options.includeRaw ? data.value : undefined
          }
        : { path: dataPlistPath, ok: false, error: data.error },
      rootChannelStrip: rootCst
    };
  }

  return {
    ...(await patchLibraryEntry(root, targetPath, "file")),
    preset: await inspectPatchPresetFile(targetPath, options.includeRaw ?? false, options.limit ?? 5000)
  };
}

function assetCatalogOwner(appRoot: string, filePath: string) {
  const relativePath = path.relative(appRoot, filePath);
  const parts = relativePath.split(path.sep);
  const frameworkIndex = parts.indexOf("Frameworks");
  if (frameworkIndex >= 0 && parts[frameworkIndex + 1]?.endsWith(".framework")) {
    return parts[frameworkIndex + 1].replace(/\.framework$/, "");
  }
  if (parts[0] === "Contents" && parts[1] === "Resources") return "GarageBand.app";
  return parts.slice(0, 3).join("/") || "unknown";
}

async function assetCatalogFiles(options: { appPath?: string; query?: string; maxDepth?: number; limit?: number } = {}) {
  const paths = garageBandAppPaths(options.appPath);
  const query = (options.query ?? "").toLowerCase().trim();
  const maxDepth = Math.min(Math.max(options.maxDepth ?? 8, 1), 16);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 5000);
  const catalogs: Array<{
    fileName: string;
    path: string;
    appRelativePath: string;
    owner: string;
    size: number;
    modifiedAt: string;
  }> = [];

  async function walk(current: string, depth: number) {
    if (catalogs.length >= limit || depth > maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (catalogs.length >= limit) return;
      if (entry.name === ".DS_Store" || entry.name === "_CodeSignature") continue;
      const absolutePath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".car")) continue;
      const appRelativePath = path.relative(paths.root, absolutePath);
      const owner = assetCatalogOwner(paths.root, absolutePath);
      if (query && !`${entry.name} ${appRelativePath} ${owner}`.toLowerCase().includes(query)) continue;
      const info = await stat(absolutePath);
      catalogs.push({
        fileName: entry.name,
        path: absolutePath,
        appRelativePath,
        owner,
        size: info.size,
        modifiedAt: info.mtime.toISOString()
      });
    }
  }

  await walk(paths.contents, 1);
  return {
    appPath: paths.root,
    assetutil: "/usr/bin/assetutil",
    query,
    count: catalogs.length,
    truncated: catalogs.length >= limit,
    catalogs
  };
}

async function assetCatalogInfo(filePath: string) {
  const { stdout } = await execFile("/usr/bin/assetutil", ["--info", filePath], { maxBuffer: 80 * 1024 * 1024 });
  const parsed = JSON.parse(stdout) as Array<Record<string, unknown>>;
  return parsed;
}

function summarizeAssetCatalogEntries(entries: Array<Record<string, unknown>>) {
  const metadata = entries.find((entry) => !entry.AssetType);
  const assets = entries.filter((entry) => entry.AssetType);
  const byAssetType = assets.reduce<Record<string, number>>((counts, entry) => {
    const key = typeof entry.AssetType === "string" ? entry.AssetType : "other";
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
  const byScale = assets.reduce<Record<string, number>>((counts, entry) => {
    const key = entry.Scale === undefined ? "none" : String(entry.Scale);
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
  const names = [...new Set(assets.map((entry) => entry.Name).filter((name): name is string => typeof name === "string"))];
  return {
    metadata,
    assetCount: assets.length,
    uniqueNameCount: names.length,
    byAssetType,
    byScale,
    sampleNames: names.slice(0, 80)
  };
}

function compactAssetCatalogEntry(entry: Record<string, unknown>) {
  return {
    assetType: entry.AssetType,
    name: entry.Name,
    renditionName: entry.RenditionName,
    scale: entry.Scale,
    state: entry.State,
    presentationState: entry["Presentation State"],
    idiom: entry.Idiom,
    size: entry.Size,
    pixelWidth: entry.PixelWidth,
    pixelHeight: entry.PixelHeight,
    colorModel: entry.ColorModel,
    colorspace: entry.Colorspace,
    glyphSize: entry["Glyph Size"],
    glyphWeight: entry["Glyph Weight"],
    templateMode: entry["Template Mode"],
    preservedVectorRepresentation: entry["Preserved Vector Representation"],
    sizeOnDisk: entry.SizeOnDisk,
    sha1Digest: entry.SHA1Digest
  };
}

async function inspectAssetCatalog(options: {
  appPath?: string;
  filePath?: string;
  relativePath?: string;
  includeAssets?: boolean;
  includeRaw?: boolean;
  limit?: number;
}) {
  const paths = garageBandAppPaths(options.appPath);
  let absolutePath = "";
  if (options.filePath) {
    absolutePath = resolveInsideRoot(paths.root, path.relative(paths.root, path.resolve(options.filePath)));
  } else if (options.relativePath) {
    absolutePath = resolveInsideRoot(paths.root, options.relativePath);
  } else {
    throw new Error("filePath or relativePath is required for inspect");
  }
  if (!absolutePath.endsWith(".car")) throw new Error(`Expected a .car asset catalog: ${absolutePath}`);
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`Asset catalog path is not a file: ${absolutePath}`);
  const entries = await assetCatalogInfo(absolutePath);
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 5000);
  const assets = entries.filter((entry) => entry.AssetType);
  return {
    appPath: paths.root,
    fileName: path.basename(absolutePath),
    path: absolutePath,
    appRelativePath: path.relative(paths.root, absolutePath),
    owner: assetCatalogOwner(paths.root, absolutePath),
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    summary: summarizeAssetCatalogEntries(entries),
    assets: options.includeAssets ? assets.slice(0, limit).map(compactAssetCatalogEntry) : undefined,
    raw: options.includeRaw ? entries.slice(0, limit) : undefined,
    truncated: assets.length > limit
  };
}

async function searchAssetCatalogs(options: {
  appPath?: string;
  query?: string;
  assetType?: z.infer<typeof assetCatalogAssetTypeSchema>;
  catalogQuery?: string;
  limit?: number;
}) {
  const query = (options.query ?? "").toLowerCase().trim();
  if (!query) throw new Error("query is required for search");
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const assetType = options.assetType ?? "all";
  const catalogs = await assetCatalogFiles({ appPath: options.appPath, query: options.catalogQuery, limit: 5000 });
  const matches: Array<{
    catalog: string;
    owner: string;
    appRelativePath: string;
    match: ReturnType<typeof compactAssetCatalogEntry>;
  }> = [];
  for (const catalog of catalogs.catalogs) {
    if (matches.length >= limit) break;
    const entries = await assetCatalogInfo(catalog.path).catch(() => []);
    for (const entry of entries) {
      if (matches.length >= limit) break;
      if (!entry.AssetType) continue;
      const entryType = typeof entry.AssetType === "string" ? entry.AssetType : "other";
      if (assetType !== "all" && entryType !== assetType) continue;
      const compact = compactAssetCatalogEntry(entry);
      const haystack = Object.values(compact).filter((value) => value !== undefined).join(" ").toLowerCase();
      if (haystack.includes(query)) {
        matches.push({
          catalog: catalog.fileName,
          owner: catalog.owner,
          appRelativePath: catalog.appRelativePath,
          match: compact
        });
      }
    }
  }
  return {
    appPath: garageBandAppPaths(options.appPath).root,
    query,
    assetType,
    catalogQuery: options.catalogQuery,
    catalogCount: catalogs.count,
    count: matches.length,
    truncated: matches.length >= limit,
    matches
  };
}

async function assetCatalogsStatus(appPath?: string) {
  const catalogs = await assetCatalogFiles({ appPath, limit: 5000 });
  const byOwner = catalogs.catalogs.reduce<Record<string, number>>((counts, catalog) => {
    counts[catalog.owner] = (counts[catalog.owner] ?? 0) + 1;
    return counts;
  }, {});
  return {
    ...catalogs,
    byOwner,
    note: "Read-only discovery of compiled CoreUI .car asset catalogs. Use inspect/search to parse catalog entries with assetutil."
  };
}

async function patchLibraryStatus(appPath?: string) {
  const roots = await patchLibraryRoots(appPath);
  const counts = await Promise.all(
    roots.filter((root) => root.exists).map(async (root) => {
      const search = await searchPatchLibrary({ appPath, rootPath: root.path, maxDepth: 10, limit: 5000 });
      const byKind = search.patches.reduce<Record<string, number>>((acc, item) => {
        acc[item.kind] = (acc[item.kind] ?? 0) + 1;
        return acc;
      }, {});
      return { root: root.path, label: root.label, source: root.source, count: search.count, truncated: search.truncated, byKind };
    })
  );
  return {
    appPath: garageBandAppPaths(appPath).root,
    roots,
    countByRoot: counts,
    totalCount: counts.reduce((sum, root) => sum + root.count, 0),
    note: "Read-only patch, channel-strip, plug-in-setting, and AudioUnit preset discovery. Selecting or loading a patch still happens through GarageBand's Library/UI."
  };
}

function isLoopMediaFile(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  return [".caf", ".aif", ".aiff", ".wav", ".mp3", ".m4a", ".mid", ".midi"].includes(extension);
}

async function appleLoopRoots() {
  return Promise.all(
    appleLoopRootPaths().map(async (root) => {
      const info = await stat(root).catch(() => undefined);
      return {
        path: root,
        exists: Boolean(info?.isDirectory()),
        type: info?.isDirectory() ? "directory" : info?.isFile() ? "file" : undefined,
        modifiedAt: info?.mtime.toISOString()
      };
    })
  );
}

async function loopEntry(root: string, absolutePath: string) {
  const info = await stat(absolutePath);
  const relativePath = path.relative(root, absolutePath);
  const parts = relativePath.split(path.sep);
  return {
    name: path.basename(absolutePath, path.extname(absolutePath)),
    fileName: path.basename(absolutePath),
    path: absolutePath,
    root,
    relativePath,
    vendor: parts[0],
    collection: parts.length > 2 ? parts[1] : undefined,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    mediaKind: mediaKind(absolutePath),
    extension: path.extname(absolutePath).toLowerCase()
  };
}

async function searchAppleLoops(options: { query?: string; rootPath?: string; maxDepth?: number; limit?: number }) {
  const query = (options.query ?? "").toLowerCase().trim();
  const roots = options.rootPath ? [path.resolve(options.rootPath)] : (await appleLoopRoots()).filter((root) => root.exists).map((root) => root.path);
  const maxDepth = options.maxDepth ?? 8;
  const limit = options.limit ?? 100;
  const results: Awaited<ReturnType<typeof loopEntry>>[] = [];

  async function walk(root: string, current: string, depth: number) {
    if (results.length >= limit || depth > maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (results.length >= limit) return;
      const absolutePath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(root, absolutePath, depth + 1);
      } else if (entry.isFile() && isLoopMediaFile(absolutePath)) {
        const relativePath = path.relative(root, absolutePath);
        const haystack = `${entry.name} ${relativePath}`.toLowerCase();
        if (!query || haystack.includes(query)) {
          results.push(await loopEntry(root, absolutePath));
        }
      }
    }
  }

  for (const root of roots) {
    if (results.length >= limit) break;
    const info = await stat(root).catch(() => undefined);
    if (info?.isDirectory()) {
      await walk(root, root, 1);
    }
  }

  return {
    query,
    roots,
    count: results.length,
    truncated: results.length >= limit,
    loops: results
  };
}

function parseAfinfo(stdout: string) {
  const duration = /estimated duration:\s+([0-9.]+)/.exec(stdout)?.[1];
  const formatLine = /Data format:\s+(.+)/.exec(stdout)?.[1]?.trim();
  const bitRate = /bit rate:\s+(\d+)/.exec(stdout)?.[1];
  const audioBytes = /audio bytes:\s+(\d+)/.exec(stdout)?.[1];
  const sampleRate = /,\s+(\d+(?:\.\d+)?) Hz,/.exec(formatLine ?? "")?.[1];
  const channels = /^(\d+) ch,/.exec(formatLine ?? "")?.[1];
  return {
    durationSeconds: duration ? Number.parseFloat(duration) : undefined,
    formatLine,
    channels: channels ? Number.parseInt(channels, 10) : undefined,
    sampleRate: sampleRate ? Number.parseFloat(sampleRate) : undefined,
    bitRate: bitRate ? Number.parseInt(bitRate, 10) : undefined,
    audioBytes: audioBytes ? Number.parseInt(audioBytes, 10) : undefined
  };
}

function inspectMidiBytes(buffer: Buffer) {
  if (buffer.length < 14 || buffer.toString("ascii", 0, 4) !== "MThd") {
    return { valid: false, error: "Missing MIDI header chunk" };
  }
  const headerLength = buffer.readUInt32BE(4);
  const format = buffer.readUInt16BE(8);
  const tracks = buffer.readUInt16BE(10);
  const division = buffer.readUInt16BE(12);
  const timeDivision =
    division & 0x8000
      ? {
          type: "smpte",
          framesPerSecond: 256 - ((division >> 8) & 0xff),
          ticksPerFrame: division & 0xff
        }
      : {
          type: "ticks_per_quarter_note",
          ticksPerQuarterNote: division
        };
  return {
    valid: true,
    headerLength,
    format,
    tracks,
    division,
    timeDivision
  };
}

async function inspectMediaFile(filePath: string, includeRaw = false) {
  const absolutePath = path.resolve(filePath);
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`Media path is not a file: ${absolutePath}`);

  const kind = mediaKind(absolutePath);
  const base = {
    path: absolutePath,
    fileName: path.basename(absolutePath),
    name: path.basename(absolutePath, path.extname(absolutePath)),
    extension: path.extname(absolutePath).toLowerCase(),
    mediaKind: kind,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    importableByGarageBand: ["audio", "midi", "movie"].includes(kind)
  };

  if (kind === "audio") {
    const inspected = await inspectAppleLoop(absolutePath, includeRaw);
    return { ...base, afinfo: inspected.afinfo, spotlight: inspected.spotlight, raw: inspected.raw };
  }

  if (kind === "midi") {
    const buffer = await readFile(absolutePath);
    return { ...base, midi: inspectMidiBytes(buffer) };
  }

  if (kind === "image") {
    return { ...base, image: await inspectImageFile(absolutePath) };
  }

  if (kind === "movie") {
    const mdls = await execFile(
      "/usr/bin/mdls",
      [
        "-name",
        "kMDItemDurationSeconds",
        "-name",
        "kMDItemCodecs",
        "-name",
        "kMDItemPixelHeight",
        "-name",
        "kMDItemPixelWidth",
        "-name",
        "kMDItemKind",
        absolutePath
      ],
      { maxBuffer: 2 * 1024 * 1024 }
    ).then(
      ({ stdout }) => ({ ok: true as const, stdout }),
      (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
    );
    return { ...base, spotlight: mdls.ok ? mdls.stdout.trim() : { error: mdls.error } };
  }

  return base;
}

const defaultSpotlightAttributes = [
  "kMDItemFSName",
  "kMDItemDisplayName",
  "kMDItemKind",
  "kMDItemContentType",
  "kMDItemContentTypeTree",
  "kMDItemLastUsedDate",
  "kMDItemFSCreationDate",
  "kMDItemFSContentChangeDate",
  "kMDItemDurationSeconds",
  "kMDItemAudioSampleRate",
  "kMDItemAudioChannelCount",
  "kMDItemMusicalGenre",
  "kMDItemAuthors",
  "kMDItemWhereFroms"
];

function parseMdlsValue(value: string) {
  const trimmed = value.trim();
  if (trimmed === "(null)") return undefined;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function parseMdlsOutput(output: string) {
  const values: Record<string, unknown> = {};
  const lines = output.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match = /^([A-Za-z0-9_]+)\s+=\s+([\s\S]*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const rawValue = match[2].trim();
    if (rawValue === "(") {
      const items: unknown[] = [];
      index += 1;
      while (index < lines.length && lines[index].trim() !== ")") {
        const item = lines[index].trim().replace(/,$/, "");
        if (item) items.push(parseMdlsValue(item));
        index += 1;
      }
      values[key] = items.filter((item) => item !== undefined);
    } else {
      values[key] = parseMdlsValue(rawValue);
    }
  }
  return values;
}

async function spotlightMetadata(filePath: string, attributes = defaultSpotlightAttributes, includeRaw = false) {
  const absolutePath = path.resolve(filePath);
  const info = await stat(absolutePath).catch(() => undefined);
  const args = attributes.flatMap((attribute) => ["-name", attribute]);
  args.push(absolutePath);
  const result = await execFile("/usr/bin/mdls", args, { maxBuffer: 4 * 1024 * 1024 }).then(
    ({ stdout }) => ({ ok: true as const, stdout }),
    (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
  );
  return {
    path: absolutePath,
    exists: Boolean(info),
    type: info?.isDirectory() ? "directory" : info?.isFile() ? "file" : undefined,
    size: info?.size,
    modifiedAt: info?.mtime.toISOString(),
    attributes,
    metadata: result.ok ? parseMdlsOutput(result.stdout) : undefined,
    raw: includeRaw && result.ok ? result.stdout : undefined,
    error: result.ok ? undefined : result.error
  };
}

function spotlightKindPredicate(kind: z.infer<typeof spotlightSearchKindSchema>) {
  const predicates: Record<z.infer<typeof spotlightSearchKindSchema>, string> = {
    garageband_project: 'kMDItemContentTypeTree == "com.apple.garageband.project"',
    garageband_template: '(kMDItemContentTypeTree == "com.apple.garageband.template.magic" || kMDItemContentTypeTree == "com.apple.garageband.template.magicmentor")',
    garageband_lesson: '(kMDItemContentTypeTree == "com.apple.garageband.template.magic" || kMDItemFSName == "*.mwand"c)',
    logic_project: 'kMDItemContentTypeTree == "com.apple.logicx.project"',
    audio: 'kMDItemContentTypeTree == "public.audio"',
    movie: 'kMDItemContentTypeTree == "public.movie"',
    any_garageband: '(kMDItemContentTypeTree == "com.apple.garageband.project" || kMDItemContentTypeTree == "com.apple.garageband.template.magic" || kMDItemContentTypeTree == "com.apple.garageband.template.magicmentor" || kMDItemFSName == "*.band"c || kMDItemFSName == "*.mwand"c)'
  };
  return predicates[kind];
}

async function spotlightImporters(appPath?: string) {
  const registered = await execFile("/usr/bin/mdimport", ["-L"], { maxBuffer: 2 * 1024 * 1024 }).then(
    ({ stdout }) => stdout.split(/\r?\n/).map((line) => line.trim().replace(/^"|"[,]?$/g, "")).filter((line) => /garageband|logic/i.test(line)),
    () => [] as string[]
  );
  const bundled = await listBundledComponents({ appPath, kind: "spotlight_importer", includeInfoPlist: false, limit: 20 }).catch((error) => ({
    error: error instanceof Error ? error.message : String(error)
  }));
  return {
    registered,
    bundled,
    available: registered.length > 0 || ("count" in bundled && bundled.count > 0)
  };
}

async function searchSpotlight(options: {
  kind?: z.infer<typeof spotlightSearchKindSchema>;
  query?: string;
  rootPath?: string;
  limit?: number;
  includeMetadata?: boolean;
  attributes?: string[];
}) {
  const kind = options.kind ?? "any_garageband";
  const predicate = spotlightKindPredicate(kind);
  const args = [];
  if (options.rootPath) args.push("-onlyin", path.resolve(options.rootPath));
  args.push(predicate);
  const output = await execFile("/usr/bin/mdfind", args, { maxBuffer: 8 * 1024 * 1024 }).then(
    ({ stdout }) => ({ ok: true as const, stdout }),
    (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
  );
  if (!output.ok) {
    return { kind, query: options.query ?? "", rootPath: options.rootPath, count: 0, results: [], error: output.error };
  }
  const query = (options.query ?? "").toLowerCase().trim();
  const limit = options.limit ?? 100;
  const paths = [...new Set(output.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))]
    .filter((candidate) => !query || `${path.basename(candidate)} ${candidate}`.toLowerCase().includes(query))
    .slice(0, limit);
  const results = await Promise.all(
    paths.map(async (filePath) => {
      const info = await stat(filePath).catch(() => undefined);
      const base = {
        path: filePath,
        fileName: path.basename(filePath),
        type: info?.isDirectory() ? "directory" : info?.isFile() ? "file" : undefined,
        size: info?.size,
        modifiedAt: info?.mtime.toISOString()
      };
      return options.includeMetadata
        ? { ...base, spotlight: await spotlightMetadata(filePath, options.attributes ?? defaultSpotlightAttributes, false) }
        : base;
    })
  );
  return {
    kind,
    predicate,
    query,
    rootPath: options.rootPath ? path.resolve(options.rootPath) : undefined,
    count: results.length,
    truncated: paths.length >= limit,
    results
  };
}

async function quickLookExtensions(appPath?: string) {
  const components = await listBundledComponents({ appPath, kind: "appex", includeInfoPlist: false, limit: 20 });
  const quickLook = components.components.filter((component) => {
    const point = component.infoPlist.summary?.extensionPointIdentifier;
    return point === "com.apple.quicklook.preview" || point === "com.apple.quicklook.thumbnail";
  });
  return {
    appPath: garageBandAppPaths(appPath).root,
    available: quickLook.length > 0,
    count: quickLook.length,
    extensions: quickLook.map((component) => ({
      name: component.name,
      fileName: component.fileName,
      path: component.path,
      bundleIdentifier: component.infoPlist.summary?.bundleIdentifier,
      extensionPointIdentifier: component.infoPlist.summary?.extensionPointIdentifier,
      supportedContentTypes: component.infoPlist.summary?.supportedContentTypes,
      executable: component.executable
    }))
  };
}

async function quickLookInspectTarget(filePath: string, includeRaw = false) {
  const absolutePath = path.resolve(filePath);
  const info = await stat(absolutePath);
  const spotlight = await spotlightMetadata(absolutePath, [
    "kMDItemFSName",
    "kMDItemKind",
    "kMDItemContentType",
    "kMDItemContentTypeTree",
    "kMDItemDisplayName",
    "kMDItemFSContentChangeDate"
  ], includeRaw);
  const projectWindowImage = info.isDirectory() ? path.join(absolutePath, "Alternatives", "000", "WindowImage.jpg") : "";
  const projectWindowImageInfo = projectWindowImage ? await stat(projectWindowImage).catch(() => undefined) : undefined;
  const templateThumbnail = info.isDirectory() ? path.join(absolutePath, "Contents", "Resources", "template.tif") : "";
  const templateThumbnailInfo = templateThumbnail ? await stat(templateThumbnail).catch(() => undefined) : undefined;
  return {
    path: absolutePath,
    fileName: path.basename(absolutePath),
    type: info.isDirectory() ? "directory" : info.isFile() ? "file" : "other",
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    spotlight,
    knownPreviewAssets: {
      projectWindowImage: projectWindowImage
        ? {
            path: projectWindowImage,
            exists: Boolean(projectWindowImageInfo?.isFile()),
            size: projectWindowImageInfo?.size,
            modifiedAt: projectWindowImageInfo?.mtime.toISOString()
          }
        : undefined,
      templateThumbnail: templateThumbnail
        ? {
            path: templateThumbnail,
            exists: Boolean(templateThumbnailInfo?.isFile()),
            size: templateThumbnailInfo?.size,
            modifiedAt: templateThumbnailInfo?.mtime.toISOString()
          }
        : undefined
    }
  };
}

async function quickLookGeneratedFiles(outputDir: string, startedAt: number) {
  const entries = await readdir(outputDir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(outputDir, entry.name);
    const info = await stat(filePath).catch(() => undefined);
    if (!info || info.mtimeMs + 1000 < startedAt) continue;
    files.push({
      path: filePath,
      fileName: entry.name,
      size: info.size,
      modifiedAt: info.mtime.toISOString()
    });
  }
  return files.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

async function quickLookThumbnail(options: {
  filePath: string;
  outputDir?: string;
  size?: number;
  timeoutMs?: number;
  allowWrite?: boolean;
}) {
  if (!options.allowWrite) throw new Error("allowWrite=true is required because qlmanage writes generated thumbnail files to outputDir");
  const target = path.resolve(options.filePath);
  await stat(target);
  const outputDir = path.resolve(options.outputDir ?? path.join(process.cwd(), "out", "quicklook"));
  await mkdir(outputDir, { recursive: true });
  const size = String(options.size ?? 512);
  const timeout = options.timeoutMs ?? 10000;
  const startedAt = Date.now();
  const result = await execFile("/usr/bin/qlmanage", ["-t", "-s", size, "-o", outputDir, target], {
    timeout,
    maxBuffer: 4 * 1024 * 1024
  }).then(
    ({ stdout, stderr }) => ({ ok: true as const, stdout, stderr, timedOut: false }),
    (error) => ({
      ok: false as const,
      stdout: typeof (error as { stdout?: unknown }).stdout === "string" ? (error as { stdout: string }).stdout : "",
      stderr: typeof (error as { stderr?: unknown }).stderr === "string" ? (error as { stderr: string }).stderr : error instanceof Error ? error.message : String(error),
      timedOut: Boolean((error as { killed?: boolean }).killed)
    })
  );
  const files = await quickLookGeneratedFiles(outputDir, startedAt);
  return {
    target,
    outputDir,
    size: Number.parseInt(size, 10),
    timeoutMs: timeout,
    ok: result.ok && files.length > 0,
    timedOut: result.timedOut,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
    generatedFiles: files,
    note:
      result.ok && files.length > 0
        ? "Generated via qlmanage thumbnail mode. Output availability depends on the system Quick Look extension."
        : result.ok
          ? "qlmanage exited without producing a thumbnail file. GarageBand's Quick Look extension may not generate output for this package in the current macOS state."
          : "qlmanage failed or timed out. GarageBand's Quick Look extension may crash or block for some project packages on this macOS state."
  };
}

async function inspectAppleLoop(filePath: string, includeRaw = false) {
  const absolutePath = path.resolve(filePath);
  const info = await stat(absolutePath);
  if (!info.isFile()) throw new Error(`Apple Loop path is not a file: ${absolutePath}`);

  const [afinfo, mdls] = await Promise.all([
    execFile("/usr/bin/afinfo", [absolutePath], { maxBuffer: 2 * 1024 * 1024 }).then(
      ({ stdout }) => ({ ok: true as const, stdout }),
      (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
    ),
    execFile(
      "/usr/bin/mdls",
      [
        "-name",
        "kMDItemMusicalGenre",
        "-name",
        "kMDItemDurationSeconds",
        "-name",
        "kMDItemAudioSampleRate",
        "-name",
        "kMDItemAudioChannelCount",
        "-name",
        "kMDItemAudioBitRate",
        "-name",
        "kMDItemKind",
        absolutePath
      ],
      { maxBuffer: 2 * 1024 * 1024 }
    ).then(
      ({ stdout }) => ({ ok: true as const, stdout }),
      (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
    )
  ]);

  return {
    ...(await loopEntry(path.dirname(absolutePath), absolutePath)),
    path: absolutePath,
    size: info.size,
    afinfo: afinfo.ok ? parseAfinfo(afinfo.stdout) : { error: afinfo.error },
    spotlight: mdls.ok ? mdls.stdout.trim() : { error: mdls.error },
    raw: includeRaw
      ? {
          afinfo: afinfo.ok ? afinfo.stdout : undefined,
          mdls: mdls.ok ? mdls.stdout : undefined
        }
      : undefined
  };
}

async function fileEntry(root: string, absolutePath: string, type: "file" | "directory") {
  const info = await stat(absolutePath);
  return {
    relativePath: path.relative(root, absolutePath) || ".",
    path: absolutePath,
    type,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    mediaKind: type === "file" ? mediaKind(absolutePath) : undefined
  };
}

async function walkPackage(root: string, options: { maxDepth: number; limit: number }) {
  const results: Awaited<ReturnType<typeof fileEntry>>[] = [];

  async function walk(current: string, depth: number) {
    if (results.length >= options.limit || depth > options.maxDepth) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (results.length >= options.limit) return;
      const absolutePath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        results.push(await fileEntry(root, absolutePath, "directory"));
        await walk(absolutePath, depth + 1);
      } else if (entry.isFile()) {
        results.push(await fileEntry(root, absolutePath, "file"));
      }
    }
  }

  await walk(root, 1);
  return results;
}

function resolveInsidePackage(root: string, relativePath: string) {
  const resolved = path.resolve(root, relativePath);
  const rootWithSeparator = path.resolve(root) + path.sep;
  if (resolved !== path.resolve(root) && !resolved.startsWith(rootWithSeparator)) {
    throw new Error(`Path escapes GarageBand project package: ${relativePath}`);
  }
  return resolved;
}

async function readPlistAsJson(plistPath: string) {
  const { stdout } = await execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
    maxBuffer: 10 * 1024 * 1024
  });
  return JSON.parse(stdout);
}

async function maybeReadPlist(plistPath: string) {
  try {
    return { ok: true, value: await readPlistAsJson(plistPath) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function inspectProjectPackage(projectPath: string, options: { includePlists?: boolean; maxDepth?: number; limit?: number }) {
  const root = path.resolve(projectPath);
  const rootInfo = await stat(root).catch(() => undefined);
  if (!rootInfo) throw new Error(`GarageBand project package not found: ${root}`);
  if (!rootInfo.isDirectory()) throw new Error(`GarageBand project package is not a directory: ${root}`);

  const required = [
    "Alternatives",
    "Resources",
    "Resources/ProjectInformation.plist",
    "projectData"
  ];
  const requiredStatus = await Promise.all(
    required.map(async (relativePath) => {
      const absolutePath = path.join(root, relativePath);
      const info = await stat(absolutePath).catch(() => undefined);
      return {
        relativePath,
        exists: Boolean(info),
        type: info?.isDirectory() ? "directory" : info?.isFile() ? "file" : undefined,
        size: info?.size
      };
    })
  );

  const alternativesRoot = path.join(root, "Alternatives");
  const alternatives = await readdir(alternativesRoot, { withFileTypes: true }).catch(() => []);
  const alternativeSummaries = await Promise.all(
    alternatives
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const alternativeRoot = path.join(alternativesRoot, entry.name);
        const projectData = await stat(path.join(alternativeRoot, "ProjectData")).catch(() => undefined);
        const metadata = await stat(path.join(alternativeRoot, "MetaData.plist")).catch(() => undefined);
        const displayState = await stat(path.join(alternativeRoot, "DisplayState.plist")).catch(() => undefined);
        const windowImage = await stat(path.join(alternativeRoot, "WindowImage.jpg")).catch(() => undefined);
        return {
          id: entry.name,
          path: alternativeRoot,
          hasProjectData: Boolean(projectData?.isFile()),
          projectDataSize: projectData?.size,
          hasMetaData: Boolean(metadata?.isFile()),
          metadataSize: metadata?.size,
          hasDisplayState: Boolean(displayState?.isFile()),
          displayStateSize: displayState?.size,
          hasWindowImage: Boolean(windowImage?.isFile()),
          windowImageSize: windowImage?.size,
          metadata: options.includePlists && metadata?.isFile() ? await maybeReadPlist(path.join(alternativeRoot, "MetaData.plist")) : undefined,
          displayState: options.includePlists && displayState?.isFile() ? await maybeReadPlist(path.join(alternativeRoot, "DisplayState.plist")) : undefined
        };
      })
  );

  const files = await walkPackage(root, { maxDepth: options.maxDepth ?? 4, limit: options.limit ?? 500 });
  const mediaFiles = files.filter((entry) => entry.type === "file" && entry.relativePath.startsWith(`Media${path.sep}`));
  const plistFiles = files.filter((entry) => entry.type === "file" && entry.relativePath.endsWith(".plist"));
  const issues = [
    ...requiredStatus.filter((item) => !item.exists).map((item) => `Missing ${item.relativePath}`),
    ...(alternativeSummaries.length === 0 ? ["Missing Alternatives/*"] : []),
    ...alternativeSummaries.filter((item) => !item.hasProjectData).map((item) => `Alternative ${item.id} is missing ProjectData`)
  ];

  return {
    path: root,
    name: path.basename(root),
    isBandPackage: path.basename(root).toLowerCase().endsWith(".band"),
    size: rootInfo.size,
    modifiedAt: rootInfo.mtime.toISOString(),
    health: {
      ok: issues.length === 0,
      issues
    },
    required: requiredStatus,
    alternatives: alternativeSummaries,
    media: {
      count: mediaFiles.length,
      byKind: mediaFiles.reduce<Record<string, number>>((counts, entry) => {
        const kind = entry.mediaKind ?? "other";
        counts[kind] = (counts[kind] ?? 0) + 1;
        return counts;
      }, {}),
      files: mediaFiles
    },
    plists: {
      count: plistFiles.length,
      files: plistFiles,
      projectInformation:
        options.includePlists ? await maybeReadPlist(path.join(root, "Resources", "ProjectInformation.plist")) : undefined
    },
    fileCountSampled: files.length,
    truncated: files.length >= (options.limit ?? 500)
  };
}

function sha256Buffer(buffer: Buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function defaultProjectDataRelativePaths() {
  return [
    "projectData",
    "ProjectData",
    "Alternatives/000/ProjectData"
  ];
}

function projectDataPath(projectPath: string, relativePath?: string) {
  const root = path.resolve(projectPath);
  const candidates = relativePath ? [relativePath] : defaultProjectDataRelativePaths();
  return candidates.map((candidate) => resolveInsidePackage(root, candidate));
}

async function resolveProjectDataPath(projectPath: string, relativePath?: string) {
  const root = path.resolve(projectPath);
  const candidates = projectDataPath(projectPath, relativePath);
  if (!relativePath) {
    const alternativesRoot = path.join(root, "Alternatives");
    const alternatives = await readdir(alternativesRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of alternatives.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      candidates.push(path.join(alternativesRoot, entry.name, "ProjectData"));
    }
  }
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isFile()) return candidate;
  }
  throw new Error(`ProjectData file not found in ${root}`);
}

function detectProjectDataFormat(buffer: Buffer) {
  const ascii = buffer.subarray(0, Math.min(buffer.length, 128)).toString("utf8").trimStart();
  if (buffer.subarray(0, 6).toString("ascii") === "bplist") return "binary_plist";
  if (ascii.startsWith("<?xml") || ascii.startsWith("<")) return "xml";
  if (ascii.startsWith("{") || ascii.startsWith("[")) return "json";
  return "binary";
}

function classifyProjectDataText(text: string) {
  const lower = text.toLowerCase();
  if (/track|channelstrip|channel|instrument/.test(lower)) return "track";
  if (/region|take|loop|clip/.test(lower)) return "region";
  if (/tempo|time signature|timesignature|signature|keysignature|key signature/.test(lower)) return "project_settings";
  if (/plugin|plug-in|audiounit|aupreset|effect|instrument/.test(lower)) return "plugin";
  if (/automation|curve|volume|pan/.test(lower)) return "automation";
  if (/media|file|path|url|\.wav|\.aif|\.caf|\.mid|\.mov/.test(lower)) return "media";
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text)) return "uuid";
  return "other";
}

function parseProjectDataXml(text: string, limit = 1000) {
  const tagCounts: Record<string, number> = {};
  const attributeCounts: Record<string, number> = {};
  const pathCounts: Record<string, number> = {};
  const semanticCounts: Record<string, number> = {};
  const samples: Array<{ tag: string; path: string; attributes: Record<string, string>; semanticKind: string; preview: string }> = [];
  const stack: string[] = [];
  const tagRegex = /<\s*(\/)?\s*([A-Za-z_][\w:.-]*)([^>]*)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(text)) && samples.length < limit) {
    const closing = Boolean(match[1]);
    const tag = match[2];
    const attrsText = match[3] ?? "";
    if (tag.startsWith("?") || tag.startsWith("!")) continue;
    if (closing) {
      const index = stack.lastIndexOf(tag);
      if (index >= 0) stack.splice(index);
      continue;
    }
    const selfClosing = /\/\s*$/.test(attrsText);
    const attributes: Record<string, string> = {};
    for (const attr of attrsText.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g)) {
      attributes[attr[1]] = attr[2];
      attributeCounts[attr[1]] = (attributeCounts[attr[1]] ?? 0) + 1;
    }
    tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    const currentPath = [...stack, tag].join("/");
    pathCounts[currentPath] = (pathCounts[currentPath] ?? 0) + 1;
    const end = text.indexOf("<", tagRegex.lastIndex);
    const preview = text.slice(tagRegex.lastIndex, end >= 0 ? Math.min(end, tagRegex.lastIndex + 160) : tagRegex.lastIndex + 160).trim().replace(/\s+/g, " ");
    const semanticKind = classifyProjectDataText(`${tag} ${Object.keys(attributes).join(" ")} ${Object.values(attributes).join(" ")} ${preview}`);
    semanticCounts[semanticKind] = (semanticCounts[semanticKind] ?? 0) + 1;
    if (samples.length < limit) {
      samples.push({ tag, path: currentPath, attributes, semanticKind, preview });
    }
    if (!selfClosing) stack.push(tag);
  }
  const rootTag = Object.keys(tagCounts)[0];
  return {
    rootTag,
    tagCounts,
    attributeCounts,
    pathCounts,
    semanticCounts,
    sampleCount: samples.length,
    samples
  };
}

function projectDataTextSummary(text: string, limit = 1000) {
  const uuidMatches = [...new Set((text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []).slice(0, limit))];
  const mediaMatches = [...new Set((text.match(/[^"'<>\s]+\.(?:wav|aif|aiff|caf|mp3|m4a|mid|midi|mov|mp4|patch|aupreset|cst|pst)/gi) ?? []).slice(0, limit))];
  const semanticHits = ["track", "region", "tempo", "instrument", "plugin", "automation", "media", "volume", "pan", "key", "signature"].reduce<Record<string, number>>((counts, term) => {
    counts[term] = (text.match(new RegExp(term, "gi")) ?? []).length;
    return counts;
  }, {});
  return { uuidCount: uuidMatches.length, uuidSamples: uuidMatches.slice(0, 50), mediaReferenceCount: mediaMatches.length, mediaReferences: mediaMatches.slice(0, 100), semanticHits };
}

async function inspectProjectData(options: { projectPath: string; relativePath?: string; includeRaw?: boolean; limit?: number }) {
  const filePath = await resolveProjectDataPath(options.projectPath, options.relativePath);
  const info = await stat(filePath);
  const buffer = await readFile(filePath);
  const format = detectProjectDataFormat(buffer);
  const text = format === "binary" ? "" : buffer.toString("utf8");
  const parsedPlist = format === "binary_plist" || format === "xml" ? await maybeReadPlist(filePath) : undefined;
  const xml = format === "xml" ? parseProjectDataXml(text, options.limit ?? 1000) : undefined;
  return {
    projectPath: path.resolve(options.projectPath),
    relativePath: path.relative(path.resolve(options.projectPath), filePath),
    path: filePath,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
    sha256: sha256Buffer(buffer),
    format,
    header: {
      ascii: buffer.subarray(0, Math.min(buffer.length, 128)).toString("ascii").replace(/[^\x20-\x7e]/g, "."),
      hex: buffer.subarray(0, Math.min(buffer.length, 64)).toString("hex").match(/.{1,2}/g)?.join(" ")
    },
    plist: parsedPlist ? { ok: parsedPlist.ok, error: parsedPlist.ok ? undefined : parsedPlist.error } : undefined,
    xml,
    textSummary: text ? projectDataTextSummary(text, options.limit ?? 1000) : undefined,
    raw: options.includeRaw ? text.slice(0, Math.min(buffer.length, 1024 * 1024)) : undefined,
    rawTruncated: options.includeRaw ? buffer.length > 1024 * 1024 : undefined
  };
}

async function projectDataSchema(options: { projectPaths?: string[]; roots?: string[]; limit?: number }) {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  const discovered = options.projectPaths?.length
    ? { projects: options.projectPaths.map((projectPath) => ({ path: path.resolve(projectPath) })) }
    : await searchGarageBandProjects({ roots: options.roots, limit, maxDepth: 6 });
  const projects = discovered.projects.slice(0, limit);
  const aggregate = {
    tagCounts: {} as Record<string, number>,
    attributeCounts: {} as Record<string, number>,
    pathCounts: {} as Record<string, number>,
    semanticCounts: {} as Record<string, number>
  };
  const inspected = [];
  for (const project of projects) {
    try {
      const item = await inspectProjectData({ projectPath: project.path, limit: 500 });
      inspected.push({ projectPath: project.path, relativePath: item.relativePath, format: item.format, sha256: item.sha256, size: item.size, rootTag: item.xml?.rootTag });
      for (const key of Object.keys(aggregate)) {
        const source = item.xml?.[key as keyof NonNullable<typeof item.xml>] as Record<string, number> | undefined;
        if (!source) continue;
        for (const [name, count] of Object.entries(source)) {
          aggregate[key as keyof typeof aggregate][name] = (aggregate[key as keyof typeof aggregate][name] ?? 0) + count;
        }
      }
    } catch (error) {
      inspected.push({ projectPath: project.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const top = (values: Record<string, number>) => Object.entries(values).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 200).map(([name, count]) => ({ name, count }));
  return {
    inspectedCount: inspected.length,
    inspected,
    aggregate: {
      tags: top(aggregate.tagCounts),
      attributes: top(aggregate.attributeCounts),
      paths: top(aggregate.pathCounts),
      semantics: top(aggregate.semanticCounts)
    }
  };
}

async function searchProjectData(options: { projectPath: string; query: string; relativePath?: string; limit?: number }) {
  if (!options.query?.trim()) throw new Error("query is required");
  const filePath = await resolveProjectDataPath(options.projectPath, options.relativePath);
  const buffer = await readFile(filePath);
  const text = buffer.toString("utf8");
  const lines = text.split(/\r?\n/);
  const query = options.query.toLowerCase();
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const matches = [];
  for (let index = 0; index < lines.length && matches.length < limit; index += 1) {
    const line = lines[index];
    const lower = line.toLowerCase();
    if (lower.includes(query)) {
      matches.push({
        line: index + 1,
        semanticKind: classifyProjectDataText(line),
        preview: line.trim().slice(0, 500)
      });
    }
  }
  return {
    projectPath: path.resolve(options.projectPath),
    relativePath: path.relative(path.resolve(options.projectPath), filePath),
    query: options.query,
    count: matches.length,
    truncated: matches.length >= limit,
    matches
  };
}

function countDiff(before: Record<string, number> = {}, after: Record<string, number> = {}) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return names
    .map((name) => ({ name, before: before[name] ?? 0, after: after[name] ?? 0, delta: (after[name] ?? 0) - (before[name] ?? 0) }))
    .filter((item) => item.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.name.localeCompare(b.name))
    .slice(0, 200);
}

async function diffProjectData(options: { beforeProjectPath: string; afterProjectPath: string; beforeRelativePath?: string; afterRelativePath?: string; limit?: number }) {
  const before = await inspectProjectData({ projectPath: options.beforeProjectPath, relativePath: options.beforeRelativePath, limit: options.limit ?? 1000 });
  const after = await inspectProjectData({ projectPath: options.afterProjectPath, relativePath: options.afterRelativePath, limit: options.limit ?? 1000 });
  return {
    before: { projectPath: before.projectPath, relativePath: before.relativePath, sha256: before.sha256, size: before.size, format: before.format },
    after: { projectPath: after.projectPath, relativePath: after.relativePath, sha256: after.sha256, size: after.size, format: after.format },
    identical: before.sha256 === after.sha256,
    sizeDelta: after.size - before.size,
    xmlDiff: before.xml && after.xml
      ? {
          tags: countDiff(before.xml.tagCounts, after.xml.tagCounts),
          attributes: countDiff(before.xml.attributeCounts, after.xml.attributeCounts),
          paths: countDiff(before.xml.pathCounts, after.xml.pathCounts),
          semantics: countDiff(before.xml.semanticCounts, after.xml.semanticCounts)
        }
      : undefined,
    note: "Semantic diff is based on bounded XML/tag/key statistics. Use inspect/search for exact local context."
  };
}

async function extractProjectData(options: { projectPath: string; relativePath?: string; query?: string; limit?: number }) {
  const inspected = await inspectProjectData({ projectPath: options.projectPath, relativePath: options.relativePath, limit: options.limit ?? 1000 });
  const search = options.query ? await searchProjectData({ projectPath: options.projectPath, relativePath: options.relativePath, query: options.query, limit: options.limit ?? 100 }) : undefined;
  return {
    projectPath: inspected.projectPath,
    relativePath: inspected.relativePath,
    sha256: inspected.sha256,
    size: inspected.size,
    format: inspected.format,
    rootTag: inspected.xml?.rootTag,
    semanticCounts: inspected.xml?.semanticCounts,
    topTags: inspected.xml ? Object.entries(inspected.xml.tagCounts).sort((a, b) => b[1] - a[1]).slice(0, 80).map(([name, count]) => ({ name, count })) : undefined,
    textSummary: inspected.textSummary,
    search
  };
}

async function experimentalPatchProjectData(options: {
  projectPath: string;
  relativePath?: string;
  replacements?: Array<{ search: string; replace: string }>;
  targetDir?: string;
  allowExperimentalWrite?: boolean;
  openAfterPatch?: boolean;
  waitMs?: number;
}) {
  if (!options.allowExperimentalWrite) throw new Error("allowExperimentalWrite=true is required for experimental_patch");
  const sourceProject = path.resolve(options.projectPath);
  const sourceInfo = await stat(sourceProject);
  if (!sourceInfo.isDirectory()) throw new Error(`projectPath must be a .band package directory: ${sourceProject}`);
  const outRoot = path.resolve(options.targetDir ?? path.join(process.cwd(), "out"));
  await mkdir(outRoot, { recursive: true });
  const targetProject = path.join(outRoot, `experimental-projectdata-${Date.now()}-${path.basename(sourceProject)}`);
  await cp(sourceProject, targetProject, { recursive: true, force: false, errorOnExist: true });
  const copiedProjectData = await resolveProjectDataPath(targetProject, options.relativePath);
  const beforeBuffer = await readFile(copiedProjectData);
  let text = beforeBuffer.toString("utf8");
  const replacements = options.replacements ?? [];
  const applied = [];
  for (const replacement of replacements) {
    const occurrences = replacement.search ? text.split(replacement.search).length - 1 : 0;
    if (occurrences > 0) {
      text = text.split(replacement.search).join(replacement.replace);
    }
    applied.push({ search: replacement.search, replaceLength: replacement.replace.length, occurrences });
  }
  const backupPath = `${copiedProjectData}.garageband-mcp-backup`;
  await writeFile(backupPath, beforeBuffer);
  await writeFile(copiedProjectData, text);
  const after = await inspectProjectData({ projectPath: targetProject, relativePath: path.relative(targetProject, copiedProjectData), limit: 1000 });
  const packageHealth = await inspectProjectPackage(targetProject, { includePlists: false, maxDepth: 3, limit: 300 });
  const openVerification = options.openAfterPatch
    ? await nativeData(["open-file", APP_ID, targetProject]).then(
        async (opened) => ({ opened, session: await waitForProjectSession(["project", "chooser", "dialog"], options.waitMs ?? 30000) }),
        (error) => ({ error: error instanceof Error ? error.message : String(error) })
      )
    : undefined;
  return {
    sourceProject,
    targetProject,
    relativePath: path.relative(targetProject, copiedProjectData),
    backupPath,
    beforeSha256: sha256Buffer(beforeBuffer),
    afterSha256: after.sha256,
    changed: sha256Buffer(beforeBuffer) !== after.sha256,
    applied,
    after,
    packageHealth: { ok: packageHealth.health.ok, issues: packageHealth.health.issues },
    openVerification,
    note: "Experimental patch always edits a copied disposable project package and leaves the source project untouched."
  };
}

function exportExtension(format: "AAC" | "MP3" | "AIFF" | "WAVE") {
  return {
    AAC: ".m4a",
    MP3: ".mp3",
    AIFF: ".aif",
    WAVE: ".wav"
  }[format];
}

function temporaryExportBasename(target: string, format: "AAC" | "MP3" | "AIFF" | "WAVE") {
  const basename = path.basename(target);
  const extension = path.extname(basename) || exportExtension(format);
  const stem = path.basename(basename, path.extname(basename) || extension) || "garageband-export";
  return `${stem}.garageband-mcp-${Date.now()}${extension}`;
}

function projectBasename(projectPath: string) {
  const basename = path.basename(projectPath);
  return basename.toLowerCase().endsWith(".band") ? basename : `${basename}.band`;
}

function temporaryProjectBasename(projectPath: string) {
  const basename = projectBasename(projectPath);
  const stem = basename.slice(0, -".band".length) || "garageband-project";
  return `${stem}.garageband-mcp-${Date.now()}.band`;
}

async function performTrackOperation(action: "rename" | "duplicate" | "delete" | "mute_toggle" | "solo_toggle" | "input_monitoring_toggle" | "set_volume" | "set_pan", trackNumber: number, options: { name?: string; value?: number; allowDestructive?: boolean } = {}) {
  const tracks = await getVisibleTracks();
  const track = tracks.find((candidate) => candidate.number === trackNumber);
  if (!track?.path) throw new Error(`Track not found: ${trackNumber}`);
  await selectTrack(trackNumber);
  if (action === "delete" && !options.allowDestructive) throw new Error("allowDestructive=true is required for delete");

  if (action === "rename") {
    if (!options.name) throw new Error("name is required for rename");
    await nativeData(["click-menu", APP_ID], { path: ["Track", "Rename Track"] });
    await nativeData(["keystroke", APP_ID], { key: "a", modifiers: ["command"] });
    await nativeData(["paste-text", APP_ID], { text: options.name });
    await nativeData(["keystroke", APP_ID], { key: "return", modifiers: [] });
    return { action, trackNumber, name: options.name };
  }
  if (action === "duplicate") return nativeData(["click-menu", APP_ID], { path: ["Track", "New Track With Duplicate Settings"] });
  if (action === "delete") return nativeData(["click-menu", APP_ID], { path: ["Track", "Delete Track"] });

  const childIndex: Record<string, string> = {
    mute_toggle: "0",
    solo_toggle: "1",
    input_monitoring_toggle: "2",
    set_pan: "3",
    set_volume: "4"
  };
  const childPath = `${track.path}.${childIndex[action]}`;
  if (action === "set_volume" || action === "set_pan") {
    if (options.value === undefined) throw new Error("value is required for set_volume/set_pan");
    return nativeData(["ax-set-value", APP_ID], { path: childPath, value: options.value });
  }
  return nativeData(["ax-action", APP_ID], { path: childPath, action: "AXPress" });
}

async function saveProjectCopy(options: { projectPath: string; overwrite?: boolean; waitMs?: number }) {
  const target = path.resolve(options.projectPath);
  const targetInfo = await stat(target).catch(() => undefined);
  if (targetInfo && !options.overwrite) throw new Error(`Project path already exists: ${target}`);
  if (targetInfo && options.overwrite) await rm(target, { recursive: true, force: true });

  const temporaryName = temporaryProjectBasename(target);
  await mkdir(path.dirname(target), { recursive: true });
  await nativeData(["click-menu", APP_ID], { path: ["File", "Save As…"] });
  await sleepMs(800);
  const saveAsField = await findSaveAsNameField();
  await nativeData(["ax-set-value", APP_ID], { path: saveAsField.path, value: temporaryName });
  await nativeData(["ax-action", APP_ID], { titleContains: "OKButton", role: "AXButton", action: "AXPress", maxDepth: 12 });

  const home = process.env.HOME ?? "";
  const candidates = [
    path.join(path.dirname(target), temporaryName),
    home ? path.join(home, "Music", "GarageBand", temporaryName) : "",
    home ? path.join(home, "Music", temporaryName) : "",
    home ? path.join(home, "Downloads", temporaryName) : ""
  ].filter(Boolean);
  const saved = await waitForAnyPath(candidates, options.waitMs ?? 60000);
  const source = await waitForProjectPackage(saved.path, options.waitMs ?? 60000);
  if (path.resolve(source.path) !== target) {
    await cp(source.path, target, { recursive: true, force: false, errorOnExist: true });
  }
  const finalProject = await waitForProjectPackage(target, 1000);
  return { saved: finalProject, source: source.path, requestedPath: target, sourceLeftInPlace: path.resolve(source.path) !== target };
}

async function findSaveAsNameField() {
  const result = await nativeData<{
    matches: Array<{ path?: string; identifier?: string; value?: unknown; role?: string; position?: { x: number; y: number } }>;
  }>(["ax-find", APP_ID], { titleContains: "saveAsNameTextField", role: "AXTextField", maxDepth: 12, limit: 20 });
  const byIdentifier = result.matches.find((match) => match.identifier === "saveAsNameTextField" && match.path);
  if (byIdentifier?.path) return byIdentifier;

  const fallback = await nativeData<{
    matches: Array<{ path?: string; identifier?: string; value?: unknown; role?: string; position?: { x: number; y: number } }>;
  }>(["ax-find", APP_ID], { role: "AXTextField", maxDepth: 12, limit: 80 });
  const topNamedField = fallback.matches.find((match) => match.path && match.position && match.position.y < 320 && typeof match.value === "string");
  if (topNamedField?.path) return topNamedField;
  throw new Error("Save As filename field not found");
}

async function trySelectExportFormat(format: "AAC" | "MP3" | "AIFF" | "WAVE") {
  const result = await nativeData<{ matches: Array<{ path?: string; title?: string; value?: unknown }> }>(["ax-find", APP_ID], {
    titleContains: format,
    role: "AXRadioButton",
    maxDepth: 12,
    limit: 10
  });
  const match = result.matches.find((candidate) => candidate.path);
  if (!match?.path) {
    if (format === "WAVE") return { selected: format, assumedDefault: true };
    throw new Error(`Export format radio button not found: ${format}`);
  }
  await nativeData(["ax-action", APP_ID], { path: match.path, action: "AXPress" });
  return { selected: format, path: match.path };
}

async function exportSongToDisk(options: { outPath: string; format?: "AAC" | "MP3" | "AIFF" | "WAVE"; waitMs?: number }) {
  const target = path.resolve(options.outPath);
  const selectedFormat = options.format ?? "WAVE";
  const exportName = temporaryExportBasename(target, selectedFormat);
  await mkdir(path.dirname(target), { recursive: true });
  await nativeData(["click-menu", APP_ID], { path: ["Share", "Export Song to Disk…"] });
  await sleepMs(800);
  const saveAsField = await findSaveAsNameField();
  const formatSelection = await trySelectExportFormat(selectedFormat);
  await nativeData(["ax-set-value", APP_ID], { path: saveAsField.path, value: exportName });
  await nativeData(["ax-action", APP_ID], { titleContains: "Export", role: "AXButton", action: "AXPress", maxDepth: 12 });
  const home = process.env.HOME ?? "";
  const candidates = [
    target,
    path.join(path.dirname(target), exportName),
    home ? path.join(home, "Music", "GarageBand", exportName) : "",
    home ? path.join(home, "Music", exportName) : "",
    home ? path.join(home, "Downloads", exportName) : ""
  ].filter(Boolean);
  const exported = await waitForAnyFile(candidates, options.waitMs ?? 60000);
  if (path.resolve(exported.path) !== target) {
    await rename(exported.path, target);
  }
  const file = await waitForFile(target, 1000);
  return { exported: file, source: exported.path, requestedPath: target, format: selectedFormat, formatSelection, media: await inspectMediaFile(target, false) };
}

async function findControl(label: string) {
  const result = await nativeData<{ matches: Array<{ path?: string; value?: unknown; title?: string; description?: string; role?: string }> }>(
    ["ax-find", APP_ID],
    { titleContains: label, maxDepth: 6, limit: 20 }
  );
  const match = result.matches?.find(
    (candidate) =>
      (candidate.role === "AXCheckBox" || candidate.role === "AXButton") &&
      (candidate.title === label || candidate.description === label)
  );
  if (!match?.path) throw new Error(`Control not found: ${label}`);
  return match;
}

async function pressControl(label: string) {
  const control = await findControl(label);
  return nativeData(["ax-action", APP_ID], { path: control.path, action: "AXPress" });
}

async function setControlChecked(label: string, checked: boolean) {
  const control = await findControl(label);
  const current = Number(control.value ?? 0) !== 0;
  if (current !== checked) {
    await nativeData(["ax-action", APP_ID], { path: control.path, action: "AXPress" });
  }
  return { control: label, from: current, to: checked };
}

async function recordCountInCommands() {
  const menuIndex = await nativeData<{ commands: GarageBandMenuCommand[] }>(["menu-command-index", APP_ID], { maxDepth: 4 });
  return menuIndex.commands.filter((command) => command.id.startsWith("Record > Count-in > "));
}

function selectedRecordCountIn(commands: Array<{ title?: string; menuItemMark?: string }>) {
  return commands.find((command) => command.menuItemMark)?.title;
}

async function waitForRecordCountIn(label: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let commands: GarageBandMenuCommand[] = [];
  while (Date.now() <= deadline) {
    commands = await recordCountInCommands();
    if (selectedRecordCountIn(commands) === label) return commands;
    await sleepMs(300);
  }
  throw new Error(`Timed out waiting for Record > Count-in selection: ${label}`);
}

const panelCommands = {
  library: { menu: "View", label: "Library" },
  smart_controls: { menu: "View", label: "Smart Controls" },
  editor: { menu: "View", label: "Editor" },
  note_pad: { menu: "View", label: "Note Pad" },
  loop_browser: { menu: "View", label: "Loop Browser" },
  keyboard: { menu: "Window", label: "Keyboard" },
  musical_typing: { menu: "Window", label: "Musical Typing" }
} as const;

type PanelName = keyof typeof panelCommands;
const panelNames = Object.keys(panelCommands) as [PanelName, ...PanelName[]];

async function getPanelCommand(panel: PanelName) {
  const { menu, label } = panelCommands[panel];
  const menuIndex = await nativeData<{ commands: GarageBandMenuCommand[] }>(["menu-command-index", APP_ID], { maxDepth: 4 });
  const command = menuIndex.commands.find((candidate) => {
    if (!candidate.path || candidate.path[0] !== menu) return false;
    const title = candidate.title ?? candidate.path.at(-1) ?? "";
    return title === `Show ${label}` || title === `Hide ${label}`;
  });
  if (!command?.path || !command.title) {
    throw new Error(`Panel menu command not found: ${panel}`);
  }
  return { ...command, panel, visible: command.title.startsWith("Hide "), menu, label };
}

async function getPanelStatus() {
  const entries = await Promise.all(
    (Object.keys(panelCommands) as PanelName[]).map(async (panel) => {
      try {
        return await getPanelCommand(panel);
      } catch (error) {
        return { panel, available: false, error: error instanceof Error ? error.message : String(error) };
      }
    })
  );
  return Object.fromEntries(entries.map((entry) => [entry.panel, entry]));
}

async function waitForPanelVisible(panel: PanelName, visible: boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let current = await getPanelCommand(panel);
  while (Date.now() <= deadline) {
    current = await getPanelCommand(panel);
    if (current.visible === visible) return current;
    await sleepMs(300);
  }
  throw new Error(`Timed out waiting for ${panel} visible=${visible}`);
}

const mixCommandPaths = {
  show_automation: ["Mix", "Show Automation"],
  create_fade_out: ["Mix", "Create Volume Fade-Out on Main Output"],
  delete_selected_track_automation: ["Mix", "Delete All Automation on Selected Track"],
  move_track_automation_with_regions: ["Mix", "Move Track Automation with Regions"]
} as const;

type MixAction = keyof typeof mixCommandPaths;

async function getMixCommands() {
  const menuIndex = await nativeData<{ commands: GarageBandMenuCommand[] }>(["menu-command-index", APP_ID], { maxDepth: 4 });
  return Object.fromEntries(
    (Object.keys(mixCommandPaths) as MixAction[]).map((action) => {
      const wanted = mixCommandPaths[action].join(" > ");
      const command = menuIndex.commands.find((candidate) => candidate.id === wanted);
      return [action, command ?? { id: wanted, path: [...mixCommandPaths[action]], enabled: false }];
    })
  ) as Record<MixAction, GarageBandMenuCommand>;
}

const movieCommandPaths = {
  open_movie_dialog: ["File", "Movie", "Open Movie…"],
  remove_movie: ["File", "Movie", "Remove Movie"],
  export_audio_to_movie_dialog: ["File", "Movie", "Export Audio to Movie…"]
} as const;

type MovieAction = keyof typeof movieCommandPaths;

async function getMovieCommands() {
  const menuIndex = await nativeData<{ commands: GarageBandMenuCommand[] }>(["menu-command-index", APP_ID], { maxDepth: 5 });
  return Object.fromEntries(
    (Object.keys(movieCommandPaths) as MovieAction[]).map((action) => {
      const wanted = movieCommandPaths[action].join(" > ");
      const command = menuIndex.commands.find((candidate) => candidate.id === wanted);
      return [action, command ?? { id: wanted, path: [...movieCommandPaths[action]], enabled: false }];
    })
  ) as Record<MovieAction, GarageBandMenuCommand>;
}

async function getMenuCommands(maxDepth = 5) {
  const menuIndex = await nativeData<{ commands: GarageBandMenuCommand[]; count: number }>(["menu-command-index", APP_ID], { maxDepth });
  return menuIndex.commands.filter((command) => command.id && command.path?.length);
}

function commandRisk(command: GarageBandMenuCommand): CommandRisk {
  const id = command.id.toLowerCase();
  const title = (command.title ?? command.path?.at(-1) ?? "").toLowerCase();
  const reasons: string[] = [];
  const opensDialog = id.includes("…") || id.includes("...") || /\b(open|import|export|save as|preferences|settings|movie)\b/.test(id);
  const destructive = /\b(delete|remove|clear|reset|revert|close|quit|discard|cut)\b/.test(id);
  const stateChanging =
    destructive ||
    opensDialog ||
    /\b(new|save|duplicate|rename|split|join|record|play|show|hide|toggle|create|move|transpose|quantize|paste|undo|redo)\b/.test(id);

  if (opensDialog) reasons.push("may open a dialog or sheet");
  if (destructive) reasons.push(`matches destructive term in '${title || command.id}'`);
  if (stateChanging && !opensDialog && !destructive) reasons.push("changes GarageBand UI, transport, project, or selected content state");

  return { opensDialog, destructive, stateChanging, reasons };
}

function commandPaletteEntry(command: GarageBandMenuCommand) {
  const risk = commandRisk(command);
  return {
    id: command.id,
    title: command.title,
    path: command.path,
    topMenu: command.path?.[0],
    enabled: command.enabled,
    menuItemMark: command.menuItemMark,
    shortcut: command.shortcut,
    actions: command.actions,
    risk
  };
}

function comparableCommandText(value: string) {
  return value.toLowerCase().replace(/\.\.\./g, "…").replace(/\s+/g, " ").trim();
}

function filterCommands(
  commands: GarageBandMenuCommand[],
  input: { query?: string; topMenu?: string; enabledOnly?: boolean; includeRisky?: boolean; limit?: number }
) {
  const query = comparableCommandText(input.query ?? "");
  const topMenu = (input.topMenu ?? "").trim().toLowerCase();
  const includeRisky = input.includeRisky ?? true;
  const filtered = commands.filter((command) => {
    if (input.enabledOnly && command.enabled === false) return false;
    if (topMenu && command.path?.[0]?.toLowerCase() !== topMenu) return false;
    if (query && !comparableCommandText(command.id).includes(query)) return false;
    if (!includeRisky) {
      const risk = commandRisk(command);
      if (risk.opensDialog || risk.destructive) return false;
    }
    return true;
  });
  return filtered.slice(0, input.limit ?? 100).map(commandPaletteEntry);
}

function findCommandForExecution(commands: GarageBandMenuCommand[], pathOrQuery: string | string[]) {
  const normalizedPath = Array.isArray(pathOrQuery) ? pathOrQuery : normalizeMenuPath(pathOrQuery);
  const id = normalizedPath.join(" > ");
  const comparableId = comparableCommandText(id);
  const exact = commands.find((command) => comparableCommandText(command.id) === comparableId || comparableCommandText(command.path?.join(" > ") ?? "") === comparableId);
  if (exact) return { command: exact, matches: [exact] };

  if (Array.isArray(pathOrQuery)) return { matches: [] };
  const query = comparableCommandText(pathOrQuery);
  const matches = commands.filter((command) => comparableCommandText(command.id).includes(query));
  return { command: matches.length === 1 ? matches[0] : undefined, matches };
}

function xmlAttribute(tag: string, name: string) {
  const pattern = new RegExp(`${name}="([^"]*)"`);
  return pattern.exec(tag)?.[1]?.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

function summarizeSdef(xml: string) {
  const suiteMatches = [...xml.matchAll(/<suite\b[^>]*>[\s\S]*?<\/suite>/g)];
  const suites = suiteMatches.map((suiteMatch) => {
    const suiteXml = suiteMatch[0];
    const suiteOpen = /^<suite\b[^>]*>/.exec(suiteXml)?.[0] ?? "";
    const commands = [...suiteXml.matchAll(/<command\b[^>]*>/g)].map((match) => ({
      name: xmlAttribute(match[0], "name"),
      code: xmlAttribute(match[0], "code"),
      description: xmlAttribute(match[0], "description")
    }));
    const classes = [...suiteXml.matchAll(/<class\b[^>]*>/g)].map((match) => ({
      name: xmlAttribute(match[0], "name"),
      code: xmlAttribute(match[0], "code"),
      inherits: xmlAttribute(match[0], "inherits"),
      plural: xmlAttribute(match[0], "plural"),
      description: xmlAttribute(match[0], "description")
    }));
    const enumerations = [...suiteXml.matchAll(/<enumeration\b[^>]*>/g)].map((match) => ({
      name: xmlAttribute(match[0], "name"),
      code: xmlAttribute(match[0], "code")
    }));
    return {
      name: xmlAttribute(suiteOpen, "name"),
      code: xmlAttribute(suiteOpen, "code"),
      description: xmlAttribute(suiteOpen, "description"),
      hidden: xmlAttribute(suiteOpen, "hidden") === "yes",
      counts: {
        commands: commands.length,
        classes: classes.length,
        enumerations: enumerations.length
      },
      commands,
      classes,
      enumerations
    };
  });

  return {
    suites,
    counts: {
      suites: suites.length,
      commands: suites.reduce((count, suite) => count + suite.counts.commands, 0),
      classes: suites.reduce((count, suite) => count + suite.counts.classes, 0),
      enumerations: suites.reduce((count, suite) => count + suite.counts.enumerations, 0)
    },
    dawObjectModel: {
      exposesTracks: /\btrack\b/i.test(xml),
      exposesRegions: /\bregion\b/i.test(xml),
      exposesNotes: /\bnote\b/i.test(xml),
      exposesPlugins: /\bplug-?in\b/i.test(xml),
      note: "These booleans are textual probes of the scripting dictionary; false means the public AppleScript dictionary does not expose that DAW object type."
    }
  };
}

async function getAppleScriptDictionary(options: { includeRaw?: boolean }) {
  const dictionary = await nativeData<{ available: boolean; status: number; bytes: number; stderr?: string; xml?: string }>(
    ["scripting-dictionary", APP_ID],
    { includeRaw: true }
  );
  const summary = dictionary.xml ? summarizeSdef(dictionary.xml) : undefined;
  return {
    available: dictionary.available,
    status: dictionary.status,
    bytes: dictionary.bytes,
    stderr: dictionary.stderr,
    summary,
    xml: options.includeRaw ? dictionary.xml : undefined,
    note: "This is a read-only dictionary surface. It documents AppleScript support but does not execute AppleScript."
  };
}

function appleScriptString(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function runAppleScript(script: string, timeoutMs = 5000) {
  try {
    const { stdout, stderr } = await execFile("/usr/bin/osascript", ["-e", script], {
      timeout: timeoutMs,
      maxBuffer: 5 * 1024 * 1024
    });
    return {
      ok: true,
      stdout: stdout.trim(),
      stderr: stderr.trim()
    };
  } catch (error) {
    const typed = error as Error & { code?: number | string; signal?: string; stdout?: string; stderr?: string; killed?: boolean };
    return {
      ok: false,
      error: typed.message,
      code: typed.code,
      signal: typed.signal,
      timedOut: Boolean(typed.killed && typed.signal === "SIGTERM"),
      stdout: typed.stdout?.trim() ?? "",
      stderr: typed.stderr?.trim() ?? ""
    };
  }
}

function splitAppleScriptRows(stdout: string) {
  if (!stdout.trim()) return [];
  return stdout
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((parts) => parts.some((part) => part.length > 0));
}

async function runGarageBandAppleScript(input: {
  action: string;
  script?: string;
  filePath?: string;
  timeoutMs?: number;
  allowDialog?: boolean;
  allowDestructive?: boolean;
  allowArbitraryScript?: boolean;
}) {
  const timeoutMs = input.timeoutMs ?? 5000;
  let script = "";
  let parser: (stdout: string) => unknown = (stdout) => ({ stdout });
  let risk: CommandRisk = { opensDialog: false, destructive: false, stateChanging: false, reasons: [] };

  if (input.action === "app_properties") {
    script = `tell application id ${appleScriptString(APP_ID)} to return (name as text) & "\t" & (version as text) & "\t" & (frontmost as text)`;
    parser = (stdout) => {
      const [name, version, frontmost] = splitAppleScriptRows(stdout)[0] ?? [];
      return { name, version, frontmost: frontmost === "true" };
    };
  } else if (input.action === "document_count") {
    script = `tell application id ${appleScriptString(APP_ID)} to count documents`;
    parser = (stdout) => ({ count: Number.parseInt(stdout, 10) });
  } else if (input.action === "list_documents") {
    script = [
      `tell application id ${appleScriptString(APP_ID)}`,
      `set output to ""`,
      `repeat with d in documents`,
      `set output to output & (name of d as text) & "\t" & (path of d as text) & "\t" & (modified of d as text) & "\n"`,
      `end repeat`,
      `return output`,
      `end tell`
    ].join("\n");
    parser = (stdout) => ({
      documents: splitAppleScriptRows(stdout).map(([name, filePath, modified]) => ({ name, path: filePath, modified: modified === "true" }))
    });
  } else if (input.action === "list_windows") {
    script = [
      `tell application id ${appleScriptString(APP_ID)}`,
      `set output to ""`,
      `repeat with w in windows`,
      `set output to output & (id of w as text) & "\t" & (name of w as text) & "\t" & (visible of w as text) & "\t" & (index of w as text) & "\n"`,
      `end repeat`,
      `return output`,
      `end tell`
    ].join("\n");
    parser = (stdout) => ({
      windows: splitAppleScriptRows(stdout).map(([id, name, visible, index]) => ({
        id: Number.parseInt(id, 10),
        name,
        visible: visible === "true",
        index: Number.parseInt(index, 10)
      }))
    });
  } else if (input.action === "open_file") {
    if (!input.filePath) throw new Error("filePath is required for open_file");
    if (!input.allowDialog) throw new Error("allowDialog=true is required for AppleScript open_file");
    const resolved = path.resolve(input.filePath);
    script = `tell application id ${appleScriptString(APP_ID)} to open POSIX file ${appleScriptString(resolved)}`;
    risk = { opensDialog: true, destructive: false, stateChanging: true, reasons: ["opens a file and may show GarageBand dialogs"] };
    parser = (stdout) => ({ opened: resolved, stdout });
  } else if (input.action === "save_front_document") {
    if (!input.allowDestructive) throw new Error("allowDestructive=true is required for AppleScript save_front_document");
    script = `tell application id ${appleScriptString(APP_ID)} to save front document`;
    risk = { opensDialog: false, destructive: true, stateChanging: true, reasons: ["writes current project document"] };
  } else if (input.action === "close_front_document") {
    if (!input.allowDestructive) throw new Error("allowDestructive=true is required for AppleScript close_front_document");
    script = `tell application id ${appleScriptString(APP_ID)} to close front document saving ask`;
    risk = { opensDialog: true, destructive: true, stateChanging: true, reasons: ["closes current project document and may ask to save"] };
  } else if (input.action === "quit") {
    if (!input.allowDestructive) throw new Error("allowDestructive=true is required for AppleScript quit");
    script = `tell application id ${appleScriptString(APP_ID)} to quit saving ask`;
    risk = { opensDialog: true, destructive: true, stateChanging: true, reasons: ["quits GarageBand and may ask to save"] };
  } else if (input.action === "run_script") {
    if (!input.allowArbitraryScript) throw new Error("allowArbitraryScript=true is required for AppleScript run_script");
    if (!input.script) throw new Error("script is required for run_script");
    script = input.script;
    risk = { opensDialog: true, destructive: true, stateChanging: true, reasons: ["arbitrary AppleScript can read, write, open dialogs, or control applications"] };
  } else {
    throw new Error(`Unsupported AppleScript action: ${input.action}`);
  }

  const result = await runAppleScript(script, timeoutMs);
  return {
    action: input.action,
    risk,
    script,
    result,
    parsed: result.ok ? parser(result.stdout) : undefined
  };
}

function summarizeCommands(commands: GarageBandMenuCommand[]) {
  const entries = commands.map(commandPaletteEntry);
  const topMenus = entries.reduce<Record<string, { total: number; enabled: number; dialogs: number; destructive: number }>>((summary, entry) => {
    const key = entry.topMenu ?? "(unknown)";
    summary[key] ??= { total: 0, enabled: 0, dialogs: 0, destructive: 0 };
    summary[key].total += 1;
    if (entry.enabled) summary[key].enabled += 1;
    if (entry.risk.opensDialog) summary[key].dialogs += 1;
    if (entry.risk.destructive) summary[key].destructive += 1;
    return summary;
  }, {});
  return {
    count: entries.length,
    enabled: entries.filter((entry) => entry.enabled).length,
    disabled: entries.filter((entry) => entry.enabled === false).length,
    dialogs: entries.filter((entry) => entry.risk.opensDialog).length,
    destructive: entries.filter((entry) => entry.risk.destructive).length,
    topMenus
  };
}

function garageBandCapabilityEntries() {
  return [
    { area: "ui", name: "Accessibility tree/action/value/focus", status: "direct_tool", tools: ["garageband_ax_snapshot", "garageband_ax_find", "garageband_ax_action", "garageband_ax_set_value", "garageband_ax_focus"] },
    { area: "ui", name: "Menus and guarded command execution", status: "direct_tool", tools: ["garageband_menu_command_index", "garageband_command_palette", "garageband_execute_menu_command"] },
    { area: "ui", name: "Track creation all four types", status: "direct_tool", tools: ["garageband_new_track", "garageband_track_workflow"] },
    { area: "ui", name: "Visible track select/rename/delete/mute/solo/monitor/volume/pan", status: "direct_tool", tools: ["garageband_tracks", "garageband_track_operation", "garageband_mix_workflow"] },
    { area: "ui", name: "Visible region select/split/join/delete/move/resize/loop/quantize", status: "recipe", tools: ["garageband_regions", "garageband_region_workflow"], note: "Move/resize/loop remain coordinate/menu recipes when AX does not expose stable region handles." },
    { area: "ui", name: "Panels Smart Controls/Editor/Piano Roll/Keyboard/Musical Typing", status: "direct_tool", tools: ["garageband_view_options", "garageband_panel_workflow"] },
    { area: "file", name: "Project templates/discovery/package inspection", status: "direct_tool", tools: ["garageband_project_templates", "garageband_project_discovery", "garageband_project_package"] },
    { area: "file", name: "Private projectData reverse engineering", status: "direct_tool", tools: ["garageband_projectdata"] },
    { area: "file", name: "Experimental projectData copy patching", status: "experimental", tools: ["garageband_projectdata"], note: "Requires allowExperimentalWrite and writes only disposable copies." },
    { area: "file", name: "User state, preferences, shared file lists", status: "direct_tool", tools: ["garageband_user_state", "garageband_preferences"] },
    { area: "file", name: "Loops, loop database, sound library, patches", status: "direct_tool", tools: ["garageband_loop_library", "garageband_loop_database", "garageband_sound_library", "garageband_patch_library"] },
    { area: "file", name: "Importable media preflight and import workflow", status: "direct_tool", tools: ["garageband_media_file", "garageband_import_workflow"] },
    { area: "audio_midi", name: "CoreMIDI topology/live send/MIDI take/SMF generation", status: "direct_tool", tools: ["garageband_midi_topology", "garageband_send_midi", "garageband_record_midi_take", "garageband_create_midi_file"] },
    { area: "audio_midi", name: "CoreAudio devices and Audio Units", status: "direct_tool", tools: ["garageband_audio_devices", "garageband_audio_units"] },
    { area: "export", name: "WAVE/AAC/MP3/AIFF export with media validation", status: "direct_tool", tools: ["garageband_project_file", "garageband_export_workflow"] },
    { area: "control_surface", name: "Logic Remote/iControl bundled control paths", status: "direct_tool", tools: ["garageband_control_surfaces"] },
    { area: "app_reverse", name: "Bundle, NIB, localized strings, assets, help, key commands", status: "direct_tool", tools: ["garageband_app_bundle", "garageband_nib_resources", "garageband_localized_resources", "garageband_asset_catalogs", "garageband_help_resources", "garageband_key_commands"] },
    { area: "private_api", name: "Native DAW object model for arbitrary notes/plugins/automation curves", status: "unavailable", tools: ["garageband_ax_snapshot", "garageband_command_palette", "garageband_projectdata"], note: "GarageBand does not publish this API; coverage is via UI recipes, projectData read/diff, MIDI, and files." }
  ];
}

function workflowRecipes() {
  return [
    { name: "Create each track type", tool: "garageband_track_workflow", steps: ["open/create disposable project", "create_type", "verify track list and screenshot/AX"] },
    { name: "Open existing project", tool: "garageband_project_workflow", steps: ["preflight project package", "open_project", "wait_for_project"] },
    { name: "Import MIDI/audio/loop/movie", tool: "garageband_import_workflow", steps: ["preflight media and LaunchServices", "open/import file", "compare visible regions/session"] },
    { name: "Region editing", tool: "garageband_region_workflow", steps: ["list/select visible region", "split/join/delete via menu", "move/resize/loop/quantize recipe when direct AX is unavailable"] },
    { name: "Mix controls", tool: "garageband_mix_workflow", steps: ["select track", "toggle mute/solo/input monitoring", "set pan/volume", "read back AX evidence"] },
    { name: "Panel verification", tool: "garageband_panel_workflow", steps: ["show panel", "collect AX summary", "capture screenshot when allowed"] },
    { name: "Export validation", tool: "garageband_export_workflow", steps: ["export selected format", "wait for file", "inspect media metadata"] },
    { name: "ProjectData diff", tool: "garageband_projectdata", steps: ["inspect before/after", "diff tag/key/semantic counts", "search exact terms"] }
  ];
}

async function getCapabilityMap(action: z.infer<typeof capabilityMapActionSchema> = "summary") {
  const entries = garageBandCapabilityEntries();
  const byStatus = entries.reduce<Record<string, number>>((counts, entry) => {
    counts[entry.status] = (counts[entry.status] ?? 0) + 1;
    return counts;
  }, {});
  const byArea = entries.reduce<Record<string, number>>((counts, entry) => {
    counts[entry.area] = (counts[entry.area] ?? 0) + 1;
    return counts;
  }, {});
  const recipes = workflowRecipes();
  const unavailable = entries.filter((entry) => entry.status === "unavailable");
  const unfinished = entries.filter((entry) => entry.status === "recipe" || entry.status === "experimental" || entry.status === "unavailable");
  if (action === "surfaces") return { count: entries.length, byStatus, byArea, entries };
  if (action === "recipes") return { count: recipes.length, recipes };
  if (action === "unfinished") return { count: unfinished.length, unfinished };
  return {
    count: entries.length,
    byStatus,
    byArea,
    unfinishedCount: unfinished.length,
    directToolCount: byStatus.direct_tool ?? 0,
    recipeCount: byStatus.recipe ?? 0,
    experimentalCount: byStatus.experimental ?? 0,
    unavailableCount: unavailable.length,
    unavailable,
    recipes
  };
}

function executableRecipe(name: string, steps: Array<Record<string, unknown> | string>, note?: string) {
  return { name, executable: true, steps, note };
}

async function trackWorkflow(options: { action: string; trackType?: z.infer<typeof workflowTrackTypeSchema>; trackNumber?: number; allowDestructive?: boolean }) {
  if (options.action === "status") {
    return { session: await getProjectSessionStatus(), tracks: await getVisibleTracks().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })) };
  }
  if (options.action === "create_type") {
    if (!options.trackType) throw new Error("trackType is required for create_type");
    await nativeData(["click-menu", APP_ID], { path: ["Track", "New Track…"] });
    await sleepMs(500);
    const labels: Record<z.infer<typeof workflowTrackTypeSchema>, string> = {
      software_instrument: "Software Instrument",
      drummer: "Drummer",
      audio_mic_line: "Mic or Line",
      audio_guitar_bass: "Guitar or Bass"
    };
    const selected = await nativeData(["ax-action", APP_ID], { titleContains: labels[options.trackType], role: "AXRadioButton", action: "AXPress", maxDepth: 10 });
    const created = await nativeData(["ax-action", APP_ID], { titleContains: "Create", role: "AXButton", action: "AXPress", maxDepth: 10 });
    await sleepMs(800);
    return { action: options.action, trackType: options.trackType, selected, created, tracks: await getVisibleTracks() };
  }
  if (options.action === "verify_controls") {
    const trackNumber = options.trackNumber ?? 1;
    const selected = await selectTrack(trackNumber);
    const before = await getVisibleTracks();
    const operations = [];
    for (const action of ["mute_toggle", "solo_toggle"] as const) {
      operations.push({ action, first: await performTrackOperation(action, trackNumber), restore: await performTrackOperation(action, trackNumber) });
    }
    const setPan = await performTrackOperation("set_pan", trackNumber, { value: 64 }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
    const setVolume = await performTrackOperation("set_volume", trackNumber, { value: 180 }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
    const inputMonitoring = await performTrackOperation("input_monitoring_toggle", trackNumber).then(
      async (first) => ({ first, restore: await performTrackOperation("input_monitoring_toggle", trackNumber) }),
      (error) => ({ error: error instanceof Error ? error.message : String(error) })
    );
    return { trackNumber, selected, before, operations, setPan, setVolume, inputMonitoring, after: await getVisibleTracks() };
  }
  if (options.action === "delete_selected") {
    const trackNumber = options.trackNumber ?? 1;
    return performTrackOperation("delete", trackNumber, { allowDestructive: options.allowDestructive });
  }
  return executableRecipe("Track type verification", [
    { tool: "garageband_project_templates", action: "instantiate", allowWrite: true },
    { tool: "garageband_open_file" },
    { tool: "garageband_track_workflow", action: "create_type", trackTypes: ["software_instrument", "drummer", "audio_mic_line", "audio_guitar_bass"] },
    { tool: "garageband_track_workflow", action: "verify_controls" },
    { tool: "garageband_screenshot" }
  ]);
}

async function importWorkflow(options: { action: string; filePath?: string; projectPath?: string; allowDialog?: boolean; waitMs?: number }) {
  if (options.action === "recipe") {
    return executableRecipe("Import MIDI/audio/loop/movie into GarageBand", [
      { tool: "garageband_media_file", action: "inspect", filePath: "<file>" },
      { tool: "garageband_launch_services", action: "inspect_file", filePath: "<file>" },
      { tool: "garageband_project_workflow", action: "open_project", projectPath: "<project>" },
      { tool: "garageband_open_file", filePath: "<file>" },
      { tool: "garageband_regions", action: "list" }
    ], "GarageBand may import some media into the front project and may open others as documents depending on type and current UI state.");
  }
  if (!options.filePath) throw new Error("filePath is required");
  const filePath = path.resolve(options.filePath);
  const preflight = {
    media: await inspectMediaFile(filePath, false).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    launchServices: await inspectLaunchServicesFile(filePath).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    spotlight: await spotlightMetadata(filePath, defaultSpotlightAttributes, false).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))
  };
  if (options.action === "preflight") return { filePath, preflight };
  const project = options.projectPath ? await nativeData(["open-file", APP_ID, path.resolve(options.projectPath)]) : undefined;
  if (project) await waitForProjectSession(["project", "dialog", "chooser"], options.waitMs ?? 30000);
  const beforeRegions = await getVisibleRegions().catch(() => []);
  const opened = await nativeData(["open-file", APP_ID, filePath]);
  await sleepMs(1000);
  return {
    filePath,
    project,
    preflight,
    opened,
    beforeRegions,
    afterRegions: await getVisibleRegions().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    session: await getProjectSessionStatus()
  };
}

async function regionWorkflow(options: { action: string; index?: number; nameContains?: string; allowDestructive?: boolean }) {
  if (options.action === "status" || options.action === "list") return { regions: await getVisibleRegions(options.nameContains ?? ""), recipes: workflowRecipes().filter((recipe) => recipe.name === "Region editing") };
  if (options.action === "recipe") {
    return executableRecipe("Region editing fallback recipes", [
      { direct: "select", tool: "garageband_region_workflow", action: "select", index: 1 },
      { direct: "split", menu: ["Edit", "Split Regions at Playhead"] },
      { direct: "join", menu: ["Edit", "Join Regions"] },
      { direct: "delete", key: "delete", guard: "allowDestructive" },
      { recipe: "move", action: "drag selected region horizontally by measured AX bounds" },
      { recipe: "resize", action: "drag selected region edge; verify by screenshot/AX region bounds" },
      { recipe: "loop", action: "use Region/Loop menu or option-drag edge where exposed" },
      { recipe: "quantize", action: "open Editor/Piano Roll and use Quantize menu/control when enabled" }
    ]);
  }
  if (options.action === "select") {
    const regions = await getVisibleRegions(options.nameContains ?? "");
    const region = options.index ? regions[options.index - 1] : regions[0];
    if (!region?.path) throw new Error("Region not found");
    return { selected: region, native: await nativeData(["ax-action", APP_ID], { path: region.path, action: "AXPress" }) };
  }
  if (options.action === "delete_selected" && !options.allowDestructive) throw new Error("allowDestructive=true is required for delete_selected");
  const menuByAction: Record<string, string[]> = {
    split_at_playhead: ["Edit", "Split Regions at Playhead"],
    join_selected: ["Edit", "Join Regions"]
  };
  if (options.action === "delete_selected") return { deleted: await nativeData(["keystroke", APP_ID], { key: "delete", modifiers: [] }), after: await getVisibleRegions().catch(() => []) };
  const pathForMenu = menuByAction[options.action];
  if (!pathForMenu) return regionWorkflow({ action: "recipe" });
  return { action: options.action, performed: await nativeData(["click-menu", APP_ID], { path: pathForMenu }), after: await getVisibleRegions().catch(() => []) };
}

async function mixWorkflow(options: { action: string; trackNumber?: number; value?: number; allowDestructive?: boolean }) {
  if (options.action === "status") return { mix: await getMixCommands(), tracks: await getVisibleTracks().catch(() => []) };
  if (options.action === "verify_track_controls") return trackWorkflow({ action: "verify_controls", trackNumber: options.trackNumber ?? 1 });
  const map: Record<string, Parameters<typeof performTrackOperation>[0]> = {
    mute_toggle: "mute_toggle",
    solo_toggle: "solo_toggle",
    input_monitoring_toggle: "input_monitoring_toggle",
    set_volume: "set_volume",
    set_pan: "set_pan"
  };
  const action = map[options.action];
  if (!action) return { recipe: executableRecipe("Mix controls", [{ tool: "garageband_track_operation" }, { tool: "garageband_mix_options" }]) };
  return performTrackOperation(action, options.trackNumber ?? 1, { value: options.value, allowDestructive: options.allowDestructive });
}

async function panelWorkflow(options: { action: string; panel?: PanelName; screenshotPath?: string }) {
  if (options.action === "status") return getPanelStatus();
  if (options.action === "recipe") return executableRecipe("Panel visual verification", [{ tool: "garageband_view_options", action: "show" }, { tool: "garageband_ax_snapshot", maxDepth: 8 }, { tool: "garageband_screenshot" }]);
  if (!options.panel) throw new Error("panel is required");
  const before = await getPanelStatus();
  const command = await getPanelCommand(options.panel);
  if (!command.visible) await nativeData(["click-menu", APP_ID], { path: command.path });
  const after = await waitForPanelVisible(options.panel, true).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
  const ax = await nativeData(["ax-snapshot", APP_ID, "8"]).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
  const screenshot = options.screenshotPath
    ? await nativeData(["screenshot", APP_ID], { outPath: path.resolve(options.screenshotPath) }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))
    : undefined;
  return { panel: options.panel, before, after, axNodeCount: countAXNodes(ax), topChildren: topAXChildren(ax), screenshot };
}

async function exportWorkflow(options: { action: string; outDir?: string; outPath?: string; format?: "AAC" | "MP3" | "AIFF" | "WAVE"; waitMs?: number }) {
  if (options.action === "status") return (await nativeData<{ commands: GarageBandMenuCommand[] }>(["menu-command-index", APP_ID], { maxDepth: 3 })).commands.filter((command) => command.id.startsWith("Share >"));
  if (options.action === "recipe") return executableRecipe("Export and validate", [{ tool: "garageband_export_workflow", action: "export_format" }, { validate: "garageband_media_file inspect + afinfo/mdls" }]);
  if (options.action === "export_all") {
    const outDir = path.resolve(options.outDir ?? path.join(process.cwd(), "out", `exports-${Date.now()}`));
    await mkdir(outDir, { recursive: true });
    const results = [];
    for (const format of ["WAVE", "AIFF", "MP3", "AAC"] as const) {
      results.push(await exportSongToDisk({ outPath: path.join(outDir, `garageband-export-${format.toLowerCase()}${exportExtension(format)}`), format, waitMs: options.waitMs }));
    }
    return { outDir, count: results.length, results };
  }
  const format = options.format ?? "WAVE";
  const outPath = options.outPath ?? path.join(process.cwd(), "out", `garageband-export-${Date.now()}${exportExtension(format)}`);
  return exportSongToDisk({ outPath, format, waitMs: options.waitMs });
}

async function projectWorkflow(options: { action: string; projectPath?: string; overwrite?: boolean; waitMs?: number; allowDestructive?: boolean }) {
  if (options.action === "status") return getProjectSessionStatus();
  if (options.action === "recipe") return executableRecipe("Project open/save/reopen", [{ tool: "garageband_project_discovery" }, { tool: "garageband_open_file" }, { tool: "garageband_project_file", action: "save_as" }, { tool: "garageband_open_file", note: "reopen target copy if active document must switch" }]);
  if ((options.action === "open_project" || options.action === "reopen") && options.projectPath) {
    const opened = await nativeData(["open-file", APP_ID, path.resolve(options.projectPath)]);
    return { opened, session: await waitForProjectSession(["project", "dialog", "chooser"], options.waitMs ?? 30000) };
  }
  if (options.action === "save_copy" || options.action === "save_copy_and_reopen") {
    if (!options.projectPath) throw new Error("projectPath is required");
    const saved = await saveProjectCopy({ projectPath: options.projectPath, overwrite: options.overwrite, waitMs: options.waitMs });
    const reopened = options.action === "save_copy_and_reopen" ? await nativeData(["open-file", APP_ID, saved.requestedPath]) : undefined;
    const session = reopened ? await waitForProjectSession(["project", "dialog", "chooser"], options.waitMs ?? 30000) : undefined;
    return { saved, reopened, session };
  }
  if (options.action === "close_front_document") {
    if (!options.allowDestructive) throw new Error("allowDestructive=true is required for close_front_document");
    return runGarageBandAppleScript({ action: "close_front_document", allowDestructive: true, timeoutMs: options.waitMs });
  }
  if (options.action === "relaunch") {
    const terminated = await nativeData(["terminate", APP_ID], { allowTerminate: true, waitMs: options.waitMs ?? 10000 }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
    const launched = await nativeData(["launch", APP_ID]);
    return { terminated, launched, session: await waitForProjectSession(["project", "chooser", "no_window", "menu_bar_only"], options.waitMs ?? 30000) };
  }
  throw new Error(`Unsupported project workflow action: ${options.action}`);
}

async function getInterfaceAudit(options: { includeSession?: boolean; includeMenuSummary?: boolean; maxDepth?: number }) {
  const [appInfo, axTrust, midi, session, commands] = await Promise.all([
    safeNativeData(["app-info", APP_ID]),
    safeNativeData<{ trusted: boolean }>(["ax-is-trusted"]),
    safeNativeData<{ destinations: Array<{ index: number; name: string }> }>(["midi-destinations"]),
    options.includeSession === false ? Promise.resolve(undefined) : getProjectSessionStatus(),
    options.includeMenuSummary === false ? Promise.resolve(undefined) : getMenuCommands(options.maxDepth ?? 5).then(
      (value) => ({ ok: true as const, data: value }),
      (error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) })
    )
  ]);

  const menuSummary = commands ? (commands.ok ? summarizeCommands(commands.data) : { error: commands.error }) : undefined;
  const app = appInfo.ok ? appInfo.data : { error: appInfo.error };
  const accessibility = axTrust.ok ? axTrust.data : { trusted: false, error: axTrust.error };
  const midiDestinations = midi.ok ? midi.data.destinations : [];
  const capabilityMap = await getCapabilityMap("summary");
  const [
    loopRoots,
    soundRoots,
    patchLibrary,
    projectRoots,
    projectTemplates,
    loopDatabase,
    appBundle,
    musicAppResources,
    assetCatalogs,
    launchServices,
    bundledComponents,
    controlSurfaces,
    security,
    spotlight,
    quickLook,
    helpResources,
    nibResources,
    preferences,
    userState,
    localizedResources,
    keyCommandProfiles,
    touchBarAssignments
  ] = await Promise.all([
    appleLoopRoots(),
    soundLibraryRoots(),
    patchLibraryStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    projectDiscoveryRoots(),
    listProjectTemplates({ limit: 20 }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    loopsDatabaseInfo(),
    appBundleInfo().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    musicAppResourcesStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    assetCatalogsStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    launchServicesStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    listBundledComponents({ limit: 500 }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    controlSurfacesStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    securityProfile({}).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    spotlightImporters().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    quickLookExtensions().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    helpResourcesStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    nibResourcesStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    discoverPreferenceFiles({ limit: 100 }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    userStateStatus().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    localizedResourceLocales().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    listKeyCommandProfiles().catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
    inspectTouchBarAssignments({}).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))
  ]);

  return {
    app,
    permissions: {
      accessibility,
      screenRecording: "not directly queryable; verify with garageband_screenshot",
      automationAppleEvents: appInfo.ok ? (appInfo.data as { appleEventsAuthorization?: unknown }).appleEventsAuthorization : undefined
    },
    controlPlanes: {
      nsWorkspace: {
        available: appInfo.ok,
        tools: ["garageband_launch", "garageband_open_file", "garageband_project_session"]
      },
      accessibility: {
        available: axTrust.ok && axTrust.data.trusted,
        tools: [
          "garageband_ui_inventory",
          "garageband_ax_snapshot",
          "garageband_ax_find",
          "garageband_ax_wait",
          "garageband_ax_describe",
          "garageband_ax_action",
          "garageband_ax_set_value",
          "garageband_ax_focus"
        ]
      },
      menuCommands: {
        available: commands ? commands.ok : undefined,
        summary: menuSummary,
        tools: ["garageband_command_palette", "garageband_menu_command_index", "garageband_execute_menu_command", "garageband_click_menu"]
      },
      coreGraphicsInput: {
        available: true,
        tools: ["garageband_keystroke", "garageband_type_text", "garageband_paste_text", "garageband_mouse_click", "garageband_mouse_drag", "garageband_scroll"]
      },
      coreGraphicsWindowing: {
        available: true,
        tools: ["garageband_visual_state", "garageband_windows", "garageband_screenshot"]
      },
      coreMidi: {
        available: midi.ok,
        destinationCount: midiDestinations.length,
        destinations: midiDestinations,
        tools: ["garageband_midi_topology", "garageband_midi_destinations", "garageband_send_midi", "garageband_record_midi_take"]
      },
      coreAudioDevices: {
        available: true,
        tools: ["garageband_audio_devices"],
        note: "Read-only CoreAudio input/output device discovery. Changing GarageBand audio preferences still happens through GarageBand UI or system settings."
      },
      audioUnits: {
        available: true,
        tools: ["garageband_audio_units"],
        note: "Enumerates installed macOS AudioUnit components; GarageBand plug-in insertion and parameter editing still happen through GarageBand UI surfaces."
      },
      appleLoops: {
        available: loopRoots.some((root) => root.exists),
        roots: loopRoots,
        tools: ["garageband_loop_library"],
        note: "Read-only discovery of Apple Loops filesystem libraries. Importing or arranging loops still happens through GarageBand UI/open-file surfaces."
      },
      soundLibrary: {
        available: soundRoots.some((root) => root.exists),
        roots: soundRoots,
        tools: ["garageband_sound_library"],
        note: "Read-only discovery of GarageBand/Logic sound library resources: samples, sampler instruments, presets, lessons, chord trainers, databases, tag pools, and plists."
      },
      patchLibrary: {
        available: "totalCount" in patchLibrary ? patchLibrary.totalCount > 0 : false,
        summary: patchLibrary,
        tools: ["garageband_patch_library"],
        note: "Read-only semantic discovery and inspection of GarageBand/Logic .patch packages, channel strips, plug-in settings, and AudioUnit presets."
      },
      loopDatabase: {
        available: loopDatabase.exists,
        database: loopDatabase,
        tools: ["garageband_loop_database"],
        note: "Read-only SQLite access to the local Audio Music Apps LoopsDatabaseV10.db index used by GarageBand/Logic loop browsers."
      },
      appBundle: {
        available: "exists" in appBundle ? appBundle.exists : false,
        app: "identity" in appBundle ? { path: appBundle.path, identity: appBundle.identity, capabilities: appBundle.capabilities } : appBundle,
        tools: ["garageband_app_bundle"],
        note: "Read-only inspection of GarageBand.app Info.plist capabilities, document/UTI declarations, executable metadata, and bundled resources."
      },
      musicAppResources: {
        available: "frameworkCount" in musicAppResources ? musicAppResources.frameworkCount > 0 : false,
        summary: musicAppResources,
        tools: ["garageband_music_app_resources"],
        note: "Read-only inspection of GarageBand's bundled Apple Music Apps resource frameworks: MAResources, MAResourcesGB, and MAResourcesPlugInsShared mappings and UI/music asset files."
      },
      assetCatalogs: {
        available: "count" in assetCatalogs ? assetCatalogs.count > 0 : false,
        summary: assetCatalogs,
        tools: ["garageband_asset_catalogs"],
        note: "Read-only discovery and assetutil parsing of compiled CoreUI .car asset catalogs embedded in GarageBand.app and bundled frameworks."
      },
      launchServices: {
        available: "lsregister" in launchServices ? launchServices.lsregister.exists : false,
        summary: launchServices,
        tools: ["garageband_launch_services"],
        note: "Read-only LaunchServices registration and file-association inspection for GarageBand document types, UTIs, extensions, and claims."
      },
      bundledComponents: {
        available: "count" in bundledComponents ? bundledComponents.count > 0 : false,
        summary: "byKind" in bundledComponents ? { count: bundledComponents.count, byKind: bundledComponents.byKind, roots: bundledComponents.roots } : bundledComponents,
        tools: ["garageband_bundled_components"],
        note: "Read-only inspection of GarageBand.app bundled frameworks, MIDI device plug-ins, QuickLook/Thumbnail extensions, and Spotlight importers."
      },
      controlSurfaces: {
        available: "count" in controlSurfaces ? controlSurfaces.count > 0 : false,
        summary: controlSurfaces,
        tools: ["garageband_control_surfaces"],
        note: "Read-only inspection of GarageBand bundled MIDI Device Plug-ins/control surfaces such as Logic Remote and iControl."
      },
      userState: {
        available: "existingRootCount" in userState ? userState.existingRootCount > 0 : false,
        summary: userState,
        tools: ["garageband_user_state"],
        note: "Read-only discovery and inspection of GarageBand user-state roots such as sandbox containers, Audio Music Apps, user projects, preferences, caches, saved state, logs, and shared file lists."
      },
      securityProfile: {
        available: !("error" in security),
        summary:
          "entitlements" in security
            ? {
                signature: "parsed" in security.signature ? security.signature.parsed : security.signature,
                entitlements: "summary" in security.entitlements ? security.entitlements.summary : security.entitlements,
                privacyUsageDescriptionKeys: Object.keys(security.privacyUsageDescriptions ?? {})
              }
            : security,
        tools: ["garageband_security_profile"],
        note: "Read-only code-signing, entitlement, privacy usage-description, iCloud-container, and extended-attribute inspection."
      },
      spotlight: {
        available: "available" in spotlight ? spotlight.available : false,
        summary: spotlight,
        tools: ["garageband_spotlight"],
        note: "Read-only Spotlight importer, mdfind search, and mdls metadata inspection for GarageBand projects, lessons, templates, Logic projects, audio, and movie assets."
      },
      quickLook: {
        available: "available" in quickLook ? quickLook.available : false,
        summary: quickLook,
        tools: ["garageband_quicklook"],
        note: "Read-only Quick Look extension discovery and guarded qlmanage thumbnail generation for GarageBand project previews."
      },
      helpResources: {
        available: "localeCount" in helpResources ? helpResources.localeCount > 0 : false,
        summary: helpResources,
        tools: ["garageband_help_resources"],
        note: "Read-only search and parsing of GarageBand bundled Help menu, Quick Help, overlay help, What's New, and local HTML help resources."
      },
      nibResources: {
        available: "nibCount" in nibResources ? nibResources.nibCount > 0 : false,
        summary: nibResources,
        tools: ["garageband_nib_resources"],
        note: "Read-only listing, search, and printable-string inspection of GarageBand compiled .nib UI resources for dialogs, preferences, editors, lesson views, export/share sheets, and panels."
      },
      userPreferences: {
        available: "count" in preferences ? preferences.count > 0 : false,
        summary: "files" in preferences ? { count: preferences.count, roots: preferences.roots, domains: preferences.files.map((file) => file.domain) } : preferences,
        tools: ["garageband_preferences"],
        note: "Read-only inspection of GarageBand/Logic-related user defaults plist files under standard macOS Preferences roots. Missing files are reported as diagnostics."
      },
      localizedResources: {
        available: "count" in localizedResources ? localizedResources.count > 0 : false,
        locales: "locales" in localizedResources ? localizedResources.locales.map((locale) => ({ locale: locale.locale, structuredFileCount: locale.structuredFileCount })) : localizedResources,
        tools: ["garageband_localized_resources"],
        note: "Read-only search and parsing of GarageBand.app localized strings, stringdicts, Quick Help plists, menu plists, and related UI text resources."
      },
      keyCommands: {
        available: "count" in keyCommandProfiles ? keyCommandProfiles.count > 0 : false,
        profiles: "profiles" in keyCommandProfiles ? { count: keyCommandProfiles.count, names: keyCommandProfiles.profiles.map((profile) => profile.name) } : keyCommandProfiles,
        touchBar: "commandCount" in touchBarAssignments ? { commandCount: touchBarAssignments.commandCount, path: touchBarAssignments.path } : touchBarAssignments,
        tools: ["garageband_key_commands"],
        note: "Read-only inspection of bundled .logikcs key-command profiles and DefaultTouchBarAssignments command-id metadata. Private assignment blobs are reported by size/hash."
      },
      projectTemplates: {
        available: "count" in projectTemplates ? projectTemplates.count > 0 : false,
        templates: "templates" in projectTemplates ? projectTemplates.templates.map((template) => ({ id: template.id, displayName: template.displayName, tempo: template.tempo, tracks: template.tracks })) : projectTemplates,
        tools: ["garageband_project_templates"],
        note: "Discovery, inspection, and explicitly authorized instantiation of GarageBand's bundled New Project templates."
      },
      standardMidiFile: {
        available: true,
        tools: ["garageband_create_midi_file"]
      },
      garageBandProjectPackage: {
        available: true,
        tools: ["garageband_project_discovery", "garageband_project_package"],
        roots: projectRoots,
        note: "Read-only discovery and inspection of local .band/.gbProj/.mwand packages. Private ProjectData is treated as opaque."
      },
      mediaFiles: {
        available: true,
        tools: ["garageband_media_file"],
        note: "Read-only inspection of audio, MIDI, movie, and image files before opening/importing them in GarageBand."
      },
      appleScript: {
        available: appInfo.ok ? Boolean((appInfo.data as { appleScriptDictionary?: { available?: boolean } }).appleScriptDictionary?.available) : false,
        dictionary: appInfo.ok ? (appInfo.data as { appleScriptDictionary?: unknown }).appleScriptDictionary : undefined,
        tools: ["garageband_applescript_dictionary", "garageband_applescript"],
        note: "GarageBand exposes a standard AppleScript dictionary on this machine, but DAW internals remain primarily reachable through Accessibility, menus, files, and MIDI."
      },
      capabilityMap: {
        available: true,
        summary: capabilityMap,
        tools: ["garageband_capability_map"],
        note: "Unified direct-tool, recipe, experimental, and unavailable coverage map assembled from UI, file, audio/MIDI, control-surface, and reverse-engineering surfaces."
      }
    },
    session,
    limitations: [
      "GarageBand does not expose a complete public object model for tracks, regions, notes, plug-ins, automation, or Smart Controls.",
      "Private DAW state is reachable only through visible Accessibility elements, menu commands, keyboard/mouse interaction, screenshots, CoreMIDI, and files.",
      "Dialogs and destructive menu actions require explicit allow flags in semantic tools."
    ]
  };
}

async function main() {
  if (process.argv.includes("--self-test")) {
    const trusted = await runNative(["ax-is-trusted"]);
    const midi = await runNative(["midi-destinations"]);
    const backgroundSafety = await runNative(["background-safety", APP_ID]);
    console.log(JSON.stringify({ ok: trusted.ok && midi.ok, trusted, midi, backgroundSafety }, null, 2));
    return;
  }

  const server = new McpServer({
    name: "garageband-mcp",
    version: "0.56.0"
  });

  server.registerTool(
    "garageband_ax_is_trusted",
    {
      title: "Check Accessibility Permission",
      description: "Check whether the MCP host is trusted for macOS Accessibility UI control.",
      inputSchema: {}
    },
    async () => callNative(["ax-is-trusted"])
  );

  server.registerTool(
    "garageband_interface_audit",
    {
      title: "GarageBand Interface Audit",
      description: "Report which GarageBand control planes are available now: app metadata, Accessibility, menus, windowing, input events, MIDI, MIDI files, and AppleScript dictionary availability.",
      inputSchema: {
        includeSession: z.boolean().optional().describe("Include project/session state. Defaults to true."),
        includeMenuSummary: z.boolean().optional().describe("Include menu command counts and risk summary. Defaults to true."),
        maxDepth: z.number().int().min(1).max(8).optional().describe("Menu index depth for menu summary. Defaults to 5.")
      }
    },
    async (input) => jsonText(await getInterfaceAudit(input))
  );

  server.registerTool(
    "garageband_applescript_dictionary",
    {
      title: "GarageBand AppleScript Dictionary",
      description: "Read and summarize GarageBand's AppleScript sdef dictionary. This is read-only and does not execute AppleScript.",
      inputSchema: {
        includeRaw: z.boolean().optional().describe("Include raw sdef XML. Defaults to false.")
      }
    },
    async ({ includeRaw }) => jsonText(await getAppleScriptDictionary({ includeRaw: includeRaw ?? false }))
  );

  server.registerTool(
    "garageband_applescript",
    {
      title: "GarageBand AppleScript",
      description: "Execute GarageBand's standard AppleScript surface with safe read-only defaults and explicit guards for dialog, destructive, or arbitrary scripts.",
      inputSchema: {
        action: z.enum([
          "app_properties",
          "document_count",
          "list_documents",
          "list_windows",
          "open_file",
          "save_front_document",
          "close_front_document",
          "quit",
          "run_script"
        ]),
        filePath: z.string().optional().describe("Path for open_file."),
        script: z.string().optional().describe("AppleScript source for run_script."),
        timeoutMs: z.number().int().min(100).max(30000).optional().describe("osascript timeout. Defaults to 5000."),
        allowDialog: z.boolean().optional().describe("Required for open_file because GarageBand may show dialogs."),
        allowDestructive: z.boolean().optional().describe("Required for save/close/quit because they can write or close user work."),
        allowArbitraryScript: z.boolean().optional().describe("Required for run_script.")
      }
    },
    async (input) => jsonText(await runGarageBandAppleScript(input))
  );

  server.registerTool(
    "garageband_launch",
    {
      title: "Launch GarageBand",
      description: "Launch or activate GarageBand.",
      inputSchema: {}
    },
    async () => callNative(["launch", APP_ID])
  );

  server.registerTool(
    "garageband_open_file",
    {
      title: "Open File in GarageBand",
      description: "Open a MIDI, audio, or GarageBand project file with GarageBand.",
      inputSchema: {
        path: z.string().describe("Absolute or workspace-relative file path to open.")
      }
    },
    async ({ path }) => callNative(["open-file", APP_ID, path])
  );

  server.registerTool(
    "garageband_project_session",
    {
      title: "GarageBand Project Session",
      description: "Diagnose and recover GarageBand project/session state: project window, chooser, dialogs, or menu-bar-only startup states.",
      inputSchema: {
        action: z.enum(["status", "activate", "dismiss_dialog", "wait_for_project", "wait_for_chooser", "open_project", "terminate", "relaunch"]),
        projectPath: z.string().optional().describe("GarageBand .band project package path for open_project."),
        waitMs: z.number().int().min(0).max(120000).optional(),
        allowTerminate: z.boolean().optional().describe("Required for terminate or relaunch because GarageBand may have unsaved changes."),
        allowForce: z.boolean().optional().describe("Allow force-terminate after forceAfterMs when terminating or relaunching."),
        forceAfterMs: z.number().int().min(0).max(120000).optional().describe("Delay before force terminate when allowForce is true.")
      }
    },
    async ({ action, projectPath, waitMs, allowTerminate, allowForce, forceAfterMs }) => {
      if (action === "status") {
        return jsonText(await getProjectSessionStatus());
      }
      if (action === "activate") {
        const launched = await nativeData(["launch", APP_ID]);
        await sleepMs(500);
        return jsonText({ launched, status: await getProjectSessionStatus() });
      }
      if (action === "dismiss_dialog") {
        const escape = await nativeData(["keystroke", APP_ID], { key: "escape", modifiers: [] });
        await sleepMs(500);
        return jsonText({ escape, status: await getProjectSessionStatus() });
      }
      if (action === "wait_for_project") {
        return jsonText(await waitForProjectSession(["project"], waitMs ?? 20000));
      }
      if (action === "wait_for_chooser") {
        return jsonText(await waitForProjectSession(["chooser"], waitMs ?? 20000));
      }
      if (action === "terminate" || action === "relaunch") {
        if (!allowTerminate) {
          throw new Error("allowTerminate=true is required for terminate/relaunch");
        }
        const before = await getProjectSessionStatus();
        const terminated = await nativeData(["terminate", APP_ID], {
          waitMs: waitMs ?? 5000,
          allowForce: allowForce ?? false,
          forceAfterMs: forceAfterMs ?? waitMs ?? 5000
        });
        if (action === "terminate") {
          return jsonText({ before, terminated });
        }
        let opened: unknown;
        if (projectPath) {
          const resolvedProjectPath = path.resolve(projectPath);
          opened = await nativeData(["open-file", APP_ID, resolvedProjectPath]);
        } else {
          opened = await nativeData(["launch", APP_ID]);
        }
        const waited = await waitForProjectSession(projectPath ? ["project"] : ["project", "chooser"], waitMs ?? 30000);
        return jsonText({ before, terminated, opened, ready: waited.found, after: waited.status });
      }

      if (!projectPath) throw new Error("projectPath is required for open_project");
      const resolvedProjectPath = path.resolve(projectPath);
      const before = await getProjectSessionStatus();
      const opened = await nativeData(["open-file", APP_ID, resolvedProjectPath]);
      const waited = await waitForProjectSession(["project"], waitMs ?? 30000);
      return jsonText({
        projectPath: resolvedProjectPath,
        opened,
        projectReady: waited.found,
        before,
        after: waited.status
      });
    }
  );

  server.registerTool(
    "garageband_project_chooser",
    {
      title: "GarageBand Project Chooser",
      description: "Operate the GarageBand project chooser: choose the selected template, choose Empty Project, open an existing project, or switch chooser categories.",
      inputSchema: {
        action: z.enum([
          "choose_selected_template",
          "choose_empty_project",
          "open_existing_project",
          "show_new_project",
          "show_recent",
          "show_learn_to_play",
          "show_lesson_store",
          "show_project_templates"
        ])
      }
    },
    async ({ action }) => {
      const categoryLabels: Record<string, string> = {
        show_new_project: "New Project",
        show_recent: "Recent",
        show_learn_to_play: "Learn to Play",
        show_lesson_store: "Lesson Store",
        show_project_templates: "Project Templates"
      };

      if (action === "open_existing_project") {
        return callNative(["ax-action", APP_ID], { titleContains: "Open an existing project", role: "AXButton", action: "AXPress", maxDepth: 8 });
      }
      if (action === "choose_selected_template" || action === "choose_empty_project") {
        return callNative(["ax-action", APP_ID], { titleContains: "Choose", role: "AXButton", action: "AXPress", maxDepth: 8 });
      }

      const label = categoryLabels[action];
      const found = await nativeData<{ matches: Array<{ position?: { x: number; y: number }; size?: { width: number; height: number } }> }>(
        ["ax-find", APP_ID],
        { titleContains: label, role: "AXStaticText", maxDepth: 8, limit: 1 }
      );
      const match = found.matches?.[0];
      if (!match?.position || !match?.size) {
        throw new Error(`Project chooser category not found: ${label}`);
      }
      return callNative(["mouse-click"], {
        x: match.position.x + match.size.width / 2,
        y: match.position.y + match.size.height / 2,
        button: "left",
        clicks: 1
      });
    }
  );

  server.registerTool(
    "garageband_new_track",
    {
      title: "GarageBand New Track Dialog",
      description: "Open and operate GarageBand's New Track sheet: select track type, create, cancel, or create a chosen type in one call.",
      inputSchema: {
        action: z.enum(["open_dialog", "select_type", "create_selected", "cancel", "create_type"]),
        trackType: z.enum(["software_instrument", "drummer", "audio_mic_line", "audio_guitar_bass"]).optional()
      }
    },
    async ({ action, trackType }) => {
      const selectors: Record<string, string> = {
        software_instrument: "Software Instrument",
        drummer: "Drummer",
        audio_mic_line: "Mic or Line",
        audio_guitar_bass: "Guitar or Bass"
      };

      if (action === "open_dialog") {
        return callNative(["click-menu", APP_ID], { path: ["Track", "New Track…"] });
      }
      if (action === "cancel") {
        return callNative(["ax-action", APP_ID], { titleContains: "Cancel", role: "AXButton", action: "AXPress", maxDepth: 10 });
      }
      if (action === "create_selected") {
        return callNative(["ax-action", APP_ID], { titleContains: "Create", role: "AXButton", action: "AXPress", maxDepth: 10 });
      }

      if (!trackType) {
        throw new Error(`trackType is required for ${action}`);
      }
      const label = selectors[trackType];
      const selected = await nativeData(["ax-action", APP_ID], {
        titleContains: label,
        role: "AXRadioButton",
        action: "AXPress",
        maxDepth: 10
      });
      if (action === "select_type") {
        return jsonText({ selected: label, native: selected });
      }
      const created = await nativeData(["ax-action", APP_ID], {
        titleContains: "Create",
        role: "AXButton",
        action: "AXPress",
        maxDepth: 10
      });
      return jsonText({ selected: label, created });
    }
  );

  server.registerTool(
    "garageband_tracks",
    {
      title: "GarageBand Tracks",
      description: "List or select GarageBand tracks visible in the Tracks area.",
      inputSchema: {
        action: z.enum(["list", "select"]),
        trackNumber: z.number().int().min(1).optional()
      }
    },
    async ({ action, trackNumber }) => {
      const tracks = await getVisibleTracks();

      if (action === "list") {
        return jsonText({ count: tracks.length, tracks });
      }

      if (!trackNumber) {
        throw new Error("trackNumber is required for select");
      }
      return jsonText(await selectTrack(trackNumber));
    }
  );

  server.registerTool(
    "garageband_track_operation",
    {
      title: "GarageBand Track Operation",
      description: "Perform common operations on a visible GarageBand track: rename, duplicate, delete, mute, solo, input monitoring, volume, and pan.",
      inputSchema: {
        action: z.enum([
          "rename",
          "duplicate",
          "delete",
          "mute_toggle",
          "solo_toggle",
          "input_monitoring_toggle",
          "set_volume",
          "set_pan"
        ]),
        trackNumber: z.number().int().min(1),
        name: z.string().optional(),
        value: z.number().optional().describe("Volume/pan raw AX value. Volume commonly spans 0-255; pan uses 0-127 with 64 centered."),
        allowDestructive: z.boolean().optional().describe("Required for delete.")
      }
    },
    async ({ action, trackNumber, name, value, allowDestructive }) =>
      jsonText(await performTrackOperation(action, trackNumber, { name, value, allowDestructive }))
  );

  server.registerTool(
    "garageband_control_bar",
    {
      title: "GarageBand Control Bar",
      description: "Read or press GarageBand control bar controls such as Play, Record, Cycle, Library, Smart Controls, Editors, and Loop Browser.",
      inputSchema: {
        action: z.enum(["status", "press"]),
        control: z
          .enum([
            "cycle",
            "record",
            "play",
            "stop",
            "forward",
            "rewind",
            "tuner",
            "count_in",
            "metronome",
            "library",
            "quick_help",
            "smart_controls",
            "editors",
            "note_pad",
            "loop_browser"
          ])
          .optional()
      }
    },
    async ({ action, control }) => {
      const labels: Record<string, string> = {
        cycle: "Cycle",
        record: "Record",
        play: "Play",
        stop: "Stop",
        forward: "Forward",
        rewind: "Rewind",
        tuner: "Tuner",
        count_in: "Count In",
        metronome: "Metronome Click",
        library: "Library",
        quick_help: "Quick Help",
        smart_controls: "Smart Controls",
        editors: "Editors",
        note_pad: "Note Pad",
        loop_browser: "Loop Browser"
      };

      if (action === "press") {
        if (!control) throw new Error("control is required for press");
        const pressed = await pressControl(labels[control]);
        return jsonText(pressed);
      }

      const controls = [];
      for (const [key, label] of Object.entries(labels)) {
        try {
          const match = await findControl(label);
          controls.push({ control: key, label, value: match.value, path: match.path, role: match.role });
        } catch {
          // Some controls disappear depending on transport state.
        }
      }
      return jsonText({ count: controls.length, controls });
    }
  );

  server.registerTool(
    "garageband_view_options",
    {
      title: "GarageBand View Options",
      description: "Read and control GarageBand panels and auxiliary windows exposed through View and Window menus.",
      inputSchema: {
        action: z.enum(["status", "show", "hide", "toggle"]),
        panel: z.enum(panelNames).optional().describe("Panel/window to control for show, hide, or toggle.")
      }
    },
    async ({ action, panel }) => {
      if (action === "status") {
        return jsonText(await getPanelStatus());
      }
      if (!panel) throw new Error("panel is required for show/hide/toggle");
      const before = await getPanelCommand(panel);
      const targetVisible = action === "toggle" ? !before.visible : action === "show";

      if (before.visible !== targetVisible) {
        await nativeData(["click-menu", APP_ID], { path: before.path });
      }

      const after = await waitForPanelVisible(panel, targetVisible);
      return jsonText({ panel, action, targetVisible, changed: before.visible !== after.visible, before, after });
    }
  );

  server.registerTool(
    "garageband_recording_options",
    {
      title: "GarageBand Recording Options",
      description: "Read and change recording options such as Count In, Metronome, and Record > Count-in length.",
      inputSchema: {
        action: z.enum(["status", "set_count_in", "set_count_in_enabled", "set_metronome_enabled", "toggle_count_in", "toggle_metronome"]),
        countIn: z.enum(["none", "one_bar", "two_bars"]).optional().describe("Count-in length for set_count_in."),
        enabled: z.boolean().optional().describe("Desired enabled state for set_count_in_enabled or set_metronome_enabled.")
      }
    },
    async ({ action, countIn, enabled }) => {
      const countInLabels = {
        none: "None",
        one_bar: "1 Bar",
        two_bars: "2 Bars"
      };

      if (action === "set_count_in") {
        if (!countIn) throw new Error("countIn is required for set_count_in");
        const label = countInLabels[countIn];
        await nativeData(["click-menu", APP_ID], { path: ["Record", "Count-in", label] });
        const countInOptions = await waitForRecordCountIn(label);
        return jsonText({ countIn, label, selectedCountIn: selectedRecordCountIn(countInOptions), countInOptions });
      }
      if (action === "set_count_in_enabled") {
        if (enabled === undefined) throw new Error("enabled is required for set_count_in_enabled");
        try {
          return jsonText(await setControlChecked("Count In", enabled));
        } catch (error) {
          return jsonText({ control: "Count In", available: false, requested: enabled, error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (action === "set_metronome_enabled") {
        if (enabled === undefined) throw new Error("enabled is required for set_metronome_enabled");
        try {
          return jsonText(await setControlChecked("Metronome Click", enabled));
        } catch (error) {
          return jsonText({ control: "Metronome Click", available: false, requested: enabled, error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (action === "toggle_count_in") {
        try {
          return jsonText(await pressControl("Count In"));
        } catch (error) {
          return jsonText({ control: "Count In", available: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (action === "toggle_metronome") {
        try {
          return jsonText(await pressControl("Metronome Click"));
        } catch (error) {
          return jsonText({ control: "Metronome Click", available: false, error: error instanceof Error ? error.message : String(error) });
        }
      }

      const countInControl = await findControl("Count In").catch(() => undefined);
      const metronomeControl = await findControl("Metronome Click").catch(() => undefined);
      const countInCommands = await recordCountInCommands();
      const selectedCountIn = selectedRecordCountIn(countInCommands);
      return jsonText({
        countInEnabled: countInControl ? Number(countInControl.value ?? 0) !== 0 : undefined,
        metronomeEnabled: metronomeControl ? Number(metronomeControl.value ?? 0) !== 0 : undefined,
        countInControl,
        metronomeControl,
        countInOptions: countInCommands,
        selectedCountIn
      });
    }
  );

  server.registerTool(
    "garageband_mix_options",
    {
      title: "GarageBand Mix Options",
      description: "Inspect and invoke GarageBand Mix menu options for automation and main-output fade workflows.",
      inputSchema: {
        action: z.enum([
          "status",
          "show_automation",
          "create_fade_out",
          "delete_selected_track_automation",
          "move_track_automation_with_regions"
        ]),
        allowDestructive: z.boolean().optional().describe("Required for delete_selected_track_automation.")
      }
    },
    async ({ action, allowDestructive }) => {
      const commands = await getMixCommands();
      if (action === "status") {
        return jsonText(commands);
      }

      if (action === "delete_selected_track_automation" && !allowDestructive) {
        throw new Error("allowDestructive=true is required for delete_selected_track_automation");
      }

      const command = commands[action];
      if (!command?.path) throw new Error(`Mix command not found: ${action}`);
      if (!command.enabled) {
        return jsonText({ action, performed: false, reason: "disabled", command });
      }

      await nativeData(["click-menu", APP_ID], { path: command.path });
      await sleepMs(300);
      const after = await getMixCommands();
      return jsonText({ action, performed: true, before: command, after: after[action] });
    }
  );

  server.registerTool(
    "garageband_project_settings",
    {
      title: "GarageBand Project Settings",
      description: "Read and modify global project controls exposed in the GarageBand LCD/control bar: tempo, time signature, key signature, playhead, and master volume.",
      inputSchema: {
        action: z.enum([
          "status",
          "set_tempo",
          "set_master_volume",
          "show_time_signature_menu",
          "show_key_signature_menu",
          "set_playhead_bar",
          "set_playhead_beat"
        ]),
        value: z.union([z.number(), z.string()]).optional()
      }
    },
    async ({ action, value }) => {
      const tempo = await findFirstAX({ titleContains: "Tempo", role: "AXSlider", maxDepth: 8 });
      const timeSignature = await findFirstAX({ titleContains: "Time Signature", role: "AXPopUpButton", maxDepth: 8 });
      const keySignature = await findFirstAX({ titleContains: "Key Signature", role: "AXPopUpButton", maxDepth: 8 });
      const masterVolume = await findFirstAX({ titleContains: "Master Volume", role: "AXSlider", maxDepth: 6 });
      const bar = await findFirstAX({ titleContains: "bar", role: "AXSlider", maxDepth: 8 });
      const beat = await findFirstAX({ titleContains: "beat", role: "AXSlider", maxDepth: 8 });

      if (action === "status") {
        return jsonText({
          tempo: tempo.value,
          timeSignature: timeSignature.value,
          keySignature: keySignature.value,
          masterVolume: masterVolume.value,
          playhead: { bar: bar.value, beat: beat.value },
          paths: {
            tempo: tempo.path,
            timeSignature: timeSignature.path,
            keySignature: keySignature.path,
            masterVolume: masterVolume.path,
            bar: bar.path,
            beat: beat.path
          }
        });
      }

      if (action === "set_tempo") {
        if (typeof value !== "number") throw new Error("Numeric value is required for set_tempo");
        return callNative(["ax-set-value", APP_ID], { path: tempo.path, value });
      }
      if (action === "set_master_volume") {
        if (typeof value !== "number") throw new Error("Numeric value is required for set_master_volume");
        return callNative(["ax-set-value", APP_ID], { path: masterVolume.path, value });
      }
      if (action === "set_playhead_bar") {
        if (typeof value !== "number") throw new Error("Numeric value is required for set_playhead_bar");
        return callNative(["ax-set-value", APP_ID], { path: bar.path, value });
      }
      if (action === "set_playhead_beat") {
        if (typeof value !== "number") throw new Error("Numeric value is required for set_playhead_beat");
        return callNative(["ax-set-value", APP_ID], { path: beat.path, value });
      }
      if (action === "show_time_signature_menu") {
        return callNative(["ax-action", APP_ID], { path: timeSignature.path, action: "AXPress" });
      }
      return callNative(["ax-action", APP_ID], { path: keySignature.path, action: "AXPress" });
    }
  );

  server.registerTool(
    "garageband_project_file",
    {
      title: "GarageBand Project File",
      description: "Inspect and invoke GarageBand project file/share entry points through verified menu commands.",
      inputSchema: {
        action: z.enum([
          "status",
          "save",
          "save_as_dialog",
          "save_as",
          "export_song_to_disk_dialog",
          "export_song_to_disk",
          "cancel_dialog"
        ]),
        outPath: z.string().optional().describe("Output path for export_song_to_disk."),
        projectPath: z.string().optional().describe("Output .band package path for save_as."),
        overwrite: z.boolean().optional().describe("Overwrite an existing projectPath when action is save_as."),
        format: z.enum(["AAC", "MP3", "AIFF", "WAVE"]).optional().describe("Export format. Defaults to WAVE."),
        waitMs: z.number().int().min(0).max(120000).optional()
      }
    },
    async ({ action, outPath, projectPath, overwrite, format, waitMs }) => {
      if (action === "cancel_dialog") {
        return callNative(["ax-action", APP_ID], { titleContains: "Cancel", role: "AXButton", action: "AXPress", maxDepth: 12 });
      }

      if (action === "save") {
        return callNative(["click-menu", APP_ID], { path: ["File", "Save"] });
      }
      if (action === "save_as_dialog") {
        return callNative(["click-menu", APP_ID], { path: ["File", "Save As…"] });
      }
      if (action === "save_as") {
        const requestedProjectPath = projectPath ?? outPath;
        if (!requestedProjectPath) throw new Error("projectPath is required for save_as");
        const target = path.resolve(requestedProjectPath);
        const targetInfo = await stat(target).catch(() => undefined);
        if (targetInfo && !overwrite) {
          throw new Error(`Project path already exists: ${target}`);
        }
        if (targetInfo && overwrite) {
          await rm(target, { recursive: true, force: true });
        }

        const temporaryName = temporaryProjectBasename(target);
        await mkdir(path.dirname(target), { recursive: true });
        await nativeData(["click-menu", APP_ID], { path: ["File", "Save As…"] });
        await sleepMs(800);
        const saveAsField = await findSaveAsNameField();
        await nativeData(["ax-set-value", APP_ID], { path: saveAsField.path, value: temporaryName });
        await nativeData(["ax-action", APP_ID], { titleContains: "OKButton", role: "AXButton", action: "AXPress", maxDepth: 12 });

        const home = process.env.HOME ?? "";
        const candidates = [
          path.join(path.dirname(target), temporaryName),
          home ? path.join(home, "Music", "GarageBand", temporaryName) : "",
          home ? path.join(home, "Music", temporaryName) : "",
          home ? path.join(home, "Downloads", temporaryName) : ""
        ].filter(Boolean);
        const saved = await waitForAnyPath(candidates, waitMs ?? 60000);
        const source = await waitForProjectPackage(saved.path, waitMs ?? 60000);
        if (path.resolve(source.path) !== target) {
          await cp(source.path, target, { recursive: true, force: false, errorOnExist: true });
        }
        const finalProject = await waitForProjectPackage(target, 1000);
        return jsonText({ saved: finalProject, source: source.path, requestedPath: target, sourceLeftInPlace: path.resolve(source.path) !== target });
      }
      if (action === "export_song_to_disk_dialog") {
        return callNative(["click-menu", APP_ID], { path: ["Share", "Export Song to Disk…"] });
      }
      if (action === "export_song_to_disk") {
        if (!outPath) throw new Error("outPath is required for export_song_to_disk");
        const target = path.resolve(outPath);
        const selectedFormat = format ?? "WAVE";
        const exportName = temporaryExportBasename(target, selectedFormat);
        await mkdir(path.dirname(target), { recursive: true });
        await nativeData(["click-menu", APP_ID], { path: ["Share", "Export Song to Disk…"] });
        await sleepMs(800);
        const saveAsField = await findSaveAsNameField();
        const formatSelection = await trySelectExportFormat(selectedFormat);
        await nativeData(["ax-set-value", APP_ID], { path: saveAsField.path, value: exportName });
        await nativeData(["ax-action", APP_ID], { titleContains: "Export", role: "AXButton", action: "AXPress", maxDepth: 12 });
        const home = process.env.HOME ?? "";
        const candidates = [
          target,
          path.join(path.dirname(target), exportName),
          home ? path.join(home, "Music", "GarageBand", exportName) : "",
          home ? path.join(home, "Music", exportName) : "",
          home ? path.join(home, "Downloads", exportName) : ""
        ].filter(Boolean);
        const exported = await waitForAnyFile(candidates, waitMs ?? 60000);
        if (path.resolve(exported.path) !== target) {
          await rename(exported.path, target);
        }
        const file = await waitForFile(target, 1000);
        return jsonText({ exported: file, source: exported.path, requestedPath: target, format: selectedFormat, formatSelection });
      }

      const menuIndex = await nativeData<{ commands: Array<{ id: string; enabled?: boolean; title?: string; path?: string[] }> }>(
        ["menu-command-index", APP_ID],
        { maxDepth: 3 }
      );
      const wanted = [
        "File > Save",
        "File > Save As…",
        "File > Close",
        "Share > Export Song to Disk…",
        "Share > Song to Music…",
        "Share > Project to GarageBand for iOS…"
      ];
      const commands = wanted.map((id) => menuIndex.commands.find((command) => command.id === id) ?? { id, enabled: false });
      const windows = await nativeData<{ windows: Array<{ title?: string; id?: number; bounds?: unknown }> }>(["windows", APP_ID]);
      return jsonText({ commands, windows: windows.windows });
    }
  );

  server.registerTool(
    "garageband_project_templates",
    {
      title: "GarageBand Project Templates",
      description: "Discover, inspect, and explicitly instantiate GarageBand's bundled New Project templates such as Keyboard Collection, Voice, Hip Hop, Electronic, and Songwriter.",
      inputSchema: {
        action: z.enum(["list", "search", "inspect", "instantiate"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        locale: z.string().optional().describe("Template localization, e.g. en or zh_CN. Defaults to en."),
        query: z.string().optional().describe("Substring search over template id, display name, and description."),
        templateId: z.string().optional().describe("Template id or .band name, e.g. '05 Hip Hop' or '05 Hip Hop.band'."),
        templatePath: z.string().optional().describe("Absolute template path inside GarageBand.app/Contents/Resources/Project Templates."),
        targetPath: z.string().optional().describe("Target .band path for instantiate."),
        includePlists: z.boolean().optional().describe("Include parsed ProjectInformation/MetaData plist values."),
        overwrite: z.boolean().optional().describe("Allow instantiate to replace an existing target package."),
        allowWrite: z.boolean().optional().describe("Required for instantiate because it writes a copied .band package."),
        maxDepth: z.number().int().min(1).max(12).optional(),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, appPath, locale, query, templateId, templatePath, targetPath, includePlists, overwrite, allowWrite, maxDepth, limit }) => {
      if (action === "list" || action === "search") {
        return jsonText(await listProjectTemplates({ appPath, locale, query: action === "search" ? query : undefined, includePlists, limit }));
      }
      if (action === "inspect") {
        return jsonText(await inspectProjectTemplate({ appPath, templateId, templatePath, locale, includePlists, maxDepth, limit }));
      }
      if (!targetPath) throw new Error("targetPath is required for instantiate");
      return jsonText(await instantiateProjectTemplate({ appPath, templateId, templatePath, targetPath, overwrite, allowWrite }));
    }
  );

  server.registerTool(
    "garageband_project_discovery",
    {
      title: "GarageBand Project Discovery",
      description: "Read-only discovery of local GarageBand project packages (.band/.gbProj) and Learn to Play lesson packages (.mwand) before opening them.",
      inputSchema: {
        action: z.enum(["roots", "search", "inspect"]),
        query: z.string().optional().describe("Substring search over package name and relative path."),
        rootPath: z.string().optional().describe("Optional root to search."),
        roots: z.array(z.string()).optional().describe("Optional roots to search. Overrides default roots."),
        projectPath: z.string().optional().describe("Project or lesson package path for inspect."),
        includePlists: z.boolean().optional().describe("Include parsed ProjectInformation.plist where available."),
        maxDepth: z.number().int().min(1).max(12).optional(),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, query, rootPath, roots, projectPath, includePlists, maxDepth, limit }) => {
      if (action === "roots") {
        return jsonText({ roots: await projectDiscoveryRoots() });
      }
      if (action === "inspect") {
        if (!projectPath) throw new Error("projectPath is required for inspect");
        return jsonText(await inspectDiscoveredProject(projectPath, { includePlists, maxDepth, limit }));
      }
      return jsonText(await searchGarageBandProjects({ query, rootPath, roots, includePlists, maxDepth, limit }));
    }
  );

  server.registerTool(
    "garageband_project_package",
    {
      title: "GarageBand Project Package",
      description: "Read-only inspection of a .band project package: structure, alternatives, media files, plist metadata, and integrity diagnostics.",
      inputSchema: {
        action: z.enum(["inspect", "list_files", "list_media", "read_plist"]),
        projectPath: z.string().describe("Path to a GarageBand .band package."),
        includePlists: z.boolean().optional().describe("Include parsed plist metadata in inspect output."),
        relativePath: z.string().optional().describe("Relative plist path inside the package for read_plist."),
        maxDepth: z.number().int().min(1).max(12).optional(),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, projectPath, includePlists, relativePath, maxDepth, limit }) => {
      const root = path.resolve(projectPath);

      if (action === "read_plist") {
        if (!relativePath) throw new Error("relativePath is required for read_plist");
        if (!relativePath.endsWith(".plist")) throw new Error("read_plist only supports .plist files");
        const plistPath = resolveInsidePackage(root, relativePath);
        const plistInfo = await stat(plistPath);
        if (!plistInfo.isFile()) throw new Error(`Plist path is not a file: ${relativePath}`);
        return jsonText({
          projectPath: root,
          relativePath,
          size: plistInfo.size,
          value: await readPlistAsJson(plistPath)
        });
      }

      if (action === "list_files") {
        const rootInfo = await stat(root);
        if (!rootInfo.isDirectory()) throw new Error(`GarageBand project package is not a directory: ${root}`);
        const files = await walkPackage(root, { maxDepth: maxDepth ?? 6, limit: limit ?? 1000 });
        return jsonText({ projectPath: root, count: files.length, truncated: files.length >= (limit ?? 1000), files });
      }

      const inspection = await inspectProjectPackage(root, { includePlists: includePlists ?? false, maxDepth: maxDepth ?? 6, limit: limit ?? 1000 });
      if (action === "list_media") {
        return jsonText({ projectPath: root, media: inspection.media });
      }
      return jsonText(inspection);
    }
  );

  server.registerTool(
    "garageband_media_file",
    {
      title: "GarageBand Media File",
      description: "Read-only inspection of importable media files before opening them in GarageBand: audio, MIDI, movies, and image assets.",
      inputSchema: {
        action: z.enum(["inspect", "batch"]),
        filePath: z.string().optional().describe("File path for inspect."),
        filePaths: z.array(z.string()).optional().describe("File paths for batch."),
        includeRaw: z.boolean().optional().describe("Include raw afinfo/mdls output where available."),
        limit: z.number().int().min(1).max(1000).optional()
      }
    },
    async ({ action, filePath, filePaths, includeRaw, limit }) => {
      if (action === "inspect") {
        if (!filePath) throw new Error("filePath is required for inspect");
        return jsonText(await inspectMediaFile(filePath, includeRaw ?? false));
      }
      const paths = (filePaths ?? []).slice(0, limit ?? 100);
      if (paths.length === 0) throw new Error("filePaths is required for batch");
      const files = await Promise.all(
        paths.map(async (candidate) => {
          try {
            return await inspectMediaFile(candidate, includeRaw ?? false);
          } catch (error) {
            return { path: path.resolve(candidate), error: error instanceof Error ? error.message : String(error) };
          }
        })
      );
      return jsonText({ count: files.length, truncated: (filePaths?.length ?? 0) > paths.length, files });
    }
  );

  server.registerTool(
    "garageband_movie",
    {
      title: "GarageBand Movie",
      description: "Inspect and invoke GarageBand File > Movie commands for scoring video and exporting audio back to movie.",
      inputSchema: {
        action: z.enum(["status", "open_movie_dialog", "remove_movie", "export_audio_to_movie_dialog", "cancel_dialog"]),
        allowDialog: z.boolean().optional().describe("Required for open_movie_dialog because it opens a system file picker."),
        allowDestructive: z.boolean().optional().describe("Required for remove_movie.")
      }
    },
    async ({ action, allowDialog, allowDestructive }) => {
      if (action === "cancel_dialog") {
        await nativeData(["keystroke", APP_ID], { key: "escape", modifiers: [] });
        await sleepMs(300);
        return jsonText({ attempted: "escape", windows: await nativeData(["windows", APP_ID]) });
      }

      const commands = await getMovieCommands();
      if (action === "status") return jsonText(commands);
      if (action === "open_movie_dialog" && !allowDialog) {
        throw new Error("allowDialog=true is required for open_movie_dialog");
      }
      if (action === "remove_movie" && !allowDestructive) {
        throw new Error("allowDestructive=true is required for remove_movie");
      }

      const command = commands[action];
      if (!command?.path) throw new Error(`Movie command not found: ${action}`);
      if (!command.enabled) return jsonText({ action, performed: false, reason: "disabled", command });
      await nativeData(["click-menu", APP_ID], { path: command.path });
      await sleepMs(500);
      return jsonText({ action, performed: true, command, windows: await nativeData(["windows", APP_ID]) });
    }
  );

  server.registerTool(
    "garageband_library",
    {
      title: "GarageBand Library",
      description: "Browse and select visible GarageBand Library categories and patches for the selected track.",
      inputSchema: {
        action: z.enum(["status", "list_categories", "list_patches", "search", "select_category", "select_patch"]),
        name: z.string().optional().describe("Category or patch name substring for search/select."),
        index: z.number().int().min(1).optional().describe("Visible category/patch index to select.")
      }
    },
    async ({ action, name, index }) => {
      await setControlChecked("Library", true);
      await sleepMs(150);
      const { categories, patches } = await getVisibleLibraryItems();

      if (action === "status") {
        const current = await nativeData<{ matches: Array<{ value?: string; path?: string; position?: { x: number; y: number }; size?: { width: number; height: number } }> }>(
          ["ax-find", APP_ID],
          { titleContains: "", role: "AXStaticText", maxDepth: 8, limit: 200 }
        );
        const largePatch = current.matches.find((match) => match.value && match.position && match.position.x > 80 && match.position.x < 260 && match.position.y > 250 && match.position.y < 360);
        return jsonText({ currentPatch: largePatch?.value, categoriesCount: categories.length, patchesCount: patches.length });
      }
      if (action === "list_categories") return jsonText({ count: categories.length, categories });
      if (action === "list_patches") return jsonText({ count: patches.length, patches });
      if (action === "search") {
        const needle = (name ?? "").toLowerCase();
        return jsonText({
          categories: categories.filter((item) => item.name.toLowerCase().includes(needle)),
          patches: patches.filter((item) => item.name.toLowerCase().includes(needle))
        });
      }

      const collection = action === "select_category" ? categories : patches;
      const item = index
        ? collection[index - 1]
        : collection.find((candidate) => candidate.name.toLowerCase().includes((name ?? "").toLowerCase()));
      if (!item) throw new Error(`${action === "select_category" ? "Category" : "Patch"} not found`);
      const clicked = await clickLibraryItem(item);
      return jsonText({ selected: item, clicked });
    }
  );

  server.registerTool(
    "garageband_record_midi_take",
    {
      title: "Record MIDI Take",
      description: "Select a GarageBand track, start recording, send CoreMIDI events to an IAC/virtual MIDI destination, and stop recording.",
      inputSchema: {
        trackNumber: z.number().int().min(1).default(1),
        destination: z.string().optional().describe("CoreMIDI destination name substring. Defaults to the first destination."),
        channel: z.number().int().min(0).max(15).optional(),
        events: z.array(z.record(z.any())).describe("MIDI events accepted by garageband_send_midi; include timeMs values."),
        preRollMs: z.number().int().min(0).max(10000).optional(),
        postRollMs: z.number().int().min(0).max(10000).optional(),
        disableCountIn: z.boolean().optional(),
        disableMetronome: z.boolean().optional()
      }
    },
    async ({ trackNumber, destination, channel, events, preRollMs, postRollMs, disableCountIn, disableMetronome }) => {
      const selected = await selectTrack(trackNumber);
      const toggles: unknown[] = [];
      if (disableCountIn ?? true) toggles.push(await setControlChecked("Count In", false));
      if (disableMetronome ?? false) toggles.push(await setControlChecked("Metronome Click", false));

      await pressControl("Record");
      await sleepMs(preRollMs ?? 600);
      const midi = await nativeData(["midi-send"], { destination: destination ?? "", channel: channel ?? 0, events });
      await sleepMs(postRollMs ?? 300);
      await pressControl("Stop");

      return jsonText({
        trackNumber,
        selected,
        toggles,
        midi,
        stopped: true
      });
    }
  );

  server.registerTool(
    "garageband_regions",
    {
      title: "GarageBand Regions",
      description: "List, select, or perform menu operations on visible GarageBand timeline regions.",
      inputSchema: {
        action: z.enum(["list", "select", "split_at_playhead", "join_selected", "delete_selected"]),
        index: z.number().int().min(1).optional(),
        nameContains: z.string().optional(),
        allowDestructive: z.boolean().optional().describe("Required for delete_selected.")
      }
    },
    async ({ action, index, nameContains, allowDestructive }) => {
      if (action === "list") {
        const regions = await getVisibleRegions(nameContains ?? "");
        return jsonText({ count: regions.length, regions });
      }

      if (action === "split_at_playhead") {
        return callNative(["click-menu", APP_ID], { path: ["Edit", "Split Regions at Playhead"] });
      }
      if (action === "join_selected") {
        return callNative(["click-menu", APP_ID], { path: ["Edit", "Join Regions"] });
      }
      if (action === "delete_selected") {
        if (!allowDestructive) throw new Error("allowDestructive=true is required for delete_selected");
        return callNative(["keystroke", APP_ID], { key: "delete", modifiers: [] });
      }

      const regions = await getVisibleRegions(nameContains ?? "");
      if (!index) throw new Error("index is required for select");
      const region = regions[index - 1];
      if (!region?.position || !region.size) throw new Error(`Region not found: ${index}`);
      return callNative(["mouse-click"], {
        x: region.position.x + region.size.width / 2,
        y: region.position.y + region.size.height / 2,
        button: "left",
        clicks: 1
      });
    }
  );

  server.registerTool(
    "garageband_windows",
    {
      title: "GarageBand Windows",
      description: "List GarageBand on-screen windows from CoreGraphics, including ids, titles, and bounds for visual targeting.",
      inputSchema: {}
    },
    async () => callNative(["windows", APP_ID])
  );

  server.registerTool(
    "garageband_screenshot",
    {
      title: "GarageBand Screenshot",
      description: "Capture a GarageBand window to a PNG file for visual inspection of non-AX UI such as timeline, regions, and plugin canvases.",
      inputSchema: {
        outPath: z.string().optional().describe("PNG output path. Defaults to a temp file."),
        titleContains: z.string().optional().describe("Optional window title substring to choose which GarageBand window to capture.")
      }
    },
    async (input) => callNative(["screenshot", APP_ID], input)
  );

  server.registerTool(
    "garageband_visual_state",
    {
      title: "GarageBand Visual State",
      description: "List GarageBand windows and optionally capture/inspect a screenshot with image dimensions, file size, and simple nonblank byte sampling.",
      inputSchema: {
        action: z.enum(["windows", "capture"]),
        outPath: z.string().optional().describe("PNG output path for capture. Defaults to out/garageband-visual-<timestamp>.png."),
        titleContains: z.string().optional().describe("Optional window title substring to select which GarageBand window to capture.")
      }
    },
    async (input) => jsonText(await getVisualState(input))
  );

  server.registerTool(
    "garageband_ax_snapshot",
    {
      title: "GarageBand UI Snapshot",
      description: "Return a bounded AXUIElement tree for GarageBand windows and controls. Each node includes a path for later actions.",
      inputSchema: {
        maxDepth: z.number().int().min(1).max(8).optional().describe("Maximum UI tree depth. Defaults to 4.")
      }
    },
    async ({ maxDepth }) => callNative(["ax-snapshot", APP_ID, String(maxDepth ?? 4)])
  );

  server.registerTool(
    "garageband_ui_inventory",
    {
      title: "GarageBand UI Inventory",
      description: "Summarize the current GarageBand Accessibility tree into role/action counts plus actionable and writable controls with AX paths.",
      inputSchema: {
        maxDepth: z.number().int().min(1).max(12).optional().describe("Maximum AX tree depth. Defaults to 8."),
        query: z.string().optional().describe("Optional substring filter over label, role, identifier, or path."),
        role: z.string().optional().describe("Optional exact AX role filter such as AXButton, AXSlider, AXMenuBarItem."),
        includeAll: z.boolean().optional().describe("Include matching non-actionable nodes in addition to actionable/writable lists."),
        limit: z.number().int().min(1).max(1000).optional()
      }
    },
    async (input) => jsonText(await getUIInventory(input))
  );

  server.registerTool(
    "garageband_ax_describe",
    {
      title: "Describe AX Element",
      description: "Describe one GarageBand AX element, including attributes, values, actions, geometry, and role/title.",
      inputSchema: axSelectorSchema
    },
    async (input) => callNative(["ax-describe", APP_ID], input)
  );

  server.registerTool(
    "garageband_ax_find",
    {
      title: "Find AX Elements",
      description: "Search GarageBand's AX tree and return matching elements with paths for later actions.",
      inputSchema: {
        titleContains: z.string().optional(),
        role: z.string().optional(),
        maxDepth: z.number().int().min(1).max(16).optional(),
        limit: z.number().int().min(1).max(500).optional()
      }
    },
    async (input) => callNative(["ax-find", APP_ID], input)
  );

  server.registerTool(
    "garageband_ax_wait",
    {
      title: "Wait For AX Element",
      description: "Poll GarageBand's AX tree until an element appears or a timeout is reached.",
      inputSchema: {
        titleContains: z.string().optional(),
        role: z.string().optional(),
        maxDepth: z.number().int().min(1).max(16).optional(),
        timeoutMs: z.number().min(0).max(60000).optional(),
        intervalMs: z.number().min(50).max(5000).optional()
      }
    },
    async (input) => callNative(["ax-wait", APP_ID], input)
  );

  server.registerTool(
    "garageband_ax_press",
    {
      title: "Press GarageBand AX Control",
      description: "Find a GarageBand accessibility element by title/role and perform AXPress.",
      inputSchema: {
        titleContains: z.string().optional(),
        role: z.string().optional(),
        maxDepth: z.number().int().min(1).max(12).optional()
      }
    },
    async ({ titleContains, role, maxDepth }) =>
      callNative(["ax-press", APP_ID, titleContains ?? "", role ?? "", String(maxDepth ?? 8)])
  );

  server.registerTool(
    "garageband_ax_action",
    {
      title: "Perform AX Action",
      description: "Perform any advertised AX action on a GarageBand element, such as AXPress, AXShowMenu, AXRaise, AXCancel, or AXConfirm.",
      inputSchema: {
        ...axSelectorSchema,
        action: z.string().optional().describe("AX action name. Defaults to AXPress.")
      }
    },
    async (input) => callNative(["ax-action", APP_ID], input)
  );

  server.registerTool(
    "garageband_ax_set_value",
    {
      title: "Set AX Value",
      description: "Set the AXValue attribute on a GarageBand element, useful for text fields and some sliders/editors.",
      inputSchema: {
        ...axSelectorSchema,
        value: z.union([z.string(), z.number(), z.boolean()]).describe("Value to write to AXValue.")
      }
    },
    async (input) => callNative(["ax-set-value", APP_ID], input)
  );

  server.registerTool(
    "garageband_ax_focus",
    {
      title: "Focus AX Element",
      description: "Set AXFocused on a GarageBand element.",
      inputSchema: axSelectorSchema
    },
    async (input) => callNative(["ax-focus", APP_ID], input)
  );

  server.registerTool(
    "garageband_click_menu",
    {
      title: "Click GarageBand Menu Path",
      description: "Click a GarageBand menu item by path, for example ['File', 'Save'] or ['Share', 'Export Song to Disk...'].",
      inputSchema: {
        path: z.array(z.string()).min(1).describe("Menu path from top-level menu to menu item.")
      }
    },
    async ({ path }) => callNative(["click-menu", APP_ID], { path })
  );

  server.registerTool(
    "garageband_menu_snapshot",
    {
      title: "GarageBand Menu Snapshot",
      description: "Inspect GarageBand's menu bar or an opened menu path. Use [] for top-level menus, ['File'] for File menu, etc.",
      inputSchema: {
        path: z.array(z.string()).optional().describe("Menu path to open before snapshotting."),
        maxDepth: z.number().int().min(1).max(8).optional()
      }
    },
    async ({ path, maxDepth }) => callNative(["menu-snapshot", APP_ID], { path: path ?? [], maxDepth: maxDepth ?? 3 })
  );

  server.registerTool(
    "garageband_menu_command_index",
    {
      title: "GarageBand Menu Command Index",
      description: "Recursively enumerate GarageBand menu commands, enabled state, action names, and shortcut metadata.",
      inputSchema: {
        maxDepth: z.number().int().min(1).max(8).optional()
      }
    },
    async ({ maxDepth }) => callNative(["menu-command-index", APP_ID], { maxDepth: maxDepth ?? 4 })
  );

  server.registerTool(
    "garageband_command_palette",
    {
      title: "GarageBand Command Palette",
      description: "Search, summarize, inspect, and safely execute GarageBand menu commands with risk classification and dialog/destructive guards.",
      inputSchema: {
        action: z.enum(["summary", "search", "status", "execute"]),
        query: z.string().optional().describe("Substring query for search/status/execute when a full path is not provided."),
        path: z.union([z.array(z.string()).min(1), z.string()]).optional().describe("Menu path array or id like 'Track > New Track…'."),
        topMenu: z.string().optional().describe("Optional top-level menu filter such as File, Edit, Track, Record, Mix, Share, View, Window, or Help."),
        enabledOnly: z.boolean().optional().describe("Only include currently enabled commands."),
        includeRisky: z.boolean().optional().describe("Include commands that open dialogs or look destructive. Defaults to true for search/status."),
        maxDepth: z.number().int().min(1).max(8).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        allowDialog: z.boolean().optional().describe("Required to execute commands classified as opening a dialog or sheet."),
        allowDestructive: z.boolean().optional().describe("Required to execute commands classified as destructive, closing, quitting, or removing content.")
      }
    },
    async ({ action, query, path, topMenu, enabledOnly, includeRisky, maxDepth, limit, allowDialog, allowDestructive }) => {
      const commands = await getMenuCommands(maxDepth ?? 5);

      if (action === "summary") {
        const entries = commands.map(commandPaletteEntry);
        const byTopMenu = entries.reduce<Record<string, { total: number; enabled: number; dialogs: number; destructive: number }>>((summary, entry) => {
          const key = entry.topMenu ?? "(unknown)";
          summary[key] ??= { total: 0, enabled: 0, dialogs: 0, destructive: 0 };
          summary[key].total += 1;
          if (entry.enabled) summary[key].enabled += 1;
          if (entry.risk.opensDialog) summary[key].dialogs += 1;
          if (entry.risk.destructive) summary[key].destructive += 1;
          return summary;
        }, {});
        return jsonText({
          count: entries.length,
          enabled: entries.filter((entry) => entry.enabled).length,
          disabled: entries.filter((entry) => entry.enabled === false).length,
          dialogs: entries.filter((entry) => entry.risk.opensDialog).length,
          destructive: entries.filter((entry) => entry.risk.destructive).length,
          topMenus: byTopMenu
        });
      }

      if (action === "search") {
        const matches = filterCommands(commands, { query, topMenu, enabledOnly, includeRisky, limit });
        return jsonText({ count: matches.length, commands: matches });
      }

      const selector = path ?? query;
      if (!selector) throw new Error("path or query is required for status/execute");
      const found = findCommandForExecution(commands, selector);

      if (action === "status") {
        if (found.command) return jsonText({ found: true, command: commandPaletteEntry(found.command) });
        return jsonText({
          found: false,
          ambiguous: found.matches.length > 1,
          count: found.matches.length,
          matches: found.matches.slice(0, limit ?? 20).map(commandPaletteEntry)
        });
      }

      if (!found.command) {
        return jsonText({
          performed: false,
          reason: found.matches.length > 1 ? "ambiguous" : "not_found",
          count: found.matches.length,
          matches: found.matches.slice(0, limit ?? 20).map(commandPaletteEntry)
        });
      }

      const command = found.command;
      const risk = commandRisk(command);
      if (command.enabled === false) {
        return jsonText({ performed: false, reason: "disabled", command: commandPaletteEntry(command) });
      }
      if (risk.destructive && !allowDestructive) {
        throw new Error(`allowDestructive=true is required for ${command.id}: ${risk.reasons.join("; ")}`);
      }
      if (risk.opensDialog && !allowDialog) {
        throw new Error(`allowDialog=true is required for ${command.id}: ${risk.reasons.join("; ")}`);
      }
      if (!command.path) throw new Error(`Menu path not available for ${command.id}`);

      const clicked = await nativeData(["click-menu", APP_ID], { path: command.path });
      await sleepMs(300);
      return jsonText({ performed: true, command: commandPaletteEntry(command), clicked });
    }
  );

  server.registerTool(
    "garageband_execute_menu_command",
    {
      title: "Execute GarageBand Menu Command",
      description: "Execute a GarageBand menu command by path array or command id from garageband_menu_command_index.",
      inputSchema: {
        path: z.union([z.array(z.string()).min(1), z.string()]).describe("Menu path array or id like 'File > Open...'.")
      }
    },
    async ({ path }) => callNative(["click-menu", APP_ID], { path: normalizeMenuPath(path) })
  );

  server.registerTool(
    "garageband_keystroke",
    {
      title: "Send Keystroke",
      description: "Send a keyboard shortcut to GarageBand after activating it.",
      inputSchema: {
        key: z.string().describe("Single character or named key like space, return, escape, left, right."),
        modifiers: z.array(z.enum(["command", "shift", "option", "control"])).optional()
      }
    },
    async ({ key, modifiers }) => callNative(["keystroke", APP_ID], { key, modifiers: modifiers ?? [] })
  );

  server.registerTool(
    "garageband_transport",
    {
      title: "GarageBand Transport Control",
      description: "Common transport actions via GarageBand keyboard shortcuts.",
      inputSchema: {
        action: z.enum([
          "play_stop",
          "go_to_beginning",
          "record_toggle",
          "cycle_toggle",
          "metronome_toggle",
          "count_in_toggle",
          "move_forward",
          "move_back"
        ])
      }
    },
    async ({ action }) => {
      const shortcut: Record<typeof action, { key: string; modifiers?: string[] }> = {
        play_stop: { key: "space" },
        go_to_beginning: { key: "return" },
        record_toggle: { key: "r" },
        cycle_toggle: { key: "c" },
        metronome_toggle: { key: "k" },
        count_in_toggle: { key: "k", modifiers: ["shift"] },
        move_forward: { key: "." },
        move_back: { key: "," }
      };
      return callNative(["keystroke", APP_ID], { ...shortcut[action], modifiers: shortcut[action].modifiers ?? [] });
    }
  );

  server.registerTool(
    "garageband_type_text",
    {
      title: "Type Text",
      description: "Type Unicode text into the currently focused GarageBand control.",
      inputSchema: {
        text: z.string()
      }
    },
    async ({ text }) => callNative(["type-text", APP_ID], { text })
  );

  server.registerTool(
    "garageband_paste_text",
    {
      title: "Paste Text",
      description: "Paste Unicode text into the focused GarageBand control using the macOS clipboard and Command-V.",
      inputSchema: {
        text: z.string()
      }
    },
    async ({ text }) => callNative(["paste-text", APP_ID], { text })
  );

  server.registerTool(
    "garageband_mouse_click",
    {
      title: "Mouse Click",
      description: "Click absolute screen coordinates. Use AX snapshot geometry to target controls that do not expose AXPress.",
      inputSchema: {
        x: z.number(),
        y: z.number(),
        button: z.enum(["left", "right"]).optional(),
        clicks: z.number().int().min(1).max(3).optional()
      }
    },
    async (input) => callNative(["mouse-click"], input)
  );

  server.registerTool(
    "garageband_mouse_drag",
    {
      title: "Mouse Drag",
      description: "Drag absolute screen coordinates, useful for arranging regions, sliders, automation points, and timeline selections.",
      inputSchema: {
        fromX: z.number(),
        fromY: z.number(),
        toX: z.number(),
        toY: z.number(),
        durationMs: z.number().min(0).max(10000).optional()
      }
    },
    async (input) => callNative(["mouse-drag"], input)
  );

  server.registerTool(
    "garageband_scroll",
    {
      title: "Scroll",
      description: "Send a scroll wheel event to the current pointer/focused GarageBand area.",
      inputSchema: {
        deltaX: z.number().int().optional(),
        deltaY: z.number().int().optional()
      }
    },
    async (input) => callNative(["scroll"], input)
  );

  server.registerTool(
    "garageband_midi_topology",
    {
      title: "CoreMIDI Topology",
      description: "List CoreMIDI sources, destinations, devices, entities, endpoint names, unique IDs, driver owners, and offline/private state for GarageBand MIDI routing diagnostics.",
      inputSchema: {
        query: z.string().optional().describe("Case-insensitive filter over names, display names, manufacturer, model, driver owner, and unique ID."),
        includeDevices: z.boolean().optional().describe("Include device/entity hierarchy. Defaults to true.")
      }
    },
    async (input) => callNative(["midi-topology"], { query: input.query ?? "", includeDevices: input.includeDevices ?? true })
  );

  server.registerTool(
    "garageband_midi_destinations",
    {
      title: "List CoreMIDI Destinations",
      description: "List CoreMIDI output destinations, including IAC Driver buses when enabled.",
      inputSchema: {}
    },
    async () => callNative(["midi-destinations"])
  );

  server.registerTool(
    "garageband_audio_devices",
    {
      title: "List CoreAudio Devices",
      description: "List macOS CoreAudio input/output devices, default devices, stream counts, sample rates, and transport types for GarageBand recording/playback setup.",
      inputSchema: {
        direction: z.enum(["all", "input", "output", "duplex"]).optional().describe("Filter by device capability. Defaults to all."),
        query: z.string().optional().describe("Case-insensitive search over name, manufacturer, UID, model UID, or transport type."),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async (input) => callNative(["audio-devices"], { direction: input.direction ?? "all", query: input.query ?? "", limit: input.limit ?? 500 })
  );

  server.registerTool(
    "garageband_audio_units",
    {
      title: "List Audio Units",
      description: "Enumerate installed macOS AudioUnit components that GarageBand may expose as instruments, effects, generators, MIDI processors, and related plug-ins.",
      inputSchema: {
        category: z
          .enum([
            "all",
            "output",
            "music_device",
            "music_effect",
            "format_converter",
            "effect",
            "mixer",
            "panner",
            "generator",
            "offline_effect",
            "midi_processor"
          ])
          .optional()
          .describe("AudioUnit component category. Defaults to all."),
        query: z.string().optional().describe("Case-insensitive substring over name, type, subtype, manufacturer, or category."),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async (input) => callNative(["audio-units"], { category: input.category ?? "all", query: input.query ?? "", limit: input.limit ?? 500 })
  );

  server.registerTool(
    "garageband_loop_library",
    {
      title: "GarageBand Loop Library",
      description: "Read-only discovery and inspection of Apple Loops installed on this Mac for GarageBand loop-browser/import workflows.",
      inputSchema: {
        action: z.enum(["roots", "search", "inspect"]),
        query: z.string().optional().describe("Substring search over loop filename and relative path."),
        rootPath: z.string().optional().describe("Optional loop root to search; defaults to standard Apple Loops roots."),
        filePath: z.string().optional().describe("Loop file path for inspect."),
        maxDepth: z.number().int().min(1).max(16).optional(),
        limit: z.number().int().min(1).max(5000).optional(),
        includeRaw: z.boolean().optional().describe("Include raw afinfo/mdls output for inspect.")
      }
    },
    async ({ action, query, rootPath, filePath, maxDepth, limit, includeRaw }) => {
      if (action === "roots") {
        return jsonText({ roots: await appleLoopRoots() });
      }
      if (action === "inspect") {
        if (!filePath) throw new Error("filePath is required for inspect");
        return jsonText(await inspectAppleLoop(filePath, includeRaw ?? false));
      }
      return jsonText(await searchAppleLoops({ query, rootPath, maxDepth, limit }));
    }
  );

  server.registerTool(
    "garageband_sound_library",
    {
      title: "GarageBand Sound Library",
      description: "Read-only discovery and inspection of installed GarageBand/Logic sound library resources: samples, instruments, presets, lessons, tags, databases, and plists.",
      inputSchema: {
        action: z.enum(["roots", "search", "inspect"]),
        query: z.string().optional().describe("Substring search over asset filename and relative path."),
        kind: soundLibraryKindSchema.optional().describe("Asset kind filter for search. Defaults to all."),
        rootPath: z.string().optional().describe("Optional sound library root to search; defaults to standard GarageBand/Logic roots."),
        filePath: z.string().optional().describe("Asset file path for inspect."),
        maxDepth: z.number().int().min(1).max(16).optional(),
        limit: z.number().int().min(1).max(5000).optional(),
        includeDirectories: z.boolean().optional().describe("Include matching directories in search results. Defaults to false."),
        includeRaw: z.boolean().optional().describe("Include raw afinfo/mdls output for audio sample inspection.")
      }
    },
    async ({ action, query, kind, rootPath, filePath, maxDepth, limit, includeDirectories, includeRaw }) => {
      if (action === "roots") {
        return jsonText({ roots: await soundLibraryRoots() });
      }
      if (action === "inspect") {
        if (!filePath) throw new Error("filePath is required for inspect");
        return jsonText(await inspectSoundLibraryAsset(filePath, includeRaw ?? false));
      }
      return jsonText(await searchSoundLibrary({ query, kind, rootPath, maxDepth, limit, includeDirectories }));
    }
  );

  server.registerTool(
    "garageband_patch_library",
    {
      title: "GarageBand Patch Library",
      description: "Read-only semantic discovery and inspection of GarageBand/Logic patch packages, channel strips, plug-in settings, and AudioUnit presets.",
      inputSchema: {
        action: z.enum(["roots", "status", "search", "inspect"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        query: z.string().optional().describe("Patch/preset filename, category, source, or path substring. For inspect, used when filePath is omitted."),
        kind: patchLibraryKindSchema.optional().describe("Patch resource kind filter. Defaults to all."),
        source: z.enum(["all", "app", "system", "user", "custom"]).optional().describe("Root source filter for search/status. Defaults to all."),
        rootPath: z.string().optional().describe("Optional custom patch root to search."),
        filePath: z.string().optional().describe("Patch package or preset file path for inspect."),
        maxDepth: z.number().int().min(1).max(16).optional(),
        limit: z.number().int().min(1).max(5000).optional(),
        includeRaw: z.boolean().optional().describe("Include raw parsed data.plist/plist or raw printable strings. Defaults to false.")
      }
    },
    async ({ action, appPath, query, kind, source, rootPath, filePath, maxDepth, limit, includeRaw }) => {
      if (action === "roots") return jsonText({ roots: await patchLibraryRoots(appPath) });
      if (action === "status") return jsonText(await patchLibraryStatus(appPath));
      if (action === "inspect") return jsonText(await inspectPatchLibraryItem({ appPath, filePath, query, includeRaw, limit }));
      return jsonText(await searchPatchLibrary({ appPath, rootPath, query, kind, source, maxDepth, limit }));
    }
  );

  server.registerTool(
    "garageband_app_bundle",
    {
      title: "GarageBand App Bundle",
      description: "Read-only inspection of the installed GarageBand.app bundle: Info.plist capabilities, document/UTI declarations, executable metadata, and bundled resources.",
      inputSchema: {
        action: z.enum(["summary", "info_plist", "document_types", "resources", "inspect_resource"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        query: z.string().optional().describe("Substring search over resource filename and relative path."),
        kind: appBundleResourceKindSchema.optional().describe("Resource kind filter for resources. Defaults to all."),
        relativePath: z.string().optional().describe("Resource-relative path for inspect_resource, e.g. 'Project Templates/NewProject'."),
        filePath: z.string().optional().describe("Absolute path inside GarageBand.app for inspect_resource."),
        maxDepth: z.number().int().min(1).max(16).optional(),
        limit: z.number().int().min(1).max(5000).optional(),
        includeDirectories: z.boolean().optional().describe("Include matching directories in resource search. Defaults to true."),
        includeRaw: z.boolean().optional().describe("Include raw Info.plist or raw media metadata where applicable.")
      }
    },
    async ({ action, appPath, query, kind, relativePath, filePath, maxDepth, limit, includeDirectories, includeRaw }) => {
      if (action === "info_plist") {
        const info = await appBundleInfo(appPath, includeRaw ?? true);
        return jsonText({ path: info.infoPlist.path, ok: info.infoPlist.ok, info: info.rawInfoPlist ?? info });
      }
      if (action === "document_types") {
        const info = await appBundleInfo(appPath, includeRaw ?? false);
        return jsonText({
          appPath: info.path,
          identity: info.identity,
          documentTypes: info.documentTypes,
          exportedTypes: info.exportedTypes,
          importedTypes: info.importedTypes,
          counts: info.capabilities
        });
      }
      if (action === "resources") {
        return jsonText(await searchAppBundleResources({ appPath, query, kind, maxDepth, limit, includeDirectories }));
      }
      if (action === "inspect_resource") {
        return jsonText(await inspectAppBundleResource({ appPath, relativePath, filePath, includeRaw }));
      }
      return jsonText(await appBundleInfo(appPath, includeRaw ?? false));
    }
  );

  server.registerTool(
    "garageband_music_app_resources",
    {
      title: "GarageBand Music Apps Resources",
      description: "Read-only inspection of GarageBand's bundled Apple Music Apps resource frameworks: MAResources, MAResourcesGB, MAResourcesPlugInsShared mappings, images, PDFs, asset catalogs, and plists.",
      inputSchema: {
        action: z.enum(["status", "frameworks", "search", "inspect", "mapping"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        framework: z.string().optional().describe("Framework name or bundle id, e.g. MAResourcesGB or com.apple.music.apps.MAResourcesGB."),
        query: z.string().optional().describe("Substring search over filenames/paths or flattened mapping rows."),
        kind: musicAppResourceKindSchema.optional().describe("Resource kind filter for search. Defaults to all."),
        relativePath: z.string().optional().describe("Resource-relative path inside the selected framework Resources directory for inspect."),
        filePath: z.string().optional().describe("Absolute path inside one of the GarageBand Music Apps resource frameworks for inspect."),
        maxDepth: z.number().int().min(1).max(12).optional(),
        flatten: z.boolean().optional().describe("Flatten plist/mapping values into key/value rows for inspect/mapping. Defaults to true for mapping."),
        includeRaw: z.boolean().optional().describe("Include raw parsed plist or raw media metadata where applicable. Defaults to false."),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, appPath, framework, query, kind, relativePath, filePath, maxDepth, flatten, includeRaw, limit }) => {
      if (action === "status") return jsonText(await musicAppResourcesStatus(appPath));
      if (action === "frameworks") return jsonText(await musicAppResourceFrameworks(appPath));
      if (action === "inspect") return jsonText(await inspectMusicAppResource({ appPath, framework, relativePath, filePath, includeRaw, flatten, limit }));
      if (action === "mapping") return jsonText(await musicAppResourceMapping({ appPath, framework, query, flatten, includeRaw, limit }));
      return jsonText(await walkMusicAppResourceFiles({ appPath, framework, query, kind, maxDepth, limit }));
    }
  );

  server.registerTool(
    "garageband_asset_catalogs",
    {
      title: "GarageBand Asset Catalogs",
      description: "Read-only discovery, inspection, and search of compiled CoreUI .car asset catalogs embedded in GarageBand.app and bundled frameworks.",
      inputSchema: {
        action: z.enum(["status", "list", "inspect", "search"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        query: z.string().optional().describe("Substring search over asset names, rendition names, types, sizes, colorspaces, and related assetutil fields."),
        catalogQuery: z.string().optional().describe("Optional catalog filename/path/owner filter before asset search."),
        assetType: assetCatalogAssetTypeSchema.optional().describe("AssetType filter for search. Defaults to all."),
        relativePath: z.string().optional().describe("App-relative .car path for inspect, e.g. Contents/Resources/Assets.car."),
        filePath: z.string().optional().describe("Absolute .car path inside GarageBand.app for inspect."),
        maxDepth: z.number().int().min(1).max(16).optional(),
        includeAssets: z.boolean().optional().describe("Include compact asset entries for inspect. Defaults to false."),
        includeRaw: z.boolean().optional().describe("Include raw assetutil entries for inspect. Defaults to false."),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, appPath, query, catalogQuery, assetType, relativePath, filePath, maxDepth, includeAssets, includeRaw, limit }) => {
      if (action === "status") return jsonText(await assetCatalogsStatus(appPath));
      if (action === "list") return jsonText(await assetCatalogFiles({ appPath, query: catalogQuery ?? query, maxDepth, limit }));
      if (action === "inspect") return jsonText(await inspectAssetCatalog({ appPath, relativePath, filePath, includeAssets, includeRaw, limit }));
      return jsonText(await searchAssetCatalogs({ appPath, query, catalogQuery, assetType, limit }));
    }
  );

  server.registerTool(
    "garageband_launch_services",
    {
      title: "GarageBand LaunchServices",
      description: "Read-only LaunchServices registration and file-association inspection for GarageBand document types, UTIs, extensions, and claims.",
      inputSchema: {
        action: z.enum(["status", "document_types", "search", "inspect_file"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        query: z.string().optional().describe("Substring search over lsregister -dump blocks. Defaults to garageband for search."),
        filePath: z.string().optional().describe("File/package path for inspect_file."),
        includeDatabase: z.boolean().optional().describe("Include LaunchServices database matches for document_types. Defaults to false."),
        includeRaw: z.boolean().optional().describe("Include raw matched lsregister blocks for search. Defaults to false."),
        limit: z.number().int().min(1).max(500).optional()
      }
    },
    async ({ action, appPath, query, filePath, includeDatabase, includeRaw, limit }) => {
      if (action === "status") return jsonText(await launchServicesStatus(appPath));
      if (action === "document_types") return jsonText(await launchServicesDocumentTypes(appPath, includeDatabase ?? false));
      if (action === "inspect_file") {
        if (!filePath) throw new Error("filePath is required for inspect_file");
        return jsonText(await inspectLaunchServicesFile(filePath));
      }
      return jsonText(await launchServicesDumpBlocks({ query: query ?? "garageband", limit, includeRaw: includeRaw ?? false }));
    }
  );

  server.registerTool(
    "garageband_bundled_components",
    {
      title: "GarageBand Bundled Components",
      description: "Read-only discovery and inspection of GarageBand.app bundled frameworks, MIDI device plug-ins, QuickLook/Thumbnail extensions, and Spotlight importers.",
      inputSchema: {
        action: z.enum(["summary", "list", "search", "inspect"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        kind: bundledComponentKindSchema.optional().describe("Component kind filter. Defaults to all."),
        query: z.string().optional().describe("Substring search over component filename, kind, and app-relative path."),
        componentPath: z.string().optional().describe("Absolute path inside GarageBand.app for inspect."),
        name: z.string().optional().describe("Component name or filename for inspect, e.g. MAAudioEngine or GarageBandQuickLookExtension.appex."),
        includeInfoPlist: z.boolean().optional().describe("Include raw parsed Info.plist values. Defaults to false for list/search and true for inspect."),
        maxDepth: z.number().int().min(1).max(12).optional(),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, appPath, kind, query, componentPath, name, includeInfoPlist, maxDepth, limit }) => {
      if (action === "inspect") {
        return jsonText(await inspectBundledComponent({ appPath, componentPath, name, includeInfoPlist, maxDepth, limit }));
      }
      return jsonText(
        await listBundledComponents({
          appPath,
          kind,
          query: action === "search" ? query : undefined,
          includeInfoPlist: includeInfoPlist ?? false,
          limit
        })
      );
    }
  );

  server.registerTool(
    "garageband_control_surfaces",
    {
      title: "GarageBand Control Surfaces",
      description: "Read-only discovery and inspection of GarageBand bundled MIDI Device Plug-ins/control surfaces such as Logic Remote and iControl.",
      inputSchema: {
        action: z.enum(["status", "list", "search", "inspect"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        query: z.string().optional().describe("Substring search over bundle names, identifiers, and executable strings."),
        name: z.string().optional().describe("Control surface bundle name or bundle id for inspect, e.g. Logic Remote or iControl."),
        bundlePath: z.string().optional().describe("Absolute .bundle path inside GarageBand MIDI Device Plug-ins for inspect."),
        includeStrings: z.boolean().optional().describe("Include executable printable string summary. Defaults to false for list/search and true for inspect."),
        includeRawInfoPlist: z.boolean().optional().describe("Include raw parsed Info.plist for inspect. Defaults to false."),
        limit: z.number().int().min(1).max(500).optional()
      }
    },
    async ({ action, appPath, query, name, bundlePath, includeStrings, includeRawInfoPlist, limit }) => {
      if (action === "status") return jsonText(await controlSurfacesStatus(appPath));
      if (action === "inspect") return jsonText(await inspectControlSurface({ appPath, name: name ?? query, bundlePath, includeStrings, includeRawInfoPlist }));
      return jsonText(await controlSurfaceBundles({ appPath, query, includeStrings: includeStrings ?? action === "search", limit }));
    }
  );

  server.registerTool(
    "garageband_user_state",
    {
      title: "GarageBand User State",
      description: "Read-only discovery, search, and inspection of GarageBand user-state roots: sandbox containers, Audio Music Apps, user projects, preferences, caches, saved state, logs, and shared file lists.",
      inputSchema: {
        action: z.enum(["status", "roots", "search", "inspect"]),
        kind: userStateRootKindSchema.optional().describe("User-state root kind filter. Defaults to all."),
        resourceKind: userStateResourceKindSchema.optional().describe("Resource kind filter for search. Defaults to all."),
        query: z.string().optional().describe("Substring search over root labels, paths, filenames, relative paths, and resource kinds."),
        rootPath: z.string().optional().describe("Optional standard GarageBand user-state root or subdirectory to search."),
        filePath: z.string().optional().describe("Absolute path inside a standard GarageBand user-state root for inspect."),
        includeDirectories: z.boolean().optional().describe("Include ordinary directories in search results. Project and preset packages are always eligible."),
        includeRaw: z.boolean().optional().describe("Include raw parsed plist/project/preset data where supported. Defaults to false."),
        includeStrings: z.boolean().optional().describe("Include printable strings for binary/non-plist files where useful. Defaults to false."),
        maxDepth: z.number().int().min(1).max(16).optional(),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, kind, resourceKind, query, rootPath, filePath, includeDirectories, includeRaw, includeStrings, maxDepth, limit }) => {
      if (action === "status") return jsonText(await userStateStatus());
      if (action === "roots") return jsonText(await userStateRoots(kind ?? "all"));
      if (action === "inspect") {
        if (!filePath) throw new Error("filePath is required for inspect");
        return jsonText(await inspectUserStateItem({ filePath, includeRaw, includeStrings, maxDepth, limit }));
      }
      return jsonText(await searchUserState({ kind, resourceKind, query, rootPath, includeDirectories, maxDepth, limit }));
    }
  );

  server.registerTool(
    "garageband_projectdata",
    {
      title: "GarageBand ProjectData Reverse Engineering",
      description: "Read-only reverse engineering and guarded experimental copy-patching of GarageBand private projectData files inside .band packages.",
      inputSchema: {
        action: projectDataActionSchema,
        projectPath: z.string().optional().describe("Path to a .band/.gbProj project package for inspect/search/extract/experimental_patch."),
        relativePath: z.string().optional().describe("Project-relative ProjectData path. Defaults to projectData, ProjectData, then Alternatives/000/ProjectData."),
        projectPaths: z.array(z.string()).optional().describe("Project paths for schema aggregation."),
        roots: z.array(z.string()).optional().describe("Roots for schema project discovery."),
        beforeProjectPath: z.string().optional().describe("Before project path for diff."),
        afterProjectPath: z.string().optional().describe("After project path for diff."),
        beforeRelativePath: z.string().optional(),
        afterRelativePath: z.string().optional(),
        query: z.string().optional().describe("Search/extract query over ProjectData text."),
        replacements: z.array(z.object({ search: z.string(), replace: z.string() })).optional().describe("Literal search/replace operations for experimental_patch."),
        targetDir: z.string().optional().describe("Disposable output directory for experimental_patch. Defaults to ./out."),
        includeRaw: z.boolean().optional().describe("Include up to 1MB raw ProjectData text for inspect. Defaults to false."),
        allowExperimentalWrite: z.boolean().optional().describe("Required for experimental_patch; writes only a copied disposable project package."),
        openAfterPatch: z.boolean().optional().describe("Open copied project after experimental_patch and wait for GarageBand session evidence."),
        waitMs: z.number().int().min(0).max(120000).optional(),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, projectPath, relativePath, projectPaths, roots, beforeProjectPath, afterProjectPath, beforeRelativePath, afterRelativePath, query, replacements, targetDir, includeRaw, allowExperimentalWrite, openAfterPatch, waitMs, limit }) => {
      if (action === "schema") return jsonText(await projectDataSchema({ projectPaths, roots, limit }));
      if (action === "diff") {
        if (!beforeProjectPath || !afterProjectPath) throw new Error("beforeProjectPath and afterProjectPath are required for diff");
        return jsonText(await diffProjectData({ beforeProjectPath, afterProjectPath, beforeRelativePath, afterRelativePath, limit }));
      }
      if (!projectPath) throw new Error("projectPath is required");
      if (action === "inspect") return jsonText(await inspectProjectData({ projectPath, relativePath, includeRaw, limit }));
      if (action === "search") {
        if (!query) throw new Error("query is required for search");
        return jsonText(await searchProjectData({ projectPath, relativePath, query, limit }));
      }
      if (action === "extract") return jsonText(await extractProjectData({ projectPath, relativePath, query, limit }));
      return jsonText(await experimentalPatchProjectData({ projectPath, relativePath, replacements, targetDir, allowExperimentalWrite, openAfterPatch, waitMs }));
    }
  );

  server.registerTool(
    "garageband_capability_map",
    {
      title: "GarageBand Capability Map",
      description: "Unified GarageBand coverage map across direct MCP tools, executable recipes, experimental reverse-engineering paths, and unavailable private APIs.",
      inputSchema: {
        action: capabilityMapActionSchema.optional().describe("Defaults to summary.")
      }
    },
    async ({ action }) => jsonText(await getCapabilityMap(action ?? "summary"))
  );

  server.registerTool(
    "garageband_track_workflow",
    {
      title: "GarageBand Track Workflow",
      description: "High-level disposable-project workflow for creating and verifying GarageBand track types and common track controls.",
      inputSchema: {
        action: z.enum(["status", "create_type", "verify_controls", "delete_selected", "recipe"]),
        trackType: workflowTrackTypeSchema.optional(),
        trackNumber: z.number().int().min(1).optional(),
        allowDestructive: z.boolean().optional().describe("Required for delete_selected.")
      }
    },
    async (input) => jsonText(await trackWorkflow(input))
  );

  server.registerTool(
    "garageband_import_workflow",
    {
      title: "GarageBand Import Workflow",
      description: "Preflight and import/open MIDI, audio, movie, and loop files against the current or requested GarageBand project.",
      inputSchema: {
        action: z.enum(["preflight", "import", "recipe"]),
        filePath: z.string().optional(),
        projectPath: z.string().optional(),
        allowDialog: z.boolean().optional(),
        waitMs: z.number().int().min(0).max(120000).optional()
      }
    },
    async (input) => jsonText(await importWorkflow(input))
  );

  server.registerTool(
    "garageband_region_workflow",
    {
      title: "GarageBand Region Workflow",
      description: "High-level visible-region workflow for select/split/join/delete plus executable recipes for move, resize, loop, and quantize.",
      inputSchema: {
        action: z.enum(["status", "list", "select", "split_at_playhead", "join_selected", "delete_selected", "recipe"]),
        index: z.number().int().min(1).optional(),
        nameContains: z.string().optional(),
        allowDestructive: z.boolean().optional().describe("Required for delete_selected.")
      }
    },
    async (input) => jsonText(await regionWorkflow(input))
  );

  server.registerTool(
    "garageband_mix_workflow",
    {
      title: "GarageBand Mix Workflow",
      description: "High-level mix-control workflow for mute, solo, input monitoring, volume, pan, and automation menu status.",
      inputSchema: {
        action: z.enum(["status", "verify_track_controls", "mute_toggle", "solo_toggle", "input_monitoring_toggle", "set_volume", "set_pan", "recipe"]),
        trackNumber: z.number().int().min(1).optional(),
        value: z.number().optional(),
        allowDestructive: z.boolean().optional()
      }
    },
    async (input) => jsonText(await mixWorkflow(input))
  );

  server.registerTool(
    "garageband_panel_workflow",
    {
      title: "GarageBand Panel Workflow",
      description: "Open and verify GarageBand panels such as Smart Controls, Editor, Keyboard, Musical Typing, and Loop Browser with AX and optional screenshots.",
      inputSchema: {
        action: z.enum(["status", "show_verify", "recipe"]),
        panel: z.enum(panelNames).optional(),
        screenshotPath: z.string().optional()
      }
    },
    async (input) => jsonText(await panelWorkflow(input))
  );

  server.registerTool(
    "garageband_export_workflow",
    {
      title: "GarageBand Export Workflow",
      description: "Export GarageBand projects to WAVE, AIFF, MP3, or AAC and validate the generated media file.",
      inputSchema: {
        action: z.enum(["status", "export_format", "export_all", "recipe"]),
        outDir: z.string().optional(),
        outPath: z.string().optional(),
        format: exportFormatSchema.optional(),
        waitMs: z.number().int().min(0).max(120000).optional()
      }
    },
    async (input) => jsonText(await exportWorkflow(input))
  );

  server.registerTool(
    "garageband_project_workflow",
    {
      title: "GarageBand Project Workflow",
      description: "High-level workflow for opening, saving copies, reopening targets, closing, and relaunching GarageBand projects.",
      inputSchema: {
        action: z.enum(["status", "open_project", "save_copy", "save_copy_and_reopen", "close_front_document", "relaunch", "recipe"]),
        projectPath: z.string().optional(),
        overwrite: z.boolean().optional(),
        waitMs: z.number().int().min(0).max(120000).optional(),
        allowDestructive: z.boolean().optional().describe("Required for close_front_document.")
      }
    },
    async (input) => jsonText(await projectWorkflow(input))
  );

  server.registerTool(
    "garageband_security_profile",
    {
      title: "GarageBand Security Profile",
      description: "Read-only inspection of GarageBand.app code-signing metadata, entitlements, privacy usage descriptions, iCloud containers, and extended attributes.",
      inputSchema: {
        action: z.enum(["summary", "signature", "entitlements", "xattrs"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        includeRaw: z.boolean().optional().describe("Include raw codesign output or entitlements XML. Defaults to false."),
        includeXattrValues: z.boolean().optional().describe("Include extended-attribute values. Defaults to false; App Store metadata can be large/binary.")
      }
    },
    async ({ action, appPath, includeRaw, includeXattrValues }) => {
      if (action === "signature") return jsonText(await codesignSignature(appPath, includeRaw ?? false));
      if (action === "entitlements") return jsonText(await codesignEntitlements(appPath, includeRaw ?? false));
      if (action === "xattrs") return jsonText(await appExtendedAttributes(appPath, includeXattrValues ?? false));
      return jsonText(await securityProfile({ appPath, includeRaw, includeXattrValues }));
    }
  );

  server.registerTool(
    "garageband_spotlight",
    {
      title: "GarageBand Spotlight Metadata",
      description: "Read-only Spotlight importer discovery, mdfind search, and mdls metadata inspection for GarageBand projects/templates/lessons, Logic projects, audio, and movie assets.",
      inputSchema: {
        action: z.enum(["status", "search", "inspect"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path for bundled importer status. Defaults to /Applications/GarageBand.app."),
        kind: spotlightSearchKindSchema.optional().describe("Fixed Spotlight content-type search kind. Defaults to any_garageband."),
        query: z.string().optional().describe("Substring filter over returned paths after the fixed Spotlight query runs."),
        rootPath: z.string().optional().describe("Optional mdfind -onlyin root."),
        filePath: z.string().optional().describe("Path for inspect/mdls."),
        attributes: z.array(z.string()).optional().describe("mdls attributes to read. Defaults to GarageBand-relevant metadata keys."),
        includeMetadata: z.boolean().optional().describe("Include mdls metadata for each search result. Defaults to false."),
        includeRaw: z.boolean().optional().describe("Include raw mdls output for inspect. Defaults to false."),
        limit: z.number().int().min(1).max(1000).optional()
      }
    },
    async ({ action, appPath, kind, query, rootPath, filePath, attributes, includeMetadata, includeRaw, limit }) => {
      if (action === "status") return jsonText(await spotlightImporters(appPath));
      if (action === "inspect") {
        if (!filePath) throw new Error("filePath is required for inspect");
        return jsonText(await spotlightMetadata(filePath, attributes ?? defaultSpotlightAttributes, includeRaw ?? false));
      }
      return jsonText(await searchSpotlight({ kind, query, rootPath, limit, includeMetadata, attributes }));
    }
  );

  server.registerTool(
    "garageband_quicklook",
    {
      title: "GarageBand Quick Look",
      description: "Read-only Quick Look extension discovery plus guarded qlmanage thumbnail generation and preview-asset inspection for GarageBand project packages.",
      inputSchema: {
        action: z.enum(["status", "inspect", "thumbnail"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path for bundled extension status. Defaults to /Applications/GarageBand.app."),
        filePath: z.string().optional().describe("GarageBand project/template/media path for inspect or thumbnail."),
        outputDir: z.string().optional().describe("Directory for qlmanage thumbnail output. Defaults to ./out/quicklook."),
        size: z.number().int().min(32).max(4096).optional().describe("Thumbnail size in pixels. Defaults to 512."),
        timeoutMs: z.number().int().min(1000).max(60000).optional().describe("qlmanage timeout. Defaults to 10000."),
        includeRaw: z.boolean().optional().describe("Include raw mdls output for inspect. Defaults to false."),
        allowWrite: z.boolean().optional().describe("Required for thumbnail because qlmanage writes generated files.")
      }
    },
    async ({ action, appPath, filePath, outputDir, size, timeoutMs, includeRaw, allowWrite }) => {
      if (action === "status") return jsonText(await quickLookExtensions(appPath));
      if (!filePath) throw new Error("filePath is required for inspect or thumbnail");
      if (action === "inspect") return jsonText(await quickLookInspectTarget(filePath, includeRaw ?? false));
      return jsonText(await quickLookThumbnail({ filePath, outputDir, size, timeoutMs, allowWrite }));
    }
  );

  server.registerTool(
    "garageband_help_resources",
    {
      title: "GarageBand Help Resources",
      description: "Read-only listing, reading, and search of GarageBand bundled Help menu, Quick Help, overlay help, What's New, and local HTML help resources.",
      inputSchema: {
        action: z.enum(["status", "files", "read", "search"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        locale: z.string().optional().describe("Locale directory without .lproj. Defaults to en."),
        kind: helpResourceKindSchema.optional().describe("Help resource kind. Defaults to all."),
        query: z.string().optional().describe("Substring search over flattened help keys/text."),
        fileName: z.string().optional().describe("Locale-local help filename, e.g. QuickHelp.plist or WhatsNew.html."),
        flatten: z.boolean().optional().describe("Flatten parsed plist values into key/value rows for read."),
        includeRaw: z.boolean().optional().describe("Include raw parsed plist or raw HTML for read. Defaults to false."),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, appPath, locale, kind, query, fileName, flatten, includeRaw, limit }) => {
      if (action === "status") return jsonText(await helpResourcesStatus(appPath));
      if (action === "files") return jsonText(await helpResourceFiles({ appPath, locale, kind }));
      if (action === "read") return jsonText(await readHelpResource({ appPath, locale, fileName, kind, flatten, includeRaw, limit }));
      return jsonText(await searchHelpResources({ appPath, locale, query, kind, limit }));
    }
  );

  server.registerTool(
    "garageband_nib_resources",
    {
      title: "GarageBand NIB Resources",
      description: "Read-only listing, search, and printable-string inspection of GarageBand compiled .nib UI resources for dialogs, preferences, editors, export/share sheets, panels, and lesson views.",
      inputSchema: {
        action: z.enum(["status", "list", "inspect", "search"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        locale: z.string().optional().describe("Locale directory without .lproj. Defaults to all for list/search and Base for fileName inspect."),
        kind: nibResourceKindSchema.optional().describe("NIB resource kind filter. Defaults to all."),
        query: z.string().optional().describe("Substring search over filenames, paths, kinds, and printable NIB strings."),
        fileName: z.string().optional().describe("NIB filename for inspect, e.g. ExportSongToDiskAccessoryView.nib."),
        relativePath: z.string().optional().describe("Resource-relative NIB path for inspect, e.g. Base.lproj/Preferences.nib."),
        filePath: z.string().optional().describe("Absolute NIB path inside GarageBand.app/Contents/Resources for inspect."),
        includeStrings: z.boolean().optional().describe("Include raw printable strings for inspect. Defaults to false."),
        includeMatches: z.boolean().optional().describe("Include more matching strings for search. Defaults to false."),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, appPath, locale, kind, query, fileName, relativePath, filePath, includeStrings, includeMatches, limit }) => {
      if (action === "status") return jsonText(await nibResourcesStatus(appPath));
      if (action === "list") return jsonText(await nibResourceFiles({ appPath, locale, kind, query, limit }));
      if (action === "inspect") return jsonText(await inspectNibResource({ appPath, locale, fileName, relativePath, filePath, includeStrings, limit }));
      return jsonText(await searchNibResources({ appPath, locale, query, kind, limit, includeMatches }));
    }
  );

  server.registerTool(
    "garageband_preferences",
    {
      title: "GarageBand Preferences",
      description: "Read-only discovery, parsing, and search of GarageBand/Logic-related macOS user defaults plist files under standard Preferences roots.",
      inputSchema: {
        action: z.enum(["domains", "read", "search"]),
        query: z.string().optional().describe("Substring search over preference file names for domains, or flattened key/value rows for search."),
        kind: preferenceKeyKindSchema.optional().describe("Preference key kind filter for search. Defaults to all."),
        domain: z.string().optional().describe("Preference domain for read/search, e.g. com.apple.garageband10."),
        filePath: z.string().optional().describe("Absolute GarageBand/Logic-related plist path under a standard Preferences root."),
        includeValues: z.boolean().optional().describe("Include primitive preference values in flattened rows. Defaults to false for read and true for search."),
        includeRaw: z.boolean().optional().describe("Include raw parsed plist for read. Defaults to false."),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, query, kind, domain, filePath, includeValues, includeRaw, limit }) => {
      if (action === "domains") {
        return jsonText(await discoverPreferenceFiles({ query, includeSummary: true, limit }));
      }
      if (action === "read") {
        return jsonText(await readPreferenceFile({ domain, filePath, includeValues: includeValues ?? false, includeRaw, limit }));
      }
      return jsonText(await searchPreferences({ query, kind, domain, filePath, includeValues: includeValues ?? true, limit }));
    }
  );

  server.registerTool(
    "garageband_localized_resources",
    {
      title: "GarageBand Localized Resources",
      description: "Read-only search and parsing of GarageBand.app localized strings, stringdicts, menu plists, Quick Help plists, and related UI text resources.",
      inputSchema: {
        action: z.enum(["locales", "files", "search", "read"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        locale: z.string().optional().describe("Locale directory without .lproj. Defaults to en."),
        kind: localizedResourceKindSchema.optional().describe("Resource kind filter. Defaults to all."),
        query: z.string().optional().describe("Substring search over flattened keys and values."),
        fileName: z.string().optional().describe("Locale-local filename, e.g. Localizable.strings or QuickHelp.plist."),
        relativePath: z.string().optional().describe("Resources-relative path for read, e.g. en.lproj/AppMenu.plist."),
        flatten: z.boolean().optional().describe("Flatten parsed plist/string values into key/value rows for read."),
        limit: z.number().int().min(1).max(5000).optional()
      }
    },
    async ({ action, appPath, locale, kind, query, fileName, relativePath, flatten, limit }) => {
      if (action === "locales") return jsonText(await localizedResourceLocales(appPath));
      if (action === "files") return jsonText(await localizedResourceFiles({ appPath, locale, kind }));
      if (action === "read") return jsonText(await readLocalizedResource({ appPath, locale, fileName, relativePath, flatten, limit }));
      return jsonText(await searchLocalizedResources({ appPath, locale, query, fileName, kind, limit }));
    }
  );

  server.registerTool(
    "garageband_key_commands",
    {
      title: "GarageBand Key Commands",
      description: "Read-only inspection of bundled GarageBand/Logic key-command profiles and DefaultTouchBarAssignments command-id metadata.",
      inputSchema: {
        action: z.enum(["profiles", "inspect_profile", "touch_bar"]),
        appPath: z.string().optional().describe("Optional GarageBand.app path. Defaults to /Applications/GarageBand.app."),
        profile: z.string().optional().describe("Key command profile name, e.g. Default, U.S., or • Pro Tools. Defaults to Default."),
        filePath: z.string().optional().describe("Absolute .logikcs file path inside GarageBand.app/Contents/Resources/Key Commands."),
        query: z.string().optional().describe("Substring filter over Touch Bar command id, short name, or color."),
        includeRaw: z.boolean().optional().describe("Include raw XML and raw opaque blob base64. Defaults to false."),
        includeInflated: z.boolean().optional().describe("Include inflated TouchBarAssignments opaque blob as base64. Defaults to false.")
      }
    },
    async ({ action, appPath, profile, filePath, query, includeRaw, includeInflated }) => {
      if (action === "profiles") return jsonText(await listKeyCommandProfiles(appPath));
      if (action === "inspect_profile") return jsonText(await inspectKeyCommandProfile({ appPath, profile, filePath, includeRaw }));
      return jsonText(await inspectTouchBarAssignments({ appPath, query, includeRaw, includeInflated }));
    }
  );

  server.registerTool(
    "garageband_loop_database",
    {
      title: "GarageBand Loop Database",
      description: "Read-only queries against the local Audio Music Apps LoopsDatabaseV10.db index used by GarageBand/Logic loop browsers.",
      inputSchema: {
        action: z.enum(["status", "search", "keywords", "jam_packs", "inspect"]),
        databasePath: z.string().optional().describe("Optional LoopsDatabaseV10.db path; defaults to ~/Music/Audio Music Apps/Databases/LoopsDatabaseV10.db."),
        query: z.string().optional().describe("Substring search over loop names, metadata, keywords, or jam pack names depending on action."),
        loopId: z.string().optional().describe("Loop id string for inspect. IDs are strings to avoid JavaScript integer precision loss."),
        fileName: z.string().optional().describe("Loop filename for inspect."),
        instrumentType: z.string().optional().describe("Exact instrumentType filter for search, e.g. Keyboards."),
        genre: z.string().optional().describe("Exact genre filter for search, e.g. Hip Hop."),
        collection: z.string().optional().describe("Exact collection filter for search."),
        author: z.string().optional().describe("Exact author filter for search."),
        tempoMin: z.number().int().optional().describe("Minimum tempo for search."),
        tempoMax: z.number().int().optional().describe("Maximum tempo for search."),
        hasMidi: z.boolean().optional().describe("Filter loops with embedded MIDI metadata."),
        categoryId: z.number().int().optional().describe("Keyword category id filter for keywords."),
        limit: z.number().int().min(1).max(1000).optional()
      }
    },
    async ({ action, databasePath, query, loopId, fileName, instrumentType, genre, collection, author, tempoMin, tempoMax, hasMidi, categoryId, limit }) => {
      if (action === "status") return jsonText(await loopsDatabaseStatus(databasePath));
      if (action === "keywords") return jsonText(await loopsDatabaseKeywords({ query, categoryId, limit, databasePath }));
      if (action === "jam_packs") return jsonText(await loopsDatabaseJamPacks({ query, limit, databasePath }));
      if (action === "inspect") return jsonText(await inspectLoopsDatabaseEntry({ loopId, fileName, databasePath }));
      return jsonText(await searchLoopsDatabase({ query, instrumentType, genre, collection, author, tempoMin, tempoMax, hasMidi, limit, databasePath }));
    }
  );

  server.registerTool(
    "garageband_send_midi",
    {
      title: "Send CoreMIDI Events",
      description: "Send note, CC, program, pressure, pitch bend, or raw events to a CoreMIDI destination such as an IAC Driver bus.",
      inputSchema: {
        destination: z.string().optional().describe("Destination name substring. Omit to use the first destination."),
        events: z.array(z.record(z.any())).describe("Events with type note_on, note_off, cc, program, channel_pressure, poly_pressure, pitch_bend, raw; include timeMs for scheduling."),
        channel: z.number().int().min(0).max(15).optional()
      }
    },
    async ({ destination, events, channel }) =>
      callNative(["midi-send"], { destination: destination ?? "", events, channel: channel ?? 0 })
  );

  server.registerTool(
    "garageband_create_midi_file",
    {
      title: "Create MIDI File",
      description: "Create a Standard MIDI File from an AI-friendly JSON arrangement spec.",
      inputSchema: {
        outPath: z.string().describe("Where to write the .mid file."),
        spec: z.object({
          tempo: z.number().min(20).max(300).optional(),
          ticksPerBeat: z.number().int().min(24).max(1920).optional(),
          tracks: z.array(z.any()).min(1)
        })
      }
    },
    async ({ outPath, spec }) => jsonText(await writeMidiFile(spec, outPath))
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
