#!/usr/bin/env bash
# Add only the catalog party and receipt signer to the existing Quickstart.
set -euo pipefail
cd "$(dirname "$0")/../.."
source testing/shared/image-env.sh
: "${CLUSTER_NAME:?Set CLUSTER_NAME to the existing Kind cluster}"
: "${KUBECONFIG:?Set KUBECONFIG to the existing Kind kubeconfig}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
node "$PWD/testing/quickstart/collection-identity.mjs" "$work"
kubectl -n quickstart create secret tls quickstart-retention \
  --cert="$work/tls.crt" --key="$work/tls.key" --dry-run=client -o yaml | kubectl apply -f -
helm upgrade quickstart testing/quickstart/chart -n quickstart --reuse-values \
  --set provider.retention.signingSecret=quickstart-retention \
  --set 'provider.retention.origins[0]=https://quickstart-provider-envoy:8443' --wait --timeout 5m

bash testing/shared/load-image.sh mysql:8.4
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Namespace
metadata: { name: quickstart-index }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: mysql, namespace: quickstart-index }
spec:
  replicas: 1
  selector: { matchLabels: { app: mysql } }
  template:
    metadata: { labels: { app: mysql } }
    spec:
      containers:
      - name: mysql
        image: mysql:8.4
        env:
        - { name: MYSQL_ROOT_PASSWORD, value: collection-root }
        - { name: MYSQL_DATABASE, value: collection }
        - { name: MYSQL_USER, value: collection }
        - { name: MYSQL_PASSWORD, value: collection-password }
        ports: [{ containerPort: 3306 }]
        readinessProbe:
          exec: { command: [mysqladmin, ping, -h, '127.0.0.1', -pcollection-root] }
          initialDelaySeconds: 10
          periodSeconds: 3
---
apiVersion: v1
kind: Service
metadata: { name: mysql, namespace: quickstart-index }
spec:
  selector: { app: mysql }
  ports: [{ port: 3306 }]
YAML
kubectl -n quickstart-index rollout status deployment/mysql --timeout=180s
bash testing/shared/deploy-test-redis.sh quickstart-index quickstart-index-meter-redis
openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -keyout "$work/index.key" -out "$work/index.crt" -days 2 -sha256 \
  -subj '/CN=Quickstart test index' -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,digitalSignature' >/dev/null 2>&1
kubectl -n quickstart-index create secret tls quickstart-index-identity \
  --cert="$work/index.crt" --key="$work/index.key" --dry-run=client -o yaml | kubectl apply -f -
index_origin=http://quickstart-index-envoy.quickstart-index.svc.cluster.local:8080
node "$PWD/testing/quickstart/collection-index-values.mjs" "$index_origin" "$work/index.crt" > "$work/index-client.json"
kubectl -n quickstart-index create secret generic index-cashier \
  --from-file=config.json=testing/quickstart/collection-index-cashier.json --dry-run=client -o yaml | kubectl apply -f -
kubectl -n quickstart-index create configmap index-cashier-fund \
  --from-file=fund.ts=testing/quickstart/collection-index-fund.ts --dry-run=client -o yaml | kubectl apply -f -
helm dependency build charts/index
helm upgrade --install quickstart-index charts/index -n quickstart-index \
  -f testing/quickstart/collection-index-values.yaml \
  --set "indexImage.repository=$IMAGE_PREFIX/infrastructure,indexImage.tag=$IMAGE_TAG" \
  --set "mysqlHttp.image.repository=$IMAGE_PREFIX/infrastructure,mysqlHttp.image.tag=$IMAGE_TAG" \
  --set "meter.image.repository=$IMAGE_PREFIX/infrastructure,meter.image.tag=$IMAGE_TAG" --wait --timeout 5m
kubectl -n quickstart-index apply -f - <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: { name: index-cashier }
spec:
  replicas: 1
  selector: { matchLabels: { app: index-cashier } }
  template:
    metadata: { labels: { app: index-cashier } }
    spec:
      containers:
      - name: cashier
        image: $IMAGE_PREFIX/cashier:$IMAGE_TAG
        imagePullPolicy: IfNotPresent
        env:
        - name: CASHIER_CONFIG
          valueFrom: { secretKeyRef: { name: index-cashier, key: config.json } }
        readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 2 }
---
apiVersion: v1
kind: Service
metadata: { name: index-cashier }
spec:
  selector: { app: index-cashier }
  ports: [{ port: 8080 }]
YAML
kubectl -n quickstart-index rollout status deployment/index-cashier --timeout=120s
kubectl -n quickstart-index delete job index-cashier-fund --ignore-not-found --wait=true
kubectl -n quickstart-index apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: index-cashier-fund }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 120
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: fund
        image: $IMAGE_PREFIX/cashier:$IMAGE_TAG
        imagePullPolicy: IfNotPresent
        command: [sh, -c, 'mkdir -p /app/funding && cp /app/index-fixture/fund.ts /app/funding/fund.ts && exec bun /app/funding/fund.ts']
        volumeMounts:
        - { name: config, mountPath: /fixture, readOnly: true }
        - { name: script, mountPath: /app/index-fixture, readOnly: true }
      volumes:
      - name: config
        secret: { secretName: index-cashier }
      - name: script
        configMap: { name: index-cashier-fund }
YAML
bash testing/routing/wait-job.sh quickstart-index index-cashier-fund
helm upgrade --install quickstart charts/index-client -n quickstart-index -f "$work/index-client.json" \
  --set "image.repository=$IMAGE_PREFIX/infrastructure,image.tag=$IMAGE_TAG" --wait --timeout 2m
