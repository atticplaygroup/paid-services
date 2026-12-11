import { expect, test } from "bun:test"
import { generateKeyPair } from "dpop"
import { jwtVerify } from "jose"
import { createPaidVerifiedFetch } from "../../applications/ipfs/src/lib.ts"
import { pappId, proposerPrincipal } from "../../applications/papp-sdk/src/manifest.ts"
import { publishDeployedSite } from "./publish-deployed.ts"

test("website and alias publication use the produced Echo identity and retrievable content", async () => {
  const key = await generateKeyPair("ES256", { extractable: true })
  const blocks = new Map<string, Uint8Array>()
  const collections = new Map<string, any>()
  const providers: any[] = []
  const anchors: any[] = []
  let origin = ""
  const fixture = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path.endsWith("/CreateCASValue")) {
      const { key, value } = await request.json() as { key: string; value: string }
      blocks.set(key, Buffer.from(value, "base64"))
      return Response.json({})
    }
    if (path.endsWith("/RetainDAG")) {
      const { rootCid } = await request.json() as { rootCid: string }
      expect(blocks.has(rootCid)).toBe(true)
      const payload = { version: "paid.kvstore.retention.v1", cid: rootCid, serving_policy: "all_served_and_here", origins: [origin], min_valid_until: new Date(Date.now() + 86400000).toISOString() }
      return Response.json({ receipt: `fixture.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature` })
    }
    if (path.endsWith("/CreateProtectedValueAnchor")) { anchors.push(await request.json()); return Response.json({}) }
    if (path.startsWith("/v1/discovery/")) {
      const { signature } = await request.json() as { signature: string }
      const { payload } = await jwtVerify(signature, key.publicKey, { algorithms: ["ES256"] })
      if (path.endsWith("/collections")) collections.set(payload.cid as string, { ...payload, signature })
      else providers.push(payload)
      return Response.json({ id: crypto.randomUUID() })
    }
    if (path === "/sql") {
      const query = await request.json() as { sql: string; parameters: string[] }
      if (query.sql.includes("index_advertisements")) return Response.json({ columns: ["origins", "score"], rows: [[JSON.stringify([origin]), "1"]] })
      const row = collections.get(query.parameters[0])
      return Response.json({ columns: ["origins", "provider_principal", "proposer_principal", "provider_receipts", "proposer_signature", "score"], rows: row ? [[JSON.stringify(row.origins), row.provider_principal, row.proposer_principal, row.provider_receipt, row.signature, "1"]] : [] })
    }
    const data = blocks.get(path.split("/").at(-1)!)
    return new Response(data, { status: data ? 200 : 404 })
  } })
  origin = fixture.url.origin
  const principal = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
  const collection = { storage: origin, index: origin, providerPrincipal: principal, exchangePrincipals: [], coinType: "sui", coinEnvironment: "devnet" as const, blockRetentionSeconds: 2592000, minimumRetentionSeconds: 1728000, advertisementLifetimeSeconds: 3600, prices: { ingress_price: 0, duration_price: 0, egress_price: 0, read_price: 0, write_price: 0, storage_price: 0 } }
  try {
    const result = await publishDeployedSite({ collection, echoOrigin: origin, echoPrincipal: principal, gatewayOrigin: "https://paid.localhost:3003", conduitURL: "https://conduit.example.test/", hugo: process.env.HUGO }, key, fetch)
    expect(result.echoID).toBe(await pappId("Echo", result.proposer))
    expect(anchors).toHaveLength(2)
    expect(providers).toHaveLength(3)
    const read = async (root: string, path: string) => {
      const broker = await createPaidVerifiedFetch({ indices: [origin], collectionRoot: root, fetch })
      try { const response = await broker.fetch(`ipfs://${root}/${path}`); const body = await response.text(); if (!response.ok) throw new Error(`Read ${path}: ${response.status} ${body}`); return body }
      finally { await broker.stop() }
    }
    const homepage = await read(result.siteRoot, "index.html")
    expect(homepage).toContain(result.echoURL)
    expect(homepage).toContain(result.conduitURL)
    expect(await read(result.siteRoot, "docs/quickstart/index.html")).toContain("Welcome, PAID user!")
    expect(await read(result.siteRoot, "css/site.css")).toContain(".site-header")
    expect(JSON.parse(await read(result.aliasRoot, "manifest.json"))).toEqual({ name: "Echo", proposer: result.proposer })
  } finally { await fixture.stop(true) }
}, 30000)
