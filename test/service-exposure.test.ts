import { describe, expect, it, vi } from "vitest";
import type * as k8s from "@kubernetes/client-node";
import type { McpConfig } from "../src/config.js";
import { KubernetesRuntime } from "../src/runtime/kubernetes.js";

function makeRuntime() {
  const createNamespacedDeployment = vi.fn().mockResolvedValue({});
  const createNamespacedService = vi.fn().mockResolvedValue({});
  const createNamespacedNetworkPolicy = vi.fn<(request: { namespace: string; body: k8s.V1NetworkPolicy }) => Promise<object>>().mockResolvedValue({});
  const createNamespacedIngress = vi.fn<(request: { namespace: string; body: k8s.V1Ingress }) => Promise<object>>().mockResolvedValue({});
  const runtime = Object.create(KubernetesRuntime.prototype) as KubernetesRuntime;
  Object.assign(runtime, {
    config: {
      namespace: "server-control-runtime",
      runtimeImage: "runtime:test",
      defaultCpu: "2",
      defaultMemory: "4Gi",
      tailscaleNamespace: "tailscale",
    } satisfies Partial<McpConfig>,
    apps: { createNamespacedDeployment },
    core: { createNamespacedService },
    networking: { createNamespacedNetworkPolicy, createNamespacedIngress },
  });
  vi.spyOn(runtime, "getProject").mockResolvedValue({
    id: "demo-app",
    name: "Demo",
    createdAt: "",
    running: true,
    status: "ready",
    services: 0,
    workspaceStorage: "1Gi",
  });
  return { runtime, createNamespacedIngress, createNamespacedNetworkPolicy };
}

describe("service exposure", () => {
  it("defaults to a VPN-only Tailscale Ingress", async () => {
    const { runtime, createNamespacedIngress, createNamespacedNetworkPolicy } = makeRuntime();

    await expect(runtime.publishService({
      project: "demo-app",
      name: "web",
      command: "python3 app.py",
      port: 8080,
    })).resolves.toMatchObject({
      exposure: "vpn",
      hostname: "demo-app-web",
      url: null,
    });

    const ingressRequest = createNamespacedIngress.mock.calls[0]?.[0];
    expect(ingressRequest?.namespace).toBe("server-control-runtime");
    expect(ingressRequest?.body.spec).toMatchObject({
      ingressClassName: "tailscale",
      tls: [{ hosts: ["demo-app-web"] }],
    });
    expect(ingressRequest?.body.metadata?.annotations).toEqual({
      "server-control-mcp.openai/exposure": "vpn",
    });
    const policyRequest = createNamespacedNetworkPolicy.mock.calls[0]?.[0];
    expect(policyRequest?.namespace).toBe("server-control-runtime");
    expect(policyRequest?.body.spec?.ingress?.[0]?._from?.[0]).toEqual({
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "tailscale" } },
    });
  });

  it("only enables Funnel when public exposure is explicit", async () => {
    const { runtime, createNamespacedIngress } = makeRuntime();

    await runtime.publishService({
      project: "demo-app",
      name: "web",
      command: "python3 app.py",
      port: 8080,
      exposure: "public",
      hostname: "public-demo",
    });

    const ingressRequest = createNamespacedIngress.mock.calls[0]?.[0];
    expect(ingressRequest?.body.metadata?.annotations).toEqual({
      "server-control-mcp.openai/exposure": "public",
      "tailscale.com/funnel": "true",
    });
  });

  it.each(["full.name.ts.net", "-broken", "broken-", "UPPERCASE"])("rejects invalid MagicDNS name %s", async (hostname) => {
    const { runtime, createNamespacedIngress } = makeRuntime();

    await expect(runtime.publishService({
      project: "demo-app",
      name: "web",
      command: "python3 app.py",
      port: 8080,
      hostname,
    })).rejects.toThrow("Tailscale machine name");
    expect(createNamespacedIngress).not.toHaveBeenCalled();
  });

  it("reports the resolved URL and exposure mode", async () => {
    const runtime = Object.create(KubernetesRuntime.prototype) as KubernetesRuntime;
    Object.assign(runtime, {
      config: { namespace: "server-control-runtime" } satisfies Partial<McpConfig>,
      apps: {
        listNamespacedDeployment: vi.fn().mockResolvedValue({
          items: [{
            metadata: {
              name: "scm-demo-app-web",
              annotations: { "server-control-mcp.openai/service-name": "web" },
            },
            spec: { replicas: 1, template: { spec: { containers: [{ image: "runtime:test" }] } } },
            status: { readyReplicas: 1 },
          }],
        }),
      },
      networking: {
        listNamespacedIngress: vi.fn().mockResolvedValue({
          items: [{
            metadata: {
              name: "scm-demo-app-web",
              annotations: { "server-control-mcp.openai/exposure": "public", "tailscale.com/funnel": "true" },
            },
            spec: { tls: [{ hosts: ["public-demo"] }] },
            status: { loadBalancer: { ingress: [{ hostname: "public-demo.example.ts.net" }] } },
          }],
        }),
      },
    });

    await expect(runtime.listServices("demo-app")).resolves.toEqual([{
      name: "web",
      ready: 1,
      desired: 1,
      image: "runtime:test",
      exposure: "public",
      hostname: "public-demo",
      url: "https://public-demo.example.ts.net",
    }]);
  });
});
