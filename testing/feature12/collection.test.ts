import { expect, test } from "bun:test"
import { publishCollection } from "../../proposer/app-packer/collection.ts"
import { createPaidVerifiedFetch } from "../../applications/ipfs/src/lib.ts"
import { proposerPrincipal } from "../../applications/papp-sdk/src/manifest.ts"
import { behaviorID, discoveryBehaviors } from "../../applications/router/src/discovery.ts"

test("publishes the welcome collection and reads it starting at the meta index", async () => {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const principal = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
  const welcome = "Welcome, PAID user!\n"
  const blocks = new Map<string, Uint8Array>()
  let requestedRoot = ""
  let advertisement: Record<string, unknown> | undefined
  let proposerSignature = ""
  const list = (values: string[]) => JSON.stringify(values)
  const catalog = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/v1/discovery/collections") {
        const { signature } = await request.json() as { signature: string }
        proposerSignature = signature
        const [header, payload, proof] = signature.split(".")
        const { jwk } = JSON.parse(Buffer.from(header, "base64url").toString())
        const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"])
        expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(proof, "base64url"), new TextEncoder().encode(`${header}.${payload}`))).toBe(true)
        advertisement = JSON.parse(Buffer.from(payload, "base64url").toString())
        expect(advertisement?.proposer_principal).toBe(principal)
        return Response.json({ id: "welcome-advertisement" })
      }
      const query = await request.json() as { sql: string; parameters: string[] }
      expect(query.sql).toContain("FROM kvstore_advertisements")
      expect(query.parameters).toEqual([requestedRoot, await behaviorID(discoveryBehaviors.kvstore), "1"])
      return Response.json({
        columns: ["origins", "provider_principal", "proposer_principal", "provider_receipts", "proposer_signature", "score"],
        rows: [[list(advertisement?.origins as string[]), principal, principal, advertisement?.provider_receipt, proposerSignature, "1"]],
      })
    },
  })
  const storage = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path.endsWith("/CreateCASValue")) {
        const block = await request.json() as { key: string; ttl: string; value: string }
        expect(block.ttl).toBe("2592000s")
        blocks.set(block.key, Buffer.from(block.value, "base64"))
        return Response.json({ name: block.key, ttl: block.ttl })
      }
      if (path.endsWith("/RetainDAG")) {
        const body = await request.json() as { rootCid: string; minimumRetention: string }
        expect(body.minimumRetention).toBe("1728000s")
        expect(blocks.has(body.rootCid)).toBe(true)
        requestedRoot = body.rootCid
        const claim = {
          version: "paid.kvstore.retention.v1", cid: requestedRoot, serving_policy: "all_served_and_here",
          origins: [storage.url.origin], min_valid_until: new Date(Date.now() + 20 * 86400_000).toISOString(),
        }
        return Response.json({ receipt: `fixture.${Buffer.from(JSON.stringify(claim)).toString("base64url")}.signature` })
      }
      const block = blocks.get(path.split("/").at(-1)!)
      return new Response(block, { status: block ? 200 : 404 })
    },
  })
  const meta = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const query = await request.json() as { sql: string; parameters: string[] }
      expect(query.sql).toContain("FROM index_advertisements")
      const contract = await behaviorID(discoveryBehaviors.kvstoreIndex)
      expect(query.parameters).toEqual([contract, contract, "1"])
      return Response.json({ columns: ["origins", "score"], rows: [[list([catalog.url.origin]), "1"]] })
    },
  })
  try {
    const publication = await publishCollection({ "welcome.txt": new TextEncoder().encode(welcome) }, {
      storage: storage.url.origin, index: catalog.url.origin, providerPrincipal: principal, exchangePrincipals: [],
      coinType: "sui", coinEnvironment: "devnet", blockRetentionSeconds: 2592000, minimumRetentionSeconds: 1728000,
      advertisementLifetimeSeconds: 3600,
      prices: { ingress_price: 1, duration_price: 1, egress_price: 1, read_price: 1, write_price: 1, storage_price: 1 },
    }, key, fetch)
    expect(publication.advertisementID).toBe("welcome-advertisement")
    expect(publication.rootCID).toBe(requestedRoot)
    const broker = await createPaidVerifiedFetch({ indices: [meta.url.origin], collectionRoot: publication.rootCID, fetch })
    try {
      const response = await broker.fetch(`ipfs://${publication.rootCID}/welcome.txt`)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(welcome)
    } finally {
      await broker.stop()
    }
  } finally {
    await Promise.all([meta.stop(true), catalog.stop(true), storage.stop(true)])
  }
})
