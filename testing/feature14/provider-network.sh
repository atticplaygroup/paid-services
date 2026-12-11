#!/usr/bin/env bash
# Route a documentation-only public address to the provider's Envoy pod in this
# disposable single-node Kind cluster. Both production outbound checks remain on.
set -euo pipefail
: "${CLUSTER_NAME:?Set CLUSTER_NAME to the disposable Kind cluster}"
: "${PROVIDER_NAMESPACE:?Set PROVIDER_NAMESPACE to the provider party namespace}"
: "${PROVIDER_ENVOY_SELECTOR:?Set PROVIDER_ENVOY_SELECTOR to the Envoy pod selector}"
provider_port=${PROVIDER_ENVOY_PORT:-8080}
public_port=${PROVIDER_PUBLIC_PORT:-8080}
provider_ip=${PROVIDER_PUBLIC_IP:-203.0.113.10}
chain=${PROVIDER_CHAIN:-PAID_FEATURE14_PROVIDER}
node="${CLUSTER_NAME}-control-plane"
pod_ips=$(kubectl -n "$PROVIDER_NAMESPACE" get pods -l "$PROVIDER_ENVOY_SELECTOR" \
  -o json | python3 -c 'import json,sys; print("\n".join(p["status"]["podIP"] for p in json.load(sys.stdin)["items"] if not p["metadata"].get("deletionTimestamp") and any(c["type"] == "Ready" and c["status"] == "True" for c in p.get("status", {}).get("conditions", []))))')
if [[ $(printf '%s\n' "$pod_ips" | wc -l) != 1 || -z "$pod_ips" ]]; then
  echo "Expected exactly one running provider Envoy pod" >&2
  exit 1
fi
docker exec "$node" iptables -t nat -N "$chain" 2>/dev/null || true
docker exec "$node" iptables -t nat -F "$chain"
docker exec "$node" iptables -t nat -A "$chain" -d "$provider_ip/32" \
  -p tcp --dport "$public_port" -j DNAT --to-destination "$pod_ips:$provider_port"
if ! docker exec "$node" iptables -t nat -C PREROUTING -j "$chain" 2>/dev/null; then
  docker exec "$node" iptables -t nat -I PREROUTING 1 -j "$chain"
fi
echo "Party Envoy reachable at http://$provider_ip:$public_port"
