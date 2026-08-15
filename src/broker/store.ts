import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WebAuthnCredential } from "@simplewebauthn/server";
import { digestCommand, redactSecrets } from "../shared/validation.js";

export type RequestStatus = "pending" | "approved" | "rejected" | "running" | "succeeded" | "failed";

export interface AdminRequest {
  id: string;
  command: string;
  cwd: string;
  rationale: string;
  risk: string;
  digest: string;
  status: RequestStatus;
  createdAt: string;
  approvedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

interface RequestRow {
  id: string;
  command: string;
  cwd: string;
  rationale: string;
  risk: string;
  digest: string;
  status: RequestStatus;
  created_at: string;
  approved_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  stdout: string | null;
  stderr: string | null;
  timed_out: number;
  truncated: number;
}

interface CredentialRow {
  id: string;
  public_key: string;
  counter: number;
  transports: string;
}

export class BrokerStore {
  private readonly database: DatabaseSync;

  constructor(databasePath: string, private readonly auditPath: string) {
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(auditPath), { recursive: true, mode: 0o750 });
    this.database = new DatabaseSync(databasePath);
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS credentials (
        id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL,
        transports TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS challenges (
        purpose TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL,
        cwd TEXT NOT NULL,
        rationale TEXT NOT NULL,
        risk TEXT NOT NULL,
        digest TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        approved_at TEXT,
        started_at TEXT,
        finished_at TEXT,
        exit_code INTEGER,
        stdout TEXT,
        stderr TEXT,
        timed_out INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS requests_status_created ON requests(status, created_at DESC);
    `);
    this.database.prepare("UPDATE requests SET status = 'failed', finished_at = ? WHERE status = 'running'").run(new Date().toISOString());
  }

  createRequest(input: { command: string; cwd: string; rationale: string; risk: string }): AdminRequest {
    const pending = (this.database.prepare("SELECT COUNT(*) AS count FROM requests WHERE status = 'pending'").get() as { count: number }).count;
    if (pending >= 20) throw new Error("pending request limit reached");
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const digest = digestCommand(input.command, input.cwd);
    this.database.prepare(`
      INSERT INTO requests(id, command, cwd, rationale, risk, digest, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, input.command, input.cwd, input.rationale, input.risk, digest, createdAt);
    this.audit("admin.requested", { id, cwd: input.cwd, command: redactSecrets(input.command), risk: input.risk, digest });
    return this.getRequest(id);
  }

  getRequest(id: string): AdminRequest {
    const row = this.database.prepare("SELECT * FROM requests WHERE id = ?").get(id) as unknown as RequestRow | undefined;
    if (!row) throw new Error("admin request not found");
    return this.mapRequest(row);
  }

  listRequests(limit = 50): AdminRequest[] {
    const rows = this.database.prepare("SELECT * FROM requests ORDER BY created_at DESC LIMIT ?").all(Math.min(Math.max(limit, 1), 100)) as unknown as RequestRow[];
    return rows.map((row) => this.mapRequest(row));
  }

  decideRequest(id: string, approved: boolean): AdminRequest {
    const request = this.getRequest(id);
    if (request.status !== "pending") throw new Error("request is no longer pending");
    if (digestCommand(request.command, request.cwd) !== request.digest) throw new Error("request digest does not match its command");
    const now = new Date().toISOString();
    this.database.prepare("UPDATE requests SET status = ?, approved_at = ? WHERE id = ? AND status = 'pending'")
      .run(approved ? "approved" : "rejected", now, id);
    this.audit(approved ? "admin.approved" : "admin.rejected", { id, digest: request.digest, risk: request.risk });
    return this.getRequest(id);
  }

  markRunning(id: string): AdminRequest {
    const request = this.getRequest(id);
    if (request.status !== "approved") throw new Error("request is not approved");
    if (digestCommand(request.command, request.cwd) !== request.digest) throw new Error("approved command digest changed");
    this.database.prepare("UPDATE requests SET status = 'running', started_at = ? WHERE id = ? AND status = 'approved'")
      .run(new Date().toISOString(), id);
    this.audit("admin.started", { id, digest: request.digest });
    return this.getRequest(id);
  }

  finishRequest(id: string, result: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }): AdminRequest {
    const status: RequestStatus = result.exitCode === 0 && !result.timedOut ? "succeeded" : "failed";
    this.database.prepare(`
      UPDATE requests SET status = ?, finished_at = ?, exit_code = ?, stdout = ?, stderr = ?, timed_out = ?, truncated = ?
      WHERE id = ? AND status = 'running'
    `).run(
      status,
      new Date().toISOString(),
      result.exitCode,
      redactSecrets(result.stdout),
      redactSecrets(result.stderr),
      result.timedOut ? 1 : 0,
      result.truncated ? 1 : 0,
      id,
    );
    this.audit("admin.finished", { id, status, exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated });
    return this.getRequest(id);
  }

  hasCredential(): boolean {
    return (this.database.prepare("SELECT COUNT(*) AS count FROM credentials").get() as { count: number }).count > 0;
  }

  saveCredential(credential: WebAuthnCredential): void {
    this.database.prepare(`
      INSERT INTO credentials(id, public_key, counter, transports) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET public_key = excluded.public_key, counter = excluded.counter, transports = excluded.transports
    `).run(credential.id, Buffer.from(credential.publicKey).toString("base64url"), credential.counter, JSON.stringify(credential.transports ?? []));
    this.audit("passkey.registered", { credentialId: credential.id });
  }

  getCredential(): WebAuthnCredential {
    const row = this.database.prepare("SELECT * FROM credentials LIMIT 1").get() as unknown as CredentialRow | undefined;
    if (!row) throw new Error("no passkey is registered");
    const transports = JSON.parse(row.transports) as NonNullable<WebAuthnCredential["transports"]>;
    return {
      id: row.id,
      publicKey: new Uint8Array(Buffer.from(row.public_key, "base64url")),
      counter: row.counter,
      ...(transports.length > 0 ? { transports } : {}),
    };
  }

  updateCredentialCounter(id: string, counter: number): void {
    this.database.prepare("UPDATE credentials SET counter = ? WHERE id = ?").run(counter, id);
  }

  setChallenge(purpose: string, value: string, ttlSeconds = 300): void {
    this.database.prepare(`
      INSERT INTO challenges(purpose, value, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(purpose) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
    `).run(purpose, value, Date.now() + ttlSeconds * 1000);
  }

  takeChallenge(purpose: string): string {
    const row = this.database.prepare("SELECT value, expires_at FROM challenges WHERE purpose = ?").get(purpose) as { value: string; expires_at: number } | undefined;
    this.database.prepare("DELETE FROM challenges WHERE purpose = ?").run(purpose);
    if (!row || row.expires_at < Date.now()) throw new Error("WebAuthn challenge is missing or expired");
    return row.value;
  }

  createSession(minutes: number): { id: string; expiresAt: number } {
    this.database.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
    const id = randomUUID();
    const expiresAt = Date.now() + minutes * 60_000;
    this.database.prepare("INSERT INTO sessions(id, expires_at) VALUES (?, ?)").run(id, expiresAt);
    this.audit("breakglass.opened", { expiresAt: new Date(expiresAt).toISOString() });
    return { id, expiresAt };
  }

  validateSession(id: string | undefined): boolean {
    if (!id) return false;
    const row = this.database.prepare("SELECT expires_at FROM sessions WHERE id = ?").get(id) as { expires_at: number } | undefined;
    return row !== undefined && row.expires_at > Date.now();
  }

  close(): void {
    this.database.close();
  }

  private mapRequest(row: RequestRow): AdminRequest {
    return {
      id: row.id,
      command: row.command,
      cwd: row.cwd,
      rationale: row.rationale,
      risk: row.risk,
      digest: row.digest,
      status: row.status,
      createdAt: row.created_at,
      approvedAt: row.approved_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      exitCode: row.exit_code,
      stdout: row.stdout ?? "",
      stderr: row.stderr ?? "",
      timedOut: row.timed_out === 1,
      truncated: row.truncated === 1,
    };
  }

  private audit(event: string, detail: Record<string, unknown>): void {
    const safe = { timestamp: new Date().toISOString(), event, ...detail };
    appendFileSync(this.auditPath, `${JSON.stringify(safe)}\n`, { encoding: "utf8", mode: 0o640 });
  }
}
