import { chmodSync, chownSync, existsSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { BrokerConfig } from "../config.js";
import { json, parseCookies, readJson, text } from "../shared/http.js";
import { runProcess } from "../shared/process.js";
import { constantTimeEqual } from "../shared/validation.js";
import { APPROVAL_PANEL_HTML } from "./panel.js";
import { classifyRisk } from "./risk.js";
import { BrokerStore, type AdminRequest } from "./store.js";

const requestSchema = z.object({
  command: z.string().min(1).max(8192),
  cwd: z.string().startsWith("/").max(1024),
  rationale: z.string().min(1).max(2048),
}).strict();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AdminBrokerServer {
  private readonly store: BrokerStore;
  private unixServer?: Server;
  private panelServer?: Server;

  constructor(private readonly config: BrokerConfig) {
    this.store = new BrokerStore(config.databasePath, config.auditPath);
  }

  async start(): Promise<void> {
    if (existsSync(this.config.socketPath)) rmSync(this.config.socketPath);
    const unixServer = createServer((request, response) => void this.handlePrivate(request, response));
    const panelServer = createServer((request, response) => void this.handlePanel(request, response));
    this.unixServer = unixServer;
    this.panelServer = panelServer;
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        unixServer.once("error", reject);
        unixServer.listen(this.config.socketPath, () => resolve());
      }),
      new Promise<void>((resolve, reject) => {
        panelServer.once("error", reject);
        panelServer.listen(this.config.panelPort, this.config.panelHost, () => resolve());
      }),
    ]);
    chmodSync(this.config.socketPath, 0o660);
    if (this.config.socketGroup !== undefined) chownSync(this.config.socketPath, 0, this.config.socketGroup);
  }

  async close(): Promise<void> {
    await Promise.all([this.closeServer(this.unixServer), this.closeServer(this.panelServer)]);
    this.store.close();
    if (existsSync(this.config.socketPath)) rmSync(this.config.socketPath);
  }

  private async handlePrivate(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", "http://unix");
      if (request.method === "GET" && url.pathname === "/healthz") {
        json(response, 200, { ok: true });
        return;
      }
      if (request.method === "POST" && url.pathname === "/requests") {
        const input = requestSchema.parse(await readJson(request));
        json(response, 201, this.store.createRequest({ ...input, risk: classifyRisk(input.command) }));
        return;
      }
      const requestId = url.pathname.match(/^\/requests\/([0-9a-f-]{36})$/)?.[1];
      if (request.method === "GET" && requestId) {
        json(response, 200, this.store.getRequest(requestId));
        return;
      }
      if (request.method === "GET" && url.pathname === "/host/status") {
        json(response, 200, await this.hostStatus());
        return;
      }
      if (request.method === "GET" && url.pathname === "/host/logs") {
        const unit = url.searchParams.get("unit") ?? "";
        if (!this.config.allowedLogUnits.includes(unit)) throw new Error("unit is not allowlisted for log access");
        const lines = Math.min(Math.max(Number.parseInt(url.searchParams.get("lines") ?? "200", 10) || 200, 1), 2000);
        const result = await runProcess("/usr/bin/journalctl", ["--no-pager", "-u", unit, "-n", String(lines)], {
          timeoutMs: 30_000,
          outputLimitBytes: this.config.outputLimitBytes,
        });
        json(response, 200, result);
        return;
      }
      json(response, 404, { error: "not found" });
    } catch (error) {
      json(response, 400, { error: errorMessage(error) });
    }
  }

  private async handlePanel(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", this.config.origin);
      if (request.method === "GET" && url.pathname === "/") {
        text(
          response,
          200,
          APPROVAL_PANEL_HTML,
          "text/html; charset=utf-8",
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        );
        return;
      }
      if (url.pathname.startsWith("/api/") && request.method === "POST") this.checkOrigin(request);
      const sessionId = parseCookies(request.headers.cookie).scm_session;
      const unlocked = this.store.validateSession(sessionId);
      if (request.method === "GET" && url.pathname === "/api/state") {
        json(response, 200, {
          registered: this.store.hasCredential(),
          unlocked,
          requests: unlocked ? this.store.listRequests() : [],
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/register/options") {
        this.verifySetupToken(request);
        if (this.store.hasCredential()) throw new Error("a passkey is already registered");
        const options = await generateRegistrationOptions({
          rpName: "Server Control MCP",
          rpID: this.config.rpId,
          userName: "server-administrator",
          attestationType: "none",
          authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        });
        this.store.setChallenge("registration", options.challenge);
        json(response, 200, options);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/register/verify") {
        this.verifySetupToken(request);
        if (this.store.hasCredential()) throw new Error("a passkey is already registered");
        const body = await readJson(request) as RegistrationResponseJSON;
        const verification = await verifyRegistrationResponse({
          response: body,
          expectedChallenge: this.store.takeChallenge("registration"),
          expectedOrigin: this.config.origin,
          expectedRPID: this.config.rpId,
          requireUserVerification: true,
        });
        if (!verification.verified) throw new Error("passkey registration failed");
        this.store.saveCredential(verification.registrationInfo.credential);
        json(response, 200, { verified: true });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/auth/options") {
        const credential = this.store.getCredential();
        const options = await generateAuthenticationOptions({
          rpID: this.config.rpId,
          allowCredentials: [{ id: credential.id, ...(credential.transports ? { transports: credential.transports } : {}) }],
          userVerification: "required",
        });
        this.store.setChallenge("authentication", options.challenge);
        json(response, 200, options);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/auth/verify") {
        const credential = this.store.getCredential();
        const body = await readJson(request) as AuthenticationResponseJSON;
        const verification = await verifyAuthenticationResponse({
          response: body,
          expectedChallenge: this.store.takeChallenge("authentication"),
          expectedOrigin: this.config.origin,
          expectedRPID: this.config.rpId,
          credential,
          requireUserVerification: true,
        });
        if (!verification.verified) throw new Error("passkey authentication failed");
        this.store.updateCredentialCounter(credential.id, verification.authenticationInfo.newCounter);
        const session = this.store.createSession(this.config.sessionMinutes);
        const secure = this.config.origin.startsWith("https://") ? "; Secure" : "";
        response.setHeader("set-cookie", `scm_session=${encodeURIComponent(session.id)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${this.config.sessionMinutes * 60}${secure}`);
        json(response, 200, { verified: true, expiresAt: session.expiresAt });
        return;
      }
      const decision = url.pathname.match(/^\/api\/requests\/([0-9a-f-]{36})\/(approve|reject)$/);
      if (request.method === "POST" && decision) {
        if (!unlocked) {
          json(response, 401, { error: "break-glass session is locked or expired" });
          return;
        }
        const requestId = decision[1];
        if (!requestId) throw new Error("invalid request id");
        const approved = decision[2] === "approve";
        const adminRequest = this.store.decideRequest(requestId, approved);
        if (approved) void this.executeApproved(adminRequest);
        json(response, 200, adminRequest);
        return;
      }
      json(response, 404, { error: "not found" });
    } catch (error) {
      json(response, 400, { error: errorMessage(error) });
    }
  }

  private async executeApproved(request: AdminRequest): Promise<void> {
    try {
      this.store.markRunning(request.id);
      const result = await runProcess("/bin/bash", ["-lc", request.command], {
        cwd: request.cwd,
        timeoutMs: this.config.commandTimeoutSeconds * 1000,
        outputLimitBytes: this.config.outputLimitBytes,
      });
      this.store.finishRequest(request.id, result);
    } catch (error) {
      this.store.finishRequest(request.id, {
        exitCode: null,
        stdout: "",
        stderr: errorMessage(error),
        timedOut: false,
        truncated: false,
      });
    }
  }

  private async hostStatus(): Promise<Record<string, unknown>> {
    const [uptime, memory, disk, services] = await Promise.all([
      runProcess("/usr/bin/uptime", ["-p"], { timeoutMs: 10_000, outputLimitBytes: 4096 }),
      runProcess("/usr/bin/free", ["-h"], { timeoutMs: 10_000, outputLimitBytes: 8192 }),
      runProcess("/usr/bin/df", ["-h", "/"], { timeoutMs: 10_000, outputLimitBytes: 8192 }),
      Promise.all(this.config.allowedLogUnits.map(async (unit) => {
        const result = await runProcess("/usr/bin/systemctl", ["is-active", unit], { timeoutMs: 10_000, outputLimitBytes: 1024 });
        return { unit, state: result.stdout.trim() || result.stderr.trim() || "unknown" };
      })),
    ]);
    return { uptime: uptime.stdout.trim(), memory: memory.stdout, disk: disk.stdout, services };
  }

  private verifySetupToken(request: IncomingMessage): void {
    const supplied = request.headers["x-setup-token"];
    if (typeof supplied !== "string" || !constantTimeEqual(supplied, this.config.setupToken)) {
      throw new Error("invalid setup token");
    }
  }

  private checkOrigin(request: IncomingMessage): void {
    if (request.headers.origin !== this.config.origin) throw new Error("invalid request origin");
  }

  private closeServer(server: Server | undefined): Promise<void> {
    if (!server) return Promise.resolve();
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}
