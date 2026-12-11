#!/usr/bin/env bash
# Deploy a disposable exchange party for the real provider-deposit journey.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${CLUSTER_NAME:?Set CLUSTER_NAME to the disposable Kind cluster}"
image=${FEATURE14_METER_IMAGE:-paid-feature14-meter:local}
namespace=realworld-payments
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

helm dependency build charts/exchange
kubectl apply -f testing/realworld/payment-exchange.yaml
kubectl -n "$namespace" rollout status deployment/realworld-postgres --timeout=180s
bash testing/shared/deploy-test-redis.sh "$namespace" realworld-exchange-meter-redis
kubectl -n "$namespace" delete job realworld-exchange-migrate --ignore-not-found --wait=true
sed "s|local/infrastructure:dev|$image|" testing/realworld/payment-migrate.yaml | kubectl apply -f -
kubectl -n "$namespace" wait --for=condition=complete job/realworld-exchange-migrate --timeout=120s
cat > "$work/exchange-faucet.yaml" <<'YAML'
# Legacy component fixture only; the real mining driver disables this route.
env:
  exposeCreditBalance: true
suiNetworkWallets:
  testnet: test test test test test test test test test test test junk
meter:
  multiEnvironment: true
  redis:
    seedJobEnabled: true
  priceSeed:
    entries:
      - key: 'p::8080:/account.v1.AccountService/CreditBalance'
        fields: &zeroPrices { METER_TYPE_DURATION_MS: '0', METER_TYPE_INGRESS_BYTES: '0', METER_TYPE_EGRESS_BYTES: '0' }
      - key: 'p::8080:/account.v1.AccountService/GetBalance'
        fields: *zeroPrices
      - key: 'p::8080:/exchange.v1.ExchangeService/BuyPoints:1:3'
        fields: *zeroPrices
      - key: 'p::8080:/exchange.v1.ExchangeService/BuyPoints:1:2'
        fields: *zeroPrices
    margins:
      - { coinType: 1, coinEnvironment: 3, amount: 0 }
      - { coinType: 1, coinEnvironment: 2, amount: 0 }
  account:
    faucetMode: true
  authz:
    allowZeroBalanceHTUs:
      - /account.v1.AccountService/GetBalance
      - /account.v1.AccountService/DepositOrCreateAccount
      - /account.v1.AccountService/CreditBalance
      - /exchange.v1.ExchangeService/Ping
      - /exchange.v1.ExchangeService/ListPaymentMethods
      - /exchange.v1.ExchangeService/GetChallenge
      - /exchange.v1.ExchangeService/Deposit
YAML
helm upgrade --install realworld-exchange charts/exchange -n "$namespace" \
  -f testing/realworld/payment-exchange-values.yaml -f "$work/exchange-faucet.yaml" \
  --set "image.repository=${image%:*},image.tag=${image##*:}" \
  --set "meter.image.repository=${image%:*},meter.image.tag=${image##*:}" \
  --wait --timeout 5m
kubectl -n "$namespace" rollout status deployment/realworld-exchange-envoy --timeout=120s
PROVIDER_NAMESPACE=$namespace PROVIDER_ENVOY_SELECTOR=app=realworld-exchange-envoy \
  PROVIDER_PUBLIC_IP=203.0.113.11 PROVIDER_CHAIN=PAID_FEATURE14_EXCHANGE \
  bash testing/feature14/provider-network.sh
kubectl -n feature14-ci exec -i deployment/feature14 -c papp-gateway -- bun - <<'TS'
import { publicFetch } from "./applications/papp-gateway/src/user-server/network.ts"
for (let attempt = 0; attempt < 50; attempt++) {
  try {
    const response = await publicFetch("http://203.0.113.11:8080/.well-known/jwks.json", { signal: AbortSignal.timeout(1000) })
    if (response.ok && (await response.json()).keys?.length) {
      console.log("Gateway reached the exchange's public JWKS through Envoy")
      process.exit(0)
    }
  } catch {}
  await Bun.sleep(200)
}
throw new Error("Gateway could not reach the exchange's public JWKS through Envoy")
TS

node testing/quickstart/chart/files/prepare-values.mjs http://203.0.113.11:8080 '' testnet > "$work/manifest.json"
python3 - "$work/manifest.json" "$work/provider.json" <<'PY'
import json, sys
provider = json.load(open(sys.argv[1]))['provider']
provider['meter']['account'].update({
    'faucetMode': True, 'validCoinEnvironment': 3,
    'trustedIssuers': [{'issuer': 'https://exchange.realworld.test',
                        'jwksUrl': 'http://203.0.113.11:8080/.well-known/jwks.json'}],
})
provider['meter']['authz'] = {'allowZeroBalanceHTUs': [
    '/account.v1.AccountService/GetBalance',
    '/account.v1.AccountService/DepositOrCreateAccount',
    '/account.v1.AccountService/CreditBalance',
    '/__test/upgrades',
]}
json.dump(provider, open(sys.argv[2], 'w'))
PY
helm upgrade provider charts/index -n feature14-provider --reuse-values -f "$work/provider.json" --wait --timeout 5m
kubectl -n feature14-provider rollout status deployment/provider-envoy --timeout=120s
PROVIDER_NAMESPACE=feature14-provider PROVIDER_ENVOY_SELECTOR=app=provider-envoy bash testing/feature14/provider-network.sh
