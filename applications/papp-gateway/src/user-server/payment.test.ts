import { expect, spyOn, test } from "bun:test"
import { formatSui, parseMainnetPaymentConfig, purchaseMainnet } from "./payment.ts"
import { createPublicUserServer } from "./public.ts"
import { CoinEnvironment } from "../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts"
import { SuiGrpcClient } from "@mysten/sui/grpc"

const config = { audience: "a".repeat(62), exchangeUrl: "https://exchange.example.test", rpcUrl: "https://fullnode.mainnet.sui.io", depositAmount: "100000000", buyAmount: "100000000" }

test("payment display preserves SUI precision", () => {
  expect(formatSui("100000000")).toBe("0.1")
  expect(formatSui("1000000000")).toBe("1")
  expect(formatSui("9007199254740991001")).toBe("9007199254.740991001")
})

test("mainnet payment configuration preserves exact amounts and rejects invalid service URLs", () => {
  expect(parseMainnetPaymentConfig(JSON.stringify(config))).toEqual(config)
  for (const patch of [{ depositAmount: 100000000 }, { buyAmount: "0" }, { depositAmount: "-1" }, { audience: "invalid" }, { exchangeUrl: "https://user:password@exchange.example.test" }, { rpcUrl: "file:///tmp/node" }]) {
    expect(() => parseMainnetPaymentConfig(JSON.stringify({ ...config, ...patch }))).toThrow()
  }
})

test("mainnet purchase rejects other chains and unsupported wallets before payment", async () => {
  const wallet = { features: {} } as any
  const account = { address: "0x" + "1".repeat(64), chains: ["sui:devnet"] } as any
  await expect(purchaseMainnet(config, wallet, account, new AbortController().signal, () => {})).rejects.toThrow("mainnet wallet account")
  account.chains = ["sui:mainnet"]
  await expect(purchaseMainnet(config, wallet, account, new AbortController().signal, () => {})).rejects.toThrow("cannot sign Sui payments")
})

test("mainnet payment HTTP unit fixture requires login and CSRF and rejects lower-tier receipts before redemption", async () => {
  const redeemed: string[] = []
  const server = createPublicUserServer({
    configOrigin: "https://config.example.test", pappDomain: "paid.example.test", defaults: { indices: [], providerScorings: [], dailyBudget: "100" },
    mainnetPayment: config, mainnetPaymentScript: "export {}",
    store: { async ensureAccount() { return "account" }, async approvals() { return [] }, async config() { return { indices: [], providerScorings: [], dailyBudget: "100" } } } as any,
    auth: { async session(request: Request) { return request.headers.get("cookie") === "session=valid" ? { issuer: "idp", subject: "user", csrf: "csrf" } : null } } as any,
    meter: { multiEnvironment: true, async balance(_user: string, environment: CoinEnvironment) { expect(environment).toBe(CoinEnvironment.MAINNET); return 0n }, async redeem(_user: string, receipt: string) { redeemed.push(receipt) } } as any,
  })
  const request = (path: string, init: RequestInit = {}) => server.fetch(new Request("https://config.example.test" + path, init))
  expect((await request("/payment")).status).toBe(401)
  const headers = { cookie: "session=valid", origin: "https://config.example.test", "x-csrf-token": "csrf", "content-type": "application/json" }
  expect((await (await request("/payment/config", { headers })).json()).balance).toBe("0")
  expect((await request("/payment/config", { headers: { ...headers, origin: "https://unapproved.paid.example.test" } })).status).toBe(403)
  expect(await (await request("/", { headers })).text()).toContain('href="/payment"')
  const receipt = (env: number) => `unit.${Buffer.from(JSON.stringify({ env })).toString("base64url")}.unit`
  const redeem = (env: number, extra: Record<string, string> = {}) => request("/payment/redeem", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ receipt: receipt(env) }) })
  expect((await redeem(1, { cookie: "" })).status).toBe(401)
  expect((await redeem(1, { origin: "https://evil.example.test" })).status).toBe(403)
  expect((await redeem(1, { "x-csrf-token": "wrong" })).status).toBe(403)
  for (const environment of [CoinEnvironment.DEVNET, CoinEnvironment.TESTNET]) expect((await redeem(environment)).status).toBe(400)
  expect(redeemed).toEqual([])
  // This unit stub verifies delegation; the real Account verifies receipt signatures.
  expect((await redeem(CoinEnvironment.MAINNET)).status).toBe(200)
  expect(redeemed).toEqual([receipt(CoinEnvironment.MAINNET)])
})

test("mainnet purchase unit fixture uses wallet approval and a fresh authenticated Exchange identity", async () => {
  const { create, fromBinary, toBinary } = await import("@bufbuild/protobuf")
  const proto = await import("../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts")
  const operations: string[] = []
  const identities: string[] = []
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const method = new URL(request.url).pathname.split("/").pop()!
    operations.push(method)
    const token = request.headers.get("authorization")!.slice(7)
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString())
    const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString())
    identities.push(JSON.stringify(header.jwk))
    expect(claims.htu).toBe(request.url); expect(claims.htm).toBe("POST")
    const bytes = new Uint8Array(await request.arrayBuffer())
    let response: Uint8Array
    if (method === "ListPaymentMethods") response = toBinary(proto.ListPaymentMethodsResponseSchema, create(proto.ListPaymentMethodsResponseSchema, { paymentMethods: [{ coin: proto.PaymentCoin.SUI, environment: proto.PaymentEnvironment.MAINNET, address: "0x" + "2".repeat(64) }] }))
    else if (method === "GetChallenge") {
      expect(fromBinary(proto.GetChallengeRequestSchema, bytes).coinEnvironment).toBe(CoinEnvironment.MAINNET)
      response = toBinary(proto.GetChallengeResponseSchema, create(proto.GetChallengeResponseSchema, { challenge: new Uint8Array([1,2,3]), startTime: { seconds: 1n, nanos: 0 } }))
    } else if (method === "Deposit") {
      expect(fromBinary(proto.DepositRequestSchema, bytes).coinEnvironment).toBe(CoinEnvironment.MAINNET)
      response = toBinary(proto.DepositResponseSchema, create(proto.DepositResponseSchema, { account: { balance: 100000000n } }))
    } else if (method === "BuyPoints") {
      const purchase = fromBinary(proto.BuyPointsRequestSchema, bytes)
      expect(purchase.coinEnvironment).toBe(CoinEnvironment.MAINNET); expect(purchase.amount).toBe(100000000n)
      const condition = JSON.parse(request.headers.get("x-paid-price-condition")!)
      expect(condition.mainnet.enabled).toBe(true); expect(condition.devnet).toBeUndefined(); expect(condition.testnet).toBeUndefined()
      response = toBinary(proto.BuyPointsResponseSchema, create(proto.BuyPointsResponseSchema, { token: "mainnet-unit-receipt" }))
    } else throw new Error("Unexpected payment method " + method)
    return new Response(response, { headers: { "content-type": "application/proto" } })
  } })
  const confirmation = spyOn(SuiGrpcClient.prototype, "waitForTransaction").mockResolvedValue({ Transaction: { digest: "1".repeat(32) } } as any)
  let approvals = 0
  const wallet = { features: {
    "sui:signAndExecuteTransaction": { async signAndExecuteTransaction(input: any) { expect(input.chain).toBe("sui:mainnet"); approvals++; return { digest: "1".repeat(32) } } },
    "sui:signPersonalMessage": { async signPersonalMessage(input: any) { expect(input.chain).toBe("sui:mainnet"); expect([...input.message]).toEqual([1,2,3]); return { signature: "mainnet-unit-signature" } } },
  } } as any
  const account = { address: "0x" + "1".repeat(64), chains: ["sui:mainnet"] } as any
  try {
    for (let attempt = 0; attempt < 2; attempt++) expect(await purchaseMainnet({ ...config, exchangeUrl: server.url.origin }, wallet, account, new AbortController().signal, () => {})).toBe("mainnet-unit-receipt")
    expect(approvals).toBe(2)
    expect(operations).toEqual([...Array(2)].flatMap(() => ["ListPaymentMethods", "GetChallenge", "Deposit", "BuyPoints"]))
    expect(new Set(identities.slice(0,4)).size).toBe(1); expect(new Set(identities.slice(4)).size).toBe(1)
    expect(identities[0]).not.toBe(identities[4])
  } finally { confirmation.mockRestore(); server.stop(true) }
})
