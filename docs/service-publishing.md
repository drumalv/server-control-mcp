# Service Publishing

`service_publish` runs a persistent process behind a Kubernetes Service and exposes it through the Tailscale Kubernetes Operator. Every endpoint uses HTTPS and receives a MagicDNS name under the tailnet's `ts.net` domain.

## Exposure Modes

| Mode | Selection | Reachability | Kubernetes configuration |
| --- | --- | --- | --- |
| VPN | Default or `exposure: "vpn"` | Tailnet identities permitted by the tailnet access policy | Tailscale Ingress without Funnel |
| Public | Explicit `exposure: "public"` | Anyone on the Internet | Tailscale Ingress with `tailscale.com/funnel: "true"` |

The `hostname` input is the short MagicDNS machine name, not a fully qualified domain. It must contain 1-63 lowercase letters, numbers, or hyphens, start with a letter, and end with a letter or number. When omitted, it defaults to `<project>-<service>`.

## Tailnet Policy

The operator uses `tag:k8s-operator` for its own identity and `tag:k8s` for the proxies it creates. Merge these entries into the existing tailnet policy:

```json
{
  "tagOwners": {
    "tag:k8s-operator": [],
    "tag:k8s": ["tag:k8s-operator"]
  },
  "nodeAttrs": [
    {
      "target": ["tag:k8s"],
      "attr": ["funnel"]
    }
  ]
}
```

The `funnel` node attribute permits public publishing but does not expose an endpoint by itself. Omit this node attribute to disable the public mode at the tailnet layer. Existing grant rules still decide which tailnet identities can reach VPN-only endpoints. A default allow-all grant therefore lets every tailnet member reach them.

## Operator Installation

Create a Tailscale OAuth client tagged `tag:k8s-operator` with write permission for:

- General / Services
- Devices / Core
- Keys / Auth Keys

With Helm installed, provide the credentials through the environment and run the configurator:

```bash
read -rp 'Tailscale OAuth client ID: ' TAILSCALE_OAUTH_CLIENT_ID
read -rsp 'Tailscale OAuth client secret: ' TAILSCALE_OAUTH_CLIENT_SECRET
echo
export TAILSCALE_OAUTH_CLIENT_ID TAILSCALE_OAUTH_CLIENT_SECRET
sudo --preserve-env=TAILSCALE_OAUTH_CLIENT_ID,TAILSCALE_OAUTH_CLIENT_SECRET \
  ./scripts/configure-tailscale-operator.sh
unset TAILSCALE_OAUTH_CLIENT_ID TAILSCALE_OAUTH_CLIENT_SECRET
```

The Helm release stores the credentials in the `operator-oauth` Kubernetes Secret in the `tailscale` namespace. The configurator waits for the operator Deployment and verifies that the `tailscale` IngressClass exists.

## Publishing

The safe default is VPN-only:

```json
{
  "project": "demo-app",
  "name": "web",
  "command": "python3 -u /workspace/app.py",
  "port": 8080,
  "hostname": "demo-app-web"
}
```

Public exposure must be explicit:

```json
{
  "project": "demo-app",
  "name": "web",
  "command": "python3 -u /workspace/app.py",
  "port": 8080,
  "exposure": "public",
  "hostname": "demo-app-web"
}
```

`service_publish` initially returns `url: null` while the operator provisions the proxy and certificate. Call `service_status` until it reports a URL and the service is ready.

## Changing Exposure

Exposure is selected when the service is created. To change it:

1. Call `service_unpublish` for the service.
2. Call `service_publish` again with the same command and port and the new `exposure` value.
3. Wait for `service_status` to report `ready: 1` and a non-null URL.

This causes brief service downtime. It deletes the service Deployment, Kubernetes Service, NetworkPolicy, and Ingress, but preserves the project and its persistent workspace.

Deployments created before VPN publishing was introduced do not gain a Tailscale endpoint automatically. Unpublish and republish them once to migrate.

## Verification

Check the operator and generated resources on the host:

```bash
sudo k3s kubectl --namespace tailscale get deployment operator
sudo k3s kubectl get ingressclass tailscale
sudo k3s kubectl --namespace server-control-runtime get ingress
```

For a VPN endpoint, open the URL from a connected Tailscale device and confirm that it is unavailable after disconnecting Tailscale. For a public endpoint, confirm access from a device outside the tailnet, such as a phone using cellular data.

## Security Properties

- VPN is the schema and runtime default; a caller must explicitly provide `exposure: "public"` to enable Funnel.
- Service NetworkPolicies accept ingress from the Tailscale operator namespace and pods in the same project, not from the cluster's public Traefik ingress.
- Tailscale access policies remain authoritative for VPN endpoints.
- Funnel provides network reachability, not application authentication, authorization, rate limiting, or abuse protection.
- `service_unpublish` should be used immediately after a temporary public test so the Funnel endpoint and proxy are removed.
