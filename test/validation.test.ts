import { describe, expect, it } from "vitest";
import {
  constantTimeEqual,
  digestCommand,
  redactSecrets,
  shellQuote,
  validateProjectId,
  validateServiceName,
  validateWorkspacePath,
} from "../src/shared/validation.js";

describe("identifier and path validation", () => {
  it("accepts stable Kubernetes-safe identifiers", () => {
    expect(validateProjectId("web-app-01")).toBe("web-app-01");
    expect(validateServiceName("api-v2")).toBe("api-v2");
  });

  it.each(["Root", "ab", "-broken", "broken-", "has_underscore"])("rejects invalid project id %s", (value) => {
    expect(() => validateProjectId(value)).toThrow();
  });

  it.each(["/etc/passwd", "../secret", "foo/../../secret", ""])("rejects workspace escape %s", (value) => {
    expect(() => validateWorkspacePath(value)).toThrow();
  });

  it("normalizes a leading dot without changing nested paths", () => {
    expect(validateWorkspacePath("./src/index.ts")).toBe("src/index.ts");
  });
});

describe("security helpers", () => {
  it("shell-quotes single quotes", () => {
    expect(shellQuote("a'b")).toBe("'a'\"'\"'b'");
  });

  it("binds an approval digest to command and cwd", () => {
    expect(digestCommand("id", "/")).not.toBe(digestCommand("id", "/tmp"));
    expect(digestCommand("id", "/")).not.toBe(digestCommand("id -u", "/"));
  });

  it("compares secrets without accepting different lengths", () => {
    expect(constantTimeEqual("same", "same")).toBe(true);
    expect(constantTimeEqual("same", "different")).toBe(false);
  });

  it("redacts common secret forms", () => {
    expect(redactSecrets("TOKEN=abc123 Authorization: Bearer xyz.123")).toBe("TOKEN=[REDACTED] Authorization: [REDACTED]");
  });
});
