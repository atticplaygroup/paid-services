import { expect, test } from "bun:test"
import { createGateway } from "./server.ts"
import { suiAliasFromEnvironment } from "./suins.ts"

test("a disposable SuiNS testnet name opens its pApp through paid discovery", async () => {
  const label = process.env.PAID_SUINS_TESTNET_LABEL
  const expected = process.env.PAID_SUINS_TESTNET_PAPP_ID
  if (!label || !/^[a-f0-9]{32}$/.test(label) || !expected) {
    throw new Error("Provide a random 32-character lowercase hex testnet label and its expected pApp ID")
  }
  const domain = "sui.localhost"
  const gateway = createGateway({
    gateway: "paid.localhost",
    worker: "",
    suiAlias: suiAliasFromEnvironment({ ...process.env, PAPP_SUINS_DOMAIN: domain, PAPP_SUINS_NETWORK: "testnet" }),
  })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: gateway })
  try {
    const path = "/article/test?tab=comments"
    const response = await fetch(new URL(path, server.url), {
      headers: { host: `${label}.${domain}:${server.port}` },
      redirect: "manual",
    })
    expect(response.status).toBe(302)
    expect(new URL(response.headers.get("location")!, server.url).href).toBe(`http://${expected}.paid.localhost:${server.port}${path}`)
    expect(response.headers.get("cache-control")).toBe("no-store")
  } finally {
    await server.stop(true)
  }
}, 30_000)
