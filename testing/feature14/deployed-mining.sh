#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
namespace=feature14-ci
browser_image=${FEATURE14_BROWSER_IMAGE:-paid-feature14-browser:local}
# Component funding fixtures still exercise real provider receipt validation.
helm upgrade provider charts/index -n feature14-provider --reuse-values -f testing/feature14/feature16-provider-values.yaml --wait --timeout 5m
PROVIDER_NAMESPACE=feature14-provider PROVIDER_ENVOY_SELECTOR=app=provider-envoy bash testing/feature14/provider-network.sh
helm upgrade feature14 charts/papp-gateway -n "$namespace" --reuse-values -f testing/feature14/feature16-mining-values.yaml --wait --timeout 5m
for component in feature14 feature14-account feature14-authz-http feature14-deduction; do
  kubectl -n "$namespace" rollout status "deployment/$component" --timeout=180s
done
kubectl -n "$namespace" delete job feature16-mining --ignore-not-found --wait=true
kubectl -n "$namespace" apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: feature16-mining }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 300
  template:
    metadata: { labels: { app: feature14-browser } }
    spec:
      restartPolicy: Never
      containers:
        - name: test
          image: $browser_image
          imagePullPolicy: IfNotPresent
          command: [bun, test, testing/feature14/deployed-mining.test.ts]
          env: [{ name: FEATURE16_DEPLOYED_TEST, value: '1' }]
          ports: [{ containerPort: 4000 }]
YAML
for attempt in $(seq 1 300); do
  conditions=$(kubectl -n "$namespace" get job feature16-mining -o jsonpath='{.status.conditions[*].type}')
  if [[ $conditions == *Complete* ]]; then kubectl -n "$namespace" logs job/feature16-mining; exit 0; fi
  if [[ $conditions == *Failed* ]]; then kubectl -n "$namespace" logs job/feature16-mining; exit 1; fi
  sleep 1
done
kubectl -n "$namespace" logs job/feature16-mining || true
kubectl -n "$namespace" describe job feature16-mining
exit 1
