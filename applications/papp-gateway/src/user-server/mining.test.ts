import { expect, test } from "bun:test"
import { createPublicUserServer } from "./public.ts"
import { parseMiningConfig } from "./mining.ts"
import type { UserStore } from "./store.ts"
import type { UserAuth } from "./auth.ts"
import type { UserMeter } from "./meter.ts"

const mining = parseMiningConfig(JSON.stringify({ audience: "a".repeat(62), environments: [{ environment: "devnet", faucetUrl: "https://faucet.example", rpcUrl: "https://rpc.example", exchangeUrl: "https://exchange.example", depositAmount: "100", buyAmount: "90", threshold: "50" }] }))

test("mining status sorts budgets and redemption requires the user's session and CSRF", async () => {
  const origins = ["https://a.paid.example.test", "https://b.paid.example.test"]
  const store = {
    async ensureAccount() { return "account" },
    async approvals() { return origins.map(origin => ({ origin, weight: 1 })) },
    async config() { return { dailyBudget: "100", indices: [], providerScorings: [] } },
    async spending() { return [{ app: origins[0], amount: "2" }, { app: origins[1], amount: "7" }] },
  } as unknown as UserStore
  const auth = { async session(request: Request) { return request.headers.get("cookie") === "session=valid" ? { issuer: "idp", subject: "user", csrf: "csrf" } : null } } as unknown as UserAuth
  const receipts: { user: string; token: string }[] = []
  const meter = { async balance() { return 12n }, async redeem(user: string, token: string) { receipts.push({ user, token }) } } as unknown as UserMeter
  const user = createPublicUserServer({ store, auth, meter, mining, miningScript: "export {}", configOrigin: "https://config.example.test", pappDomain: "paid.example.test", defaults: { dailyBudget: "100", indices: [], providerScorings: [] } })
  const request = (path: string, init: RequestInit = {}) => user.fetch(new Request(`https://config.example.test${path}`, init))
  expect((await request("/mining/status")).status).toBe(401)
  const status = await request("/mining/status", { headers: { cookie: "session=valid" } })
  const body = await status.json()
  expect(body.balances).toEqual({ devnet: "12" })
  expect(body.budgets.map((item: { origin: string }) => item.origin)).toEqual([origins[1], origins[0]])
  const redeem = (headers: Record<string, string>) => request("/mining/redeem", { method: "POST", headers, body: JSON.stringify({ receipt: "signed-receipt" }) })
  expect((await redeem({ origin: "https://config.example.test", "x-csrf-token": "csrf" })).status).toBe(401)
  expect((await redeem({ cookie: "session=valid", origin: "https://evil.example", "x-csrf-token": "csrf" })).status).toBe(403)
  expect((await redeem({ cookie: "session=valid", origin: "https://config.example.test", "x-csrf-token": "wrong" })).status).toBe(403)
  expect((await redeem({ cookie: "session=valid", origin: "https://config.example.test", "x-csrf-token": "csrf" })).status).toBe(200)
  expect(receipts).toHaveLength(1)
  expect(receipts[0].token).toBe("signed-receipt")
})

test("mining config rejects duplicate tiers and nonpositive deposits", () => {
  expect(() => parseMiningConfig(JSON.stringify({ ...mining, environments: [mining.environments[0], mining.environments[0]] }))).toThrow()
  expect(() => parseMiningConfig(JSON.stringify({ ...mining, environments: [{ ...mining.environments[0], depositAmount: "0" }] }))).toThrow()
})

test("mining purchases a receipt with a fresh exchange identity and the faucet's environment", async () => {
  const { mineAndPurchase } = await import("./mining.ts")
  const { create, fromBinary, toBinary } = await import("@bufbuild/protobuf")
  const exchange = await import("../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts")
  const { decodeJwt } = await import("jose")
  const { TimestampSchema } = await import("@bufbuild/protobuf/wkt")
  const identities: string[] = []
  const operations: string[] = []
  const fetcher: typeof fetch = (async (input, init) => {
    const url = String(input), operation = url.split("/").pop()!
    operations.push(operation)
    const authorization = new Headers(init?.headers).get("authorization") ?? ""
    expect(authorization).toStartWith("Bearer ")
    const claims = decodeJwt(authorization.slice(7))
    expect(claims.htu).toBe(url)
    expect(claims.htm).toBe("POST")
    const header = JSON.parse(atob(authorization.slice(7).split(".")[0].replace(/-/g, "+").replace(/_/g, "/")))
    identities.push(JSON.stringify(header.jwk))
    const bytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array()
    let response: Uint8Array
    if (operation === "ListPaymentMethods") response = toBinary(exchange.ListPaymentMethodsResponseSchema, create(exchange.ListPaymentMethodsResponseSchema, { paymentMethods: [{ coin: exchange.PaymentCoin.SUI, environment: exchange.PaymentEnvironment.DEVNET, address: "0x" + "1".repeat(64) }] }))
    else if (operation === "GetChallenge") response = toBinary(exchange.GetChallengeResponseSchema, create(exchange.GetChallengeResponseSchema, { challenge: new Uint8Array(32).fill(1), startTime: create(TimestampSchema, { seconds: 1n }) }))
    else if (operation === "Deposit") {
      expect(fromBinary(exchange.DepositRequestSchema, bytes).coinEnvironment).toBe(exchange.CoinEnvironment.DEVNET)
      response = toBinary(exchange.DepositResponseSchema, create(exchange.DepositResponseSchema, { account: { principal: "buyer", balance: 100n } }))
    } else if (operation === "BuyPoints") {
      const request = fromBinary(exchange.BuyPointsRequestSchema, bytes)
      expect(request.coinEnvironment).toBe(exchange.CoinEnvironment.DEVNET)
      expect(request.amount).toBe(90n)
      expect(request.audience).toBe(mining.audience)
      response = toBinary(exchange.BuyPointsResponseSchema, create(exchange.BuyPointsResponseSchema, { token: "signed-receipt" }))
    } else throw new Error(`unexpected ${operation}`)
    return new Response(response, { headers: { "content-type": "application/proto" } })
  }) as typeof fetch
  const faucet = (async ({ recipient, timeout, signal }: { recipient: string; timeout: number; signal: AbortSignal }) => {
    expect(timeout).toBe(1_200_000)
    expect(signal.aborted).toBe(false)
    return { status: "success", recipient, digest: "digest", amountMist: "1000", difficulty: "2" }
  }) as any
  const suiClient = (() => ({ signAndExecuteTransaction: async () => ({ Transaction: { digest: "digest" } }), waitForTransaction: async () => ({ Transaction: { digest: "digest" } }) })) as any
  const progress: string[] = []
  const receipt = await mineAndPurchase(mining, mining.environments[0], new AbortController().signal, stage => progress.push(stage), { fetch: fetcher, faucet, suiClient })
  expect(receipt).toBe("signed-receipt")
  expect(operations).toEqual(["ListPaymentMethods", "GetChallenge", "Deposit", "BuyPoints"])
  expect(new Set(identities).size).toBe(1)
  expect(progress[0]).toContain("Mining devnet")
  const firstIdentity = identities[0]
  identities.length = 0
  await mineAndPurchase(mining, mining.environments[0], new AbortController().signal, () => {}, { fetch: fetcher, faucet, suiClient })
  expect(identities[0]).not.toBe(firstIdentity)
})

test("stopping a pending faucet attempt prevents exchange operations", async () => {
  const { mineAndPurchase } = await import("./mining.ts")
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let contacted = false
  const controller = new AbortController()
  const promise = mineAndPurchase(mining, mining.environments[0], controller.signal, () => {}, {
    faucet: (async () => { await pending; return {} }) as any,
    fetch: (async () => { contacted = true; return new Response() }) as typeof fetch,
  })
  await Bun.sleep(20)
  controller.abort()
  release()
  await expect(promise).rejects.toThrow()
  expect(contacted).toBe(false)
})

test("local V3 faucet verifies the mined proof before payout", async () => {
  const { requestSuiFromFaucetV3 } = await import("@mysten/sui/faucet")
  const { argon2dAsync } = await import("@noble/hashes/argon2.js")
  const recipient = "0x" + "2".repeat(64)
  const challenge = { version: 1, domain: "sui-faucet-pow/1", algorithm: "argon2d", argon2Version: 19, salt: "sui-faucet-pow-1", memorySize: 8192, iterations: 1, parallelism: 1, hashLength: 32, chainId: "1".repeat(32), checkpointSeq: "1", checkpointDigest: "1".repeat(32), randomBytes: "AQID", faucetAddress: "0x" + "1".repeat(64), recipient, difficulty: "2", threshold: "9223372036854775808", windowSeconds: 30, amountMist: "1000" }
  let verified = false
  const fixture = Bun.serve({ port: 0, async fetch(request) {
    if (new URL(request.url).pathname === "/v3/challenge") return Response.json(challenge)
    const proof = await request.json() as { recipient: string; checkpointSeq: string; nonce: string; hashHex: string }
    const preimage = [challenge.domain, challenge.chainId, challenge.checkpointSeq, challenge.checkpointDigest, challenge.randomBytes, challenge.faucetAddress, challenge.recipient, proof.nonce].join("\n")
    const hash = await argon2dAsync(preimage, challenge.salt, { version: 19, m: 8192, t: 1, p: 1, dkLen: 32 })
    verified = proof.recipient === recipient && proof.checkpointSeq === challenge.checkpointSeq && Buffer.from(hash).toString("hex") === proof.hashHex && new DataView(hash.buffer, hash.byteOffset, hash.byteLength).getBigUint64(0) < BigInt(challenge.threshold)
    if (!verified) return Response.json({ error: "invalid proof" }, { status: 400 })
    return Response.json({ status: "success", digest: "1".repeat(32), recipient, amountMist: "1000", difficulty: "2" })
  } })
  try {
    const payout = await requestSuiFromFaucetV3({ host: fixture.url.href, recipient, timeout: 10000 })
    expect(payout.recipient).toBe(recipient)
    expect(verified).toBe(true)
  } finally { fixture.stop(true) }
})

test("faucet and deposit failures do not produce receipts and a later attempt can succeed", async () => {
  const { mineAndPurchase } = await import("./mining.ts")
  const { create, toBinary } = await import("@bufbuild/protobuf")
  const exchange = await import("../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts")
  const { TimestampSchema } = await import("@bufbuild/protobuf/wkt")
  let failDeposit = true, purchases = 0, requests = 0
  const fetcher: typeof fetch = (async (input) => {
    requests++
    const operation = String(input).split("/").pop()
    let body: Uint8Array
    if (operation === "ListPaymentMethods") body = toBinary(exchange.ListPaymentMethodsResponseSchema, create(exchange.ListPaymentMethodsResponseSchema, { paymentMethods: [{ coin: exchange.PaymentCoin.SUI, environment: exchange.PaymentEnvironment.DEVNET, address: "0x" + "1".repeat(64) }] }))
    else if (operation === "GetChallenge") body = toBinary(exchange.GetChallengeResponseSchema, create(exchange.GetChallengeResponseSchema, { challenge: new Uint8Array(32).fill(1), startTime: create(TimestampSchema, { seconds: 1n }) }))
    else if (operation === "Deposit" && failDeposit) return new Response(JSON.stringify({ code: "permission_denied", message: "fixture refusal" }), { status: 403, headers: { "content-type": "application/json" } })
    else if (operation === "Deposit") body = toBinary(exchange.DepositResponseSchema, create(exchange.DepositResponseSchema, { account: { principal: "buyer", balance: 100n } }))
    else if (operation === "BuyPoints") { purchases++; body = toBinary(exchange.BuyPointsResponseSchema, create(exchange.BuyPointsResponseSchema, { token: "receipt" })) }
    else throw new Error(`unexpected operation ${operation}`)
    return new Response(body, { headers: { "content-type": "application/proto" } })
  }) as typeof fetch
  const suiClient = (() => ({ signAndExecuteTransaction: async () => ({ Transaction: { digest: "digest" } }), waitForTransaction: async () => ({ Transaction: { digest: "digest" } }) })) as any
  const attempt = (faucet: any) => mineAndPurchase(mining, mining.environments[0], new AbortController().signal, () => {}, { fetch: fetcher, faucet, suiClient })
  await expect(attempt(async () => { throw new Error("faucet unavailable") })).rejects.toThrow("faucet unavailable")
  expect(requests).toBe(0)
  const faucet = async () => ({})
  await expect(attempt(faucet)).rejects.toThrow()
  expect(purchases).toBe(0)
  failDeposit = false
  expect(await attempt(faucet)).toBe("receipt")
  expect(purchases).toBe(1)
})
