# User-server integration tests

Feature 16's funding acceptance runs `no-cheating-mining.sh` from
`.github/workflows/e2e-feature14.yaml`. It deploys this repository's PAID charts
in Kind and runs Chromium against their Envoy endpoints. It does not depend on
`paid-demos`.

Independent devnet and testnet CI steps each register a fresh user, verify an empty balance
and a rejected paid request, and load the shipped `/mining/script.js`. That
script uses the documented Sui V3 faucet SDK, submits and confirms a real Sui
transfer, deposits with the real Exchange, buys points, and redeems the
Exchange-issued receipt. Cashier funds its own chain wallet with the V3 SDK when needed and
performs its normal Exchange deposit and provider top-up. The test checks the
paid request, selected tier, authenticated provider feedback, and balance deltas.
No account credits, seeded funding balances, fabricated transactions, intercepted
Exchange responses, or test-signed receipts fund these cases.

The browser trusts disposable test certificates. Exchange terminates HTTPS in
its own Envoy; test DNS and Kind routing map its hostname to that listener.
Authentication uses the normal HTTPS URL and DPoP validation.

Public faucet and Sui RPC availability are required. Faucet attempts and the
browser job have bounded timeouts; failures report the mining stage without
logging proofs, receipts, cookies, or wallet keys. The harness waits for Kubernetes
Job conditions rather than repeatedly polling job status.

`deployed-mining.test.ts` is an older browser component scenario with simulated
payment responses. It covers orchestration and error cases, and does not establish
the no-cheating funding acceptance. Focused unit/component tests may use fixtures;
mainnet payment fixtures must remain scoped to mainnet and must not enable a
production funding bypass.

`mainnet-payment.test.ts` is a separate browser component fixture for the
configuration page's wallet payment UI. It simulates mainnet wallet approval,
chain confirmation, Exchange responses, and Account redemption only inside the
test. It checks the displayed amount, explicit approval, receipt submission, and
that devnet/testnet balances stay zero. The existing user-server CI job runs it;
it does not satisfy either real devnet/testnet funding gate.

For a failed environment, dispatch the workflow with `mining_environment` set
to `devnet` or `testnet`. The default `all` runs both real funding journeys.

Each invocation creates a new Exchange TLS secret so the Envoy rolls to the
certificate trusted by that browser case. Routing selects a ready pod that is
not being deleted.

The deployed tier matrix uses `mineAndPurchase` from the shipped gateway with no
injected faucet, chain, or Exchange dependencies. Both devnet and testnet funding
comes from public faucets, actual transfers, Exchange purchases, and Account
redemption. Only the mainnet fixture seeds a Redis balance key, with a fixed mainnet
suffix and an assertion that both lower-tier balances remain unchanged. Each tier case checks all three balance deltas.
The HTTP tier fixture runs the unchanged SDK funding flow in Bun, which exposes
native Argon2. It redeems the receipt through the deployed provider's public
Account endpoint. The browser journey independently computes its real proof
and performs the complete funding flow.
