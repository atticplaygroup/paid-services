#!/usr/bin/env bash
set -euo pipefail

archive=
if [[ ${1:-} == --load-images && $# -ge 2 ]]; then
  archive=$2
  shift 2
  [[ -r "$archive" ]] || { echo "Cannot read image archive: $archive" >&2; exit 1; }
fi

if (( $# > 1 )); then
  echo "Usage: $0 [--load-images ARCHIVE] [DEMO_URL]" >&2
  exit 2
fi

for url in "$@"; do
  case "$url" in
    https://?*|http://?*) ;;
    *) echo "Expected a browser URL, got: $url" >&2; exit 2 ;;
  esac
done

: "${KUBECONFIG:?Set KUBECONFIG to the configured paid-demos Flux cluster}"

if [[ -n $archive ]]; then
  context=$(kubectl config current-context)
  if [[ $context != kind-?* ]]; then
    echo "--load-images requires a Kind context, got: $context" >&2
    exit 1
  fi
  cluster=${context#kind-}
  bash "$(dirname "${BASH_SOURCE[0]}")/load-kind-images.sh" "$archive" "$cluster"
fi

namespace=flux-system
source_name=flux-system
repo_path=/gitops/paid-demos.git
gitea_url=${PAID_DEMOS_GITEA_URL:-https://172.30.0.1:3000}
repo_url="${gitea_url%/}$repo_path"
demo_path=./apps/devnet
bootstrap_path=./clusters/devnet
if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 ]]; then
  demo_path=./apps/local
  bootstrap_path=./clusters/local
fi

demo_config() {
  kubectl --namespace "$namespace" get configmap paid-demo-configuration -o "jsonpath={.data.$1}"
}

index_domain=$(demo_config PAID_PUBLIC_DOMAIN)
if [[ -z $index_domain ]]; then
  echo "Set PAID_PUBLIC_DOMAIN in flux-system/paid-demo-configuration." >&2
  exit 1
fi

papp_domain=$(demo_config PAID_PAPP_DOMAIN)
config_domain=$(demo_config PAID_CONFIG_DOMAIN)
if [[ -z $config_domain ]]; then
  echo "Set PAID_CONFIG_DOMAIN to the sibling config domain (e.g. demo.localhost for paid.demo.localhost)." >&2
  exit 1
fi
config_origin="https://config.$config_domain$(demo_config PAID_USER_SERVER_PORT_SUFFIX)"
port_suffix=$(demo_config PAID_USER_SERVER_PORT_SUFFIX)
browser_port=${port_suffix#:}
exchange_port_suffix=$(demo_config PAID_EXCHANGE_BROWSER_PORT_SUFFIX)
exchange_port=${exchange_port_suffix#:}
if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 ]]; then
  if [[ ! $port_suffix =~ ^:[1-9][0-9]{3,4}$ ]] || (( browser_port < 1024 || browser_port > 65535 )); then
    echo "Set PAID_USER_SERVER_PORT_SUFFIX to an unprivileged port, e.g. :36301." >&2
    exit 1
  fi
  if [[ ! $exchange_port_suffix =~ ^:[1-9][0-9]{3,4}$ ]] || (( exchange_port < 1024 || exchange_port > 65535 || exchange_port == browser_port )); then
    echo "Set PAID_EXCHANGE_BROWSER_PORT_SUFFIX to another unprivileged port, e.g. :36302." >&2
    exit 1
  fi
fi
oidc_issuer=$(demo_config PAID_USER_SERVER_OIDC_ISSUER)
oidc_client=$(demo_config PAID_USER_SERVER_OIDC_CLIENT_ID)
if [[ -z $papp_domain || -z $oidc_issuer || -z $oidc_client ]]; then
  echo "Set PAID_PAPP_DOMAIN, PAID_USER_SERVER_OIDC_ISSUER and PAID_USER_SERVER_OIDC_CLIENT_ID in flux-system/paid-demo-configuration." >&2
  exit 1
fi
for secret in user-server-mysql user-server-config; do
  kubectl --namespace paid-apps get secret "$secret" -o name >/dev/null
done

if [[ $# == 1 ]]; then
  demo_url=${1%/}
else
  conduit_proposer=$(demo_config PAID_CONDUIT_PAPP_PROPOSER_PRINCIPAL)
  if [[ -z $conduit_proposer ]]; then
    echo "Set PAID_CONDUIT_PAPP_PROPOSER_PRINCIPAL in flux-system/paid-demo-configuration." >&2
    exit 1
  fi
  demo_url=$(python3 - "$papp_domain$port_suffix" "$conduit_proposer" <<'PYTHON'
import base64
import hashlib
import json
import sys

domain, proposer = sys.argv[1:]
# Keep the existing Conduit pApp ID and SuiNS aliases for the combined release.
identity = json.dumps(["Conduit", proposer], ensure_ascii=False, separators=(",", ":")).encode()
cid = bytes.fromhex("0180041220") + hashlib.sha256(identity).digest()
app_id = "b" + base64.b32encode(cid).decode().rstrip("=").lower()
print(f"https://{app_id}.{domain}")
PYTHON
)
fi

source_url=$(kubectl --namespace "$namespace" get gitrepository "$source_name" \
  --ignore-not-found -o jsonpath='{.spec.url}')
if [[ -z $source_url ]]; then
  secret=${PAID_DEMOS_GITEA_SECRET:-paid-demos-gitea}
  kubectl --namespace "$namespace" get secret "$secret" >/dev/null
  flux create source git "$source_name" --namespace "$namespace" \
    --url="$repo_url" --branch="${PAID_DEMOS_GITEA_BRANCH:-master}" \
    --secret-ref="$secret" --interval=1m --timeout=5m
elif [[ $source_url != *"$repo_path" ]] ||
  [[ -n ${PAID_DEMOS_GITEA_URL:-} && $source_url != "$repo_url" ]]; then
  echo "GitRepository $namespace/$source_name points to $source_url. Expected the Gitea repository $repo_url." >&2
  exit 1
fi

kustomization_source=$(kubectl --namespace "$namespace" get kustomizations.kustomize.toolkit.fluxcd.io paid-demos \
  --ignore-not-found -o jsonpath='{.spec.sourceRef.name}')
if [[ -z $kustomization_source ]]; then
  # Apply the repository's cluster entrypoint from Gitea, without a local clone.
  flux create kustomization paid-demos-bootstrap --namespace "$namespace" \
    --source="GitRepository/$source_name" --path="$bootstrap_path" \
    --prune=false --interval=10m --timeout=5m
  flux reconcile kustomization paid-demos-bootstrap --namespace "$namespace" --with-source --timeout=5m
elif [[ $kustomization_source != "$source_name" ]]; then
  echo "The paid-demos Kustomization must use GitRepository $namespace/$source_name." >&2
  exit 1
fi

current_path=$(kubectl --namespace "$namespace" get kustomization.kustomize.toolkit.fluxcd.io paid-demos -o jsonpath='{.spec.path}')
if [[ $current_path != "$demo_path" ]]; then
  kubectl --namespace "$namespace" patch kustomization.kustomize.toolkit.fluxcd.io paid-demos \
    --type=merge -p "{\"spec\":{\"path\":\"$demo_path\"}}"
fi

if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 || -n ${PAID_DEMOS_REGISTRY_CA_SECRET:-} || -n ${PAID_DEMOS_FLUX_PATCHES:-} ]]; then
  kubectl --namespace "$namespace" get kustomization.kustomize.toolkit.fluxcd.io paid-demos -o json |
    python3 -c '
import json, sys
patches = json.load(sys.stdin)["spec"].get("patches", [])
local = sys.argv[3] == "1"
if local:
    # Local workload overrides live in paid-demos/apps/local, reviewed in Git.
    patches = [p for p in patches if p.get("target", {}).get("kind") != "HelmRelease"]
# Retire the Feature 14 rehearsal grant while retaining its TLS patches.
for patch in patches:
    if patch.get("target", {}).get("name") == "papp-gateway":
        try:
            operations = json.loads(patch["patch"])
        except json.JSONDecodeError:
            continue
        if isinstance(operations, list):
            patch["patch"] = json.dumps([op for op in operations if op.get("path") != "/spec/values/userServer/demoStarterCredit"])
registry_secret, patch_file = sys.argv[1:3]
requested = []
if patch_file:
    with open(patch_file) as stream:
        requested.extend(json.load(stream)["spec"]["patches"])
if local:
    requested = [p for p in requested if p.get("target", {}).get("kind") != "HelmRelease"]
if registry_secret:
    requested.append({
        "target": {"kind": "OCIRepository"},
        "patch": json.dumps([{"op": "add", "path": "/spec/certSecretRef", "value": {"name": registry_secret}}]),
    })
for patch in requested:
    if patch not in patches:
        patches.append(patch)
print(json.dumps({"spec": {"patches": patches}}))
' "${PAID_DEMOS_REGISTRY_CA_SECRET:-}" "${PAID_DEMOS_FLUX_PATCHES:-}" "${PAID_DEMOS_LOCALHOST:-0}" |
    kubectl --namespace "$namespace" patch kustomization.kustomize.toolkit.fluxcd.io paid-demos \
      --type=merge --patch-file=/dev/stdin
fi

if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 ]]; then
  python3 "$(dirname "${BASH_SOURCE[0]}")/prepare-local-trust.py"
fi
flux reconcile kustomization paid-demos --namespace "$namespace" --with-source --timeout=10m
flux reconcile helmrelease exchange --namespace paid-exchange --with-source --timeout=10m
flux reconcile helmrelease papp-gateway --namespace paid-apps --with-source --timeout=10m
kubectl --namespace paid-apps rollout status statefulset/user-server-mysql --timeout=5m
kubectl --namespace paid-apps rollout status deployment/papp-gateway --timeout=5m
kubectl --namespace paid-apps get deployment papp-gateway -o json |
  python3 -c '
import json, sys
spec = json.load(sys.stdin)["spec"]["template"]["spec"]
container = next(c for c in spec["containers"] if c["name"] == "papp-gateway")
env = {e["name"]: e.get("value", "") for e in container["env"]}
if env.get("USER_SERVER_ORIGIN") != sys.argv[1]:
    raise SystemExit("Deployed gateway does not use the configured sibling config origin")
if env.get("USER_SERVER_DEMO_STARTER_CREDIT", "0") != "0":
    raise SystemExit("Disable demoStarterCredit: demo funding must redeem Exchange receipts")
mining = json.loads(env.get("USER_SERVER_MINING_CONFIG", "null"))
if not mining or not mining.get("environments") or env.get("USER_SERVER_MULTI_ENVIRONMENT") != "true":
    raise SystemExit("Deploy the Feature 16 gateway chart with browser mining and multi-environment metering")
' "$config_origin"
kubectl --namespace paid-apps get configmap papp-gateway-account-config -o json |
  python3 -c '
import json, sys
lines = json.load(sys.stdin)["data"][".env"].splitlines()
if "FAUCET_MODE=false" not in lines:
    raise SystemExit("Disable the gateway Account faucet; browser funding must redeem receipts")
'
kubectl --namespace paid-echo wait --for=condition=Ready helmrelease/echo --timeout=10m
kubectl --namespace paid-replica wait --for=condition=Ready helmrelease/replica --timeout=10m
kubectl --namespace paid-proposer rollout status deployment/conduit-proposer --timeout=10m

if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 ]]; then
  python3 "$(dirname "${BASH_SOURCE[0]}")/route-localhost-providers.py" "$index_domain"
fi

printf 'Echo: %s/\nConduit: %s/conduit/\nUser server: %s/\nMining: %s/mining\n' "$demo_url" "$demo_url" "$config_origin" "$config_origin"
echo "Sign in, open the mining page to acquire faucet funds and redeem Exchange receipts, then approve the pApp."
if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 ]]; then
  exchange_address=$(python3 - "$index_domain" <<'PYTHON'
import ipaddress, socket, sys
address = socket.gethostbyname("exchange." + sys.argv[1])
if not ipaddress.ip_address(address).is_loopback:
    raise SystemExit("Map the demo Exchange hostname to 127.0.0.1 in the browser host DNS or hosts file")
print(address)
PYTHON
)
  ready_pod() {
    local pod_namespace=$1 service_name=$2 selector
    selector=$(kubectl --namespace "$pod_namespace" get service "$service_name" -o json |
      python3 -c 'import json,sys; print(",".join(k+"="+v for k,v in json.load(sys.stdin)["spec"]["selector"].items()))')
    kubectl --namespace "$pod_namespace" get pods -l "$selector" -o json |
      python3 -c '
import json,sys
pods = json.load(sys.stdin)["items"]
ready = [p for p in pods if not p["metadata"].get("deletionTimestamp") and any(c["type"] == "Ready" and c["status"] == "True" for c in p.get("status", {}).get("conditions", []))]
if not ready:
    raise SystemExit("No ready pod for the demo port-forward")
print(sorted(p["metadata"]["name"] for p in ready)[0])
'
  }
  cleanup_forwards() {
    local pid
    for pid in "${exchange_forward:-}" "${gateway_forward:-}" "${exchange_watch:-}" "${gateway_watch:-}"; do
      if [[ -n $pid ]]; then
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
      fi
    done
  }
  trap 'cleanup_forwards' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  while true; do
    exchange_pod=$(ready_pod paid-exchange public-envoy)
    gateway_pod=$(ready_pod ingress-nginx ingress-nginx-controller)
    kubectl --namespace paid-exchange port-forward --address "$exchange_address" \
      "pod/$exchange_pod" "$exchange_port:https" &
    exchange_forward=$!
    kubectl --namespace ingress-nginx port-forward --address 127.0.0.1 \
      "pod/$gateway_pod" "$browser_port:https" &
    gateway_forward=$!
    # Watch deletion events so a deployment cannot leave a stale forwarding socket.
    kubectl --namespace paid-exchange wait --for=delete "pod/$exchange_pod" --timeout=8760h >/dev/null &
    exchange_watch=$!
    kubectl --namespace ingress-nginx wait --for=delete "pod/$gateway_pod" --timeout=8760h >/dev/null &
    gateway_watch=$!
    completed=
    wait -n -p completed "$exchange_forward" "$gateway_forward" "$exchange_watch" "$gateway_watch" || true
    cleanup_forwards
    if [[ $completed != "$exchange_watch" && $completed != "$gateway_watch" ]]; then
      echo "A demo port-forward stopped unexpectedly; restart the launcher." >&2
      exit 1
    fi
    echo "A forwarding pod changed; attaching to its ready replacement."
  done
fi
