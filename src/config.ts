import { readFileSync } from "node:fs";

export interface McpConfig {
  host: string;
  port: number;
  namespace: string;
  runtimeImage: string;
  storageClass: string;
  defaultStorage: string;
  defaultCpu: string;
  defaultMemory: string;
  maxExecSeconds: number;
  maxJobSeconds: number;
  outputLimitBytes: number;
  adminSocket: string;
  kubeconfig?: string;
  clusterIssuer?: string;
}

export interface BrokerConfig {
  socketPath: string;
  socketGroup?: number;
  databasePath: string;
  auditPath: string;
  panelHost: string;
  panelPort: number;
  rpId: string;
  origin: string;
  setupToken: string;
  sessionMinutes: number;
  commandTimeoutSeconds: number;
  outputLimitBytes: number;
  allowedLogUnits: string[];
}

function integer(name: string, fallback: number, minimum = 1): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
  return value;
}

function requiredSecret(name: string, fileName: string): string {
  const direct = process.env[name]?.trim();
  if (direct) return direct;
  const file = process.env[fileName]?.trim();
  if (file) return readFileSync(file, "utf8").trim();
  throw new Error(`${name} or ${fileName} is required`);
}

export function loadMcpConfig(): McpConfig {
  const kubeconfig = process.env.KUBECONFIG?.trim();
  const clusterIssuer = process.env.SCM_CLUSTER_ISSUER?.trim();
  return {
    host: process.env.SCM_HOST ?? "127.0.0.1",
    port: integer("SCM_PORT", 39090, 1),
    namespace: process.env.SCM_NAMESPACE ?? "server-control-runtime",
    runtimeImage: process.env.SCM_RUNTIME_IMAGE ?? "ghcr.io/server-control-mcp/runtime:0.1.0",
    storageClass: process.env.SCM_STORAGE_CLASS ?? "local-path",
    defaultStorage: process.env.SCM_DEFAULT_STORAGE ?? "10Gi",
    defaultCpu: process.env.SCM_DEFAULT_CPU ?? "2",
    defaultMemory: process.env.SCM_DEFAULT_MEMORY ?? "4Gi",
    maxExecSeconds: integer("SCM_MAX_EXEC_SECONDS", 600),
    maxJobSeconds: integer("SCM_MAX_JOB_SECONDS", 3600),
    outputLimitBytes: integer("SCM_OUTPUT_LIMIT_BYTES", 1_048_576, 1024),
    adminSocket: process.env.SCM_ADMIN_SOCKET ?? "/run/server-control-mcp/admin.sock",
    ...(kubeconfig ? { kubeconfig } : {}),
    ...(clusterIssuer ? { clusterIssuer } : {}),
  };
}

export function loadBrokerConfig(): BrokerConfig {
  const groupRaw = process.env.SCM_SOCKET_GID?.trim();
  const socketGroup = groupRaw ? Number.parseInt(groupRaw, 10) : undefined;
  if (socketGroup !== undefined && (!Number.isInteger(socketGroup) || socketGroup < 0)) {
    throw new Error("SCM_SOCKET_GID must be a non-negative integer");
  }
  return {
    socketPath: process.env.SCM_ADMIN_SOCKET ?? "/run/server-control-mcp/admin.sock",
    ...(socketGroup === undefined ? {} : { socketGroup }),
    databasePath: process.env.SCM_BROKER_DB ?? "/var/lib/server-control-mcp/broker.db",
    auditPath: process.env.SCM_AUDIT_LOG ?? "/var/log/server-control-mcp/audit.jsonl",
    panelHost: process.env.SCM_PANEL_HOST ?? "127.0.0.1",
    panelPort: integer("SCM_PANEL_PORT", 39092, 1),
    rpId: process.env.SCM_RP_ID ?? "localhost",
    origin: process.env.SCM_APPROVAL_ORIGIN ?? "http://localhost:39092",
    setupToken: requiredSecret("SCM_SETUP_TOKEN", "SCM_SETUP_TOKEN_FILE"),
    sessionMinutes: integer("SCM_SESSION_MINUTES", 15),
    commandTimeoutSeconds: integer("SCM_ADMIN_TIMEOUT_SECONDS", 600),
    outputLimitBytes: integer("SCM_ADMIN_OUTPUT_LIMIT_BYTES", 1_048_576, 1024),
    allowedLogUnits: (process.env.SCM_LOG_UNITS ?? "server-control-mcp,server-control-broker,k3s,docker,tailscaled")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  };
}
