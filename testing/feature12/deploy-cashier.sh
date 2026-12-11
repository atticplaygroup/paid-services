#!/usr/bin/env bash
# Each caller gets its own Cashier, derived fixture identity, and balances.
set -euo pipefail
cd "$(dirname "$0")/../.."
source testing/shared/image-env.sh
namespace=${1:?Expected namespace}
principal=${2:?Expected Cashier account principal}
origins=${3:?Expected JSON array of provider origins}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
python3 - "$namespace" "$principal" "$origins" > "$work/config.json" <<'PY'
import json,sys,urllib.parse
namespace,principal,raw=sys.argv[1:]
origins=json.loads(raw)
assert isinstance(origins,list) and origins
overrides={urllib.parse.urlparse(origin).hostname:origin for origin in origins}
config={'accountSalt':'feature12-'+namespace+'-fixture-salt','accounts':[{'principal':principal,'masterSecretMnemonic':'legal winner thank year wave sausage worth useful legal winner thank yellow','payments':[{'paymentCoin':1,'paymentEnvironment':4,'mnemonic':'legal winner thank year wave sausage worth useful legal winner thank yellow','autoFaucet':False}]}],'accountOriginOverrides':overrides}
print(json.dumps(config))
PY
kubectl -n "$namespace" create secret generic cashier-config --from-file=config.json="$work/config.json" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "$namespace" create configmap cashier-fund --from-file=fund.ts=testing/feature12/cashier-fund.ts --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "$namespace" apply -f - <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: { name: cashier }
spec:
  replicas: 1
  selector: { matchLabels: { app: cashier } }
  template:
    metadata: { labels: { app: cashier } }
    spec:
      containers:
      - name: cashier
        image: $IMAGE_PREFIX/cashier:$IMAGE_TAG
        imagePullPolicy: IfNotPresent
        env:
        - { name: CASHIER_CONFIG, valueFrom: { secretKeyRef: { name: cashier-config, key: config.json } } }
        readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 2 }
---
apiVersion: v1
kind: Service
metadata: { name: cashier }
spec:
  selector: { app: cashier }
  ports: [{ port: 8080 }]
YAML
kubectl -n "$namespace" rollout status deployment/cashier --timeout=120s
kubectl -n "$namespace" delete job cashier-fund --ignore-not-found --wait=true
kubectl -n "$namespace" apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: cashier-fund }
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
        env: [{ name: FEATURE12_FUND_ORIGINS, value: '$origins' }]
        volumeMounts:
        - { name: config, mountPath: /fixture, readOnly: true }
        - { name: script, mountPath: /app/index-fixture, readOnly: true }
      volumes:
      - name: config
        secret: { secretName: cashier-config }
      - name: script
        configMap: { name: cashier-fund }
YAML
bash testing/routing/wait-job.sh "$namespace" cashier-fund
