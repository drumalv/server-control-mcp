import { spawn } from "node:child_process";
import { redactSecrets } from "./validation.js";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

export async function runProcess(
  executable: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; outputLimitBytes: number; redact?: boolean },
): Promise<ProcessResult> {
  const started = Date.now();
  const child = spawn(executable, args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  let truncated = false;
  const append = (current: Buffer, chunk: Buffer): Buffer => {
    const remaining = options.outputLimitBytes - current.length;
    if (remaining <= 0) {
      truncated = true;
      return current;
    }
    if (chunk.length > remaining) truncated = true;
    return Buffer.concat([current, chunk.subarray(0, remaining)]);
  };
  child.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
  child.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  }, options.timeoutMs);
  timer.unref();
  const result = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  clearTimeout(timer);
  const transform = options.redact === false ? (value: string) => value : redactSecrets;
  return {
    stdout: transform(stdout.toString("utf8")),
    stderr: transform(stderr.toString("utf8")),
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut,
    truncated,
    durationMs: Date.now() - started,
  };
}
