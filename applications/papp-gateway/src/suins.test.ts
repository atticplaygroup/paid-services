import { expect, test } from "bun:test"
import { packFiles } from "../../ipfs/src/pack.ts"
import { pappId, proposerPrincipal } from "../../papp-sdk/src/manifest.ts"
import { createGateway } from "./server.ts"
import { createSuiAliasResolver, readSuiAliasManifest } from "./suins.ts"
import { CID } from "multiformats/cid"
import { sha256 } from "multiformats/hashes/sha2"

test("SuiNS gateway discovers the manifest collection and redirects to the canonical pApp origin", async () => {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const proposer = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
  const name = "alias integration"
  const packed = await packFiles({
    "manifest.json": new TextEncoder().encode(JSON.stringify({ name, proposer })),
  })

  const meta = "https://meta.test"
  const index = "https://collection-index.test"
  const storage = "https://storage.test"
  const discoveryCalls: string[] = []
  const paidFetch = (async (input, init) => {
    const url = new URL(String(input))
    if (url.origin === meta) {
      discoveryCalls.push(url.href)
      expect(JSON.parse(String(init?.body)).sql).toContain("index_advertisements")
      return Response.json({ columns: ["origins", "score"], rows: [[JSON.stringify([index]), "1"]] })
    }
    if (url.origin === index) {
      discoveryCalls.push(url.href)
      const query = JSON.parse(String(init?.body))
      expect(query.sql).toContain("kvstore_advertisements")
      expect(query.parameters[0]).toBe(packed.root.toString())
      return Response.json({
        columns: ["origins", "provider_principal", "proposer_principal", "provider_receipts", "proposer_signature", "score"],
        rows: [[JSON.stringify([storage]), proposer, proposer, "provider-receipt", "proposer-signature", "1"]],
      })
    }
    expect(url.origin).toBe(storage)
    const bytes = packed.blocks.get(url.pathname.split("/").at(-1)!)
    return new Response(bytes, { status: bytes ? 200 : 404 })
  }) as typeof fetch

  const alias = createSuiAliasResolver({
    domain: "sui.localhost",
    async readName(requested) {
      if (requested === "expired.sui") return { contentHash: packed.root.toString(), expirationTimestampMs: 1 }
      if (requested !== "random.sui") return null
      return { contentHash: packed.root.toString(), expirationTimestampMs: Date.now() + 30000 }
    },
    readManifest: (root, signal) => readSuiAliasManifest(root, [meta], paidFetch, signal),
  })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createGateway({ gateway: "paid.localhost", worker: "", suiAlias: alias }) })
  try {
    const response = await fetch(new URL("/article/42?tab=comments", server.url), { headers: { host: `random.sui.localhost:${server.port}` }, redirect: "manual" })
    const id = await pappId(name, proposer)
    expect(response.status).toBe(302)
    expect(new URL(response.headers.get("location")!, `http://random.sui.localhost:${server.port}`).href).toBe(`http://${id}.paid.localhost:${server.port}/article/42?tab=comments`)
    // The same HTTP backend response must preserve HTTPS when TLS terminates upstream.
    expect(new URL(response.headers.get("location")!, `https://random.sui.localhost:${server.port}`).href).toBe(`https://${id}.paid.localhost:${server.port}/article/42?tab=comments`)
    expect(discoveryCalls.slice(0, 2)).toEqual([meta + "/sql", index + "/sql"])
    const expired = await fetch(server.url, { headers: { host: `expired.sui.localhost:${server.port}` }, redirect: "manual" })
    expect(expired.status).toBe(404)
  } finally {
    await server.stop(true)
  }
})

test("SuiNS rejects unavailable and malformed aliases and rereads updated manifests", async () => {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const proposer = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
  const manifest = { name: "updated-alias", proposer }
  const first = await packFiles({ "manifest.json": new TextEncoder().encode(JSON.stringify(manifest)), "version.txt": new TextEncoder().encode("one") })
  const second = await packFiles({ "manifest.json": new TextEncoder().encode(JSON.stringify(manifest)), "version.txt": new TextEncoder().encode("two") })
  const malformed = await packFiles({ "manifest.json": new TextEncoder().encode('{"name":"incomplete"}') })
  const badPrincipal = await packFiles({ "manifest.json": new TextEncoder().encode('{"name":"x","proposer":"not-a-cid"}') })
  const raw = CID.createV1(0x55, await sha256.digest(new TextEncoder().encode("raw"))).toString()
  let current = first.root.toString(), reads = 0
  const alias = createSuiAliasResolver({
    domain: "sui.example.com",
    async readName(name) {
      if (name === "unknown.sui") return null
      if (name === "expired.sui") return { contentHash: current, expirationTimestampMs: 1 }
      if (name === "empty.sui") return { expirationTimestampMs: Date.now() + 60000 }
      if (name === "raw.sui") return { contentHash: raw, expirationTimestampMs: Date.now() + 60000 }
      return { contentHash: current, expirationTimestampMs: Date.now() + 60000 }
    },
    async readManifest(root) {
      reads++
      if (root === first.root.toString() || root === second.root.toString()) return manifest
      if (root === malformed.root.toString()) return { name: "incomplete" }
      if (root === badPrincipal.root.toString()) return { name: "x", proposer: "not-a-cid" }
      return null
    },
  })
  const app = createGateway({ gateway: "paid.example.com", worker: "", suiAlias: alias })
  const request = (name: string, method = "GET") => app(new Request(`https://${name}.sui.example.com/path?query=1`, { method }))
  for (const name of ["unknown", "expired", "empty"]) expect((await request(name)).status).toBe(404)
  expect(reads).toBe(0)
  expect((await request("bad_label")).status).toBe(404)
  expect((await request("known", "POST")).status).toBe(405)
  expect((await request("raw")).status).toBe(502)
  const id = await pappId(manifest.name, proposer)
  const firstResponse = await request("known")
  expect(new URL(firstResponse.headers.get("location")!, "https://known.sui.example.com").href).toBe(`https://${id}.paid.example.com/path?query=1`)
  current = second.root.toString()
  const secondResponse = await request("known")
  expect(secondResponse.headers.get("location")).toBe(firstResponse.headers.get("location"))
  expect(reads).toBe(2)
  current = (await packFiles({ "missing.txt": new TextEncoder().encode("no manifest") })).root.toString()
  expect((await request("known")).status).toBe(502)
  current = malformed.root.toString()
  expect((await request("known")).status).toBe(502)
  current = badPrincipal.root.toString()
  expect((await request("known")).status).toBe(502)
})
