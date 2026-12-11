#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
namespace=feature14-provider
browser_image=${FEATURE14_BROWSER_IMAGE:-paid-feature14-browser:local}
helm upgrade provider charts/index -n "$namespace" --reuse-values -f testing/feature14/feature16-provider-values.yaml --wait --timeout 5m
for deployment in provider-envoy provider-meter-account provider-meter-authz-http provider-meter-deduction; do
  kubectl -n "$namespace" rollout status "deployment/$deployment" --timeout=180s
done
PROVIDER_NAMESPACE=$namespace PROVIDER_ENVOY_SELECTOR=app=provider-envoy bash testing/feature14/provider-network.sh
kubectl -n "$namespace" delete job feature16-tiers --ignore-not-found --wait=true
kubectl -n "$namespace" apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: feature16-tiers }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 180
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: test
          image: $browser_image
          imagePullPolicy: IfNotPresent
          command: [bun, test, testing/feature14/feature16-tiers.test.ts]
          env: [{ name: FEATURE16_DEPLOYED_TEST, value: '1' }]
YAML
for attempt in $(seq 1 180); do
  conditions=$(kubectl -n "$namespace" get job feature16-tiers -o jsonpath='{.status.conditions[*].type}')
  if [[ $conditions == *Complete* ]]; then kubectl -n "$namespace" logs job/feature16-tiers; exit 0; fi
  if [[ $conditions == *Failed* ]]; then kubectl -n "$namespace" logs job/feature16-tiers; exit 1; fi
  sleep 1
done
kubectl -n "$namespace" logs job/feature16-tiers || true
kubectl -n "$namespace" describe job feature16-tiers
exit 1
