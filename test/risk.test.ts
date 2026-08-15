import { describe, expect, it } from "vitest";
import { classifyRisk } from "../src/broker/risk.js";

describe("root command risk classification", () => {
  it("flags destructive disk operations as critical", () => {
    expect(classifyRisk("mkfs.ext4 /dev/sdb")).toContain("critical");
    expect(classifyRisk("dd if=/dev/zero of=/dev/sda")).toContain("critical");
  });

  it("flags state changes as high risk", () => {
    expect(classifyRisk("systemctl restart nginx")).toBe("high: mutates host state");
  });

  it("still treats read commands as elevated because they run as root", () => {
    expect(classifyRisk("id")).toBe("elevated: arbitrary root command");
  });
});
