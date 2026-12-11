#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
bun_bin=$(command -v bun || true)
bun_bin=${bun_bin:-"$HOME/.bun/bin/bun"}
if [[ ! -x "$bun_bin" ]]; then
  echo 'Install Bun 1.4.2 or newer to run the Echo demo.' >&2
  exit 1
fi
bun_version=$("$bun_bin" --version)
if ! "$bun_bin" -e 'process.exit(Bun.semver.satisfies(Bun.version, ">=1.4.2") ? 0 : 1)'; then
  printf 'Bun %s is too old. Run bun upgrade and make sure Bun 1.4.2 or newer is on PATH.\n' "$bun_version" >&2
  exit 1
fi

case ${1:-} in
  "")
    for package in cashier client-auth ipfs oci papp-gateway papp-sdk router; do
      (cd "applications/$package" && "$bun_bin" install --frozen-lockfile)
    done
    for directory in examples/echo-server testing; do
      (cd "$directory" && "$bun_bin" install --frozen-lockfile)
    done
    exec "$bun_bin" testing/browser/echo-demo.ts
    ;;
  --rehearsal) ;;
  *) echo "Usage: $0 [--rehearsal]" >&2; exit 2 ;;
esac

d=${PAID_FEATURE12_WORK_DIR:-/tmp/paid-feature12-tools}
k=$d/kubectl
cfg=$d/kubeconfig
if [[ ! -x "$k" || ! -r "$cfg" || ! -r "$d/rehearsal-tls-dir" ]]; then
  echo "Rehearsal runtime files are missing from $d. Run without --rehearsal for the standalone demo." >&2
  exit 1
fi
tls=$(cat "$d/rehearsal-tls-dir")
work=$(mktemp -d "$d/echo-client.XXXXXX")
cleanup() {
  if [[ -n ${cashier_forward:-} ]]; then kill "$cashier_forward" 2>/dev/null || true; fi
  for f in "$work"/*.pid; do [[ -s "$f" ]] && sudo -n kill "$(sudo -n cat "$f")" 2>/dev/null || true; done
  sudo -n sed -i '/# paid-feature12-client$/d' /etc/hosts
}
trap cleanup EXIT
sudo -n sed -i '/# paid-feature12-client$/d' /etc/hosts
index=1
for role in index catalog storage exchange echo replica conduit; do
  index=$((index+1))
  ip=127.0.0.$index
  host=$role.paid-feature12.test
  service=public-envoy
  namespace=paid-$role
  if [[ $role == conduit ]]; then namespace=paid-proposer; service=conduit-rehearsal-envoy; fi
  printf '%s %s account.%s # paid-feature12-client\n' "$ip" "$host" "$host" | sudo -n tee -a /etc/hosts >/dev/null
  sudo -n sh -c 'echo "$$" > "$1"; shift; exec "$@"' sh "$work/$role.pid" "$k" --kubeconfig "$cfg" -n "$namespace" port-forward --address "$ip" "svc/$service" 443:443 > "$work/$role.log" 2>&1 &
done
for role in index catalog storage exchange echo replica conduit; do
  for i in $(seq 1 25); do if rg -q 'Forwarding from' "$work/$role.log"; then break; fi; sleep 1; done
  rg -q 'Forwarding from' "$work/$role.log"
done

export NODE_EXTRA_CA_CERTS="$tls/ca.crt"
"$k" --kubeconfig "$cfg" -n paid-index port-forward svc/publisher-cashier 19881:8080 > "$work/cashier.log" 2>&1 &
cashier_forward=$!
for i in $(seq 1 20); do if rg -q 'Forwarding from' "$work/cashier.log"; then break; fi; sleep 1; done
rg -q 'Forwarding from' "$work/cashier.log"
export PAPP_SUINS_DOMAIN=sui.localhost PAPP_SUINS_NETWORK=testnet
export PAPP_SUINS_INDICES='["https://index.paid-feature12.test"]'
export PAPP_SUINS_CASHIER_ADDRESS=http://127.0.0.1:19881 PAPP_SUINS_CASHIER_PRINCIPAL=index-publisher
"$bun_bin" -e '
import {buildGatewayWorker,createGateway} from "./applications/papp-gateway/src/server.ts";
import {suiAliasFromEnvironment} from "./applications/papp-gateway/src/suins.ts";
import {createUserServer} from "./testing/fixtures/legacy-user-server.ts";
import {parseCashierConfig} from "./applications/cashier/src/config.ts";
import {generateMnemonic} from "./applications/cashier/node_modules/@scure/bip39/index.js";
import {wordlist} from "./applications/cashier/node_modules/@scure/bip39/wordlists/english.js";
const wallet=parseCashierConfig(JSON.stringify({accounts:[{principal:"echo-user",masterSecretMnemonic:generateMnemonic(wordlist),payments:[{mnemonic:generateMnemonic(wordlist),paymentCoin:"PAYMENT_COIN_SUI",paymentEnvironment:"PAYMENT_ENVIRONMENT_DEVNET",autoFaucet:true}]}],defaultChainDepositAmount:"1000000000",defaultProviderDepositAmount:"1000000000"}));
const user=createUserServer({database:":memory:",wallet,config:{indices:["https://index.paid-feature12.test"],providerScorings:[await Bun.file("testing/routing/scoring.json").json()],dailyBudget:"20000000000",recursiveDiscovery:true}});
Bun.serve({port:19081,hostname:"127.0.0.1",fetch:user.fetch});
Bun.serve({port:19303,hostname:"127.0.0.1",fetch:createGateway({gateway:"paid.localhost",worker:await buildGatewayWorker(),suiAlias:suiAliasFromEnvironment(process.env)})});
console.log("Demo ready");
'
