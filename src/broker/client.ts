import { request } from "node:http";

export class AdminBrokerClient {
  constructor(private readonly socketPath: string) {}

  createRequest(input: { command: string; cwd: string; rationale: string }): Promise<unknown> {
    return this.call("POST", "/requests", input);
  }

  getRequest(id: string): Promise<unknown> {
    return this.call("GET", `/requests/${encodeURIComponent(id)}`);
  }

  hostStatus(): Promise<unknown> {
    return this.call("GET", "/host/status");
  }

  hostLogs(unit: string, lines: number): Promise<unknown> {
    return this.call("GET", `/host/logs?unit=${encodeURIComponent(unit)}&lines=${lines}`);
  }

  private call(method: string, path: string, body?: unknown): Promise<unknown> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: this.socketPath,
        path,
        method,
        headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : undefined,
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
            if ((response.statusCode ?? 500) >= 400) {
              reject(new Error(typeof result === "object" && result !== null && "error" in result ? String(result.error) : "broker request failed"));
            } else resolve(result);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      });
      req.on("error", reject);
      if (payload) req.end(payload);
      else req.end();
    });
  }
}
