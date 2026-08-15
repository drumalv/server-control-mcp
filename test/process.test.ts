import { describe, expect, it } from "vitest";
import { runProcess } from "../src/shared/process.js";

describe("bounded process execution", () => {
  it("captures exit code and output", async () => {
    const result = await runProcess("/bin/bash", ["-lc", "printf hello"], { timeoutMs: 1000, outputLimitBytes: 1024 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello");
  });

  it("truncates output at the server limit", async () => {
    const result = await runProcess("/bin/bash", ["-lc", "printf 1234567890"], { timeoutMs: 1000, outputLimitBytes: 5 });
    expect(result.stdout).toBe("12345");
    expect(result.truncated).toBe(true);
  });

  it("terminates commands after the timeout", async () => {
    const result = await runProcess("/bin/bash", ["-lc", "sleep 2"], { timeoutMs: 50, outputLimitBytes: 1024 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });
});
