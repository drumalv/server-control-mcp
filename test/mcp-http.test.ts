import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, describe, expect, it } from "vitest";
import type { McpConfig } from "../src/config.js";
import { McpHttpServer } from "../src/mcp/http.js";
import type { KubernetesRuntime } from "../src/runtime/kubernetes.js";

const port = 39_099;
let server: McpHttpServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("McpHttpServer", () => {
  it("completes initialization and handles a subsequent tools request", async () => {
    const config = {
      host: "127.0.0.1",
      port,
      namespace: "test-runtime",
      runtimeImage: "runtime:test",
      storageClass: "test",
      defaultStorage: "1Gi",
      defaultCpu: "1",
      defaultMemory: "1Gi",
      maxExecSeconds: 10,
      maxJobSeconds: 10,
      outputLimitBytes: 4096,
      adminSocket: "/tmp/not-used.sock",
      tailscaleNamespace: "tailscale",
    } satisfies McpConfig;
    const runtime = {
      health: () => Promise.resolve({ namespace: "test-runtime", reachable: true }),
    } as unknown as KubernetesRuntime;
    server = new McpHttpServer(runtime, config);
    await server.start();

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    await client.connect(transport as unknown as Transport);
    const result = await client.listTools();

    expect(result.tools.map((tool) => tool.name)).toContain("project_create");
    expect(result.tools.map((tool) => tool.name)).toContain("admin_request");
    await client.close();
  });
});
