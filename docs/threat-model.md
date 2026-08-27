# Threat Model

## Assets

- Host filesystem, credentials, k3s control plane, network identity, and existing services.
- Project source code and persistent volumes.
- OpenAI tunnel credential, Tailscale identity, passkey credential, and approval state.

## Trust Boundaries

ChatGPT and tool arguments are untrusted. Command output, logs, files, websites, and fetched dependencies are also untrusted and may contain prompt injection. The MCP process is trusted to enforce schemas and namespace scope but is not privileged. The root broker is security-critical and trusted to bind approvals to exact command digests.

## Controls

- MCP listens on loopback and is reached through an outbound-only OpenAI tunnel.
- Project services use Tailscale Ingress and default to tailnet-only access. Public Funnel exposure requires an explicit `exposure: "public"` tool argument and matching tailnet policy permission.
- Namespace RoleBinding instead of cluster-admin credentials.
- Non-privileged project pods with dropped capabilities, no host resources, no service-account token, seccomp, quotas, and restrictive network policies.
- Workspace paths are relative, checked for traversal, and resolved with `realpath` inside the container before file operations.
- Commands and jobs have server-enforced time and output limits.
- Root requests are rate-limited, immutable after creation, and require an unexpired passkey session plus an explicit decision for each digest.
- Session cookies are HTTP-only, same-site strict, origin-checked, and limited to 15 minutes.
- Audit records redact common secret forms and never include command stdout or stderr.

## Residual Risk

- A malicious dependency can damage its own project files or exfiltrate project data over the public Internet.
- A service intentionally published through Funnel is reachable by unauthenticated Internet clients unless the application implements its own authentication.
- Kubernetes and container-runtime vulnerabilities may permit sandbox escape; keep the host and k3s patched.
- A user can approve a destructive root command. The panel makes scope visible but cannot prove intent or reversibility.
- Pattern-based redaction cannot recognize every secret format. Avoid commands that print credentials.
- The local-path provisioner is single-node storage and is not a backup. Back up important workspaces separately.

## Non-Goals

- Safe multi-tenant hosting for mutually hostile users.
- Anonymous or public MCP access.
- Automatic approval of host mutations.
- Protection against a fully compromised kernel or root broker.
