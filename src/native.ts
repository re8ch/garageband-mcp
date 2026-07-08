import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const nativeBinary = path.join(projectRoot, "native", "garageband-bridge");

export type NativeResult<T = unknown> = {
  ok: boolean;
  data?: T;
  error?: string;
};

export async function ensureNativeBinary(): Promise<string> {
  await access(nativeBinary);
  return nativeBinary;
}

export async function runNative<T = unknown>(args: string[], input?: unknown): Promise<NativeResult<T>> {
  const bin = await ensureNativeBinary();

  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      resolve({ ok: false, error: error.message });
    });
    child.on("close", (code) => {
      const text = stdout.trim();
      if (text.length > 0) {
        try {
          resolve(JSON.parse(text) as NativeResult<T>);
          return;
        } catch {
          resolve({ ok: false, error: `Native helper returned invalid JSON: ${text}` });
          return;
        }
      }
      resolve({ ok: false, error: stderr.trim() || `Native helper exited with code ${code}` });
    });

    if (input !== undefined) {
      child.stdin.end(JSON.stringify(input));
    } else {
      child.stdin.end();
    }
  });
}

export function requireOk<T>(result: NativeResult<T>): T {
  if (!result.ok) {
    throw new Error(result.error || "Native helper failed");
  }
  return result.data as T;
}
