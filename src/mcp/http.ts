import { createServer, type Server } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpConfig } from "../config.js";
import type { KubernetesRuntime } from "../runtime/kubernetes.js";
import { json } from "../shared/http.js";
import { createMcpServer } from "./tools.js";

export class McpHttpServer {
  private httpServer?: Server;
  private readonly activeRequests = new Set<Promise<void>>();

  constructor(private readonly runtime: KubernetesRuntime, private readonly config: McpConfig) {}

  async start(): Promise<void> {
    const httpServer = createServer((request, response) => {
      void this.handleRequest(request, response);
    });
    this.httpServer = httpServer;
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(this.config.port, this.config.host, () => resolve());
    });
  }

  async close(): Promise<void> {
    const httpServer = this.httpServer;
    if (httpServer) await new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()));
    await Promise.allSettled(this.activeRequests);
  }

  private async handleRequest(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "GET" && url.pathname === "/healthz") {
        json(response, 200, { ok: true, ...(await this.runtime.health()) });
        return;
      }
      if (url.pathname !== "/mcp") {
        json(response, 404, { error: "not found" });
        return;
      }
      const operation = this.handleMcpRequest(request, response);
      this.activeRequests.add(operation);
      await operation.finally(() => this.activeRequests.delete(operation));
    } catch (error) {
      console.error("MCP request failed:", error);
      if (!response.headersSent) json(response, 500, { error: error instanceof Error ? error.message : String(error) });
      else response.end();
    }
  }

  private async handleMcpRequest(
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ): Promise<void> {
    const mcpServer = createMcpServer(this.runtime, this.config);
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts: [`localhost:${this.config.port}`, `127.0.0.1:${this.config.port}`],
    });
    try {
      // The SDK's transport declarations are not exactOptionalPropertyTypes-clean.
      await mcpServer.connect(transport as unknown as Transport);
      await transport.handleRequest(request, response);
    } finally {
      await transport.close().catch(() => undefined);
      await mcpServer.close().catch(() => undefined);
    }
  }
}
