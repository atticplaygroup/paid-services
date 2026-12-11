import { expect, test } from "bun:test"
import { create, fromBinary, toBinary } from "@bufbuild/protobuf"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPublicUserServer } from "../../applications/papp-gateway/src/user-server/public.ts"
import * as proto from "../../applications/cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts"
import { launchBrowser } from "../shared/browsers.ts"
import { createLocalTls } from "../shared/tls.ts"

// Mainnet-only component fixture: simulated wallet/chain/Exchange/Account.
// This never supplies funding or evidence for the real devnet/testnet E2E gates.
test("mainnet browser component fixture requires wallet approval and keeps lower tiers unfunded", async () => {
  const directory = await mkdtemp(join(tmpdir(), "feature16-mainnet-browser-"))
  let server: ReturnType<typeof Bun.serve> | undefined
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
  try {
    const tls = await createLocalTls(directory, ["localhost"])
    const reserved = Bun.serve({ port: 0, fetch: () => new Response() })
    const port = reserved.port; reserved.stop(true)
    const origin = `https://localhost:${port}`
    const balances = new Map([[1, 0n], [2, 0n], [3, 0n]])
    const receipt = `mainnet-fixture.${Buffer.from(JSON.stringify({ env: 1 })).toString("base64url")}.mainnet-fixture`
    const operations: string[] = []
    const built = await Bun.build({
      entrypoints: ["applications/papp-gateway/src/user-server/payment-browser-entry.ts"], target: "browser",
      plugins: [{ name: "mainnet-only-chain-fixture", setup(builder) {
        builder.onResolve({ filter: /^@mysten\/sui\/grpc$/ }, () => ({ path: "mainnet-chain", namespace: "mainnet-fixture" }))
        builder.onLoad({ filter: /.*/, namespace: "mainnet-fixture" }, () => ({ loader: "js", contents: 'export class SuiGrpcClient { async waitForTransaction() { return { Transaction: { digest: "1".repeat(32) } } } }' }))
      } }],
    })
    if (!built.success) throw new AggregateError(built.logs, "Mainnet component browser build failed")
    const user = createPublicUserServer({
      configOrigin: origin, pappDomain: "paid.example.test", defaults: { indices: [], providerScorings: [], dailyBudget: "100" },
      mainnetPayment: { audience: "a".repeat(62), exchangeUrl: origin, rpcUrl: origin, depositAmount: "100000000", buyAmount: "100000000" },
      mainnetPaymentScript: await built.outputs[0].text(),
      auth: { async session(request: Request) { return request.headers.get("cookie")?.includes("mainnet_fixture=valid") ? { issuer: "mainnet-fixture", subject: "user", csrf: "csrf" } : null } } as any,
      store: { async ensureAccount() { return "mainnet-fixture" }, async approvals() { return [] }, async config() { return { indices: [], providerScorings: [], dailyBudget: "100" } } } as any,
      meter: { multiEnvironment: true, async balance(_user: string, environment: number) { expect(environment).toBe(1); return balances.get(environment)! }, async redeem(_user: string, token: string) { expect(token).toBe(receipt); balances.set(1, balances.get(1)! + 100000000n) } } as any,
    })
    server = Bun.serve({ port, hostname: "0.0.0.0", tls: { cert: Bun.file(tls.certificate), key: Bun.file(tls.privateKey) }, async fetch(request) {
      if (!new URL(request.url).pathname.startsWith("/exchange.v1.ExchangeService/")) return user.fetch(request)
      const operation = new URL(request.url).pathname.split("/").pop()!
      operations.push(operation)
      expect(request.headers.get("authorization")).toStartWith("Bearer ")
      const bytes = new Uint8Array(await request.arrayBuffer())
      let response: Uint8Array
      if (operation === "ListPaymentMethods") response = toBinary(proto.ListPaymentMethodsResponseSchema, create(proto.ListPaymentMethodsResponseSchema, { paymentMethods: [{ coin: proto.PaymentCoin.SUI, environment: proto.PaymentEnvironment.MAINNET, address: "0x" + "2".repeat(64) }] }))
      else if (operation === "GetChallenge") {
        expect(fromBinary(proto.GetChallengeRequestSchema, bytes).coinEnvironment).toBe(1)
        response = toBinary(proto.GetChallengeResponseSchema, create(proto.GetChallengeResponseSchema, { challenge: new Uint8Array([1,2,3]), startTime: { seconds: 1n, nanos: 0 } }))
      } else if (operation === "Deposit") {
        expect(fromBinary(proto.DepositRequestSchema, bytes).coinEnvironment).toBe(1)
        response = toBinary(proto.DepositResponseSchema, create(proto.DepositResponseSchema, { account: { balance: 100000000n } }))
      } else if (operation === "BuyPoints") {
        const purchase = fromBinary(proto.BuyPointsRequestSchema, bytes)
        expect(purchase.coinEnvironment).toBe(1); expect(purchase.amount).toBe(100000000n)
        const condition = JSON.parse(request.headers.get("x-paid-price-condition")!)
        expect(condition.mainnet.enabled).toBe(true); expect(condition.devnet).toBeUndefined(); expect(condition.testnet).toBeUndefined()
        response = toBinary(proto.BuyPointsResponseSchema, create(proto.BuyPointsResponseSchema, { token: receipt }))
      } else throw new Error("Unexpected mainnet fixture operation " + operation)
      return new Response(response, { headers: { "content-type": "application/proto" } })
    } })
    browser = await launchBrowser("chromium", tls)
    await browser.context.addCookies([{ url: origin, name: "mainnet_fixture", value: "valid", secure: true, httpOnly: true }])
    await browser.context.addInitScript(() => {
      const account = { address: "0x" + "1".repeat(64), publicKey: new Uint8Array(32), chains: ["sui:mainnet"], features: ["sui:signAndExecuteTransaction", "sui:signPersonalMessage"] }
      const state = { transfers: 0, proofs: 0 }
      const wallet = { version: "1.0.0", name: "Mainnet fixture wallet", icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>", chains: ["sui:mainnet"], accounts: [account], features: {
        "standard:connect": { version: "1.0.0", async connect() { return { accounts: [account] } } },
        "standard:events": { version: "1.0.0", on() { return () => {} } },
        "sui:signAndExecuteTransaction": { version: "2.0.0", async signAndExecuteTransaction(input: any) { if (input.chain !== "sui:mainnet") throw new Error("Mainnet-only fixture"); state.transfers++; return { digest: "1".repeat(32) } } },
        "sui:signPersonalMessage": { version: "1.1.0", async signPersonalMessage(input: any) { if (input.chain !== "sui:mainnet") throw new Error("Mainnet-only fixture"); state.proofs++; return { bytes: "AQID", signature: "mainnet-fixture-signature" } } },
      } }
      ;(window as any).mainnetFixture = { account, state }
      window.addEventListener("wallet-standard:app-ready", (event: any) => event.detail.register(wallet))
      window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: (api: any) => api.register(wallet) }))
    })
    const page = await browser.context.newPage()
    await page.goto(origin + "/")
    await page.getByRole("link", { name: "Pay with mainnet SUI" }).click()
    await page.getByText("Transfer 0.1 SUI to purchase 100000000 points.", { exact: false }).waitFor()
    expect(await page.locator("#payment-balance").textContent()).toBe("Mainnet balance: 0 points")
    expect(operations).toEqual([])
    expect(await page.evaluate(() => (window as any).mainnetFixture.state)).toEqual({ transfers: 0, proofs: 0 })
    await page.getByRole("button", { name: "Pay with mainnet SUI" }).click()
    await page.getByText("Mainnet payment complete", { exact: true }).waitFor()
    expect(await page.locator("#payment-balance").textContent()).toBe("Mainnet balance: 100000000 points")
    expect(await page.evaluate(() => (window as any).mainnetFixture.state)).toEqual({ transfers: 1, proofs: 1 })
    expect(operations).toEqual(["ListPaymentMethods", "GetChallenge", "Deposit", "BuyPoints"])
    expect([...balances]).toEqual([[1, 100000000n], [2, 0n], [3, 0n]])
    await page.evaluate(() => { (window as any).mainnetFixture.account.chains = ["sui:devnet"] })
    await page.getByRole("button", { name: "Pay with mainnet SUI" }).click()
    await page.getByText("Choose a Sui mainnet wallet account", { exact: true }).waitFor()
    expect(operations).toHaveLength(4)
    expect([...balances]).toEqual([[1, 100000000n], [2, 0n], [3, 0n]])
  } finally { await browser?.close(); server?.stop(true); await rm(directory, { recursive: true, force: true }) }
}, 60000)
