# pApps and the user server

> [!WARNING] Agent generated docs
>
> This section is agent-generated and not reviewed. Only use it as a reference. Don't trust it. Your agent may read the code and generate better.

A pApp is an ordinary frontend served from a verified UnixFS directory on
`https://<papp-id>.<gateway>`. Its stable identity is a CIDv1 using the JSON codec
and SHA-256 of `JSON.stringify([name, proposer])`. Releases keep that identity,
origin, storage, and configured budgets. The gateway origin is trusted to install
the service worker correctly. App content and signed manifests are verified
before execution. Updates may mix assets across releases; version pinning is not supported.

A pApp uses ordinary `fetch`; its worker wraps the SDK. Optional helpers in
`applications/papp-sdk/src/browser.ts`, including
`paidFetch(functionality, path, init)`, send ordinary requests to
`https://paid.invalid` with `X-PAID-Functionality`. `getDailyBudget()` returns
`{ dailyBudget, spent, remaining }` as decimal strings. `navigate(pappId)` invokes
the rendering functionality and navigates to the verified target origin.
`X-PAID-Retry: true` permits retrying read-only SQL POSTs; writes should use false.
Traditional OIDC mutations go directly to the proposer URL pinned by the app.

The worker installs before application code loads. With a hosted user server,
the gateway checks the user's session and sends them to sign in or approve the
pApp when needed. The user server stores approvals by account and exact pApp
origin. The worker sends paid requests, including IPFS block reads, through
`/outproxy`; the user server obtains the URL/method-bound provider proof and
forwards the request. Provider targets resolving to private addresses are blocked.
No wallet or private PAID client key is sent to the application.

Release discovery runs in the worker. It queries the user's indices for the app
ID and selects the highest timestamp variant tag across the indices. It fetches
and verifies the proposer's KvStore variant anchor at
`papp/variants/<papp-id>/<tag>`, then retrieves the signed manifest using the
anchor's CID and verifies its content hash, signature, functionality, and app identity. The
gateway needs no app registry or release directory. Initial index discovery is
charged to the app's discovery profile before its proposer is known; manifest
reads use the advertised proposer and application requests use the verified
proposer. All these profiles share the app's spending limit.

## Use the SDK directly

For an application that manages its own PAID access, import `createPaidClient`
from `applications/papp-sdk/src/lib.ts`. Supply the routing configuration and
an `AccessTokenProvider` (for example `CashierAccessTokenProvider`) or a client
key pair. The caller owns credential storage and funding.

```ts
const client = createPaidClient({ indices, providerScorings }, tokenProvider)
const response = await client.fetch("https://paid.invalid/sql", {
  functionality: sqlFunctionality,
  method: "POST",
  routerRetry: true, // Only for a read-only query.
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ sql: "SELECT title FROM articles", parameters: [] }),
})
```

The SDK discovers and ranks providers, then obtains authorization bound to the
selected provider URL and method. `client.conventionalFetch` pays for discovery
but preserves the operation's original authorization, such as an OIDC token.
For that path, supply `acceptProvider` to verify the intended proposer before
sending credentials; `verifyProposer(provider, advertisement, principal)` verifies
the advertisement's signature and provider membership. Disable retries for writes.
An optional transport argument lets adapters use a user-server outproxy.

The service worker uses this same client with user-server credentials and
transport. Application SQL mapping, login and mutation payloads belong to the
application.

## Run the user server

Deploy `charts/papp-gateway` with `userServer.enabled=true`, a public
`userServer.origin`, an OIDC issuer and client ID, and a Kubernetes Secret
named by `userServer.secretName`. The Secret must contain `mysql-url` and a
random `session-secret` of at least 32 bytes; it may contain
`oidc-client-secret`. Configure a cashier Secret via `userServer.cashierSecret`
with its `config.json` (see [cashier](cashier.md)). Configure persistent MySQL
separately. Settings, approvals, profiles and provider credit purchases are
stored per OIDC issuer and subject in MySQL.

Enable `userServer.meterEnabled` for the included meter, or configure both
`userServer.meterAccountUrl` and `userServer.meterDeductionUrl` for an existing
meter. For local use without metering, explicitly set `userServer.meterDisabled`.
The included meter uses a persistent Redis-compatible store for balances and
prices; user settings and approvals stay in MySQL. Set meter prices for the
deployment in `meter.priceSeed.entries`.

The configuration page edits routing and the total daily budget and manages
approved pApps and their relative budget weights. Provider credit purchases
count toward the daily budget; meter charges are separate. Budgets reset at UTC
midnight. Concurrent requests can affect budget precision. `/token` is disabled
by default; `userServer.allowDebugToken` enables it for debugging only, and its
provider requests bypass user-server metering. Existing SQLite state can be imported once
using `applications/papp-gateway/src/user-server/import-sqlite.ts` with an explicitly chosen
OIDC issuer and subject.

For a WebSocket, connect to `wss://<user-server>/ws?url=<encoded-provider-url>`
from an approved pApp. The user server authenticates the browser session and
signs the provider handshake. `userServer.wsMaxSeconds` controls the connection duration limit in the Helm
chart and defaults to 10 seconds (`USER_SERVER_WS_MAX_SECONDS` outside Kubernetes).

## Publish your own app

For frontend preparation, release publishing, gateway operation, and migration
from an existing backend, follow the [proposer pApp guide](../proposer-guide/papp.md).

## Verify

`testing/realworld-papp/test.sh` runs the migrated application's UI and
pagination tests against fixtures created by `testing/realworld-papp/deploy.sh`.
It tests the traditional base app and the independent pApp: guest reads, OIDC,
article/profile/editor navigation and reloads,
settings, comments, favorites, follows/feed, and deletion. The UI scenario
runs with Kubo content first, then repeats with PAID content delivery.
The `RealWorld pApp end-to-end` workflow runs this application suite in
Chrome, Firefox, Edge, and WebKit (Safari engine coverage).
Set `PAPP_BROWSER=chrome|firefox|edge|webkit` for local runs.

Framework E2Es run independently through `testing/papp/test.sh` and the
`pApp framework end-to-end` workflow. They publish a minimal static probe
and cover service-worker bootstrap, POST/HEAD/GET, decoded media,
publications, budgets, recovery, and origin isolation. Their image and
routing/storage deployment contain no RealWorld application or fixtures.
See [the framework test guide](../../testing/papp/README.md).
