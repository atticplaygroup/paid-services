#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
namespace=feature14-provider
browser_image=${FEATURE14_BROWSER_IMAGE:-paid-feature14-browser:local}
meter_image=${FEATURE14_METER_IMAGE:-paid-feature14-meter:local}
kubectl create namespace "$namespace" --dry-run=client -o yaml | kubectl apply -f -
bash testing/shared/deploy-test-redis.sh "$namespace" provider-meter-redis
kubectl -n "$namespace" apply -f - <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: { name: provider-echo }
spec:
  replicas: 1
  selector: { matchLabels: { app: provider-echo } }
  template:
    metadata: { labels: { app: provider-echo } }
    spec:
      containers:
      - name: provider
        image: $browser_image
        imagePullPolicy: IfNotPresent
        command: [bun, run, testing/feature14/provider.ts]
        ports: [{ containerPort: 3000 }]
        readinessProbe: { tcpSocket: { port: 3000 }, periodSeconds: 2 }
---
apiVersion: v1
kind: Service
metadata: { name: provider-echo }
spec:
  selector: { app: provider-echo }
  ports: [{ port: 3000, targetPort: 3000 }]
YAML
helm dependency build charts/index
helm upgrade --install provider charts/index -n "$namespace" -f testing/feature14/provider-values.yaml \
  --set "meter.image.repository=${meter_image%:*},meter.image.tag=${meter_image##*:}" --wait --timeout 5m
kubectl -n "$namespace" rollout status deployment/provider-echo --timeout=120s
kubectl -n "$namespace" rollout status deployment/provider-envoy --timeout=120s
PROVIDER_NAMESPACE=$namespace PROVIDER_ENVOY_SELECTOR=app=provider-envoy bash testing/feature14/provider-network.sh
