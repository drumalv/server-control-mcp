import { describe, expect, it, vi } from "vitest";
import type * as k8s from "@kubernetes/client-node";
import type { McpConfig } from "../src/config.js";
import { KubernetesRuntime } from "../src/runtime/kubernetes.js";

const quotaFailure: k8s.V1Deployment = {
  metadata: { name: "scm-demo-app-workspace", generation: 1 },
  spec: { replicas: 1, selector: { matchLabels: {} }, template: { metadata: {}, spec: { containers: [] } } },
  status: {
    observedGeneration: 1,
    conditions: [{
      type: "ReplicaFailure",
      status: "True",
      reason: "FailedCreate",
      message: "pods are forbidden: exceeded quota: requested limits.cpu=500m, used=6, limited=6",
    }],
  },
};

function runtimeWith(overrides: Record<string, unknown> = {}): KubernetesRuntime {
  const runtime = Object.create(KubernetesRuntime.prototype) as KubernetesRuntime;
  Object.assign(runtime, {
    config: {
      namespace: "server-control-runtime",
      runtimeImage: "runtime:test",
      storageClass: "local-path",
      defaultStorage: "1Gi",
      defaultCpu: "500m",
      defaultMemory: "1Gi",
      maxExecSeconds: 60,
      outputLimitBytes: 4096,
    } satisfies Partial<McpConfig>,
    ...overrides,
  });
  return runtime;
}

describe("workspace readiness", () => {
  it("reports the Kubernetes ReplicaFailure in project state", async () => {
    const runtime = runtimeWith({
      core: { readNamespacedConfigMap: vi.fn().mockResolvedValue({ data: { id: "demo-app", name: "Demo", storage: "1Gi" } }) },
      apps: {
        readNamespacedDeployment: vi.fn().mockResolvedValue(quotaFailure),
        listNamespacedDeployment: vi.fn().mockResolvedValue({ items: [] }),
      },
    });

    const project = await runtime.getProject("demo-app");
    expect(project.running).toBe(false);
    expect(project.status).toBe("error");
    expect(project.error).toContain("exceeded quota");
  });

  it("returns the Kubernetes failure when a workspace operation has no ready pod", async () => {
    const runtime = runtimeWith({
      core: { listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }) },
      apps: { readNamespacedDeployment: vi.fn().mockResolvedValue(quotaFailure) },
    });
    vi.spyOn(runtime, "getProject").mockResolvedValue({
      id: "demo-app",
      name: "Demo",
      createdAt: "",
      running: false,
      status: "error",
      error: "FailedCreate",
      services: 0,
      workspaceStorage: "1Gi",
    });

    await expect(runtime.execute("demo-app", "true", 10)).rejects.toThrow("exceeded quota");
  });

  it("fails project creation atomically when Kubernetes rejects the pod", async () => {
    const runtime = runtimeWith({
      core: {
        readNamespacedConfigMap: vi.fn().mockRejectedValue({ code: 404 }),
        createNamespacedConfigMap: vi.fn().mockResolvedValue({}),
        createNamespacedPersistentVolumeClaim: vi.fn().mockResolvedValue({}),
      },
      apps: {
        createNamespacedDeployment: vi.fn().mockResolvedValue({}),
        readNamespacedDeployment: vi.fn().mockResolvedValue(quotaFailure),
      },
      networking: { createNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}) },
    });
    const cleanup = vi.spyOn(runtime, "deleteProject").mockResolvedValue({ deleted: "demo-app" });

    await expect(runtime.createProject({ id: "demo-app", name: "Demo" })).rejects.toThrow("exceeded quota");
    expect(cleanup).toHaveBeenCalledWith("demo-app");
  });
});
