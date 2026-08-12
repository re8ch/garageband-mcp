import { createHash, randomUUID } from "node:crypto";
import { copyFile, cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ArtifactRef, AssetRef } from "./types.js";

export async function sha256File(filePath: string) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

export async function assetFromPath(filePath: string, kind: AssetRef["kind"]): Promise<AssetRef> {
  const resolved = path.resolve(filePath);
  const info = await stat(resolved);
  return {
    id: randomUUID(),
    name: path.basename(resolved),
    path: resolved,
    kind,
    bytes: info.isFile() ? info.size : undefined,
    sha256: info.isFile() ? await sha256File(resolved) : undefined
  };
}

export async function artifactFromPath(filePath: string, kind: ArtifactRef["kind"]): Promise<ArtifactRef> {
  return { ...(await assetFromPath(filePath, kind)), createdAt: new Date().toISOString() };
}

export async function copyAssetIsolated(sourcePath: string, targetDirectory: string) {
  const source = path.resolve(sourcePath);
  const info = await stat(source);
  await mkdir(targetDirectory, { recursive: true });
  const target = path.join(targetDirectory, path.basename(source));
  if (info.isDirectory()) await cp(source, target, { recursive: true, force: false, errorOnExist: true });
  else await copyFile(source, target);
  return target;
}

export async function writeBase64Asset(data: string, fileName: string, targetDirectory: string) {
  if (!/^[\w .()+\-#]+$/u.test(fileName) || fileName.includes("..")) throw new Error("Unsafe fileName");
  await mkdir(targetDirectory, { recursive: true });
  const target = path.join(targetDirectory, fileName);
  await writeFile(target, Buffer.from(data, "base64"), { flag: "wx" });
  return target;
}

export async function writeJsonArtifact(filePath: string, value: unknown) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2), { flag: "wx" });
  return filePath;
}
