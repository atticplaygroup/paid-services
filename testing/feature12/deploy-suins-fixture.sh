#!/usr/bin/env bash
# SuiNS is testnet-only; provide the SDK's object lookup without registration.
set -euo pipefail
cd "$(dirname "$0")/../.."
source testing/shared/image-env.sh
: "${SUINS_FIXTURE_LABEL:?Set the disposable SuiNS label}"
: "${SUINS_FIXTURE_CONTENT_HASH:?Set the published alias manifest root CID}"
[[ $SUINS_FIXTURE_LABEL =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || { echo 'Invalid fixture label' >&2; exit 1; }
[[ $SUINS_FIXTURE_CONTENT_HASH =~ ^b[a-z2-7]+$ ]] || { echo 'Expected a base32 CIDv1' >&2; exit 1; }
kubectl create namespace feature12-suins --dry-run=client -o yaml | kubectl apply -f -
kubectl -n feature12-suins create configmap suins-fixture \
  --from-file=suins-rpc.ts=testing/feature12/suins-rpc.ts --dry-run=client -o yaml | kubectl apply -f -
kubectl -n feature12-suins apply -f - <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: { name: suins-fixture }
spec:
  replicas: 1
  selector: { matchLabels: { app: suins-fixture } }
  template:
    metadata: { labels: { app: suins-fixture } }
    spec:
      containers:
      - name: rpc
        image: $IMAGE_PREFIX/papp-gateway:$IMAGE_TAG
        imagePullPolicy: IfNotPresent
        command: [sh, -c, 'mkdir -p /app/testing/feature12 && cp /fixture/suins-rpc.ts /app/testing/feature12/suins-rpc.ts && exec bun /app/testing/feature12/suins-rpc.ts']
        env:
        - { name: SUINS_FIXTURE_LABEL, value: '$SUINS_FIXTURE_LABEL' }
        - { name: SUINS_FIXTURE_CONTENT_HASH, value: '$SUINS_FIXTURE_CONTENT_HASH' }
        ports: [{ containerPort: 8080 }]
        readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 2 }
        volumeMounts: [{ name: script, mountPath: /fixture, readOnly: true }]
      volumes:
      - name: script
        configMap: { name: suins-fixture }
---
apiVersion: v1
kind: Service
metadata: { name: suins-fixture }
spec:
  selector: { app: suins-fixture }
  ports: [{ port: 8080 }]
YAML
kubectl -n feature12-suins rollout status deployment/suins-fixture --timeout=120s
