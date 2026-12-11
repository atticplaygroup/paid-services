#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
namespace=feature14-provider
log_pid=
work=$(mktemp -d)
trap 'if [[ -n $log_pid ]]; then kill "$log_pid" 2>/dev/null || true; fi; rm -rf "$work"' EXIT
browser_image=${FEATURE14_BROWSER_IMAGE:-paid-feature14-browser:local}
cat > "$work/exchange.yaml" <<YAML
suiNetworkWallets:
  devnet: test test test test test test test test test test test junk
  testnet: test test test test test test test test test test test junk
env:
  meterService: exchange
  exposeCreditBalance: false
meter:
  multiEnvironment: true
  account:
    faucetMode: false
  authz:
    allowZeroBalanceHTUs:
      - /account.v1.AccountService/GetBalance
      - /account.v1.AccountService/DepositOrCreateAccount
      - /exchange.v1.ExchangeService/Ping
      - /exchange.v1.ExchangeService/ListPaymentMethods
      - /exchange.v1.ExchangeService/GetChallenge
      - /exchange.v1.ExchangeService/Deposit
  priceSeed:
    entries:
      - key: p:exchange:1:3
        fields: &zero { METER_TYPE_GET: '0', METER_TYPE_DURATION_MS: '0', METER_TYPE_INGRESS_BYTES: '0', METER_TYPE_EGRESS_BYTES: '0' }
      - key: p:exchange:1:2
        fields: *zero
    margins:
      - { coinType: 1, coinEnvironment: 3, amount: 0 }
      - { coinType: 1, coinEnvironment: 2, amount: 0 }
cors:
  allowOrigins: ['https://config.example.test:3003']
YAML
helm upgrade realworld-exchange charts/exchange -n realworld-payments --reuse-values -f "$work/exchange.yaml" --wait --timeout 5m
PROVIDER_NAMESPACE=realworld-payments PROVIDER_ENVOY_SELECTOR=app=realworld-exchange-envoy PROVIDER_PUBLIC_IP=203.0.113.11 PROVIDER_CHAIN=PAID_FEATURE14_EXCHANGE bash testing/feature14/provider-network.sh
node testing/quickstart/chart/files/prepare-values.mjs http://203.0.113.11:8080 '' testnet > "$work/provider.json"
python3 - "$work/provider.json" <<'PY'
import json,sys
path=sys.argv[1]
provider=json.load(open(path))['provider']
provider['env']['exposeCreditBalance']=False
provider['meter']['account'].update({'faucetMode':False, 'trustedIssuers':[{'issuer':'https://exchange.realworld.test','jwksUrl':'http://203.0.113.11:8080/.well-known/jwks.json'}]})
provider['meter']['authz']={'allowZeroBalanceHTUs':['/account.v1.AccountService/GetBalance','/account.v1.AccountService/DepositOrCreateAccount','/__test/upgrades']}
json.dump(provider,open(path,'w'))
PY
helm upgrade provider charts/index -n feature14-provider --reuse-values -f testing/feature14/feature16-provider-values.yaml -f "$work/provider.json" --wait --timeout 5m
for deployment in provider-envoy provider-meter-account provider-meter-authz-http provider-meter-deduction; do
  kubectl -n "$namespace" rollout status "deployment/$deployment" --timeout=180s
done
PROVIDER_NAMESPACE=$namespace PROVIDER_ENVOY_SELECTOR=app=provider-envoy bash testing/feature14/provider-network.sh
audience=$(node testing/quickstart/chart/files/prepare-values.mjs http://203.0.113.11:8080 | python3 -c 'import json,sys; print(json.load(sys.stdin)["provider"]["env"]["validAudience"])')
kubectl -n "$namespace" delete job feature16-tiers --ignore-not-found --wait=true
kubectl -n "$namespace" apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: feature16-tiers }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 1900
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: test
          image: $browser_image
          imagePullPolicy: IfNotPresent
          command: [bun, test, testing/feature14/feature16-tiers.test.ts]
          env:
            - { name: FEATURE16_DEPLOYED_TEST, value: '1' }
            - { name: FEATURE16_TIER_CASE, value: '${FEATURE16_TIER_CASE:-all}' }
            - { name: FEATURE16_PROVIDER_AUDIENCE, value: $audience }
YAML
kubectl -n "$namespace" logs --follow job/feature16-tiers --pod-running-timeout=180s &
log_pid=$!
kubectl -n "$namespace" wait --for=jsonpath='{.status.conditions[0].status}'=True job/feature16-tiers --timeout=1950s || { kubectl -n "$namespace" logs job/feature16-tiers; exit 1; }
if ! wait "$log_pid"; then kubectl -n "$namespace" logs job/feature16-tiers; fi
log_pid=
kubectl -n "$namespace" wait --for=condition=complete job/feature16-tiers --timeout=30s
