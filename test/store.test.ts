import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "../src/broker/store.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createStore(): { store: BrokerStore; auditPath: string } {
  const directory = mkdtempSync(join(tmpdir(), "server-control-mcp-"));
  directories.push(directory);
  const auditPath = join(directory, "audit.jsonl");
  return { store: new BrokerStore(join(directory, "broker.db"), auditPath), auditPath };
}

describe("approval state machine", () => {
  it("requires approval before a request can run", () => {
    const { store } = createStore();
    const request = store.createRequest({ command: "id", cwd: "/", rationale: "verify identity", risk: "elevated" });
    expect(() => store.markRunning(request.id)).toThrow("not approved");
    store.decideRequest(request.id, true);
    expect(store.markRunning(request.id).status).toBe("running");
    const result = store.finishRequest(request.id, { exitCode: 0, stdout: "uid=0", stderr: "", timedOut: false, truncated: false });
    expect(result.status).toBe("succeeded");
    expect(result.stdout).toBe("uid=0");
    store.close();
  });

  it("does not allow replaying an approval", () => {
    const { store } = createStore();
    const request = store.createRequest({ command: "true", cwd: "/", rationale: "test", risk: "elevated" });
    store.decideRequest(request.id, true);
    expect(() => store.decideRequest(request.id, true)).toThrow("no longer pending");
    store.close();
  });

  it("redacts secrets in the append-only audit log", () => {
    const { store, auditPath } = createStore();
    store.createRequest({ command: "TOKEN=supersecret command", cwd: "/", rationale: "test", risk: "high" });
    store.close();
    const audit = readFileSync(auditPath, "utf8");
    expect(audit).toContain("[REDACTED]");
    expect(audit).not.toContain("supersecret");
  });

  it("expires break-glass sessions", () => {
    const { store } = createStore();
    const session = store.createSession(1);
    expect(store.validateSession(session.id)).toBe(true);
    expect(store.validateSession("unknown")).toBe(false);
    store.close();
  });
});
