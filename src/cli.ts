#!/usr/bin/env node
import { loadBrokerConfig, loadMcpConfig } from "./config.js";
import { AdminBrokerServer } from "./broker/server.js";
import { McpHttpServer } from "./mcp/http.js";
import { KubernetesRuntime } from "./runtime/kubernetes.js";

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode === "broker") {
    const broker = new AdminBrokerServer(loadBrokerConfig());
    await broker.start();
    installShutdown(() => broker.close());
    return;
  }
  if (mode === "mcp") {
    const config = loadMcpConfig();
    const server = new McpHttpServer(new KubernetesRuntime(config), config);
    await server.start();
    installShutdown(() => server.close());
    return;
  }
  throw new Error("usage: server-control-mcp <mcp|broker>");
}

function installShutdown(close: () => Promise<void>): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void close().finally(() => process.exit(0));
    });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
