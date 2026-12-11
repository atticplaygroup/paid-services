# Demo service functionalities

The public demo uses a bootstrap meta index and a catalog. The meta index
advertises the catalog's query contracts. The catalog advertises service
providers and Kvstore collections. Clients configure the bootstrap origin.

## Index contracts

Behavior IDs are SHA-256 hashes of the UTF-8 contract names.
The discovery schema version is `1`.

| Contract | Query interface | Identifies |
| --- | --- | --- |
| `paid.meta-index.mysql` | PAID JSON `POST /sql` | Meta index endpoints |
| `paid.provider-index.connect` | `IndexService.SearchProvider` | Providers matching behavior and variant |
| `paid.kvstore-index.mysql` | PAID JSON `POST /sql` | Providers retaining a DAG-PB root |
| `paid.kvstore` | [Kvstore API](../../proto/kvstore/v1/kvstore.proto) | Stored blocks and signed retention receipts |

Publish signed advertisements with `POST /v1/discovery/indices`,
`POST /v1/discovery/providers`, or `POST /v1/discovery/collections`.
The request body holds one compact JWS in `signature`. The signing identity
owns the row. The request's PAID authentication pays the index.

## Public services

| Service | Behavior | Variant |
| --- | --- | --- |
| Sponsored Outproxy | [HTTP forwarding and CONNECT](../client-guide/outproxy.md) | Sui devnet sponsorship |
| OCI | [OCI Distribution API and signed collections](../../testing/routing/functionalities/oci/behavior/behavior.md) | Hosted repository, content and prices |
| Exchange | [Exchange RPC](../../proto/exchange/v1/exchange.proto) | Accepted payment environment and rates |
| MySQL through Envoy | [Read-only JSON SQL](../infra-guide/mysql-http.md) | pApp ID and MySQL schema |
| Echo | [Echo API](../../examples/echo-server/behavior/openapi.yaml) | Public demo provider and prices |

The replica imports signed database releases. Clients query its public SQL
gateway. Conduit writes go to its OIDC-authenticated proposer service.
