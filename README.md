# Server Control MCP

`server-control-mcp` turns a single Linux server into a private execution environment for ChatGPT without exposing a public shell.

It provides root access inside persistent Kubernetes sandboxes, project file operations, bounded background jobs, service publishing, and a separate root broker for host administration. Host commands cannot run until a human unlocks a 15-minute break-glass session with a passkey and approves the exact command digest.

## Architecture

```mermaid
flowchart LR
    ChatGPT[ChatGPT] -->|outbound secure tunnel| Tunnel[OpenAI Secure MCP Tunnel]
    Tunnel --> MCP[MCP endpoint<br/>127.0.0.1:39090]

    subgraph Host[Linux host]
        MCP -->|namespace-scoped credential| K3s[k3s API]
        K3s --> Sandboxes[Isolated project sandboxes]
        Sandboxes --> Services[Kubernetes Services]

        MCP -->|group-protected Unix socket| Broker[Root approval broker]
        Panel[Passkey approval panel] -->|exact command digest| Broker
    end

    Operator[Tailscale Kubernetes Operator] -.->|manages ingress proxies| Services
    Tailnet[Tailnet clients] -->|private HTTPS| Operator
    Internet[Public Internet] -->|explicit Funnel only| Operator
    Approver[Human approver on tailnet] -->|Tailscale HTTPS| Panel
```

The MCP process is an unprivileged systemd service. Its Kubernetes credential is bound to one namespace and cannot read secrets, other namespaces, or cluster administration APIs. The root broker is a different process and only accepts command requests over a group-protected Unix socket.

## Security Boundary

Project containers run as root because build tools often require it, but they are non-privileged and receive:

- No Linux capabilities, privilege escalation, host mounts, Docker socket, or Kubernetes token.
- Runtime-default seccomp and per-container CPU/memory limits.
- A `250m` CPU request and `500m` CPU limit per container by default; override `SCM_DEFAULT_CPU` when the host needs a different ceiling.
- Persistent storage only at `/workspace`.
- Default-deny ingress and egress rules that block the host, private networks, Kubernetes, and cloud metadata while permitting DNS and public Internet access.
- Bounded command time, output, jobs, pods, storage, and service counts.

Root on the host is deliberately outside this boundary. Every host command is stored with `SHA-256(cwd + NUL + command)`, classified, displayed literally, and requires external passkey approval. Approval prevents autonomous execution; it cannot make an intentionally approved root command harmless.

See [Threat model](docs/threat-model.md) and [Security policy](SECURITY.md).

## Tools

| Area | Tools |
| --- | --- |
| Projects | `project_create`, `project_list`, `project_get`, `project_start`, `project_stop`, `project_delete` |
| Files | `file_list`, `file_read`, `file_write`, `file_patch`, `file_delete` |
| Execution | `command_exec`, `job_start`, `job_get`, `job_stop` |
| Services | `service_publish`, `service_status`, `service_logs`, `service_restart`, `service_unpublish` |
| Host | `host_status`, `host_logs`, `admin_request`, `admin_status` |

## Requirements

- Ubuntu or Debian host with systemd
- Docker, k3s, Helm, OpenSSL, curl, jq, an `unzip` implementation, xz-utils, and Tailscale. The installer provisions a checksum-verified Node.js 24 runtime under `/opt`.
- OpenAI Platform access to [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
- ChatGPT developer mode access

The reference host is ARM64, but the runtime image and application support both ARM64 and AMD64.

## Install

Review `scripts/install.sh`, then run:

```bash
sudo ./scripts/install.sh
curl http://127.0.0.1:39090/healthz
```

The installer builds the runtime image, imports it into k3s, applies namespace-scoped RBAC and quotas, creates a long-lived ServiceAccount kubeconfig, installs systemd units, and starts the broker and MCP endpoint.

Project creation and startup wait for the workspace to become ready. `project_get` and `project_list` report `ready`, `starting`, `stopped`, or `error`; Kubernetes scheduling failures such as exhausted CPU quota are returned through MCP with their original reason.

Log Tailscale in, expose the panel only to the tailnet, and then register the passkey at its final HTTPS origin:

```bash
sudo tailscale up
sudo ./scripts/configure-tailscale-panel.sh
```

Open the HTTPS URL printed by the script, enter the one-time token, and register a passkey:

```bash
sudo cat /etc/server-control-mcp/setup-token
```

Do not register at `localhost` and later change the hostname: WebAuthn credentials are bound to their RP ID.

### Configure private service publishing

Install the Tailscale Kubernetes Operator before using `service_publish`. Merge these entries into the tailnet policy in the Tailscale admin console:

```json
{
  "tagOwners": {
    "tag:k8s-operator": [],
    "tag:k8s": ["tag:k8s-operator"]
  },
  "nodeAttrs": [
    { "target": ["tag:k8s"], "attr": ["funnel"] }
  ]
}
```

Omit `nodeAttrs` if public publishing should remain disabled entirely.

Create an OAuth client tagged `tag:k8s-operator` with write access to Devices Core, Auth Keys, and Services, then run:

```bash
read -rp 'Tailscale OAuth client ID: ' TAILSCALE_OAUTH_CLIENT_ID
read -rsp 'Tailscale OAuth client secret: ' TAILSCALE_OAUTH_CLIENT_SECRET; echo
export TAILSCALE_OAUTH_CLIENT_ID TAILSCALE_OAUTH_CLIENT_SECRET
sudo --preserve-env=TAILSCALE_OAUTH_CLIENT_ID,TAILSCALE_OAUTH_CLIENT_SECRET ./scripts/configure-tailscale-operator.sh
unset TAILSCALE_OAUTH_CLIENT_ID TAILSCALE_OAUTH_CLIENT_SECRET
```

Private publishing works once the `tailscale` IngressClass is ready. To allow the optional public mode, also grant the `funnel` node attribute to `tag:k8s` in the tailnet policy. This permission alone publishes nothing; each service must still explicitly request `exposure: "public"`.

## Connect ChatGPT

Create an OpenAI Secure MCP Tunnel in Platform settings, install the latest official `tunnel-client`, and initialize its `server-control` profile against:

```text
http://127.0.0.1:39090/mcp
```

Store the control-plane API key at `/etc/server-control-mcp/control-plane-api-key`, configure the profile under the `server-control-tunnel` service account, then enable `server-control-tunnel.service`. Select the tunnel when creating the developer-mode plugin in ChatGPT.

The repository includes a checksum-verifying installer for the latest official release and a credential-safe profile setup script:

```bash
sudo ./scripts/install-tunnel-client.sh
sudo ./scripts/configure-openai-tunnel.sh tunnel_...
```

The tunnel is outbound-only. Do not reverse-proxy `/mcp` to the public Internet.

## Development

```bash
npm ci
npm run check
npm run build
```

For local MCP inspection, provide a scoped kubeconfig and run `npm run dev:mcp`, then point MCP Inspector at `http://127.0.0.1:39090/mcp` using Streamable HTTP.

## Service Publishing

`service_publish` always creates a Kubernetes Service and a Tailscale HTTPS Ingress:

- `exposure: "vpn"` is the default. The URL is reachable only from the tailnet and remains subject to Tailscale access controls.
- `exposure: "public"` must be supplied explicitly. It adds `tailscale.com/funnel: "true"`, making the generated URL reachable from the Internet when Funnel is permitted by tailnet policy.
- `hostname` is an optional short MagicDNS machine name, not a fully qualified domain. It defaults to `<project>-<service>`.

```mermaid
flowchart TD
    Publish[service_publish] --> Mode{exposure}
    Mode -->|omitted or vpn| Private[Private Tailscale Ingress]
    Mode -->|public| Funnel[Tailscale Ingress<br/>funnel annotation]

    Private --> Policy[Tailnet access policy]
    Policy --> TailnetUsers[Authorized tailnet identities]
    Funnel --> PublicUsers[Any Internet client]

    TailnetUsers -->|HTTPS MagicDNS URL| Proxy[Tailscale ingress proxy]
    PublicUsers -->|HTTPS Funnel URL| Proxy
    Proxy --> NetworkPolicy[Service NetworkPolicy]
    NetworkPolicy --> Service[Kubernetes Service]
    Service --> Pod[Project service pod]
```

`service_status` reports the requested exposure and the final HTTPS URL after the Tailscale Operator populates the Ingress address. Publishing does not add application-level authentication; public applications must implement their own authorization where needed.

For example, omitting `exposure` or setting it to `vpn` creates a tailnet-only endpoint:

```json
{
  "project": "demo-app",
  "name": "web",
  "command": "python3 -u /workspace/app.py",
  "port": 8080,
  "exposure": "vpn",
  "hostname": "demo-app-web"
}
```

To publish the same kind of service through Funnel, explicitly set `"exposure": "public"`. Changing an existing service's mode requires `service_unpublish` followed by `service_publish`; this removes the service endpoint and process but preserves the project workspace.

See [Service publishing](docs/service-publishing.md) for setup, migration, verification, and security details.

## Uninstall

`sudo ./scripts/uninstall.sh` preserves projects and state. Add `--purge` to delete the runtime namespace, volumes, credentials, audit data, and service users.

## License

MIT
