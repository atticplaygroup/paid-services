#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

namespace=feature14-ci
browser_image=${FEATURE14_BROWSER_IMAGE:-paid-feature14-browser:local}
kubectl -n "$namespace" create secret generic feature14-cashier \
  --from-file=config.json=testing/feature14/cashier-config.json \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "$namespace" apply -f - <<'YAML'
apiVersion: v1
kind: Service
metadata:
  name: feature14-browser
spec:
  selector: { app: feature14-browser }
  ports: [{ name: oidc, port: 4000, targetPort: 4000 }]
---
apiVersion: v1
kind: ServiceAccount
metadata: { name: feature14-browser }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: feature14-browser-restart }
rules:
- apiGroups: ["apps"]
  resources: ["deployments"]
  resourceNames: ["feature14"]
  verbs: ["get", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: feature14-browser-restart }
subjects: [{ kind: ServiceAccount, name: feature14-browser, namespace: feature14-ci }]
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: feature14-browser-restart }
YAML

helm upgrade feature14 charts/papp-gateway -n "$namespace" --reuse-values \
  --set userServer.origin=https://config.example.test:3003 \
  --set userServer.oidcIssuer=http://feature14-browser.feature14-ci.svc.cluster.local:4000 \
  --set userServer.oidcClientId=realworld --set userServer.cashierSecret=feature14-cashier \
  --set userServer.config.dailyBudget=1000000000 \
  --set-string 'meter.priceSeed.entries[0].key=p:3:3' \
  --set-string 'meter.priceSeed.entries[0].fields.METER_TYPE_GET=1' \
  --set-string 'meter.priceSeed.entries[0].fields.METER_TYPE_DURATION_MS=0' \
  --set-string 'meter.priceSeed.entries[0].fields.METER_TYPE_INGRESS_BYTES=0' \
  --set-string 'meter.priceSeed.entries[0].fields.METER_TYPE_EGRESS_BYTES=0' \
  --wait --timeout 5m
kubectl -n "$namespace" rollout status deployment/feature14 --timeout=180s
kubectl -n "$namespace" delete job feature14-browser --ignore-not-found --wait=true
kubectl -n "$namespace" apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata:
  name: feature14-browser
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 900
  template:
    metadata:
      labels: { app: feature14-browser }
    spec:
      serviceAccountName: feature14-browser
      restartPolicy: Never
      containers:
        - name: browser
          image: $browser_image
          imagePullPolicy: IfNotPresent
          env:
            - { name: FEATURE14_DEPLOYED_TEST, value: "1" }
          ports: [{ containerPort: 4000 }]
YAML

for attempt in $(seq 1 900); do
  conditions=$(kubectl -n "$namespace" get job feature14-browser -o jsonpath='{.status.conditions[*].type}')
  if [[ $conditions == *Complete* ]]; then
    kubectl -n "$namespace" logs job/feature14-browser
    exit 0
  fi
  if [[ $conditions == *Failed* ]]; then
    kubectl -n "$namespace" logs job/feature14-browser
    kubectl -n "$namespace" describe job feature14-browser
    exit 1
  fi
  sleep 1
done
kubectl -n "$namespace" logs job/feature14-browser || true
kubectl -n "$namespace" describe job feature14-browser
exit 1
