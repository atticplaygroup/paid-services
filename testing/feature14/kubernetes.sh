#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
namespace=feature14-ci
gateway_image=${FEATURE14_GATEWAY_IMAGE:-paid-feature14-gateway:local}
meter_image=${FEATURE14_METER_IMAGE:-paid-feature14-meter:local}
kubectl create namespace "$namespace" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "$namespace" apply -f - <<'YAML'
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
            - { name: MYSQL_ROOT_PASSWORD, value: feature14-test }
            - { name: MYSQL_ROOT_HOST, value: '%' }
            - { name: MYSQL_DATABASE, value: paid_user }
          ports: [{ containerPort: 3306 }]
          readinessProbe:
            exec: { command: ["mysqladmin", "ping", "-h", "127.0.0.1", "-pfeature14-test"] }
            periodSeconds: 5
---
apiVersion: v1
kind: Service
metadata: { name: mysql }
spec:
  selector: { app: mysql }
  ports: [{ port: 3306 }]
YAML
kubectl -n "$namespace" rollout status deployment/mysql --timeout=180s
kubectl -n "$namespace" create secret generic feature14 --from-literal=mysql-url='mysql://root:feature14-test@mysql:3306/paid_user' --from-literal=session-secret='feature14-test-session-secret-32-bytes' --dry-run=client -o yaml | kubectl apply -f -
helm dependency build charts/papp-gateway
helm upgrade --install feature14 charts/papp-gateway -n "$namespace" \
  --set domain=paid.example.test --set userServer.enabled=true --set userServer.meterEnabled=true \
  --set userServer.origin=http://config.example.test --set userServer.oidcIssuer=http://idp \
  --set userServer.oidcClientId=client --set userServer.secretName=feature14 \
  --set userServer.mysqlAllowPublicKeyRetrieval=true \
  --set meter.account.faucetMode=true \
  --set image.repository="${gateway_image%:*}" --set image.tag="${gateway_image##*:}" \
  --set image.pullPolicy=IfNotPresent --set meter.image.repository="${meter_image%:*}" \
  --set meter.image.tag="${meter_image##*:}" --wait --timeout 5m
kubectl -n "$namespace" rollout status deployment/feature14 --timeout=180s
for component in account authz-http deduction; do
  kubectl -n "$namespace" rollout status "deployment/feature14-$component" --timeout=180s
done
if [[ ${FEATURE16_FOCUSED:-0} == 1 ]]; then exit 0; fi
kubectl -n "$namespace" port-forward service/feature14 18083:3003 >/tmp/feature14-port-forward.log 2>&1 &
forward_pid=$!
trap 'kill "$forward_pid" 2>/dev/null || true' EXIT
for attempt in $(seq 1 30); do
  if curl -fsS -H 'Host: paid.example.test' http://127.0.0.1:18083/healthz >/dev/null 2>&1; then break; fi
  if [[ "$attempt" == 30 ]]; then cat /tmp/feature14-port-forward.log; exit 1; fi
  sleep 1
done
status=$(curl -sS -o /tmp/feature14-response.json -w '%{http_code}' -H 'Host: config.example.test' -H 'Origin: http://app.paid.example.test' http://127.0.0.1:18083/healthz)
test "$status" = 401
grep -q SIGN_IN_REQUIRED /tmp/feature14-response.json
# Sign a test session using the same configured key. The browser suite separately
# verifies OIDC login; this checks the deployed gateway, MySQL and approval path.
session=$(python3 - <<'PYSESSION'
import base64, hashlib, hmac, json, time, uuid
encode = lambda value: base64.urlsafe_b64encode(value).rstrip(b"=").decode()
now = int(time.time())
header = encode(json.dumps({"alg": "HS256"}, separators=(",", ":")).encode())
payload = encode(json.dumps({"iss": "http://config.example.test/login/callback", "aud": "client", "iat": now, "exp": now + 300, "oidcIssuer": "http://idp", "oidcSubject": str(uuid.uuid4()), "csrf": "feature14-csrf"}, separators=(",", ":")).encode())
unsigned = f"{header}.{payload}"
print(unsigned + "." + encode(hmac.new(b"feature14-test-session-secret-32-bytes", unsigned.encode(), hashlib.sha256).digest()))
PYSESSION
)
app_origin=http://app.paid.example.test
session_headers=(-H 'Host: config.example.test' -H "Cookie: paid_session=$session")
status=$(curl -sS -o /tmp/feature14-response.json -w '%{http_code}' "${session_headers[@]}" -H "Origin: $app_origin" http://127.0.0.1:18083/healthz)
test "$status" = 403
grep -q APPROVAL_REQUIRED /tmp/feature14-response.json
status=$(curl -sS -o /dev/null -w '%{http_code}' "${session_headers[@]}" -H 'Origin: http://config.example.test' --data-urlencode csrf=feature14-csrf --data-urlencode "origin=$app_origin" --data-urlencode "return=$app_origin/" http://127.0.0.1:18083/approve)
test "$status" = 303
status=$(curl -sS -o /tmp/feature14-response.json -w '%{http_code}' "${session_headers[@]}" -H "Origin: $app_origin" http://127.0.0.1:18083/healthz)
test "$status" = 200
grep -q '"ok":true' /tmp/feature14-response.json
# A newly signed-in account has no funds. Exercise the deployed user server's
# connection to its meter through the same public Envoy endpoint as a pApp.
status=$(curl -sS -o /tmp/feature14-response.json -w '%{http_code}' "${session_headers[@]}" -H "Origin: $app_origin" -H 'Content-Type: application/json' -d '{"url":"https://example.com/","method":"GET","headers":[],"paid":true}' http://127.0.0.1:18083/outproxy)
test "$status" = 402
grep -q INSUFFICIENT_BALANCE /tmp/feature14-response.json
# Persist settings and a spending record, then restart the actual user server.
# The store tests independently verify that another account cannot see them.
status=$(curl -sS -o /tmp/feature14-response.json -w '%{http_code}' "${session_headers[@]}" -H 'Origin: http://config.example.test' -H 'Content-Type: application/json' -H 'X-CSRF-Token: feature14-csrf' -X PUT -d '{"indices":[],"providerScorings":[],"dailyBudget":"777"}' http://127.0.0.1:18083/config)
test "$status" = 200
account_id=$(python3 - "$session" <<'PYACCOUNT'
import base64, hashlib, json, sys
payload = sys.argv[1].split('.')[1]
claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
identity = json.dumps([claims['oidcIssuer'], claims['oidcSubject']], separators=(',', ':')).encode()
print(hashlib.sha256(identity).hexdigest())
PYACCOUNT
)
day=$(date -u +%F)
kubectl -n "$namespace" exec deployment/mysql -- mysql -h 127.0.0.1 -uroot -pfeature14-test paid_user -e "INSERT INTO user_server_spending (account_id, day, app, proposer, amount) VALUES ('$account_id', '$day', '$app_origin', 'feature14-test', 17)"
kill "$forward_pid" 2>/dev/null || true
kubectl -n "$namespace" rollout restart deployment/feature14
kubectl -n "$namespace" rollout status deployment/feature14 --timeout=180s
kubectl -n "$namespace" port-forward service/feature14 18083:3003 >/tmp/feature14-port-forward.log 2>&1 &
forward_pid=$!
for attempt in $(seq 1 30); do
  if curl -fsS -H 'Host: paid.example.test' http://127.0.0.1:18083/healthz >/dev/null 2>&1; then break; fi
  if [[ "$attempt" == 30 ]]; then cat /tmp/feature14-port-forward.log; exit 1; fi
  sleep 1
done
curl -fsS "${session_headers[@]}" -H "Origin: $app_origin" http://127.0.0.1:18083/healthz | grep -q '"ok":true'
curl -fsS "${session_headers[@]}" -H "Origin: $app_origin" http://127.0.0.1:18083/config | python3 -c 'import json,sys; assert json.load(sys.stdin)["dailyBudget"] == "777"'
curl -fsS "${session_headers[@]}" -H "Origin: $app_origin" http://127.0.0.1:18083/budget | python3 -c 'import json,sys; data=json.load(sys.stdin); assert data["spent"] == "17" and data["remaining"] == "760"'
kubectl -n "$namespace" exec statefulset/feature14-redis -- valkey-cli HGET p:3:3 METER_TYPE_GET | grep -qx 1
kubectl -n "$namespace" port-forward service/feature14-account 18084:8080 >/tmp/feature14-account-forward.log 2>&1 &
account_pid=$!
kubectl -n "$namespace" port-forward service/feature14-deduction 18085:9193 >/tmp/feature14-deduction-forward.log 2>&1 &
deduction_pid=$!
trap 'kill "$forward_pid" "$account_pid" "$deduction_pid" 2>/dev/null || true' EXIT
for port in 18084 18085; do
  for attempt in $(seq 1 30); do
    if curl -s -o /dev/null "http://127.0.0.1:$port/"; then break; fi
    if [[ "$attempt" == 30 ]]; then exit 1; fi
    sleep 1
  done
done
principal=bahi5mayseajtmng2kofwdrxhmoop5kzlph36ckfyj2a5txhkwwn2bsuicws4g
account_headers=(-H 'content-type: application/json' -H "x-user-id: $principal" -H 'x-request-id: feature14-ci')
curl -fsS "${account_headers[@]}" -d '{"amount":"1000000000000"}' http://127.0.0.1:18084/account.v1.AccountService/CreditBalance >/dev/null
curl -fsS "${account_headers[@]}" -d '{}' http://127.0.0.1:18084/account.v1.AccountService/GetBalance > /tmp/feature14-before.json
curl -fsS -H 'content-type: application/json' -d "{\"requestId\":\"feature14-ci\",\"userId\":\"$principal\",\"usage\":[{\"meterType\":\"METER_TYPE_GET\",\"storageBackend\":3,\"unitCount\":\"1\"}]}" http://127.0.0.1:18085/account.v1.DeductionService/ReportUsage >/dev/null
curl -fsS "${account_headers[@]}" -d '{}' http://127.0.0.1:18084/account.v1.AccountService/GetBalance > /tmp/feature14-after.json
python3 -c 'import json; before=json.load(open("/tmp/feature14-before.json")); after=json.load(open("/tmp/feature14-after.json")); assert int(after["balance"]) < int(before["balance"])'
