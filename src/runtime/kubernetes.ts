import { PassThrough, Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import * as k8s from "@kubernetes/client-node";
import type { McpConfig } from "../config.js";
import { redactSecrets, shellQuote, validateProjectId, validateServiceName, validateWorkspacePath } from "../shared/validation.js";

const MANAGED_LABEL = "server-control-mcp.openai/managed";
const PROJECT_LABEL = "server-control-mcp.openai/project";
const COMPONENT_LABEL = "server-control-mcp.openai/component";

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
}

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: string;
  running: boolean;
  status: "ready" | "starting" | "stopped" | "error";
  error?: string;
  services: number;
  workspaceStorage: string;
}

export type ServiceExposure = "vpn" | "public";

const TAILSCALE_HOSTNAME_PATTERN = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const WORKSPACE_READY_TIMEOUT_MS = 30_000;
const WORKSPACE_READY_POLL_MS = 250;

function apiCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "number") return direct;
  const body = (error as { body?: { code?: unknown } }).body;
  return typeof body?.code === "number" ? body.code : undefined;
}

function resourceName(project: string, suffix: string): string {
  return `scm-${project}-${suffix}`;
}

function projectLabels(project: string, component: string): Record<string, string> {
  return { [MANAGED_LABEL]: "true", [PROJECT_LABEL]: project, [COMPONENT_LABEL]: component };
}

function securityContext(): k8s.V1SecurityContext {
  return {
    runAsUser: 0,
    runAsGroup: 0,
    allowPrivilegeEscalation: false,
    privileged: false,
    readOnlyRootFilesystem: false,
    capabilities: { drop: ["ALL"] },
    seccompProfile: { type: "RuntimeDefault" },
  };
}

function podSecurityContext(): k8s.V1PodSecurityContext {
  return { runAsNonRoot: false, seccompProfile: { type: "RuntimeDefault" } };
}

export class KubernetesRuntime {
  readonly core: k8s.CoreV1Api;
  readonly apps: k8s.AppsV1Api;
  readonly batch: k8s.BatchV1Api;
  readonly networking: k8s.NetworkingV1Api;
  readonly execClient: k8s.Exec;

  constructor(private readonly config: McpConfig) {
    const kubeConfig = new k8s.KubeConfig();
    if (config.kubeconfig) kubeConfig.loadFromFile(config.kubeconfig);
    else kubeConfig.loadFromDefault();
    this.core = kubeConfig.makeApiClient(k8s.CoreV1Api);
    this.apps = kubeConfig.makeApiClient(k8s.AppsV1Api);
    this.batch = kubeConfig.makeApiClient(k8s.BatchV1Api);
    this.networking = kubeConfig.makeApiClient(k8s.NetworkingV1Api);
    this.execClient = new k8s.Exec(kubeConfig);
  }

  async health(): Promise<{ namespace: string; reachable: boolean }> {
    await this.core.listNamespacedPod({ namespace: this.config.namespace, limit: 1 });
    return { namespace: this.config.namespace, reachable: true };
  }

  async createProject(input: { id: string; name: string; storage?: string }): Promise<ProjectSummary> {
    const project = validateProjectId(input.id);
    if (await this.projectExists(project)) throw new Error(`project ${project} already exists`);
    const storage = input.storage ?? this.config.defaultStorage;
    const createdAt = new Date().toISOString();
    const labels = projectLabels(project, "metadata");
    const configMap: k8s.V1ConfigMap = {
      metadata: { name: resourceName(project, "meta"), namespace: this.config.namespace, labels },
      data: { id: project, name: input.name, createdAt, storage },
    };
    const pvc: k8s.V1PersistentVolumeClaim = {
      metadata: { name: resourceName(project, "workspace"), namespace: this.config.namespace, labels: projectLabels(project, "workspace") },
      spec: {
        accessModes: ["ReadWriteOnce"],
        storageClassName: this.config.storageClass,
        resources: { requests: { storage } },
      },
    };
    await this.core.createNamespacedConfigMap({ namespace: this.config.namespace, body: configMap });
    try {
      await this.core.createNamespacedPersistentVolumeClaim({ namespace: this.config.namespace, body: pvc });
      await this.apps.createNamespacedDeployment({ namespace: this.config.namespace, body: this.workspaceDeployment(project) });
      await this.networking.createNamespacedNetworkPolicy({
        namespace: this.config.namespace,
        body: this.projectEgressPolicy(project),
      });
      await this.waitForWorkspace(project);
    } catch (error) {
      await this.deleteProject(project).catch(() => undefined);
      throw error;
    }
    return this.getProject(project);
  }

  async listProjects(): Promise<ProjectSummary[]> {
    const maps = await this.core.listNamespacedConfigMap({
      namespace: this.config.namespace,
      labelSelector: `${MANAGED_LABEL}=true,${COMPONENT_LABEL}=metadata`,
    });
    return Promise.all(maps.items.map(async (map) => this.projectSummary(map)));
  }

  async getProject(projectInput: string): Promise<ProjectSummary> {
    const project = validateProjectId(projectInput);
    const map = await this.core.readNamespacedConfigMap({ name: resourceName(project, "meta"), namespace: this.config.namespace });
    return this.projectSummary(map);
  }

  async setProjectRunning(projectInput: string, running: boolean): Promise<ProjectSummary> {
    const project = validateProjectId(projectInput);
    await this.getProject(project);
    const deployments = await this.apps.listNamespacedDeployment({
      namespace: this.config.namespace,
      labelSelector: `${MANAGED_LABEL}=true,${PROJECT_LABEL}=${project}`,
    });
    await Promise.all(deployments.items.map(async (deployment) => {
      if (!deployment.metadata?.name) return;
      const body = deployment;
      if (!body.spec) throw new Error("deployment has no spec");
      body.spec.replicas = running ? 1 : 0;
      await this.apps.replaceNamespacedDeployment({
        name: deployment.metadata.name,
        namespace: this.config.namespace,
        body,
      });
    }));
    if (running) await this.waitForWorkspace(project);
    return this.getProject(project);
  }

  async deleteProject(projectInput: string): Promise<{ deleted: string }> {
    const project = validateProjectId(projectInput);
    const selector = `${MANAGED_LABEL}=true,${PROJECT_LABEL}=${project}`;
    const [deployments, services, jobs, policies, ingresses] = await Promise.all([
      this.apps.listNamespacedDeployment({ namespace: this.config.namespace, labelSelector: selector }),
      this.core.listNamespacedService({ namespace: this.config.namespace, labelSelector: selector }),
      this.batch.listNamespacedJob({ namespace: this.config.namespace, labelSelector: selector }),
      this.networking.listNamespacedNetworkPolicy({ namespace: this.config.namespace, labelSelector: selector }),
      this.networking.listNamespacedIngress({ namespace: this.config.namespace, labelSelector: selector }),
    ]);
    await Promise.all([
      ...deployments.items.map((item) => item.metadata?.name ? this.apps.deleteNamespacedDeployment({ name: item.metadata.name, namespace: this.config.namespace, propagationPolicy: "Foreground" }) : undefined),
      ...services.items.map((item) => item.metadata?.name ? this.core.deleteNamespacedService({ name: item.metadata.name, namespace: this.config.namespace }) : undefined),
      ...jobs.items.map((item) => item.metadata?.name ? this.batch.deleteNamespacedJob({ name: item.metadata.name, namespace: this.config.namespace, propagationPolicy: "Background" }) : undefined),
      ...policies.items.map((item) => item.metadata?.name ? this.networking.deleteNamespacedNetworkPolicy({ name: item.metadata.name, namespace: this.config.namespace }) : undefined),
      ...ingresses.items.map((item) => item.metadata?.name ? this.networking.deleteNamespacedIngress({ name: item.metadata.name, namespace: this.config.namespace }) : undefined),
    ]);
    for (const [kind, name] of [["pvc", resourceName(project, "workspace")], ["configmap", resourceName(project, "meta")]] as const) {
      try {
        if (kind === "pvc") await this.core.deleteNamespacedPersistentVolumeClaim({ name, namespace: this.config.namespace });
        else await this.core.deleteNamespacedConfigMap({ name, namespace: this.config.namespace });
      } catch (error) {
        if (apiCode(error) !== 404) throw error;
      }
    }
    return { deleted: project };
  }

  async execute(projectInput: string, command: string, timeoutSeconds: number, stdin?: string): Promise<ExecResult> {
    const project = validateProjectId(projectInput);
    await this.getProject(project);
    const pod = await this.workspacePod(project);
    const boundedTimeout = Math.min(Math.max(timeoutSeconds, 1), this.config.maxExecSeconds);
    return this.execInPod(pod, ["/usr/bin/timeout", "--signal=TERM", `${boundedTimeout}s`, "/bin/bash", "-lc", command], stdin, boundedTimeout + 10);
  }

  async listFiles(project: string, path: string): Promise<Array<{ type: string; size: number; name: string }>> {
    const relative = validateWorkspacePath(path);
    const guard = this.pathGuard(relative);
    const result = await this.execute(project, `${guard} && test -d "$target" && find "$target" -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%f\\n' | sort -k3`, 30);
    this.assertSuccess(result);
    return result.stdout.trim().split("\n").filter(Boolean).map((line) => {
      const [type = "?", size = "0", ...name] = line.split("\t");
      return { type, size: Number.parseInt(size, 10), name: name.join("\t") };
    });
  }

  async readFile(project: string, path: string): Promise<{ path: string; content: string; bytes: number }> {
    const relative = validateWorkspacePath(path);
    const result = await this.execute(project, `${this.pathGuard(relative)} && test -f "$target" && base64 -w0 -- "$target"`, 30);
    this.assertSuccess(result);
    const content = Buffer.from(result.stdout.trim(), "base64");
    if (content.length > this.config.outputLimitBytes) throw new Error("file exceeds inline read limit");
    return { path: relative, content: content.toString("utf8"), bytes: content.length };
  }

  async writeFile(project: string, path: string, content: string, mode = "0644"): Promise<{ path: string; bytes: number }> {
    const relative = validateWorkspacePath(path);
    if (!/^0[0-7]{3}$/.test(mode)) throw new Error("mode must be an octal value such as 0644");
    const encoded = Buffer.from(content, "utf8").toString("base64");
    const command = `${this.pathGuard(relative)} && install -d -- "$(dirname "$target")" && base64 -d > "$target" && chmod ${mode} "$target"`;
    const result = await this.execute(project, command, 30, encoded);
    this.assertSuccess(result);
    return { path: relative, bytes: Buffer.byteLength(content) };
  }

  async patchFile(project: string, patch: string): Promise<ExecResult> {
    if (Buffer.byteLength(patch) > this.config.outputLimitBytes) throw new Error("patch exceeds input limit");
    return this.execute(project, "cd /workspace && patch -p0 --batch --forward", 60, patch);
  }

  async deleteFile(project: string, path: string, recursive: boolean): Promise<{ deleted: string }> {
    const relative = validateWorkspacePath(path);
    const flag = recursive ? "-rf" : "-f";
    const result = await this.execute(project, `${this.pathGuard(relative)} && test "$target" != /workspace && rm ${flag} -- "$target"`, 30);
    this.assertSuccess(result);
    return { deleted: relative };
  }

  async startJob(projectInput: string, command: string, timeoutSeconds: number): Promise<{ jobId: string; status: string }> {
    const project = validateProjectId(projectInput);
    await this.getProject(project);
    const id = randomUUID().replaceAll("-", "").slice(0, 12);
    const name = resourceName(project, `job-${id}`);
    const bounded = Math.min(Math.max(timeoutSeconds, 1), this.config.maxJobSeconds);
    const body: k8s.V1Job = {
      metadata: { name, namespace: this.config.namespace, labels: projectLabels(project, "job") },
      spec: {
        backoffLimit: 0,
        ttlSecondsAfterFinished: 86_400,
        activeDeadlineSeconds: bounded,
        template: {
          metadata: { labels: projectLabels(project, "job") },
          spec: {
            restartPolicy: "Never",
            automountServiceAccountToken: false,
            securityContext: podSecurityContext(),
            containers: [this.container("job", ["/bin/bash", "-lc", command], project)],
            volumes: [this.workspaceVolume(project)],
          },
        },
      },
    };
    await this.batch.createNamespacedJob({ namespace: this.config.namespace, body });
    return { jobId: id, status: "queued" };
  }

  async getJob(projectInput: string, jobId: string): Promise<Record<string, unknown>> {
    const project = validateProjectId(projectInput);
    if (!/^[a-f0-9]{12}$/.test(jobId)) throw new Error("invalid job id");
    const name = resourceName(project, `job-${jobId}`);
    const job = await this.batch.readNamespacedJob({ name, namespace: this.config.namespace });
    const podList = await this.core.listNamespacedPod({ namespace: this.config.namespace, labelSelector: `job-name=${name}` });
    const pod = podList.items[0];
    let logs = "";
    if (pod?.metadata?.name) {
      try { logs = await this.core.readNamespacedPodLog({ name: pod.metadata.name, namespace: this.config.namespace, tailLines: 1000 }); }
      catch { logs = ""; }
    }
    return {
      jobId,
      active: job.status?.active ?? 0,
      succeeded: job.status?.succeeded ?? 0,
      failed: job.status?.failed ?? 0,
      logs: redactSecrets(logs.slice(-this.config.outputLimitBytes)),
      truncated: Buffer.byteLength(logs) > this.config.outputLimitBytes,
    };
  }

  async stopJob(projectInput: string, jobId: string): Promise<{ jobId: string; stopped: boolean }> {
    const project = validateProjectId(projectInput);
    if (!/^[a-f0-9]{12}$/.test(jobId)) throw new Error("invalid job id");
    await this.batch.deleteNamespacedJob({
      name: resourceName(project, `job-${jobId}`),
      namespace: this.config.namespace,
      propagationPolicy: "Foreground",
    });
    return { jobId, stopped: true };
  }

  async publishService(input: { project: string; name: string; command: string; port: number; exposure?: ServiceExposure; hostname?: string }): Promise<Record<string, unknown>> {
    const project = validateProjectId(input.project);
    const service = validateServiceName(input.name);
    const exposure = input.exposure ?? "vpn";
    const hostname = input.hostname ?? `${project}-${service}`;
    if (!TAILSCALE_HOSTNAME_PATTERN.test(hostname)) {
      throw new Error("hostname must be a lowercase Tailscale machine name (1-63 letters, numbers, or hyphens; no dots)");
    }
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) throw new Error("port must be between 1 and 65535");
    await this.getProject(project);
    const name = resourceName(project, service);
    const labels = projectLabels(project, "service");
    const deployment = this.serviceDeployment(project, service, input.command, input.port);
    const serviceBody: k8s.V1Service = {
      metadata: { name, namespace: this.config.namespace, labels },
      spec: { selector: { [PROJECT_LABEL]: project, [COMPONENT_LABEL]: `service-${service}` }, ports: [{ name: "http", port: input.port, targetPort: input.port }] },
    };
    const policy: k8s.V1NetworkPolicy = {
      metadata: { name, namespace: this.config.namespace, labels },
      spec: {
        podSelector: { matchLabels: { [PROJECT_LABEL]: project, [COMPONENT_LABEL]: `service-${service}` } },
        policyTypes: ["Ingress"],
        ingress: [{ _from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": this.config.tailscaleNamespace } } }, { podSelector: { matchLabels: { [PROJECT_LABEL]: project } } }], ports: [{ protocol: "TCP", port: input.port }] }],
      },
    };
    await this.apps.createNamespacedDeployment({ namespace: this.config.namespace, body: deployment });
    try {
      await this.core.createNamespacedService({ namespace: this.config.namespace, body: serviceBody });
      await this.networking.createNamespacedNetworkPolicy({ namespace: this.config.namespace, body: policy });
      await this.createIngress(project, service, hostname, input.port, exposure);
    } catch (error) {
      await this.unpublishService(project, service).catch(() => undefined);
      throw error;
    }
    return { project, service, port: input.port, exposure, hostname, url: null, status: "starting" };
  }

  async listServices(projectInput: string): Promise<Array<Record<string, unknown>>> {
    const project = validateProjectId(projectInput);
    const selector = `${MANAGED_LABEL}=true,${PROJECT_LABEL}=${project},${COMPONENT_LABEL}=service`;
    const [deployments, ingresses] = await Promise.all([
      this.apps.listNamespacedDeployment({ namespace: this.config.namespace, labelSelector: selector }),
      this.networking.listNamespacedIngress({ namespace: this.config.namespace, labelSelector: selector }),
    ]);
    return deployments.items.map((item) => ({
      ...this.serviceSummary(item, ingresses.items),
    }));
  }

  async serviceLogs(projectInput: string, serviceInput: string, lines: number): Promise<{ logs: string }> {
    const project = validateProjectId(projectInput);
    const service = validateServiceName(serviceInput);
    const podList = await this.core.listNamespacedPod({ namespace: this.config.namespace, labelSelector: `${PROJECT_LABEL}=${project},${COMPONENT_LABEL}=service-${service}` });
    const pod = podList.items[0]?.metadata?.name;
    if (!pod) throw new Error("service pod is not running");
    const logs = await this.core.readNamespacedPodLog({ name: pod, namespace: this.config.namespace, tailLines: Math.min(Math.max(lines, 1), 5000) });
    return { logs: redactSecrets(logs.slice(-this.config.outputLimitBytes)) };
  }

  async restartService(projectInput: string, serviceInput: string): Promise<{ restarted: string }> {
    const project = validateProjectId(projectInput);
    const service = validateServiceName(serviceInput);
    const name = resourceName(project, service);
    const deployment = await this.apps.readNamespacedDeployment({ name, namespace: this.config.namespace });
    if (!deployment.spec) throw new Error("service deployment has no spec");
    if (!deployment.spec.template.metadata) deployment.spec.template.metadata = {};
    deployment.spec.template.metadata.annotations = { ...deployment.spec.template.metadata.annotations, "server-control-mcp.openai/restarted-at": new Date().toISOString() };
    await this.apps.replaceNamespacedDeployment({ name, namespace: this.config.namespace, body: deployment });
    return { restarted: service };
  }

  async unpublishService(projectInput: string, serviceInput: string): Promise<{ unpublished: string }> {
    const project = validateProjectId(projectInput);
    const service = validateServiceName(serviceInput);
    const name = resourceName(project, service);
    await Promise.all([
      this.apps.deleteNamespacedDeployment({ name, namespace: this.config.namespace, propagationPolicy: "Foreground" }).catch((error: unknown) => { if (apiCode(error) !== 404) throw error; }),
      this.core.deleteNamespacedService({ name, namespace: this.config.namespace }).catch((error: unknown) => { if (apiCode(error) !== 404) throw error; }),
      this.networking.deleteNamespacedNetworkPolicy({ name, namespace: this.config.namespace }).catch((error: unknown) => { if (apiCode(error) !== 404) throw error; }),
      this.networking.deleteNamespacedIngress({ name, namespace: this.config.namespace }).catch((error: unknown) => { if (apiCode(error) !== 404) throw error; }),
    ]);
    return { unpublished: service };
  }

  private workspaceDeployment(project: string): k8s.V1Deployment {
    const labels = projectLabels(project, "workspace");
    return {
      metadata: { name: resourceName(project, "workspace"), namespace: this.config.namespace, labels },
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: labels },
        template: {
          metadata: { labels },
          spec: {
            restartPolicy: "Always",
            automountServiceAccountToken: false,
            securityContext: podSecurityContext(),
            containers: [this.container("workspace", ["/bin/bash", "-lc", "trap : TERM INT; sleep infinity & wait"], project)],
            volumes: [this.workspaceVolume(project)],
          },
        },
      },
    };
  }

  private projectEgressPolicy(project: string): k8s.V1NetworkPolicy {
    return {
      metadata: {
        name: resourceName(project, "internal-egress"),
        namespace: this.config.namespace,
        labels: projectLabels(project, "network"),
      },
      spec: {
        podSelector: { matchLabels: { [PROJECT_LABEL]: project } },
        policyTypes: ["Egress"],
        egress: [{ to: [{ podSelector: { matchLabels: { [PROJECT_LABEL]: project } } }] }],
      },
    };
  }

  private serviceDeployment(project: string, service: string, command: string, port: number): k8s.V1Deployment {
    const labels = projectLabels(project, `service-${service}`);
    const serviceContainer = this.container("service", ["/bin/bash", "-lc", command], project);
    serviceContainer.ports = [{ name: "http", containerPort: port, protocol: "TCP" }];
    return {
      metadata: {
        name: resourceName(project, service),
        namespace: this.config.namespace,
        labels: projectLabels(project, "service"),
        annotations: { "server-control-mcp.openai/service-name": service },
      },
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: labels },
        template: {
          metadata: { labels },
          spec: {
            restartPolicy: "Always",
            automountServiceAccountToken: false,
            securityContext: podSecurityContext(),
            containers: [serviceContainer],
            volumes: [this.workspaceVolume(project)],
          },
        },
      },
    };
  }

  private container(name: string, command: string[], project: string): k8s.V1Container {
    return {
      name,
      image: this.config.runtimeImage,
      imagePullPolicy: "IfNotPresent",
      command: ["/usr/bin/tini", "--", ...command],
      workingDir: "/workspace",
      securityContext: securityContext(),
      resources: {
        requests: { cpu: "250m", memory: "512Mi" },
        limits: { cpu: this.config.defaultCpu, memory: this.config.defaultMemory },
      },
      volumeMounts: [{ name: "workspace", mountPath: "/workspace" }],
      env: [{ name: "HOME", value: "/workspace/.home" }, { name: "PROJECT_ID", value: project }],
      terminationMessagePolicy: "FallbackToLogsOnError",
    };
  }

  private workspaceVolume(project: string): k8s.V1Volume {
    return {
      name: "workspace",
      persistentVolumeClaim: { claimName: resourceName(project, "workspace") },
    };
  }

  private async createIngress(project: string, service: string, hostname: string, port: number, exposure: ServiceExposure): Promise<void> {
    const name = resourceName(project, service);
    const annotations: Record<string, string> = {
      "server-control-mcp.openai/exposure": exposure,
      ...(exposure === "public" ? { "tailscale.com/funnel": "true" } : {}),
    };
    const spec: k8s.V1IngressSpec = {
      ingressClassName: "tailscale",
      rules: [{ http: { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name, port: { number: port } } } }] } }],
      tls: [{ hosts: [hostname] }],
    };
    await this.networking.createNamespacedIngress({
      namespace: this.config.namespace,
      body: { metadata: { name, namespace: this.config.namespace, labels: projectLabels(project, "service"), annotations }, spec },
    });
  }

  private serviceSummary(deployment: k8s.V1Deployment, ingresses: k8s.V1Ingress[]): Record<string, unknown> {
    const ingress = ingresses.find((item) => item.metadata?.name === deployment.metadata?.name);
    const address = ingress?.status?.loadBalancer?.ingress?.[0]?.hostname ?? ingress?.status?.loadBalancer?.ingress?.[0]?.ip ?? null;
    const exposure = ingress?.metadata?.annotations?.["server-control-mcp.openai/exposure"]
      ?? (ingress?.metadata?.annotations?.["tailscale.com/funnel"] === "true" ? "public" : ingress ? "vpn" : "internal");
    return {
      name: deployment.metadata?.annotations?.["server-control-mcp.openai/service-name"] ?? deployment.metadata?.name,
      ready: deployment.status?.readyReplicas ?? 0,
      desired: deployment.spec?.replicas ?? 0,
      image: deployment.spec?.template.spec?.containers[0]?.image,
      exposure,
      hostname: ingress?.spec?.tls?.[0]?.hosts?.[0] ?? null,
      url: address ? `https://${address}` : null,
    };
  }

  private async projectExists(project: string): Promise<boolean> {
    try {
      await this.core.readNamespacedConfigMap({ name: resourceName(project, "meta"), namespace: this.config.namespace });
      return true;
    } catch (error) {
      if (apiCode(error) === 404) return false;
      throw error;
    }
  }

  private async projectSummary(map: k8s.V1ConfigMap): Promise<ProjectSummary> {
    const project = map.data?.id ?? map.metadata?.labels?.[PROJECT_LABEL];
    if (!project) throw new Error("project metadata is incomplete");
    const deployment = await this.apps.readNamespacedDeployment({ name: resourceName(project, "workspace"), namespace: this.config.namespace });
    const services = await this.apps.listNamespacedDeployment({ namespace: this.config.namespace, labelSelector: `${PROJECT_LABEL}=${project},${COMPONENT_LABEL}=service` });
    const workspace = this.workspaceState(deployment);
    return {
      id: project,
      name: map.data?.name ?? project,
      createdAt: map.data?.createdAt ?? "",
      running: workspace.status === "ready",
      status: workspace.status,
      ...(workspace.error ? { error: workspace.error } : {}),
      services: services.items.length,
      workspaceStorage: map.data?.storage ?? this.config.defaultStorage,
    };
  }

  private async workspacePod(project: string): Promise<string> {
    const pods = await this.core.listNamespacedPod({ namespace: this.config.namespace, labelSelector: `${PROJECT_LABEL}=${project},${COMPONENT_LABEL}=workspace` });
    const pod = pods.items.find((item) => item.status?.phase === "Running"
      && item.status.conditions?.some((condition) => condition.type === "Ready" && condition.status === "True")
      && item.metadata?.deletionTimestamp === undefined);
    if (!pod?.metadata?.name) {
      const deployment = await this.apps.readNamespacedDeployment({ name: resourceName(project, "workspace"), namespace: this.config.namespace });
      const workspace = this.workspaceState(deployment);
      if (workspace.status === "error") throw new Error(`workspace ${project} failed readiness: ${workspace.error}`);
      if (workspace.status === "stopped") throw new Error(`workspace ${project} is stopped; start the project first`);
      throw new Error(`workspace ${project} is starting; wait for readiness`);
    }
    return pod.metadata.name;
  }

  private workspaceState(deployment: k8s.V1Deployment): { status: "ready" | "starting" | "stopped" | "error"; error?: string } {
    const desired = deployment.spec?.replicas ?? 0;
    if (desired === 0) return { status: "stopped" };
    if ((deployment.status?.readyReplicas ?? 0) >= desired) return { status: "ready" };
    const failure = deployment.status?.conditions?.find((condition) => condition.type === "ReplicaFailure" && condition.status === "True")
      ?? deployment.status?.conditions?.find((condition) => condition.type === "Progressing" && condition.status === "False");
    if (failure) {
      const detail = [failure.reason, failure.message].filter(Boolean).join(": ");
      return { status: "error", error: redactSecrets(detail).slice(0, 2000) || "Kubernetes could not create the workspace pod" };
    }
    return { status: "starting" };
  }

  private async waitForWorkspace(project: string): Promise<void> {
    const deadline = Date.now() + WORKSPACE_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const deployment = await this.apps.readNamespacedDeployment({ name: resourceName(project, "workspace"), namespace: this.config.namespace });
      const observed = deployment.status?.observedGeneration ?? 0;
      const generation = deployment.metadata?.generation ?? 0;
      const workspace = this.workspaceState(deployment);
      if (workspace.status === "ready") return;
      if (observed >= generation && workspace.status === "error") {
        throw new Error(`workspace ${project} failed readiness: ${workspace.error}`);
      }
      await new Promise((resolve) => setTimeout(resolve, WORKSPACE_READY_POLL_MS));
    }
    const deployment = await this.apps.readNamespacedDeployment({ name: resourceName(project, "workspace"), namespace: this.config.namespace });
    const workspace = this.workspaceState(deployment);
    const detail = workspace.error ? `: ${workspace.error}` : "";
    throw new Error(`workspace ${project} did not become ready within ${WORKSPACE_READY_TIMEOUT_MS / 1000} seconds${detail}`);
  }

  private async execInPod(pod: string, command: string[], stdin: string | undefined, timeoutSeconds: number): Promise<ExecResult> {
    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    let truncated = false;
    const append = (current: Buffer, chunk: Buffer): Buffer => {
      const remaining = this.config.outputLimitBytes - current.length;
      if (remaining <= 0) { truncated = true; return current; }
      if (chunk.length > remaining) truncated = true;
      return Buffer.concat([current, chunk.subarray(0, remaining)]);
    };
    stdoutStream.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    stderrStream.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    let socket: { close(): void } | undefined;
    let timedOut = false;
    const status = await new Promise<k8s.V1Status>((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        socket?.close();
        reject(new Error("Kubernetes exec transport timed out"));
      }, (timeoutSeconds + 5) * 1000);
      timer.unref();
      this.execClient.exec(
        this.config.namespace,
        pod,
        "workspace",
        command,
        stdoutStream,
        stderrStream,
        stdin === undefined ? null : Readable.from([stdin]),
        false,
        (result) => { clearTimeout(timer); resolve(result); },
      ).then((value: unknown) => { socket = value as { close(): void }; }).catch((error: unknown) => {
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    }).catch((error: unknown) => {
      if (timedOut) return { status: "Failure", reason: "Timeout", message: error instanceof Error ? error.message : String(error) } as k8s.V1Status;
      throw error;
    });
    const exitCause = status.details?.causes?.find((cause) => cause.reason === "ExitCode");
    const exitCode = status.status === "Success" ? 0 : Number.parseInt(exitCause?.message ?? (status.reason === "Timeout" ? "124" : "1"), 10);
    return {
      stdout: redactSecrets(stdout.toString("utf8")),
      stderr: redactSecrets(stderr.toString("utf8")),
      exitCode: Number.isFinite(exitCode) ? exitCode : 1,
      timedOut: status.reason === "Timeout" || exitCode === 124,
      truncated,
    };
  }

  private pathGuard(path: string): string {
    const absolute = `/workspace/${path}`;
    return `target="$(realpath -m -- ${shellQuote(absolute)})"; case "$target" in /workspace|/workspace/*) ;; *) echo 'path escapes workspace' >&2; exit 64;; esac`;
  }

  private assertSuccess(result: ExecResult): void {
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `command exited with ${result.exitCode}`);
  }
}
