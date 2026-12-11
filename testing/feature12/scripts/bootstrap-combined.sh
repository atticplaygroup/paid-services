#!/usr/bin/env bash
set -euo pipefail

archive=
if [[ ${1:-} == --load-images && $# -ge 2 ]]; then
  archive=$2
  shift 2
  [[ -r "$archive" ]] || { echo "Cannot read image archive: $archive" >&2; exit 1; }
fi

if [[ $# != 1 ]]; then
  echo "Usage: $0 [--load-images ARCHIVE] CONFIG_DIR" >&2
  exit 2
fi
config_dir=$(cd "$1" && pwd)
: "${PAID_DEMOS_GITEA_URL:?Set the Gitea HTTPS URL reachable from the Kind cluster}"
cluster=${PAID_DEMOS_CLUSTER:-paid-demos}
state_dir=${PAID_DEMOS_STATE_DIR:-"$HOME/.local/state/paid-demos"}
export KUBECONFIG="${PAID_DEMOS_KUBECONFIG:-$state_dir/kubeconfig}"
export PAID_DEMOS_GITEA_SECRET=${PAID_DEMOS_GITEA_SECRET:-paid-demos-gitea}
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
gitea_ca=${PAID_DEMOS_GITEA_CA:-/home/user/infra/certs/tls.crt}
registry_ca=${PAID_DEMOS_REGISTRY_CA:-"$config_dir/registry-ca.crt"}

for tool in docker kind kubectl flux python3; do
  command -v "$tool" >/dev/null || { echo "Install $tool first." >&2; exit 1; }
done
if [[ -f "$config_dir/ingress-nginx" ]]; then
  command -v helm >/dev/null || { echo "Install helm first." >&2; exit 1; }
fi
[[ -r "$gitea_ca" ]] || { echo "Missing Gitea CA: $gitea_ca" >&2; exit 1; }
for file in paid-demo-configuration.json provision.yaml; do
  [[ -r "$config_dir/$file" ]] || { echo "Missing $config_dir/$file" >&2; exit 1; }
done
registry=$(python3 - "$config_dir/paid-demo-configuration.json" <<'PY'
import json, sys
config = json.load(open(sys.argv[1]))["data"]
print(config.get("PAID_IMAGE_PREFIX", "ghcr.io/atticplaygroup/paid-services").split("/")[0])
PY
)

umask 077
mkdir -p "$(dirname "$KUBECONFIG")"
if [[ -n $archive ]]; then
  # Load the host first so Kind can use a cached node image from the archive.
  docker image load --input "$archive"
fi
if kind get clusters | grep -Fxq "$cluster"; then
  kind export kubeconfig --name "$cluster" --kubeconfig "$KUBECONFIG"
else
  kind create cluster --name "$cluster" --kubeconfig "$KUBECONFIG" \
    --image kindest/node:v1.34.0 --wait 120s
fi
if [[ -n $archive ]]; then
  bash "$script_dir/load-kind-images.sh" "$archive" "$cluster" --docker-loaded
fi

flux install --timeout=5m
kubectl -n flux-system rollout status deployment/source-controller --timeout=5m
kubectl apply --server-side -f "$config_dir/paid-demo-configuration.json"

if ! kubectl -n flux-system get secret "$PAID_DEMOS_GITEA_SECRET" >/dev/null 2>&1; then
  read -rsp 'Gitea gitops password: ' gitea_password
  printf '\n'
  printf '%s' "$gitea_password" |
    kubectl -n flux-system create secret generic "$PAID_DEMOS_GITEA_SECRET" \
      --from-literal=username=gitops --from-file=password=/dev/stdin \
      --from-file=ca.crt="$gitea_ca"
  unset gitea_password
fi

if [[ -f "$registry_ca" ]]; then
  for node in $(kind get nodes --name "$cluster"); do
    node_ca=/usr/local/share/ca-certificates/paid-demos-registry.crt
    if ! docker exec "$node" cat "$node_ca" 2>/dev/null | cmp -s "$registry_ca" -; then
      docker cp "$registry_ca" "$node:$node_ca"
      docker exec "$node" update-ca-certificates
      docker exec "$node" systemctl restart containerd
    fi
  done
  kubectl -n flux-system create secret generic infra-registry-ca \
    --from-file=ca.crt="$registry_ca" --dry-run=client -o yaml |
    kubectl apply --server-side -f -
  export PAID_DEMOS_REGISTRY_CA_SECRET=infra-registry-ca
  printf 'Configured registry trust for %s\n' "$registry"
fi

# Apply the operator-supplied namespaces and their configuration in order.
kubectl apply --server-side -f "$config_dir/provision.yaml"
if [[ -r "$config_dir/coredns.yaml" ]]; then
  current_corefile=$(kubectl -n kube-system get configmap coredns -o jsonpath='{.data.Corefile}')
  desired_corefile=$(kubectl create --dry-run=client -f "$config_dir/coredns.yaml" -o jsonpath='{.data.Corefile}')
  if [[ $current_corefile != "$desired_corefile" ]]; then
    # The rehearsal intentionally replaces the Kind cluster's kubeadm Corefile.
    kubectl -n kube-system create configmap coredns \
      --from-literal=Corefile="$desired_corefile"$'\n' --dry-run=client -o yaml |
      kubectl apply --server-side --force-conflicts --field-manager=paid-demos-coredns -f -
    kubectl -n kube-system rollout restart deployment/coredns
  fi
fi
if [[ -f "$config_dir/ingress-nginx" ]]; then
  helm upgrade --install ingress-nginx ingress-nginx \
    --repo https://kubernetes.github.io/ingress-nginx --version 4.13.3 \
    --namespace ingress-nginx --create-namespace \
    --set controller.service.type=ClusterIP --wait --timeout 5m
fi
if [[ -f "$config_dir/localhost" ]]; then
  export PAID_DEMOS_LOCALHOST=1
fi
if [[ -r "$config_dir/flux-patches.json" ]]; then
  export PAID_DEMOS_FLUX_PATCHES="$config_dir/flux-patches.json"
fi
if [[ -r "$config_dir/exchange-migrate.yaml" ]]; then
  kubectl apply --server-side -f "$config_dir/exchange-migrate.yaml"
  kubectl -n paid-exchange wait --for=condition=Complete job/exchange-migrate --timeout=5m
fi
exec bash "$script_dir/serve-combined.sh"
