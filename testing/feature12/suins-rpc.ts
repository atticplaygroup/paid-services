import { SuiGrpcClient } from "../../applications/papp-gateway/node_modules/@mysten/sui/dist/grpc/index.mjs"
import { bcs } from "../../applications/papp-gateway/node_modules/@mysten/sui/dist/bcs/index.mjs"
import { deriveDynamicFieldID } from "../../applications/papp-gateway/node_modules/@mysten/sui/dist/utils/index.mjs"
import { suins } from "../../applications/papp-gateway/node_modules/@mysten/suins/dist/index.mjs"
import { BatchGetObjectsRequest, BatchGetObjectsResponse } from "../../applications/papp-gateway/node_modules/@mysten/sui/dist/grpc/proto/sui/rpc/v2/ledger_service.mjs"

const domain = bcs.struct("Domain", { labels: bcs.vector(bcs.string()) })
const entry = bcs.struct("Entry", { key: bcs.string(), value: bcs.string() })
const record = bcs.struct("NameRecord", {
  nft_id: bcs.Address,
  expiration_timestamp_ms: bcs.u64(),
  target_address: bcs.option(bcs.Address),
  data: bcs.struct("VecMap", { contents: bcs.vector(entry) }),
})

function frame(payload: Uint8Array, trailer = false) {
  const result = new Uint8Array(payload.length + 5)
  result[0] = trailer ? 0x80 : 0
  new DataView(result.buffer).setUint32(1, payload.length)
  result.set(payload, 5)
  return result
}

/** A read-only Sui gRPC-Web endpoint containing one disposable SuiNS record. */
export function startSuinsRpc(label: string, contentHash: string, port = 0) {
  const sdk = new SuiGrpcClient({ network: "testnet", baseUrl: "http://localhost" }).$extend(suins())
  const config = sdk.suins.config
  const name = domain.serialize({ labels: ["sui", label] }).toBytes()
  const nameType = `${config.packageIdV1}::domain::Domain`
  const objectId = deriveDynamicFieldID(config.registryTableId!, nameType, name)
  const value = record.serialize({
    nft_id: "0x0", expiration_timestamp_ms: BigInt(Date.now() + 86400000), target_address: null,
    data: { contents: [{ key: "content_hash", value: contentHash }] },
  }).toBytes()
  const content = new Uint8Array(32 + name.length + value.length)
  content.set(name, 32)
  content.set(value, 32 + name.length)
  const type = `0x2::dynamic_field::Field<${nameType},${config.packageIdV1}::name_record::NameRecord>`
  const server = Bun.serve({ port, hostname: "0.0.0.0", async fetch(request) {
    if (new URL(request.url).pathname !== "/sui.rpc.v2.LedgerService/BatchGetObjects") return new Response("Unexpected RPC", { status: 404 })
    const bytes = Buffer.from(await request.text(), "base64")
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1)
    const message = BatchGetObjectsRequest.fromBinary(bytes.subarray(5, 5 + length))
    const objects = message.requests.map(({ objectId: requested }: { objectId?: string }) => requested === objectId
      ? { result: { oneofKind: "object", object: { objectId, version: 1n, digest: "11111111111111111111111111111111", objectType: type, contents: { value: content } } } }
      : { result: { oneofKind: "error", error: { code: 5, message: "Name not found" } } })
    const response = BatchGetObjectsResponse.toBinary(BatchGetObjectsResponse.create({ objects }))
    const trailers = new TextEncoder().encode("grpc-status: 0\r\n")
    const body = Buffer.concat([frame(response), frame(trailers, true)]).toString("base64")
    return new Response(body, { headers: { "content-type": "application/grpc-web-text" } })
  } })
  return { server, objectId }
}

if (import.meta.main) {
  const label = process.env.SUINS_FIXTURE_LABEL
  const root = process.env.SUINS_FIXTURE_CONTENT_HASH
  const port = Number(process.env.PORT ?? "8080")
  if (!label || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(label) || !root || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("SuiNS fixture requires a DNS label, content hash, and valid port")
  }
  const { server } = startSuinsRpc(label, root, port)
  console.log(`SuiNS gRPC fixture listening on ${server.port}`)
}
