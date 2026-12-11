# Feature 12 integration

Install the locked Bun dependencies for `cashier`, `client-auth`, `ipfs`, `oci`,
`papp-gateway`, `papp-sdk`, `router`, `user-server`, `examples/echo-server`,
`testing`, and `testing/browser` before running the browser tests. Install
Chromium with `bunx playwright install chromium` from `testing/browser`.

```bash
PAID_DISCOVERY_MYSQL_DSN='root:password@tcp(127.0.0.1:3306)/discovery' \
  go test ./infrastructure/internal/index -run TestDiscoveryWritesToMySQL
go test ./infrastructure/internal/kvstore/...
bun test applications/papp-gateway/src
bun test testing/feature12
bun test testing/browser/e2e-echo-papp.test.ts
```

The index test needs a disposable MySQL 8.4 database. The Kvstore suite runs
SeaweedFS in Docker. The site test runs Hugo, which can be selected with
`HUGO=/path/to/hugo`. The SuiNS HTTP test supplies its own name record and uses
the production manifest reader and redirect.

## Standalone Echo demo

From a checkout with Bun 1.4.2 or newer, run:

```bash
bash testing/feature12/scripts/serve-live-echo.sh
```

The launcher installs locked dependencies and starts the gateway, user server,
Echo provider, and in-memory index and storage fixtures on loopback. Open the
printed pApp URL on the machine running the launcher. The link configures the user
server automatically. The defaults are ports 19303 and 19081, overridable with
`PAID_ECHO_GATEWAY_PORT` and `PAID_ECHO_USER_PORT`. Leave the launcher running.
The standalone demo uses a signed release and DPoP without Kubernetes, TLS setup,
or on-chain payments.

Use `bash testing/feature12/scripts/serve-live-echo.sh --rehearsal` to connect
to an existing paid rehearsal deployment. That mode expects the rehearsal
`kubectl`, `kubeconfig`, and `rehearsal-tls-dir` in `PAID_FEATURE12_WORK_DIR`
(default `/tmp/paid-feature12-tools`).

## Combined Echo and Conduit demo

To start from Kind, run the bootstrap with a provisioning directory prepared
for the target deployment:

```bash
PAID_DEMOS_GITEA_URL=https://infra:3000 \
  bash testing/feature12/scripts/bootstrap-combined.sh /path/to/bootstrap
```

The bootstrap requires Docker, Kind, kubectl, Flux CLI, and Python 3. It creates
the `paid-demos` cluster, writes its kubeconfig to
`~/.local/state/paid-demos/kubeconfig`, and prompts for the Gitea password if
needed. It reads the Gitea CA from `/home/user/infra/certs/tls.crt`. Override
the path with `PAID_DEMOS_GITEA_CA` if needed.

On a slow connection, pass `--load-images paid-combined-images.tar.gz` before
the provisioning directory. Bootstrap loads the archive into Docker before
creating Kind, then imports the workload images before installing Flux. Include
`kindest/node:v1.34.0` and the exact Flux controller image tags if those
downloads are the bottleneck. Gitea and the OCI chart registry must still
be reachable.

The provisioning directory contains `paid-demo-configuration.json` and
`provision.yaml` with the namespaces, provider Secrets, and any supporting
services for the target. Transfer this directory privately. Keep Secret
manifests out of Git. A private registry can supply `registry-ca.crt`.
The Kind rehearsal bundle also supplies CoreDNS configuration, Flux patches,
an Exchange migration Job, and an `ingress-nginx` marker to install the
rehearsal ingress controller with Helm. The bundle creates fresh volumes.
Publish or restore the demo content and Conduit baseline on a fresh cluster.

For a cluster that already has Kind and Flux configured, use the launcher
directly:

Install Flux on the target cluster and provision the configuration and
Secrets described in `../paid-demos/README.md`. Push that repository to
`gitops/paid-demos` in Gitea. For a new Git source, create the
`paid-demos-gitea` Secret in `flux-system` with `username`, `password`, and
`ca.crt` when using the local infra certificate. The Gitea HTTPS address must
be reachable from the cluster and covered by its certificate.

Set `PAID_CONDUIT_PAPP_PROPOSER_PRINCIPAL` in `paid-demo-configuration` to
the existing Conduit pApp publisher's public principal. The launcher derives
one canonical URL from the published name `Conduit`, its proposer, and
`PAID_PAPP_DOMAIN`. Echo is at `/` and Conduit is at `/conduit/`. With
`flux`, `kubectl`, and Python 3 installed, run:

```bash
KUBECONFIG=/path/to/paid-demos.kubeconfig \
  PAID_DEMOS_GITEA_URL=https://172.30.0.1:3000 \
  bash testing/feature12/scripts/serve-combined.sh
```

The launcher uses `/gitops/paid-demos.git` and the repository's
`clusters/devnet` entrypoint. It defaults to the local infra bridge address,
the `master` branch, and the `paid-demos-gitea` Secret. Override these with
`PAID_DEMOS_GITEA_URL`, `PAID_DEMOS_GITEA_BRANCH`, or `PAID_DEMOS_GITEA_SECRET`
when creating the source. An existing `flux-system` GitRepository must already
point to the demo repository.

Local development with `PAID_DEMOS_LOCALHOST=1` selects `clusters/local` and
`apps/local` instead. Edit and push `../paid-demos` on its Flux development branch;
the launcher reconciles those manifests and removes old cluster-only HelmRelease
patches. Local certificates and CA bundles are operator-provisioned configuration,
while public deployment uses publicly trusted certificates for registered domains.
The local overlay preserves both the replica image and its complete TLS trust
bundle, including the configured proxy CA.

After reconciling, the launcher waits for the gateway, Echo provider, SQL
replica, and Conduit proposer, then prints the Echo, Conduit, and hosted user-server URLs. To use SuiNS, pass one alias URL as the optional argument. The demo stays
deployed after the launcher exits. Publish any remaining demo content. Open the
canonical Conduit URL, sign in to the hosted user server, and approve the pApp.
The OIDC client and persistent MySQL Secrets are documented in
`../paid-demos/README.md`. Conduit's own sign-in is used for article mutations.

For a single-node Kind rehearsal with the demo's private CA, trust the CA in the
browser and the PAID clients. Use the `localhost` marker in the bootstrap directory,
or set `PAID_DEMOS_LOCALHOST=1` when running `serve-combined.sh`. That mode updates
Kind's DNS and routes the demo's `.test` provider names to their HTTPS Envoys.
Set `PAID_USER_SERVER_PORT_SUFFIX` to `:36301` in the bootstrap ConfigMap and register `https://config.demo.localhost:36301/login/callback` with the OIDC provider. Set `PAID_EXCHANGE_BROWSER_PORT_SUFFIX=:36302` and map `exchange.${PAID_PUBLIC_DOMAIN}`
to a loopback address on the browser host. The launcher forwards ingress and
Exchange on these two unprivileged ports without sudo. Keep it running while
using the browser. Point the rehearsal OIDC and Conduit proposer hostnames at
127.0.0.1 in the browser host's DNS or hosts file. Set `PAID_CONFIG_DOMAIN=demo.localhost` alongside `PAID_PAPP_DOMAIN=paid.demo.localhost`.
Use the canonical `*.paid.demo.localhost` pApp URL. The config cookie stays on
`config.demo.localhost`. Open `/mining` at the config origin to fund the signed-in
account through browser faucet requests and Exchange receipts; starter credit
and manual balance credits are disabled.

`bun testing/feature12/scripts/check-mining.ts` verifies a fresh user's zero
balances, actual browser mining and exact receipt credits for every configured
environment, then approval and a paid Conduit replica read. Its SPKI and resolver
flags apply only to the local `.localhost` origin. A public origin uses normal TLS
verification. The check fails if funding calls `CreditBalance` or the paid read
fails; it does not substitute fixture funding.

Refresh the combined demo before its signed advertisements expire:

```sh
bun testing/feature12/scripts/publish-combined.ts /private/demo-publication.json
```

The JSON supplies `walletConfigFile` (a private, multi-environment Cashier config),
`directory` (the built combined frontend), `gatewayOrigin`, integer `version`,
`collection` (the ordinary app-packer publication settings), and `frontendConfig`
(the Conduit SQL functionality, mutation origin, and OIDC settings). Use real
wallets with the documented public devnet/testnet faucets enabled as needed.
The script derives the storage signing identity, publishes blocks and a retained
collection, and signs a fresh release and discovery advertisement. It prints only
public identifiers. Keep the wallet file outside Git. Local invocations can use
`NODE_EXTRA_CA_CERTS` with the provisioned local trust bundle; public invocations
use normal TLS verification.

To reuse prebuilt images on a slow connection, load a Docker image archive
into the selected Kind cluster before Flux reconciles:

```bash
bash testing/feature12/scripts/serve-combined.sh --load-images paid-combined-images.tar.gz
```

Kubernetes reuses images whose repository and tag match the deployed manifests.
The old fixture archive can supply matching images, but it does not include
every Flux demo image or the OCI Helm charts. Keep the chart registry reachable
and include any other needed images in the archive.

### Publish the combined release

Build the existing combined frontend from `examples/realworld-papp/frontend`:

```bash
PAID_COMBINED_DEMO=1 bun run build
```

Add the Conduit `config.js` described in the frontend README to `dist/`.
Include `functionality` for the Echo provider and `sql` for the Conduit
replica. Publish that directory once with `proposer/app-packer/cli.ts`, using
`papp.name` set to `Conduit`, its existing proposer key, and a higher release
version. Use one SuiNS alias for that identity. Register
`/conduit/callback` on the canonical or alias origin with the OIDC provider.

## Public devnet deployment

The Flux manifests are in the sibling `paid-demos` repository. Build the website
with the deployment's public demo URLs in the environment.

```bash
HUGO_PARAMS_ECHOURL=https://demo.sui.example.test/ \
HUGO_PARAMS_CONDUITURL=https://demo.sui.example.test/conduit/ \
  hugo --source website
```

To publish the Quickstart collection, create a directory containing
`welcome.txt` with the line `Welcome, PAID user!` and a final newline. Then
run `bun run proposer/app-packer/cli.ts config.json`. The config supplies
`directory`, `proposerKeyFile` (a private P-256 JWK outside Git),
`cashierAddress`, `cashierPrincipal`, the storage and catalog origins,
the provider and exchange principals, the Sui devnet coin environment, and
the publication prices. Choose a block retention longer than the required
minimum so S3 rounding does not put the initial upload below the promise.
The command prints the collection root and advertisement ID.

To publish a built pApp, use the same configuration with a `papp` object
containing its `name` and integer `version`. Set the pApp's host to the
returned ID under the gateway domain. Use the Cashier account's storage-host
DPoP key as the pApp proposer key so it can sign the release anchor.
A SuiNS alias can point to a separate
collection containing `manifest.json` with `name` and `proposer`.
The gateway requires the alias collection to be discoverable from its
configured bootstrap index.

Use `recursiveDiscovery: true` in the local user-server config with the public
bootstrap index as the only configured index. Configure the local user server
to listen on loopback. Both routes of the combined pApp use its HTTP URL.

## Live Conduit payment check

Install the locked dependencies in `testing/realworld`. Create a config file
containing `indexOrigin`, `replicaFunctionality`, `providerScorings`,
`proposerOrigin`, `proposerPrincipal`, and `oidcTokenFile`. The token file
contains a short-lived token for a disposable demo account outside Git.
Use advertised public Envoy endpoints for PAID. The test creates a devnet
wallet, buys points, publishes a new article, and waits for a paid replica read.

```bash
PAID_FEATURE12_E2E_CONFIG=/path/to/config.json \
  bun test testing/realworld/e2e-feature12-payments.test.ts
```

## Live SuiNS testnet check

Generate a disposable label with `openssl rand -hex 16` and register it with a
funded testnet wallet. Set its `content_hash` to the published alias collection
root. Run the live test with the bootstrap index and a private devnet Cashier
configured. [SuiNS testnet](https://testnet.suins.io)

```bash
PAID_SUINS_TESTNET_LABEL="$SUINS_TEST_LABEL" \
PAID_SUINS_TESTNET_PAPP_ID=YOUR_PAPP_ID \
PAPP_SUINS_INDICES='["https://index.example.test"]' \
PAPP_SUINS_CASHIER_ADDRESS=http://localhost:8080 \
PAPP_SUINS_CASHIER_PRINCIPAL=YOUR_CASHIER_PRINCIPAL \
  bun test ./applications/papp-gateway/src/suins-testnet.e2e.ts
```

## Live HTTPS Quickstart check

After publishing the welcome collection, create a JSON config with `url` set
to the public Kvstore raw block URL for `welcome.txt` and `proxy` set to the
public HTTPS outproxy origin. Set `interceptionCA` to the outproxy's
interception CA file. In a kind rehearsal, use `proxyCA` for the rehearsal CA
and `resolve` for a curl host override such as
`outproxy.paid-feature12.test:19445:127.0.0.1`.

```bash
PAID_QUICKSTART_E2E_CONFIG=/path/to/config.json \
  bun test testing/feature12/quickstart-live.test.ts
```

### Verify browser mining in the local Flux demo

After the launcher is ready, run `bun testing/feature12/scripts/check-mining.ts`.
It registers a fresh account with the local OIDC fixture, checks zero initial
balances, and requires real browser faucet requests, Exchange deposit and purchase,
and signed receipt redemption of the exact purchased amount. It then approves
Conduit and requires a successful paid replica read and rendered feed. It saves
the test login privately in
`~/.local/state/paid-demos/demo16/browser-user.json`. Override
`PAID_DEMOS_CONFIG_ORIGIN` and `PAID_DEMOS_BROWSER_CERT` for another local origin
or certificate. The check uses public devnet/testnet services and is a manual
demo check rather than a required CI test.
