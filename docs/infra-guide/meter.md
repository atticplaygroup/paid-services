# Meter

## Using meter

<!-- account, authz, deduction introduction and basic usage and configuration -->

<!-- Account: Points deposit, the jwt has timeout, double spending prevention with redeemer, redis or database backend choice, every account has timeout -->

<!-- Authz: DPoP based auth. Principal definition. Skip auth endpoints and allow zero balance endpoitns. auth format see docs/user-guide/client-auth.md -->

<!-- Deduction: Deduction by gateway. Deduction by metering app, for more control. They sum up. -->

<!-- Deduction model: per request, per resource type, record unit. Then fetch dynamic price, multiply aggregate. -->

### Gateway price keys

By default, gateway deduction looks up Redis prices at
`p:<TLS SNI>:<listener port>:<request path>`. A provider can group routes under a
shared price schedule by configuring the Envoy access-log custom tag
`meter_service`. A nonempty tag selects `p:<meter_service>` instead.

This tag is a PAID convention using Envoy's custom-tag mechanism. The kvstore
chart reads it from route metadata at `paid.meter.service`, setting `s3` on its
direct S3 routes. All object keys and list queries therefore share `p:s3`.
Request headers cannot override this metadata. Routes without the tag retain
their existing price keys.

Each gateway price hash contains `METER_TYPE_DURATION_MS`,
`METER_TYPE_INGRESS_BYTES`, and `METER_TYPE_EGRESS_BYTES`. Duration is measured in
milliseconds; ingress and egress include headers and bodies. Configure initial
prices through `meter.priceSeed.entries`, then adjust the Redis fields as needed.

### Multiple coin environments

Set `meter.multiEnvironment: true` and seed each service's prices using
`<service key>:<coin type>:<coin environment>`. SUI is coin type `1`; its
mainnet, testnet and devnet environments are `1`, `2` and `3`. Seed each
environment's `margin:<coin type>:<coin environment>` through
`meter.priceSeed.margins`. The meter selects the first enabled environment in
devnet, testnet, mainnet order whose balance is greater than its margin and
whose prices meet the request's caps. The public
`/.well-known/paid-prices.json` route exposes the configured price schedules.

Caps are checked at admission. The selected environment stays fixed, but the
meter reads its Redis prices again when deducting usage. A price increase during
the request can therefore make the final unit price exceed the admission cap.
Callers must also keep enough balance to pay for downstream feedback requests.

For browser mining, configure `userServer.mining` with the trusted Exchange
audience and an entry for each faucet environment. The faucet, Sui RPC and
Exchange URLs must be accessible from the browser with CORS configured.
The Exchange must enable its matching network wallet and the
user-server Account must trust its receipt issuer.

For mainnet payments, enable `meter.multiEnvironment` and configure
`userServer.mainnetPayment` with `audience`, `exchangeUrl`, `rpcUrl`,
`depositAmount`, and `buyAmount`. Quote the amounts as integer strings in MIST
and points respectively. The settings page links to `/payment`, which shows the
amount and current mainnet points balance. Users choose a Sui browser wallet and
approve a real mainnet transfer and the Exchange deposit proof. The browser
creates a fresh temporary Exchange identity, buys a mainnet receipt, and submits
it to the user-server Account for normal signature and replay validation. Wallet
private keys stay in the wallet. Mainnet payments require an explicit user click;
they never run automatically with faucet mining.

## Cascade metering

<!-- Feedback metering: query resource usage a period later. Pull based usage reporting. External request id to track user. -->

## Unit price job

<!-- Cronjob to tune price based on envirnoment, like resource cost change, chain token price change, usage spikes. -->

<!-- Unit price format. FIXME: current has bug, should be based on connect path, not HTU -->

## In-cluster faucet for debugging

<!-- CreditBalance purpose -->

<!-- Usage example: outproxy setup, CreditBalance, GetBalance -->
