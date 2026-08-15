import { createHash, timingSafeEqual } from "node:crypto";

const PROJECT_PATTERN = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const SERVICE_PATTERN = /^[a-z][a-z0-9-]{0,28}[a-z0-9]$/;

export function validateProjectId(value: string): string {
  if (!PROJECT_PATTERN.test(value)) throw new Error("project must be 3-32 lowercase letters, numbers, or hyphens");
  return value;
}

export function validateServiceName(value: string): string {
  if (!SERVICE_PATTERN.test(value)) throw new Error("service must be 2-30 lowercase letters, numbers, or hyphens");
  return value;
}

export function validateWorkspacePath(value: string): string {
  if (!value || value.startsWith("/") || value.includes("\0")) {
    throw new Error("path must be a non-empty relative workspace path");
  }
  if (value.split("/").some((segment) => segment === "..")) throw new Error("path traversal is not allowed");
  return value.replace(/^\.\//, "");
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function digestCommand(command: string, cwd: string): string {
  return createHash("sha256").update(`${cwd}\0${command}`).digest("hex");
}

export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function redactSecrets(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "[REDACTED]")
    .replace(/((?:password|passwd|token|secret|api[_-]?key|private[_-]?key|authorization)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}
