#!/usr/bin/env bash
# Verify both production outbound checks against a separate Envoy before
# deploying the metered provider. The response is a minimal feedback fixture.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${CLUSTER_NAME:?Set CLUSTER_NAME to the disposable Kind cluster}"
namespace=feature14-network-probe
node="${CLUSTER_NAME}-control-plane"
cleanup() {
  docker exec "$node" iptables -t nat -D PREROUTING -j PAID_FEATURE14_PROVIDER 2>/dev/null || true
  docker exec "$node" iptables -t nat -F PAID_FEATURE14_PROVIDER 2>/dev/null || true
  docker exec "$node" iptables -t nat -X PAID_FEATURE14_PROVIDER 2>/dev/null || true
  kubectl delete namespace "$namespace" --ignore-not-found --wait=false >/dev/null || true
}
trap cleanup EXIT
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Namespace
metadata: { name: feature14-network-probe }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: envoy, namespace: feature14-network-probe }
data:
  envoy.yaml: |
    static_resources:
      listeners:
      - name: ingress
        address: { socket_address: { address: 0.0.0.0, port_value: 8080 } }
        filter_chains:
        - filters:
          - name: envoy.filters.network.http_connection_manager
            typed_config:
              "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
              stat_prefix: probe
              route_config:
                virtual_hosts:
                - name: probe
                  domains: ["*"]
                  routes:
                  - match: { prefix: "/" }
                    direct_response: { status: 200, body: { inline_bytes: "CgIYAQ==" } }
                    response_headers_to_add:
                    - header: { key: content-type, value: application/proto }
              http_filters:
              - name: envoy.filters.http.router
                typed_config: { "@type": type.googleapis.com/envoy.extensions.filters.http.router.v3.Router }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: envoy, namespace: feature14-network-probe }
spec:
  replicas: 1
  selector: { matchLabels: { app: envoy } }
  template:
    metadata: { labels: { app: envoy } }
    spec:
      containers:
      - name: envoy
        image: envoyproxy/envoy:v1.33.0
        args: ["-c", "/etc/envoy/envoy.yaml"]
        volumeMounts: [{ name: config, mountPath: /etc/envoy }]
      volumes: [{ name: config, configMap: { name: envoy } }]
YAML
kubectl -n "$namespace" rollout status deployment/envoy --timeout=120s
PROVIDER_NAMESPACE=$namespace PROVIDER_ENVOY_SELECTOR=app=envoy bash testing/feature14/provider-network.sh
kubectl -n feature14-ci exec deployment/feature14 -c papp-gateway -- \
  sh -c 'printf "\\n203.0.113.10 provider.feature14.test\\n" >> /etc/hosts'
kubectl -n feature14-ci exec -i deployment/feature14 -c papp-gateway -- bun - <<'TS'
import { publicFetch } from "./applications/papp-gateway/src/user-server/network.ts"
import { meterPrincipal } from "./applications/papp-gateway/src/user-server/meter.ts"
const origin = "http://203.0.113.10:8080"
let reachable = false
for (let attempt = 0; attempt < 50; attempt++) {
  try {
    const probe = await publicFetch("http://provider.feature14.test:8080", { signal: AbortSignal.timeout(1000) })
    reachable = probe.ok && Buffer.from(await probe.arrayBuffer()).toString("hex") === "0a021801"
    if (reachable) break
  } catch {}
  await Bun.sleep(200)
}
if (!reachable) throw new Error("Gateway cannot reach the provider Envoy")
const principal = meterPrincipal({ issuer: "network-probe", subject: crypto.randomUUID() })
const headers = { "content-type": "application/json", "x-user-id": principal, "x-request-id": crypto.randomUUID() }
const account = "http://feature14-account:8080/account.v1.AccountService/"
async function post(url: string, body: object, extra: Record<string, string> = {}) {
  const response = await fetch(url, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`)
  return response.json() as Promise<{ balance?: string }>
}
await post(account + "CreditBalance", { amount: "100" })
const before = BigInt((await post(account + "GetBalance", {})).balance!)
await post("http://feature14-deduction:9193/account.v1.DeductionService/ScheduleExternalDeduction", {
  externalRequestId: crypto.randomUUID(), userId: principal, feedbackServiceAddress: origin, delaySeconds: 0,
}, { authorization: "Bearer network-probe" })
for (let attempt = 0; attempt < 100; attempt++) {
  const after = BigInt((await post(account + "GetBalance", {})).balance!)
  if (after === before - 1n) { console.log("Gateway and authenticated feedback transport reached the separate Envoy"); process.exit(0) }
  await Bun.sleep(100)
}
throw new Error("Authenticated feedback did not reach Envoy and deduct the fixture price")
TS
