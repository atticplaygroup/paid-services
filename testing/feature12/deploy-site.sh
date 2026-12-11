#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source testing/shared/image-env.sh
: "${CLUSTER_NAME:?Set CLUSTER_NAME}" "${KUBECONFIG:?Set KUBECONFIG}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
index=http://site-index-envoy.feature12-index.svc.cluster.local:8080
storage=http://site-storage-envoy.feature12-storage.svc.cluster.local:8080
echo_origin=http://site-echo-envoy.feature12-echo.svc.cluster.local:8080
for image in "$IMAGE_PREFIX/infrastructure:$IMAGE_TAG" "$IMAGE_PREFIX/cashier:$IMAGE_TAG" "$IMAGE_PREFIX/papp-gateway:$IMAGE_TAG" "$IMAGE_PREFIX/echo-server:$IMAGE_TAG" "$IMAGE_PREFIX/s3-retention-rules:$IMAGE_TAG" "$IMAGE_PREFIX/feature12-browser:$IMAGE_TAG" mysql:8.4 envoyproxy/envoy:v1.38.3 'chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d'; do
  bash testing/shared/load-image.sh "$image"
done
for namespace in feature12-index feature12-storage feature12-echo feature12-gateway; do
  kubectl create namespace "$namespace" --dry-run=client -o yaml | kubectl apply -f -
done
for spec in 'feature12-index site-index-meter-redis' 'feature12-storage site-storage-meter-redis' 'feature12-echo site-echo-meter-redis'; do
  read -r namespace name <<< "$spec"
  bash testing/shared/deploy-test-redis.sh "$namespace" "$name"
done
kubectl -n feature12-index apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: { name: mysql }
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
        - { name: MYSQL_ROOT_PASSWORD, value: site-root }
        - { name: MYSQL_DATABASE, value: site }
        - { name: MYSQL_USER, value: site }
        - { name: MYSQL_PASSWORD, value: site-password }
        readinessProbe: { exec: { command: [mysqladmin, ping, -h, '127.0.0.1', -psite-root] }, initialDelaySeconds: 10, periodSeconds: 3 }
---
apiVersion: v1
kind: Service
metadata: { name: mysql }
spec:
  selector: { app: mysql }
  ports: [{ port: 3306 }]
YAML
kubectl -n feature12-index rollout status deployment/mysql --timeout=180s
for party in index storage echo; do
  openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$work/$party.key" -out "$work/$party.crt" -days 2 -sha256 -subj "/CN=Feature 12 $party" -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,digitalSignature' >/dev/null 2>&1
done
principal() { node --input-type=module -e 'import { readFileSync } from "node:fs"; import { certificatePrincipal } from "./testing/quickstart/collection-identity.mjs"; console.log(certificatePrincipal(readFileSync(process.argv[1])))' "$1"; }
storage_principal=$(principal "$work/storage.crt")
echo_principal=$(principal "$work/echo.crt")
kubectl -n feature12-index create secret tls site-index-identity --cert="$work/index.crt" --key="$work/index.key" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n feature12-storage create secret tls site-storage-identity --cert="$work/storage.crt" --key="$work/storage.key" --dry-run=client -o yaml | kubectl apply -f -
helm dependency build charts/index
helm dependency build charts/kvstore
helm dependency build charts/echo-server
scorers=$(python3 -c 'import json; print(json.dumps([{"implementation":"ingress-time","functionality":json.load(open("testing/routing/scoring.json"))}]))')
helm upgrade --install site-index charts/index -n feature12-index -f testing/feature12/index-values.yaml \
  --set-json "env.enabledScorers=$scorers" \
  --set "indexImage.repository=$IMAGE_PREFIX/infrastructure,indexImage.tag=$IMAGE_TAG,mysqlHttp.image.repository=$IMAGE_PREFIX/infrastructure,mysqlHttp.image.tag=$IMAGE_TAG,meter.image.repository=$IMAGE_PREFIX/infrastructure,meter.image.tag=$IMAGE_TAG" --wait --timeout 5m
helm upgrade --install site-storage charts/kvstore -n feature12-storage -f testing/feature12/storage-values.yaml \
  --set retention.signingSecret=site-storage-identity --set "retention.origins[0]=$storage" \
  --set "env.validAudience=$storage_principal,meter.account.validAudience=$storage_principal" \
  --set "image.repository=$IMAGE_PREFIX/infrastructure,image.tag=$IMAGE_TAG,meter.image.repository=$IMAGE_PREFIX/infrastructure,meter.image.tag=$IMAGE_TAG,s3.retentionRules.image.repository=$IMAGE_PREFIX/s3-retention-rules,s3.retentionRules.image.tag=$IMAGE_TAG" --wait --timeout 5m
bash testing/shared/reconcile-retention.sh feature12-storage site-storage-s3-retention-rules
helm upgrade --install site-echo charts/echo-server -n feature12-echo -f testing/feature12/echo-values.yaml \
  --set "providerPrincipal=$echo_principal,image.repository=$IMAGE_PREFIX/echo-server,image.tag=$IMAGE_TAG,gateway.meter.image.repository=$IMAGE_PREFIX/infrastructure,gateway.meter.image.tag=$IMAGE_TAG" --wait --timeout 5m
index_origins=$(python3 -c 'import json,sys; print(json.dumps([sys.argv[1]],separators=(",",":")))' "$index")
gateway_origins=$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1:],separators=(",",":")))' "$index" "$storage")
bash testing/feature12/deploy-cashier.sh feature12-index index-client "$index_origins"
bash testing/feature12/deploy-cashier.sh feature12-gateway suins "$gateway_origins"
node testing/feature12/index-client-values.mjs "$index" "$work/index.crt" > "$work/index-values.json"
helm upgrade --install site charts/index-client -n feature12-index -f "$work/index-values.json" --set "image.repository=$IMAGE_PREFIX/infrastructure,image.tag=$IMAGE_TAG" --wait --timeout 2m
kubectl -n feature12-index delete job site-index-advertise --ignore-not-found --wait=true
kubectl -n feature12-index create job site-index-advertise --from=cronjob/site-index-client
bash testing/routing/wait-job.sh feature12-index site-index-advertise
python3 - "$index" "$storage" "$echo_origin" "$storage_principal" "$echo_principal" > "$work/publication.json" <<'PY'
import json,sys
index,storage,echo,storage_principal,echo_principal=sys.argv[1:]
print(json.dumps({'collection':{'index':index,'storage':storage,'providerPrincipal':storage_principal,'exchangePrincipals':[],'coinType':'sui','coinEnvironment':'mainnet','blockRetentionSeconds':2592000,'minimumRetentionSeconds':1728000,'advertisementLifetimeSeconds':3600,'prices':dict.fromkeys(['ingress_price','duration_price','egress_price','read_price','write_price','storage_price'],0)},'echoOrigin':echo,'echoPrincipal':echo_principal,'gatewayOrigin':'https://paid.localhost:3003','conduitURL':'https://conduit.example.test/'}))
PY
kubectl -n feature12-gateway create configmap site-publication --from-file=publication.json="$work/publication.json" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n feature12-gateway delete job publish-site --ignore-not-found --wait=true
kubectl -n feature12-gateway apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: publish-site }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 300
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: publish
        image: $IMAGE_PREFIX/feature12-browser:$IMAGE_TAG
        imagePullPolicy: IfNotPresent
        command: [bun, testing/feature12/publish-deployed.ts]
        volumeMounts: [{ name: fixture, mountPath: /fixture, readOnly: true }]
      volumes: [{ name: fixture, configMap: { name: site-publication } }]
YAML
bash testing/routing/wait-job.sh feature12-gateway publish-site
kubectl -n feature12-gateway logs job/publish-site | python3 -c 'import base64,sys; line=next(x for x in sys.stdin if x.startswith("FEATURE12_PUBLICATION=")); sys.stdout.buffer.write(base64.b64decode(line.split("=",1)[1]))' > "$work/result.json"
alias_root=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["aliasRoot"])' "$work/result.json")
node testing/feature12/testnet/register.mjs "$alias_root" | tee "$work/suins.log"
suins_label=$(sed -n 's/^SUINS_TESTNET_LABEL=//p' "$work/suins.log")
[[ $suins_label =~ ^[a-z0-9]+$ ]] || { echo 'Missing testnet SuiNS label' >&2; exit 1; }
helm dependency build charts/papp-gateway
helm upgrade --install feature12-gateway charts/papp-gateway -n feature12-gateway \
  --set domain=paid.localhost --set "image.repository=$IMAGE_PREFIX/papp-gateway,image.tag=$IMAGE_TAG" \
  --set suins.domain=sui.localhost --set suins.network=testnet --set suins.rpcURL=https://fullnode.testnet.sui.io:443 \
  --set "suins.indices[0]=$index" --set suins.cashierAddress=http://cashier:8080 --set suins.cashierPrincipal=suins --wait --timeout 5m
kubectl -n feature12-gateway apply -f testing/feature12/gateway-envoy.yaml
kubectl -n feature12-gateway rollout status deployment/feature12-gateway-envoy --timeout=120s
python3 - "$work/result.json" "$index" "$storage" "$echo_origin" "$echo_principal" "$suins_label" > "$work/browser.json" <<'PY'
import json,sys
path,index,storage,echo,principal,label=sys.argv[1:]
result=json.load(open(path)); result.update(index=index,storage=storage,echoOrigin=echo,echoPrincipal=principal,suinsLabel=label,scoring=json.load(open('testing/routing/scoring.json')))
print(json.dumps(result))
PY
kubectl -n feature12-gateway create configmap site-browser --from-file=publication.json="$work/browser.json" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n feature12-gateway delete job site-browser --ignore-not-found --wait=true
kubectl -n feature12-gateway apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: site-browser }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 240
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: browser
        image: $IMAGE_PREFIX/feature12-browser:$IMAGE_TAG
        imagePullPolicy: IfNotPresent
        command: [bun, test, testing/feature12/deployed-browser.test.ts]
        env: [{ name: FEATURE12_DEPLOYED_TEST, value: '1' }]
        volumeMounts: [{ name: fixture, mountPath: /fixture, readOnly: true }]
      volumes: [{ name: fixture, configMap: { name: site-browser } }]
YAML
bash testing/routing/wait-job.sh feature12-gateway site-browser
