import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export class GarageBandMcpClient {
  private client?: Client;
  private transport?: StdioClientTransport;

  async connect() {
    if (this.client) return;
    const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
    const serverPath = path.resolve(currentDirectory, "..", "index.js");
    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      stderr: "pipe"
    });
    this.client = new Client({ name: "garageband-product-worker", version: "0.1.0" });
    await this.client.connect(this.transport);
  }

  async call(tool: string, args: Record<string, unknown> = {}) {
    await this.connect();
    const result = await this.client!.callTool({ name: tool, arguments: args });
    if (result.isError) {
      throw new Error(this.text(result.content) || `GarageBand MCP tool failed: ${tool}`);
    }
    const raw = this.text(result.content);
    if (!raw) return result.structuredContent ?? {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return { text: raw, structuredContent: result.structuredContent };
    }
  }

  async close() {
    await this.client?.close();
    this.client = undefined;
    this.transport = undefined;
  }

  private text(content: unknown) {
    if (!Array.isArray(content)) return "";
    return content
      .filter((item): item is { type: "text"; text: string } =>
        Boolean(item && typeof item === "object" && (item as { type?: string }).type === "text")
      )
      .map((item) => item.text)
      .join("\n");
  }
}
