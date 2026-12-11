import { expect, test } from "bun:test"
import { SuiGrpcClient } from "../../applications/papp-gateway/node_modules/@mysten/sui/dist/grpc/index.mjs"
import { suins } from "../../applications/papp-gateway/node_modules/@mysten/suins/dist/index.mjs"
import { startSuinsRpc } from "./suins-rpc.ts"
import { packFiles } from "../../applications/ipfs/src/pack.ts"
import { pappId, proposerPrincipal } from "../../applications/papp-sdk/src/manifest.ts"
import { createGateway } from "../../applications/papp-gateway/src/server.ts"
import { suiAliasFromEnvironment } from "../../applications/papp-gateway/src/suins.ts"
import { generateKeyPair, generateProof } from "dpop"
import { jwtVerify } from "jose"

test("the Sui SDK reads the published alias record from the local gRPC fixture", async () => {
  const root = "bafybeigdyrzt2sfp7udm7hu76uh7y26nf3gq6rgqqrkgrl5vk7pgjiipxi"
  const fixture = startSuinsRpc("paid-test", root)
  try {
    const sdk = new SuiGrpcClient({ network: "testnet", baseUrl: `http://127.0.0.1:${fixture.server.port}` }).$extend(suins())
    const record = await sdk.suins.getNameRecord("paid-test.sui")
    expect(record?.contentHash).toBe(root)
    expect(record?.expirationTimestampMs).toBeGreaterThan(Date.now())
    await expect(sdk.suins.getNameRecord("another.sui")).rejects.toMatchObject({ reason: "notFound" })
  } finally {
    await fixture.server.stop(true)
  }
}, 30000)

test("the standalone SuiNS fixture serves its configured job record", async () => {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = reservation.port!
  reservation.stop()
  const root = "bafybeigdyrzt2sfp7udm7hu76uh7y26nf3gq6rgqqrkgrl5vk7pgjiipxi"
  const child = Bun.spawn([process.execPath, "testing/feature12/suins-rpc.ts"], {
    env: { ...process.env, PORT: String(port), SUINS_FIXTURE_LABEL: "job-alias", SUINS_FIXTURE_CONTENT_HASH: root },
    stdout: "ignore", stderr: "pipe",
  })
  try {
    const sdk = new SuiGrpcClient({ network: "testnet", baseUrl: `http://127.0.0.1:${port}` }).$extend(suins())
    let ready = false
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await fetch(`http://127.0.0.1:${port}/`); ready = true; break } catch { await Bun.sleep(50) }
    }
    if (!ready) throw new Error("Standalone SuiNS fixture did not start")
    expect((await sdk.suins.getNameRecord("job-alias.sui"))?.contentHash).toBe(root)
  } finally {
    child.kill()
    await child.exited
  }
}, 30000)

test("the configured gateway resolves the SDK record and retrieves its manifest with Cashier proofs", async () => {
  const key = await generateKeyPair("ES256", { extractable: true })
  const proposer = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
  const name = "SDK alias"
  const packed = await packFiles({ "manifest.json": new TextEncoder().encode(JSON.stringify({ name, proposer })) })
  const rpc = startSuinsRpc("paid-test", packed.root.toString())
  const calls: string[] = []
  const queries = new Set<string>()
  let cashierOrigin = ""
  const catalog = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/cashier.v1.CashierService/GetAccessToken") {
      const { htu, htm } = await request.json() as { htu: string; htm: string }
      expect(request.headers.get("x-user-id")).toBe(proposer)
      return Response.json({ accessToken: await generateProof(key, htu, htm) })
    }
    const authorization = request.headers.get("authorization") ?? ""
    expect(authorization).toMatch(/^Bearer ey/)
    const { payload } = await jwtVerify(authorization.slice(7), key.publicKey, { algorithms: ["ES256"] })
    expect(payload.htu).toBe(request.url.split("?")[0])
    expect(payload.htm).toBe(request.method)
    calls.push(path)
    if (path === "/sql") {
      const query = await request.json() as { sql: string; parameters: string[] }
      if (query.sql.includes("index_advertisements")) {
        queries.add("meta")
        return Response.json({ columns: ["origins", "score"], rows: [[JSON.stringify([cashierOrigin]), "1"]] })
      }
      expect(query.sql).toContain("kvstore_advertisements")
      queries.add("collection")
      expect(query.parameters[0]).toBe(packed.root.toString())
      return Response.json({ columns: ["origins", "provider_principal", "proposer_principal", "provider_receipts", "proposer_signature", "score"], rows: [[JSON.stringify([cashierOrigin]), proposer, proposer, "receipt", "signature", "1"]] })
    }
    const bytes = packed.blocks.get(path.split("/").at(-1)!)
    return new Response(bytes, { status: bytes ? 200 : 404 })
  } })
  cashierOrigin = catalog.url.origin
  const alias = suiAliasFromEnvironment({ PAPP_SUINS_DOMAIN: "sui.localhost", PAPP_SUINS_NETWORK: "testnet", PAPP_SUINS_RPC_URL: rpc.server.url.href, PAPP_SUINS_INDICES: JSON.stringify([cashierOrigin]), PAPP_SUINS_CASHIER_ADDRESS: cashierOrigin, PAPP_SUINS_CASHIER_PRINCIPAL: proposer })!
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createGateway({ gateway: "paid.localhost", worker: "", suiAlias: alias }) })
  try {
    const response = await fetch(new URL("/article?tab=1", gateway.url), { headers: { host: `paid-test.sui.localhost:${gateway.port}` }, redirect: "manual" })
    expect(response.status).toBe(302)
    expect(new URL(response.headers.get("location")!, gateway.url).href).toBe(`http://${await pappId(name, proposer)}.paid.localhost:${gateway.port}/article?tab=1`)
    expect(queries).toEqual(new Set(["meta", "collection"]))
    expect(calls.some(path => path.includes("/user/public/value/"))).toBe(true)
    const unknown = await fetch(gateway.url, { headers: { host: `unknown.sui.localhost:${gateway.port}` }, redirect: "manual" })
    expect(unknown.status).toBe(404)
  } finally {
    await gateway.stop(true)
    await catalog.stop(true)
    await rpc.server.stop(true)
  }
}, 30000)
