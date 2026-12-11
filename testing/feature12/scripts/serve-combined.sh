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

demo_config() {
  kubectl --namespace "$namespace" get configmap paid-demo-configuration -o "jsonpath={.data.$1}"
}

index_domain=$(demo_config PAID_PUBLIC_DOMAIN)
if [[ -z $index_domain ]]; then
  echo "Set PAID_PUBLIC_DOMAIN in flux-system/paid-demo-configuration." >&2
  exit 1
fi

papp_domain=$(demo_config PAID_PAPP_DOMAIN)
port_suffix=$(demo_config PAID_USER_SERVER_PORT_SUFFIX)
browser_port=${port_suffix#:}
if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 ]]; then
  if [[ ! $port_suffix =~ ^:[1-9][0-9]{3,4}$ ]] || (( browser_port < 1024 || browser_port > 65535 )); then
    echo "Set PAID_USER_SERVER_PORT_SUFFIX to an unprivileged port, e.g. :36301." >&2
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
    --source="GitRepository/$source_name" --path=./clusters/devnet \
    --prune=false --interval=10m --timeout=5m
elif [[ $kustomization_source != "$source_name" ]]; then
  echo "The paid-demos Kustomization must use GitRepository $namespace/$source_name." >&2
  exit 1
fi

if [[ -n ${PAID_DEMOS_REGISTRY_CA_SECRET:-} || -n ${PAID_DEMOS_FLUX_PATCHES:-} ]]; then
  kubectl --namespace "$namespace" get kustomization.kustomize.toolkit.fluxcd.io paid-demos -o json |
    python3 -c '
import json, sys
patches = json.load(sys.stdin)["spec"].get("patches", [])
registry_secret, patch_file = sys.argv[1:]
requested = []
if patch_file:
    with open(patch_file) as stream:
        requested.extend(json.load(stream)["spec"]["patches"])
if registry_secret:
    requested.append({
        "target": {"kind": "OCIRepository"},
        "patch": json.dumps([{"op": "add", "path": "/spec/certSecretRef", "value": {"name": registry_secret}}]),
    })
for patch in requested:
    if patch not in patches:
        patches.append(patch)
print(json.dumps({"spec": {"patches": patches}}))
' "${PAID_DEMOS_REGISTRY_CA_SECRET:-}" "${PAID_DEMOS_FLUX_PATCHES:-}" |
    kubectl --namespace "$namespace" patch kustomization.kustomize.toolkit.fluxcd.io paid-demos \
      --type=merge --patch-file=/dev/stdin
fi

flux reconcile kustomization paid-demos --namespace "$namespace" --with-source --timeout=10m
flux reconcile helmrelease papp-gateway --namespace paid-apps --with-source --timeout=10m
kubectl --namespace paid-apps rollout status statefulset/user-server-mysql --timeout=5m
kubectl --namespace paid-apps rollout status deployment/papp-gateway --timeout=5m
kubectl --namespace paid-echo wait --for=condition=Ready helmrelease/echo --timeout=10m
kubectl --namespace paid-replica wait --for=condition=Ready helmrelease/replica --timeout=10m
kubectl --namespace paid-proposer rollout status deployment/conduit-proposer --timeout=10m

if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 ]]; then
  python3 "$(dirname "${BASH_SOURCE[0]}")/route-localhost-providers.py" "$index_domain"
fi

printf 'Echo: %s/\nConduit: %s/conduit/\nUser server: https://config.%s/\n' "$demo_url" "$demo_url" "$papp_domain$port_suffix"
echo "Open Conduit, sign in to the hosted user server, and approve the pApp."
if [[ ${PAID_DEMOS_LOCALHOST:-0} == 1 ]]; then
  exec kubectl --kubeconfig "$KUBECONFIG" --namespace ingress-nginx \
    port-forward --address 127.0.0.1 service/ingress-nginx-controller "$browser_port:443"
fi
