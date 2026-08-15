import { describe, expect, it, vi } from "vitest";
import { KubernetesRuntime } from "../src/runtime/kubernetes.js";

describe("KubernetesRuntime.health", () => {
  it("checks connectivity through a namespace-scoped resource", async () => {
    const listNamespacedPod = vi.fn().mockResolvedValue({ items: [] });
    const runtime = Object.create(KubernetesRuntime.prototype) as KubernetesRuntime;
    Object.assign(runtime, {
      config: { namespace: "server-control-runtime" },
      core: { listNamespacedPod },
    });

    await expect(runtime.health()).resolves.toEqual({
      namespace: "server-control-runtime",
      reachable: true,
    });
    expect(listNamespacedPod).toHaveBeenCalledWith({
      namespace: "server-control-runtime",
      limit: 1,
    });
  });
});
