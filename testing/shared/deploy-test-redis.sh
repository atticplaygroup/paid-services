#!/usr/bin/env bash
# A chart meter requires a Redis instance owned by its party.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${CLUSTER_NAME:?Set CLUSTER_NAME to the existing Kind cluster}"
namespace=${1:?Usage: deploy-test-redis.sh NAMESPACE NAME}
name=${2:?Usage: deploy-test-redis.sh NAMESPACE NAME}
[[ $namespace =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ && $name =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || exit 1
bash testing/shared/load-image.sh valkey/valkey:8-alpine
kubectl -n "$namespace" apply -f - <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: { name: $name }
spec:
  replicas: 1
  selector: { matchLabels: { app: $name } }
  template:
    metadata: { labels: { app: $name } }
    spec:
      containers:
      - name: redis
        image: valkey/valkey:8-alpine
        imagePullPolicy: IfNotPresent
        ports: [{ containerPort: 6379 }]
        readinessProbe: { tcpSocket: { port: 6379 }, periodSeconds: 2 }
---
apiVersion: v1
kind: Service
metadata: { name: $name }
spec:
  selector: { app: $name }
  ports: [{ port: 6379 }]
YAML
kubectl -n "$namespace" rollout status "deployment/$name" --timeout=120s
