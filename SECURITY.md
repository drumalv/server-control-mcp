# Security Policy

## Supported Versions

Security fixes are applied to the current `main` branch and latest tagged release.

## Reporting

Do not open a public issue for a vulnerability that could enable host command execution, sandbox escape, authentication bypass, or credential exposure. Use GitHub private vulnerability reporting for this repository.

Include the affected commit, deployment configuration, reproduction steps, impact, and any proposed mitigation. Do not access systems or data you do not own while testing.

## Operational Requirements

- Keep `/mcp` on loopback and use Secure MCP Tunnel.
- Keep the approval panel private to Tailscale HTTPS and enroll the passkey only at that final origin.
- Keep service exposure at its `vpn` default unless public Funnel access is intentional, and require application-level authentication for sensitive public services.
- Never replace the scoped kubeconfig with `/etc/rancher/k3s/k3s.yaml`.
- Review every root command literally before approving it.
- Back up project volumes and the broker database before upgrades.
