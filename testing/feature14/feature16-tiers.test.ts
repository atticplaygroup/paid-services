import { expect, test } from "bun:test"
import { generateKeyPair, generateProof } from "dpop"
import { mineAndPurchase } from "../../applications/papp-gateway/src/user-server/mining.ts"
import { providerId, thumbprintFromJwk } from "../../applications/cashier/src/identity.ts"

const deployed = process.env.FEATURE16_DEPLOYED_TEST === "1" ? test : test.skip
const tierSelection = process.env.FEATURE16_TIER_CASE === "price-change" ? test.skip : deployed
const origin = "http://203.0.113.10:8080"
const internalAccount = "http://provider-meter-account.feature14-provider.svc.cluster.local:8080/account.v1.AccountService/"
const initial = 800_000_000n
const tiers = [3, 2, 1] as const
const names = ["devnet", "testnet", "mainnet"] as const

// Devnet/testnet success funding uses shipped code with no injected dependencies.
async function fundRealTiers(call: (method: string, body: object) => Promise<any>, principal: string) {
  const audience = process.env.FEATURE16_PROVIDER_AUDIENCE
  if (!audience) throw new Error("Missing deployed provider audience")
  const Redis = (await import("ioredis")).default
  const redis = new Redis("redis://provider-meter-redis.feature14-provider.svc.cluster.local:6379")
  try {
    for (const environment of [3, 2]) expect(BigInt(await redis.get(`u:${principal}:1:${environment}`) ?? "0")).toBe(0n)
  } finally { redis.disconnect() }
  for (const environment of ["devnet", "testnet"] as const) {
    const env = { environment, faucetUrl: `https://faucet.${environment}.sui.io`, rpcUrl: `https://fullnode.${environment}.sui.io`, exchangeUrl: "http://203.0.113.11:8080", depositAmount: String(initial), buyAmount: String(initial), threshold: "0" }
    const receipt = await mineAndPurchase({ audience, environments: [env] }, env, AbortSignal.timeout(240000), message => console.log(`${environment}: ${message}`))
    expect(receipt.length).toBeGreaterThan(0)
    await call("DepositOrCreateAccount", { jwt: receipt })
    expect(BigInt((await call("GetBalance", { coinType: 1, coinEnvironment: environment === "devnet" ? 3 : 2 })).balance)).toBe(initial)
  }
}

// One fresh principal holds all three tiers; each request has a separate ID.
tierSelection("deployed provider selects tiers and settles only the selected balance", async () => {
  const prices = await fetch(origin + "/.well-known/paid-prices.json").then(r => r.json()) as { prices: Array<{ service: string; coinEnvironment: number; unitPrices: Record<string, number> }> }
  for (const environment of tiers) {
    const record = prices.prices.find(item => item.service === "p:echo" && item.coinEnvironment === environment)
    expect(record?.unitPrices.METER_TYPE_EGRESS_BYTES).toBe(1)
  }
  const counterKey = await generateKeyPair("ES256", { extractable: true })
  const counter = async () => {
    const url = origin + "/__test/upgrades"
    const response = await fetch(url, { headers: { authorization: `Bearer ${await generateProof(counterKey, url, "GET")}`, "x-request-id": crypto.randomUUID() } })
    if (!response.ok) throw new Error(`counter returned ${response.status}`)
    return (await response.json() as { requests: number }).requests
  }
  {
    const key = await generateKeyPair("ES256", { extractable: true })
    const principal = providerId(thumbprintFromJwk(await crypto.subtle.exportKey("jwk", key.publicKey)))
    const call = async (path: string, body: object) => {
      if (path === "CreditBalance") throw new Error("Direct credit is forbidden in the real funding matrix")
      const url = origin + "/account.v1.AccountService/" + path
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-request-id": crypto.randomUUID(), authorization: `Bearer ${await generateProof(key, url, "POST")}` }, body: JSON.stringify(body) })
      if (!response.ok) throw new Error(`${path} returned ${response.status}: ${await response.text()}`)
      return response.json() as Promise<any>
    }
    await fundRealTiers(call, principal)
    const lowerBalances = await Promise.all([3, 2].map(async coinEnvironment => (await call("GetBalance", { coinType: 1, coinEnvironment })).balance))
    const Redis = (await import("ioredis")).default
    const redis = new Redis("redis://provider-meter-redis.feature14-provider.svc.cluster.local:6379")
    try {
      // Human-authorized mainnet-only fixture; never write lower-tier keys.
      await redis.set(`u:${principal}:1:1`, String(initial))
    } finally { redis.disconnect() }
    expect(await Promise.all([3, 2].map(async coinEnvironment => (await call("GetBalance", { coinType: 1, coinEnvironment })).balance))).toEqual(lowerBalances)
    for (const selected of [0, 1, 2, -1]) {
      const starting = new Map<number, bigint>()
      for (const environment of tiers) starting.set(environment, BigInt((await call("GetBalance", { coinType: 1, coinEnvironment: environment })).balance))
      const balance = async (environment: number) => BigInt((await call("GetBalance", { coinType: 1, coinEnvironment: environment })).balance)
      const condition: Record<string, unknown> = { coinType: 1 }
      names.forEach((name, index) => {
        condition[name] = { enabled: selected !== -1 || index !== 2, priceConditions: [{ meterType: "METER_TYPE_EGRESS_BYTES", upperCap: index < (selected === -1 ? 2 : selected) ? "0" : "1" }] }
      })
      const requestId = crypto.randomUUID()
      const before = await counter()
      const url = origin + "/value"
      const response = await fetch(url, { headers: { authorization: `Bearer ${await generateProof(key, url, "GET")}`, "x-request-id": requestId, "x-external-request-id": requestId, "x-paid-price-condition": JSON.stringify(condition) } })
      if (selected === -1) {
        expect(response.status).toBe(403)
        expect(await counter()).toBe(before)
        for (const environment of tiers) expect(await balance(environment)).toBe(starting.get(environment))
        continue
      }
      expect(response.status).toBe(200)
      const observation = await response.json() as { coinEnvironment: string; requestId: string; principal: string }
      expect(observation.coinEnvironment).toBe(String(tiers[selected]))
      expect(observation.requestId).toBe(requestId)
      expect(await counter()).toBe(before + 1)
      let amount = 0n
      for (let attempt = 0; attempt < 100; attempt++) {
        const feedback = await fetch(internalAccount + "GetMeterFeedback", { method: "POST", headers: { "content-type": "application/json", "x-user-id": observation.principal, "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ externalRequestId: requestId }) }).then(r => r.json()) as { feedback?: { coinEnvironment: number; totalPrice: string } }
        amount = BigInt(feedback.feedback?.totalPrice ?? 0)
        if (amount > 0n) {
          expect(feedback.feedback?.coinEnvironment).toBe(tiers[selected])
          break
        }
        await Bun.sleep(200)
      }
      expect(amount).toBeGreaterThan(0n)
      for (const environment of tiers) expect(await balance(environment)).toBe(starting.get(environment)! - (environment === tiers[selected] ? amount : 0n))
    }
  }
}, 900000)

deployed("price changes after admission settle at the new price in the original tier", async () => {
  const Redis = (await import("ioredis")).default
  const redis = new Redis("redis://provider-meter-redis.feature14-provider.svc.cluster.local:6379")
  const key = await generateKeyPair("ES256", { extractable: true })
  const principal = providerId(thumbprintFromJwk(await crypto.subtle.exportKey("jwk", key.publicKey)))
  const call = async (method: string, body: object) => {
    const url = origin + "/account.v1.AccountService/" + method
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-request-id": crypto.randomUUID(), authorization: `Bearer ${await generateProof(key, url, "POST")}` }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`${method} returned ${response.status}: ${await response.text()}`)
    return response.json() as Promise<any>
  }
  const condition = JSON.stringify({ coinType: 1, devnet: { enabled: true, priceConditions: [{ meterType: "METER_TYPE_INGRESS_BYTES", upperCap: "1" }] }, testnet: { enabled: true, priceConditions: [{ meterType: "METER_TYPE_INGRESS_BYTES", useMarketPrice: true }, { meterType: "METER_TYPE_EGRESS_BYTES", useMarketPrice: true }] } })
  const accountBalance = async (environment: number) => BigInt((await call("GetBalance", { coinType: 1, coinEnvironment: environment })).balance)
  const feedback = async (principal: string, id: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await fetch(internalAccount + "GetMeterFeedback", { method: "POST", headers: { "content-type": "application/json", "x-user-id": principal, "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ externalRequestId: id }) }).then(r => r.json()) as { feedback?: { coinEnvironment: number; totalPrice: string } }
      if (BigInt(result.feedback?.totalPrice ?? 0) > 0n) return result.feedback!
      await Bun.sleep(200)
    }
    throw new Error(`feedback timed out for ${id}`)
  }
  const request = async (path: string, id: string) => {
    const url = origin + path
    return fetch(url, { headers: { authorization: `Bearer ${await generateProof(key, url, "GET")}`, "x-request-id": id, "x-external-request-id": id, "x-paid-price-condition": condition } })
  }
  const control = "http://provider-echo.feature14-provider.svc.cluster.local:3000"
  const waitForAdmission = async (id: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await fetch(control + "/__test/held").then(r => r.json()) as { requestIds: string[] }
      if (state.requestIds.includes(id)) return
      await Bun.sleep(100)
    }
    throw new Error(`request ${id} was not admitted`)
  }
  const release = async (id: string) => {
    const response = await fetch(control + "/__test/release?requestId=" + encodeURIComponent(id))
    expect(response.status).toBe(204)
  }
  try {
    // Equal-size requests provide a fixed ingress charge; Envoy response
    // headers include timing values whose lengths can vary.
    await redis.hset("p:echo:1:3", "METER_TYPE_INGRESS_BYTES", "1", "METER_TYPE_EGRESS_BYTES", "0")
    await fundRealTiers(call, principal)
    const baselineID = crypto.randomUUID()
    const baselinePending = request("/hold", baselineID)
    await waitForAdmission(baselineID)
    await release(baselineID)
    const baselineResponse = await baselinePending
    expect(baselineResponse.status).toBe(200)
    const baseline = await baselineResponse.json() as { principal: string; coinEnvironment: string }
    expect(baseline.coinEnvironment).toBe("3")
    const baselineFeedback = await feedback(baseline.principal, baselineID)
    const before = await accountBalance(3)
    const heldID = crypto.randomUUID()
    const pending = request("/hold", heldID)
    await waitForAdmission(heldID)
    await redis.hset("p:echo:1:3", "METER_TYPE_INGRESS_BYTES", "2")
    await release(heldID)
    const response = await pending
    expect(response.status).toBe(200)
    const observation = await response.json() as { principal: string; coinEnvironment: string }
    expect(observation.coinEnvironment).toBe("3")
    const result = await feedback(observation.principal, heldID)
    expect(result.coinEnvironment).toBe(3)
    expect(BigInt(result.totalPrice)).toBe(2n * BigInt(baselineFeedback.totalPrice))
    expect(await accountBalance(3)).toBe(before - BigInt(result.totalPrice))
    expect(await accountBalance(2)).toBe(initial)
  } finally {
    await redis.hset("p:echo:1:3", "METER_TYPE_INGRESS_BYTES", "0", "METER_TYPE_EGRESS_BYTES", "1")
    redis.disconnect()
  }
}, 900000)
