import { CID } from "multiformats/cid"
import { sha256 } from "multiformats/hashes/sha2"
import { buildGatewayWorker, createGateway } from "../../applications/papp-gateway/src/server.ts"
import { createUserServer } from "../fixtures/legacy-user-server.ts"
import { pappId, proposerPrincipal } from "../../applications/papp-sdk/src/manifest.ts"
import { releaseTag, signReleaseVariant } from "../../applications/papp-sdk/src/variant.ts"
import { DirectAccessTokenProvider } from "../../applications/client-auth/src/lib.ts"
import { packFiles } from "../../applications/ipfs/src/pack.ts"
import { packFrontend } from "../../proposer/app-packer/index.ts"
import { signManifest } from "../../proposer/app-packer/papp.ts"
import { behaviorID, discoveryBehaviors } from "../../applications/router/src/discovery.ts"
import echoApp from "../../examples/echo-server/server.ts"

export async function startEchoDemo({ gatewayPort = 0, userPort = 0 } = {}) {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const proposer = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
  const id = await pappId("Echo", proposer)
  const release = {
    behavior: { name: "papp-render", maintainer: proposer, tag: "v1" },
    variant: { name: id, maintainer: proposer, tag: releaseTag() },
  }
  const service = {
    behavior: { name: "echo", maintainer: proposer, tag: "v1" },
    variant: { name: "public-echo", maintainer: proposer, tag: "v1" },
  }
  const scoring = {
    behavior: { name: "ranker", maintainer: proposer, tag: "v1" },
    variant: { name: "ingress-time", maintainer: proposer, tag: "v1" },
  }
  const frontend = new URL("../../examples/echo-server/frontend/", import.meta.url)
  const packed = await packFiles(await packFrontend(
    new URL("index.ts", frontend).pathname, { functionality: service }, await Bun.file(new URL("index.html", frontend)).text(),
  ))
  const manifest = await signManifest(key, {
    name: "Echo", proposer, functionality: release, version: 1, webpage: `ipfs://${packed.root}`,
  })
  const bytes = new TextEncoder().encode(JSON.stringify(manifest))
  const manifestCID = CID.createV1(0x55, await sha256.digest(bytes)).toString()
  const anchor = await signReleaseVariant(key, release, manifestCID)
  const previousProvider = process.env.PROVIDER_PRINCIPAL
  process.env.PROVIDER_PRINCIPAL = proposer
  let proof = ""
  const echo = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    proof = request.headers.get("authorization") ?? ""
    return echoApp.fetch(request)
  } })
  const storage = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path.endsWith("/GetProtectedValueAnchor")) return Response.json({ anchor })
    const cid = path.split("/").at(-1)!
    const body = cid === manifestCID ? bytes : packed.blocks.get(cid)
    return new Response(body, { status: body ? 200 : 404 })
  } })
  const provider = (origin: string) => ({ origin, principal: proposer, expireTime: new Date(Date.now() + 86400000).toISOString() })
  const catalog = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname === "/sql") {
      const query = await request.json() as { sql: string; parameters: string[] }
      if (query.sql.includes("kvstore_advertisements")) {
        if (query.parameters[0] !== packed.root.toString()) return new Response(null, { status: 404 })
        return Response.json({
          columns: ["origins", "provider_principal", "proposer_principal", "provider_receipts", "proposer_signature", "score"],
          rows: [[JSON.stringify([storage.url.origin]), proposer, proposer, "receipt", "signature", "1"]],
        })
      }
      return Response.json({ columns: ["advertisement"], rows: [[JSON.stringify({ functionality: release, providers: [provider(storage.url.origin)] })]] })
    }
    const search = await request.json() as { functionality: typeof service }
    if (search.functionality?.variant?.name !== service.variant.name) return Response.json({ providerAdvertisements: [] })
    return Response.json({ providerAdvertisements: [{
      functionality: service, providers: [{ ...provider(echo.url.origin), scores: [{ scoringFunctionality: scoring, score: 1 }] }],
    }] })
  } })
  const meta = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const query = await request.json() as { sql: string; parameters: string[] }
    if (!query.sql.includes("index_advertisements")) return new Response(null, { status: 400 })
    if (![
      await behaviorID(discoveryBehaviors.providerIndex), await behaviorID(discoveryBehaviors.kvstoreIndex),
    ].includes(query.parameters[0])) return new Response(null, { status: 404 })
    return Response.json({ columns: ["origins", "score"], rows: [[JSON.stringify([catalog.url.origin]), "1"]] })
  } })
  const user = createUserServer({
    database: ":memory:", config: { indices: [meta.url.origin], recursiveDiscovery: true, dailyBudget: "100000", providerScorings: [scoring] },
    tokenProvider: async () => new DirectAccessTokenProvider(key),
  })
  const local = Bun.serve({ hostname: "127.0.0.1", port: userPort, fetch: user.fetch })
  const worker = await buildGatewayWorker()
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: gatewayPort, fetch: createGateway({ gateway: "paid.localhost", worker }) })
  return {
    url: `http://${id}.paid.localhost:${gateway.port}/`,
    userServer: `http://localhost:${local.port}`,
    proposer,
    get proof() { return proof },
    async close() {
      await Promise.all([gateway, local, meta, catalog, storage, echo].map(server => server.stop(true)))
      user.close()
      if (previousProvider === undefined) delete process.env.PROVIDER_PRINCIPAL
      else process.env.PROVIDER_PRINCIPAL = previousProvider
    },
  }
}

if (import.meta.main) {
  const demo = await startEchoDemo({
    gatewayPort: Number(process.env.PAID_ECHO_GATEWAY_PORT ?? 19303),
    userPort: Number(process.env.PAID_ECHO_USER_PORT ?? 19081),
  })
  console.log(`Demo ready. Open ${demo.url}
User server address: ${demo.userServer}`)
}
