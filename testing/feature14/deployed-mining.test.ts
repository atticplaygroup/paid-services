import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { createPrivateKey } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { SignJWT, decodeProtectedHeader, importJWK, jwtVerify } from "jose"
import { generateProof } from "dpop"
import { create, fromBinary, toBinary } from "../../applications/cashier/node_modules/@bufbuild/protobuf/dist/esm/index.js"
import { TimestampSchema } from "../../applications/cashier/node_modules/@bufbuild/protobuf/dist/esm/wkt/index.js"
import { argon2dAsync } from "../../applications/papp-gateway/node_modules/@noble/hashes/argon2.js"
import * as exchange from "../../applications/cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts"
import { bytesToHex, sha256 } from "../../applications/cashier/src/identity.ts"
import { launchBrowser } from "../shared/browsers.ts"
import { createLocalTls } from "../shared/tls.ts"
import { createHttpsEdge } from "../shared/https-edge.ts"
import { fixtureFunding } from "./funding.ts"

const deployed = process.env.FEATURE16_DEPLOYED_TEST === "1" ? test : test.skip
const configOrigin = "https://config.example.test:3003"
const appOrigin = "https://feature14.paid.example.test:3003"
const otherOrigin = "https://other.paid.example.test:3003"
const issuer = "http://feature14-browser.feature14-ci.svc.cluster.local:4000"
const audience = "bahi5maysedbh6ptlcffjzyketz3jqjayeqmykmqohg35xqr6r2p2h3nhubn6s"
const exchangeOrigin = "https://exchange.example.test:3003"
const faucetOrigin = "https://faucet.example.test:3003"
const provider = "http://203.0.113.10:8080"
const userAccount = "http://feature14-account.feature14-ci.svc.cluster.local:8080/account.v1.AccountService/"
const amount = 10_000_000_000n

deployed("component browser mining with faucet and Exchange fixtures recovers a paid request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "feature16-mining-"))
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", key.privateKey); delete jwk.key_ops
  await Bun.write(join(directory, "idp.json"), JSON.stringify(jwk))
  const { ca, certificate, privateKey, spki } = await createLocalTls(directory, ["*.example.test", "*.paid.example.test"])
  const idp = Bun.spawn([process.execPath, "testing/shared/oidc-idp.ts"], { env: { ...process.env, PORT: "4000", OIDC_KEY_FILE: join(directory, "idp.json"), OIDC_ISSUER: issuer, OIDC_CALLBACK: configOrigin + "/login/callback" }, stdout: "ignore", stderr: "pipe" })
  const edge = createHttpsEdge({ host: "feature14.feature14-ci.svc.cluster.local", port: 3003, cert: await Bun.file(certificate).text(), key: await Bun.file(privateKey).text() })
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
  try {
    await new Promise<void>((resolve, reject) => { edge.once("error", reject); edge.listen(3003, "0.0.0.0", resolve) })
    browser = await launchBrowser("chromium", { ca, spki, hostResolverRules: "MAP *.example.test 127.0.0.1" })
    for (let attempt = 0; attempt < 100; attempt++) { if (await fetch(issuer + "/healthz").then(r => r.ok).catch(() => false)) break; if (attempt === 99) throw new Error("OIDC fixture not ready"); await Bun.sleep(100) }
    const build = await Bun.build({ entrypoints: ["testing/feature14/mining-fixture-entry.ts"], target: "browser" })
    if (!build.success) throw new Error("mining browser fixture failed to build")
    const script = await build.outputs[0].text()
    await browser.context.route(configOrigin + "/mining/script.js", route => route.fulfill({ status: 200, contentType: "text/javascript", body: script }))
    const exchangeJwks = await fetch("http://203.0.113.11:8080/.well-known/jwks.json").then(r => r.json()) as { keys: { kid: string }[] }
    const signingKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from("00".repeat(31) + "01", "hex")]), format: "der", type: "pkcs8" })
    const cors = { "access-control-allow-origin": configOrigin, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, connect-protocol-version, x-request-id, x-paid-price-condition" }
    let challenge: any, verified = 0, deposits = 0, purchases = 0
    let miningEnvironment = 3
    let exchangeIdentity = ""
    let holdChallenge = true, releaseChallenge: (() => void) | undefined
    const faucet = async (route: any) => {
      const req = route.request(), url = new URL(req.url())
      miningEnvironment = url.hostname.startsWith("testnet-") ? 2 : 3
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors })
      if (url.pathname === "/v3/challenge") {
        if (holdChallenge) await new Promise<void>(resolve => { releaseChallenge = resolve })
        const recipient = url.searchParams.get("recipient")!
        challenge = { version: 1, domain: "sui-faucet-pow/1", algorithm: "argon2d", argon2Version: 19, salt: "sui-faucet-pow-1", memorySize: 8192, iterations: 1, parallelism: 1, hashLength: 32, chainId: "1".repeat(32), checkpointSeq: "1", checkpointDigest: "1".repeat(32), randomBytes: "AQID", faucetAddress: "0x" + "1".repeat(64), recipient, difficulty: "2", threshold: "9223372036854775808", windowSeconds: 30, amountMist: "100000000000" }
        return route.fulfill({ status: 200, headers: cors, json: challenge }).catch(() => {})
      }
      const proof = req.postDataJSON() as { recipient: string; checkpointSeq: string; nonce: string; hashHex: string }
      const preimage = [challenge.domain, challenge.chainId, challenge.checkpointSeq, challenge.checkpointDigest, challenge.randomBytes, challenge.faucetAddress, challenge.recipient, proof.nonce].join("\n")
      const hash = await argon2dAsync(preimage, challenge.salt, { version: 19, m: 8192, t: 1, p: 1, dkLen: 32 })
      expect(proof.recipient).toBe(challenge.recipient); expect(Buffer.from(hash).toString("hex")).toBe(proof.hashHex)
      expect(new DataView(hash.buffer, hash.byteOffset, hash.byteLength).getBigUint64(0)).toBeLessThan(BigInt(challenge.threshold))
      verified++
      return route.fulfill({ status: 200, headers: cors, json: { status: "success", digest: "1".repeat(32), recipient: challenge.recipient, amountMist: challenge.amountMist, difficulty: "2" } })
    }
    await browser.context.route(faucetOrigin + "/**", faucet)
    await browser.context.route("https://testnet-faucet.example.test:3003/**", faucet)
    await browser.context.route(exchangeOrigin + "/**", async route => {
      const req = route.request()
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors })
      const raw = req.headers().authorization?.replace(/^Bearer /, "") ?? ""
      const header = decodeProtectedHeader(raw); if (!header.jwk) throw new Error("Exchange proof lacks JWK")
      const { payload } = await jwtVerify(raw, await importJWK(header.jwk, "ES256"), { algorithms: ["ES256"] })
      expect(payload.htu).toBe(req.url()); expect(payload.htm).toBe("POST")
      const identity = JSON.stringify(header.jwk)
      if (!exchangeIdentity) exchangeIdentity = identity
      expect(identity).toBe(exchangeIdentity)
      const operation = new URL(req.url()).pathname.split("/").pop()
      const bytes = req.postDataBuffer() ?? Buffer.alloc(0)
      let body: Uint8Array
      if (operation === "ListPaymentMethods") body = toBinary(exchange.ListPaymentMethodsResponseSchema, create(exchange.ListPaymentMethodsResponseSchema, { paymentMethods: [exchange.PaymentEnvironment.DEVNET, exchange.PaymentEnvironment.TESTNET].map(environment => ({ coin: exchange.PaymentCoin.SUI, environment, address: "0x" + "1".repeat(64) })) }))
      else if (operation === "GetChallenge") body = toBinary(exchange.GetChallengeResponseSchema, create(exchange.GetChallengeResponseSchema, { challenge: new Uint8Array(32).fill(1), startTime: create(TimestampSchema, { seconds: 1n }) }))
      else if (operation === "Deposit") { expect(fromBinary(exchange.DepositRequestSchema, bytes).coinEnvironment).toBe(miningEnvironment); deposits++; body = toBinary(exchange.DepositResponseSchema, create(exchange.DepositResponseSchema, { account: { principal: "buyer", balance: amount } })) }
      else if (operation === "BuyPoints") {
        const purchase = fromBinary(exchange.BuyPointsRequestSchema, bytes); expect(purchase.audience).toBe(audience); expect(purchase.amount).toBe(amount); expect(purchase.coinEnvironment).toBe(miningEnvironment); purchases++
        const receipt = await new SignJWT({ quantity: Number(amount), coin: 1, env: miningEnvironment }).setProtectedHeader({ alg: "EdDSA", kid: exchangeJwks.keys[0].kid }).setIssuer("https://exchange.realworld.test").setAudience(audience).setIssuedAt().setNotBefore("0s").setExpirationTime("5m").setJti(crypto.randomUUID()).sign(signingKey)
        body = toBinary(exchange.BuyPointsResponseSchema, create(exchange.BuyPointsResponseSchema, { token: receipt }))
      } else throw new Error(`unexpected Exchange operation ${operation}`)
      return route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/proto" }, body: Buffer.from(body) })
    })
    const page = await browser.context.newPage()
    await page.goto(appOrigin + "/")
    await page.getByLabel("Email").fill(`${crypto.randomUUID()}@example.test`); await page.getByLabel("Password").fill("fixture-password"); await page.getByLabel("Username (registration)").fill("feature16"); await page.getByRole("button", { name: "Register" }).click(); await page.getByRole("button", { name: "Approve" }).click()
    const cookie = (await browser.context.cookies()).find(item => item.name === "paid_session")!
    const funding = await fixtureFunding(cookie.value, appOrigin, "203.0.113.10", "203.0.113.11")
    const counter = async () => {
      const url = provider + "/__test/upgrades"
      const response = await fetch(url, { headers: { authorization: `Bearer ${await generateProof(funding.keypair, url, "GET")}`, "x-request-id": crypto.randomUUID() } })
      if (!response.ok) throw new Error(`provider counter failed: ${response.status}`)
      return (await response.json() as { requests: number }).requests
    }
    const paid = () => page.evaluate(async ({ config, provider }) => { const response = await fetch(config + "/outproxy", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: provider + "/value", method: "GET", headers: [], paid: true }) }); return { status: response.status, body: await response.json() } }, { config: configOrigin, provider })
    await page.goto(appOrigin + "/__papp/gateway-config")
    const before = await counter()
    const empty = await paid(); expect(empty.status).toBe(402); expect(empty.body.code).toBe("INSUFFICIENT_BALANCE")
    expect(await counter()).toBe(before)
    // Seed unequal spending for two approved pApps in the disposable MySQL fixture.
    await page.goto(otherOrigin + "/"); await page.getByRole("button", { name: "Approve" }).click()
    const claims = JSON.parse(Buffer.from(cookie.value.split(".")[1], "base64url").toString()) as { oidcIssuer: string; oidcSubject: string }
    const account = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([claims.oidcIssuer, claims.oidcSubject]))))
    const day = new Date().toISOString().slice(0, 10)
    const sql = `INSERT INTO user_server_spending (account_id, day, app, proposer, amount) VALUES ('${account}', '${day}', '${appOrigin}', 'fixture', 2), ('${account}', '${day}', '${otherOrigin}', 'fixture', 7)`
    const mysql = Bun.spawn(["mysql", "--skip-ssl", "-h", "mysql.feature14-ci.svc.cluster.local", "-u", "root", "-pfeature14-test", "paid_user", "-e", sql], { stdout: "pipe", stderr: "pipe" })
    if (await mysql.exited !== 0) throw new Error(`seed spending failed: ${await new Response(mysql.stderr).text()}`)
    const credit = provider + "/account.v1.AccountService/CreditBalance"
    const fundedProvider = await fetch(credit, { method: "POST", headers: { "content-type": "application/json", "x-request-id": crypto.randomUUID(), authorization: `Bearer ${await generateProof(funding.keypair, credit, "POST")}` }, body: JSON.stringify({ amount: "1000000000000", coinType: 1, coinEnvironment: 3 }) })
    if (!fundedProvider.ok) throw new Error(`provider credit failed: ${fundedProvider.status}`)
    await page.goto(configOrigin + "/mining")
    await page.locator("#mining-budgets li").first().waitFor()
    expect(await page.locator("#mining-budgets li").allTextContents()).toEqual([`${otherOrigin}: 7 spent of 500000000 daily`, `${appOrigin}: 2 spent of 500000000 daily`])
    await page.getByText("Mining devnet faucet challenge").waitFor({ timeout: 10000 })
    for (let attempt = 0; attempt < 100 && !releaseChallenge; attempt++) await Bun.sleep(50)
    if (!releaseChallenge) throw new Error("automatic challenge not reached")
    releaseChallenge(); releaseChallenge = undefined; holdChallenge = false
    await page.getByText("devnet funding complete").waitFor({ timeout: 60000 })
    expect(verified).toBe(1); expect(deposits).toBe(1); expect(purchases).toBe(1)
    const devnetIdentity = exchangeIdentity
    exchangeIdentity = ""
    await page.getByText("testnet funding complete").waitFor({ timeout: 60000 })
    expect(verified).toBe(2); expect(deposits).toBe(2); expect(purchases).toBe(2)
    expect(exchangeIdentity).not.toBe(devnetIdentity)
    const accountRequest = (user: string, environment = 3) => fetch(userAccount + "GetBalance", { method: "POST", headers: { "content-type": "application/json", "x-user-id": user, "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ coinType: 1, coinEnvironment: environment }) })
    const fundedUser = await accountRequest(funding.userPrincipal)
    expect(BigInt((await fundedUser.json() as { balance: string }).balance)).toBe(amount)
    expect((await accountRequest("another-user")).ok).toBe(false)
    await page.goto(appOrigin + "/__papp/gateway-config")
    const exchangeCredit = "http://203.0.113.11:8080/account.v1.AccountService/CreditBalance"
    const seed = await fetch(exchangeCredit, { method: "POST", headers: { "content-type": "application/json", "x-request-id": crypto.randomUUID(), authorization: `Bearer ${await generateProof(funding.exchangeKeypair!, exchangeCredit, "POST")}` }, body: JSON.stringify({ amount: "1000000000", coinType: 1, coinEnvironment: 2 }) })
    if (!seed.ok) throw new Error(`testnet Exchange fixture funding failed: ${seed.status}`)
    const recovered = await paid(); expect(recovered.status, JSON.stringify(recovered.body)).toBe(200)
    const feedbackURL = "http://provider-meter-account.feature14-provider.svc.cluster.local:8080/account.v1.AccountService/GetMeterFeedback"
    let settled = false
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = await fetch(feedbackURL, { method: "POST", headers: { "content-type": "application/json", "x-user-id": funding.providerPrincipal, "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ externalRequestId: recovered.body.requestId }) }).then(r => r.json()) as { feedback?: { totalPrice: string; coinEnvironment: number } }
      const downstream = BigInt(result.feedback?.totalPrice ?? 0)
      const current = BigInt((await (await accountRequest(funding.userPrincipal)).json() as { balance: string }).balance)
      if (downstream > 0n && current === amount - 100000n - downstream) {
        expect(result.feedback?.coinEnvironment).toBe(3)
        settled = true
        break
      }
      await Bun.sleep(200)
    }
    if (!settled) throw new Error(`devnet gateway and provider feedback did not reconcile for ${recovered.body.requestId}`)
    expect(BigInt((await (await accountRequest(funding.userPrincipal, 2)).json() as { balance: string }).balance)).toBe(amount)
    const providerBalanceURL = provider + "/account.v1.AccountService/GetBalance"
    const scopedBalance = async (url: string, keypair: typeof funding.keypair) => {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-request-id": crypto.randomUUID(), authorization: `Bearer ${await generateProof(keypair, url, "POST")}` }, body: JSON.stringify({ coinType: 1, coinEnvironment: 2 }) })
      if (!response.ok) throw new Error(`testnet balance request returned ${response.status}`)
      return BigInt((await response.json() as { balance: string }).balance)
    }
    expect(await scopedBalance(providerBalanceURL, funding.keypair)).toBe(200000000n)
    expect(await scopedBalance("http://203.0.113.11:8080/account.v1.AccountService/GetBalance", funding.exchangeKeypair!)).toBe(800000000n)
    const testnetCondition = JSON.stringify({ coinType: 1, testnet: { enabled: true, priceConditions: [1, 2, 3, 4, 5, 6, 7].map(meterType => ({ meterType, upperCap: "1000000" })) } })
    const testnet = await page.evaluate(async ({ config, provider, condition }) => {
      const response = await fetch(config + "/outproxy", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: provider + "/value", method: "GET", headers: [["x-paid-price-condition", condition]], paid: true }) })
      return { status: response.status, body: await response.json() }
    }, { config: configOrigin, provider, condition: testnetCondition })
    expect(testnet.status).toBe(200)
    expect(testnet.body.coinEnvironment).toBe("2")
    const forwarded = JSON.parse(testnet.body.priceCondition)
    expect(forwarded.devnet?.enabled ?? false).toBe(false)
    expect(forwarded.mainnet?.enabled ?? false).toBe(false)
    expect(forwarded.testnet.enabled).toBe(true)
    for (const condition of forwarded.testnet.priceConditions) expect(BigInt(condition.upperCap)).toBeLessThanOrEqual(1000000n)
    let testnetSettled = false
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = await fetch(feedbackURL, { method: "POST", headers: { "content-type": "application/json", "x-user-id": funding.providerPrincipal, "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ externalRequestId: testnet.body.requestId }) }).then(r => r.json()) as { feedback?: { totalPrice: string; coinEnvironment: number } }
      const downstream = BigInt(result.feedback?.totalPrice ?? 0)
      const current = BigInt((await (await accountRequest(funding.userPrincipal, 2)).json() as { balance: string }).balance)
      if (downstream > 0n && current === amount - 100000n - downstream) {
        expect(result.feedback?.coinEnvironment).toBe(2)
        expect(await scopedBalance(providerBalanceURL, funding.keypair)).toBe(200000000n - downstream)
        testnetSettled = true
        break
      }
      await Bun.sleep(200)
    }
    if (!testnetSettled) throw new Error(`testnet gateway and provider feedback did not reconcile for ${testnet.body.requestId}`)
    await page.goto(configOrigin + "/mining")
    await Bun.sleep(5500); expect(deposits).toBe(2)
    const firstExchangeIdentity = exchangeIdentity
    holdChallenge = true; exchangeIdentity = ""
    await page.getByRole("button", { name: "Start mining" }).click()
    for (let attempt = 0; attempt < 100 && !releaseChallenge; attempt++) await Bun.sleep(50)
    if (!releaseChallenge) throw new Error("held challenge not reached")
    await page.getByRole("button", { name: "Stop" }).click(); releaseChallenge(); holdChallenge = false
    await page.getByText("Mining stopped").waitFor({ timeout: 10000 })
    expect(deposits).toBe(2)
    await page.getByRole("button", { name: "Start mining" }).click()
    await page.getByText("devnet funding complete").waitFor({ timeout: 60000 })
    expect(deposits).toBe(3); expect(purchases).toBe(3); expect(verified).toBe(3)
    expect(exchangeIdentity).not.toBe(firstExchangeIdentity)
    const balance = await fetch(userAccount + "GetBalance", { method: "POST", headers: { "content-type": "application/json", "x-user-id": funding.userPrincipal, "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ coinType: 1, coinEnvironment: 3 }) }).then(r => r.json()) as { balance: string }
    expect(BigInt(balance.balance)).toBeGreaterThan(amount)
  } finally {
    await browser?.close(); await new Promise<void>(resolve => edge.close(() => resolve())); idp.kill(); await idp.exited; await rm(directory, { recursive: true, force: true })
  }
}, 180000)
