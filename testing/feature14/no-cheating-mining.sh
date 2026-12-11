#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
namespace=feature14-ci
browser_image=${FEATURE14_BROWSER_IMAGE:-paid-feature14-browser:local}
work=$(mktemp -d)
log_pid=
cleanup() {
  if [[ -n $log_pid ]]; then kill "$log_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
kubectl -n "$namespace" apply -f - <<'YAML'
apiVersion: v1
kind: Service
metadata: { name: feature14-browser }
spec:
  selector: { app: feature14-browser }
  ports: [{ name: oidc, port: 4000, targetPort: 4000 }]
YAML
tls_secret="feature16-exchange-tls-$(openssl rand -hex 4)"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/exchange.key" -out "$work/exchange.crt" -days 2 -subj /CN=exchange.example.test -addext subjectAltName=DNS:exchange.example.test >/dev/null 2>&1
kubectl -n realworld-payments create secret tls "$tls_secret" --cert="$work/exchange.crt" --key="$work/exchange.key" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "$namespace" create configmap feature16-exchange-certificate --from-file=tls.crt="$work/exchange.crt" --dry-run=client -o yaml | kubectl apply -f -
cat > "$work/exchange.yaml" <<YAML
suiNetworkWallets:
  devnet: test test test test test test test test test test test junk
  testnet: test test test test test test test test test test test junk
env:
  meterService: exchange
  exposeCreditBalance: false
  tlsSecretName: $tls_secret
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
PROVIDER_NAMESPACE=realworld-payments PROVIDER_ENVOY_SELECTOR=app=realworld-exchange-envoy PROVIDER_PUBLIC_IP=203.0.113.12 PROVIDER_ENVOY_PORT=8443 PROVIDER_PUBLIC_PORT=3004 PROVIDER_CHAIN=PAID_FEATURE16_EXCHANGE_TLS bash testing/feature14/provider-network.sh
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
PROVIDER_NAMESPACE=feature14-provider PROVIDER_ENVOY_SELECTOR=app=provider-envoy bash testing/feature14/provider-network.sh
for network in ${FEATURE16_MINING_ENVIRONMENTS:-devnet testnet}; do
  case "$network" in devnet|testnet) ;; *) echo "Unsupported mining environment: $network" >&2; exit 2 ;; esac
  python3 - "$network" "$work/gateway.yaml" "$work/cashier.json" <<'PY'
import json,sys
network,path,cashier_path=sys.argv[1:]
config=json.load(open('testing/feature14/cashier-config.json'))
config['accounts'][0]['payments']=[{'paymentCoin':1,'paymentEnvironment':2 if network=='devnet' else 3,'mnemonic':'legal winner thank year wave sausage worth useful legal winner thank yellow','autoFaucet':True}]
config['defaultChainDepositAmount']='100000000'
config['providerMargin']='100000000'
config['providerBalanceCap']='200000000'
json.dump(config,open(cashier_path,'w'))
values={'userServer':{'origin':'https://config.example.test:3003','oidcIssuer':'http://feature14-browser.feature14-ci.svc.cluster.local:4000','oidcClientId':'realworld','cashierSecret':'feature16-cashier','config':{'dailyBudget':'1000000000'},'mining':{'audience':'bahi5maysedbh6ptlcffjzyketz3jqjayeqmykmqohg35xqr6r2p2h3nhubn6s','environments':[{'environment':network,'faucetUrl':f'https://faucet.{network}.sui.io','rpcUrl':f'https://fullnode.{network}.sui.io','exchangeUrl':'https://exchange.example.test:3004','depositAmount':'100000000','buyAmount':'100000000','threshold':'1000000'}]}},'meter':{'account':{'faucetMode':False}}}
json.dump(values,open(path,'w'))
PY
  kubectl -n "$namespace" create secret generic feature16-cashier --from-file=config.json="$work/cashier.json" --dry-run=client -o yaml | kubectl apply -f -
  kubectl -n "$namespace" create configmap feature16-cashier-observation --from-file=no-cheating-cashier.json="$work/cashier.json" --dry-run=client -o yaml | kubectl apply -f -
  helm upgrade feature14 charts/papp-gateway -n "$namespace" --reuse-values -f testing/feature14/feature16-mining-values.yaml -f "$work/gateway.yaml" --wait --timeout 5m
  kubectl -n "$namespace" rollout status deployment/feature14 --timeout=180s
  kubectl -n "$namespace" delete job feature16-no-cheating --ignore-not-found --wait=true
  kubectl -n "$namespace" apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: feature16-no-cheating }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 2760
  template:
    metadata: { labels: { app: feature14-browser } }
    spec:
      restartPolicy: Never
      containers:
        - name: test
          image: $browser_image
          imagePullPolicy: IfNotPresent
          command: [bun, test, testing/feature14/no-cheating-mining.test.ts]
          env:
            - { name: FEATURE16_NO_CHEATING, value: '1' }
            - { name: FEATURE16_MINING_ENV, value: $network }
          volumeMounts:
            - { name: exchange-certificate, mountPath: /etc/feature16-exchange, readOnly: true }
            - { name: cashier, mountPath: /app/testing/feature14/no-cheating-cashier.json, subPath: no-cheating-cashier.json }
      volumes:
        - name: exchange-certificate
          configMap: { name: feature16-exchange-certificate }
        - name: cashier
          configMap: { name: feature16-cashier-observation }
YAML
  kubectl -n "$namespace" logs --follow job/feature16-no-cheating --pod-running-timeout=180s &
  log_pid=$!
  kubectl -n "$namespace" wait --for=jsonpath='{.status.conditions[0].status}'=True job/feature16-no-cheating --timeout=2800s || { kubectl -n "$namespace" logs job/feature16-no-cheating; exit 1; }
  # A newly created pod can exist before its container is ready for log streaming.
  # Recover the completed test output if that initial stream could not attach.
  if ! wait "$log_pid"; then kubectl -n "$namespace" logs job/feature16-no-cheating; fi
  log_pid=
  condition=$(kubectl -n "$namespace" get job feature16-no-cheating -o jsonpath='{.status.conditions[0].type}')
  case "$condition" in
    Complete|SuccessCriteriaMet) kubectl -n "$namespace" wait --for=condition=complete job/feature16-no-cheating --timeout=30s ;;
    *) exit 1 ;;
  esac
done
