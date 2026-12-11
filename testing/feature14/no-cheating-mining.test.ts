import { expect, test } from "bun:test"
import { generateKeyPair, generateProof } from "dpop"
import { fixtureFunding } from "./funding.ts"
import { createHash, X509Certificate } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { launchBrowser } from "../shared/browsers.ts"
import { createLocalTls } from "../shared/tls.ts"
import { createHttpsEdge } from "../shared/https-edge.ts"

const deployed = process.env.FEATURE16_NO_CHEATING === "1" ? test : test.skip
const network = process.env.FEATURE16_MINING_ENV ?? "devnet"
const configOrigin = "https://config.example.test:3003"
const appOrigin = "https://feature16.paid.example.test:3003"
const issuer = "http://feature14-browser.feature14-ci.svc.cluster.local:4000"
const amount = 100_000_000n

deployed(`real ${network} mining funds an empty account and recovers a paid request without direct credit`, async () => {
  if (!["devnet", "testnet"].includes(network)) throw new Error("Only devnet/testnet are allowed in the no-cheating journey")
  const directory = await mkdtemp(join(tmpdir(), "feature16-real-"))
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", key.privateKey); delete jwk.key_ops
  await Bun.write(join(directory, "idp.json"), JSON.stringify(jwk))
  const tls = await createLocalTls(directory, ["*.example.test", "*.paid.example.test"])
  const idp = Bun.spawn([process.execPath, "testing/shared/oidc-idp.ts"], { env: { ...process.env, PORT: "4000", OIDC_KEY_FILE: join(directory, "idp.json"), OIDC_ISSUER: issuer, OIDC_CALLBACK: configOrigin + "/login/callback" }, stdout: "ignore", stderr: "inherit" })
  const edges = [
    createHttpsEdge({ host: "feature14.feature14-ci.svc.cluster.local", port: 3003, cert: await Bun.file(tls.certificate).text(), key: await Bun.file(tls.privateKey).text() }),
  ]
  const exchangeKey = new X509Certificate(await Bun.file("/etc/feature16-exchange/tls.crt").text()).publicKey
  const exchangeSpki = createHash("sha256").update(exchangeKey.export({ type: "spki", format: "der" })).digest("base64")
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
  const forbidden: string[] = [], operations: string[] = [], networkErrors: string[] = []
  let lastStage = "", gasRequests = 0
  try {
    for (const [index, edge] of edges.entries()) await new Promise<void>((resolve, reject) => { edge.once("error", reject); edge.listen(index ? 3004 : 3003, "0.0.0.0", resolve) })
    const oidcDeadline = Date.now() + 30000
    let oidcReady = false
    while (Date.now() < oidcDeadline) {
      if (await fetch(issuer + "/healthz", { signal: AbortSignal.timeout(1000) }).then(response => response.ok).catch(() => false)) { oidcReady = true; break }
      await Bun.sleep(250)
    }
    if (!oidcReady) throw new Error("OIDC fixture did not become ready")
    browser = await launchBrowser("chromium", { ca: tls.ca, spki: `${tls.spki},${exchangeSpki}`, hostResolverRules: "MAP exchange.example.test 203.0.113.12, MAP *.example.test 127.0.0.1" })
    // Observe actual requests; never intercept or manufacture funding responses.
    browser.context.on("request", request => {
      const path = new URL(request.url()).pathname
      if (path.endsWith("/CreditBalance")) forbidden.push(path)
      if (path === "/v3/gas") gasRequests++
      if (/\/(Deposit|BuyPoints)$/.test(path) || path === "/mining/redeem") operations.push(path)
    })
    browser.context.on("requestfailed", request => {
      const url = new URL(request.url())
      networkErrors.push(`${request.method()} ${url.origin}${url.pathname}: ${request.failure()?.errorText}`)
    })
    browser.context.on("response", async response => {
      const url = new URL(response.url())
      if (url.hostname === `faucet.${network}.sui.io` && url.pathname === "/v3/challenge" && response.ok()) {
        const challenge = await response.json().catch(() => ({}))
        console.log(`${network}: real faucet challenge ${JSON.stringify({ difficulty: challenge.difficulty, memorySize: challenge.memorySize, iterations: challenge.iterations, windowSeconds: challenge.windowSeconds })}`)
      }
      if (url.hostname === `faucet.${network}.sui.io`) console.log(`${network}: faucet ${url.pathname} HTTP ${response.status()}`)
      if (response.status() >= 400) { const url = new URL(response.url()); networkErrors.push(`${response.status()} ${url.origin}${url.pathname}`) }
    })
    const page = await browser.context.newPage()
    for (let navigation = 0; navigation < 2; navigation++) {
      try {
        await page.goto(appOrigin + "/")
        await page.getByLabel("Email").waitFor({ timeout: 10000 })
        break
      } catch (error) {
        // Before login or funding, retry only Chromium's startup network change.
        if (navigation !== 0 || !networkErrors.some(message => message.includes("ERR_NETWORK_CHANGED"))) throw error
        await Bun.sleep(1000)
      }
    }
    await page.getByLabel("Email").fill(`${crypto.randomUUID()}@example.test`)
    await page.getByLabel("Password").fill(crypto.randomUUID())
    await page.getByLabel("Username (registration)").fill("feature16")
    await page.getByRole("button", { name: "Register", exact: true }).click()
    await page.getByRole("button", { name: "Approve", exact: true }).click()
    await page.waitForURL(url => url.origin === appOrigin)
    const cookie = (await browser.context.cookies()).find(item => item.name === "paid_session")!
    expect(cookie.domain).toBe("config.example.test"); expect(cookie.secure).toBe(true); expect(cookie.httpOnly).toBe(true)
    const paid = () => page.evaluate(async ({ origin, network }) => {
      const condition = { coinType: "COIN_TYPE_SUI", [network]: { enabled: true, priceConditions: [1,2,3,4,5,6,7].map(meterType => ({ meterType, useMarketPrice: true })) } }
      const response = await fetch(origin + "/outproxy", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "http://203.0.113.10:8080/value", method: "GET", paid: true, headers: [["x-paid-price-condition", JSON.stringify(condition)]] }) })
      return { status: response.status, body: await response.json() }
    }, { origin: configOrigin, network })
    const counterKey = await generateKeyPair("ES256", { extractable: true })
    const counter = async () => {
      const url = "http://203.0.113.10:8080/__test/upgrades"
      const response = await fetch(url, { headers: { authorization: `Bearer ${await generateProof(counterKey, url, "GET")}`, "x-request-id": crypto.randomUUID() } })
      expect(response.status).toBe(200)
      return (await response.json() as { requests: number }).requests
    }
    const initialRequests = await counter()
    const empty = await paid(); expect(empty.status).toBe(402); expect(empty.body.code).toBe("INSUFFICIENT_BALANCE"); expect(await counter()).toBe(initialRequests)
    await page.goto(configOrigin)
    const before = await page.evaluate(async () => (await fetch("/mining/status")).json())
    expect(before.balances).toEqual({ [network]: "0" })
    await page.exposeFunction("miningStage", (message: string) => { if (!message.startsWith("Mining failed")) lastStage = message; console.log(`${network}: ${message}`) })
    await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
      const element = document.querySelector("#mining-status")
      if (element) new MutationObserver(() => void (window as any).miningStage(element.textContent)).observe(element, { childList: true, subtree: true, characterData: true })
    }))
    await page.goto(configOrigin + "/mining")
    const waitForMining = () => page.evaluate(() => new Promise<string>((resolve, reject) => {
      const element = document.querySelector("#mining-status")!
      const observer = new MutationObserver(check)
      const timeout = setTimeout(() => { observer.disconnect(); reject(new Error("Mining did not finish within twenty-two minutes")) }, 1320000)
      function check() {
        const message = element.textContent ?? ""
        if (/funding complete|Mining failed/.test(message)) { clearTimeout(timeout); observer.disconnect(); resolve(message) }
      }
      observer.observe(element, { childList: true, subtree: true, characterData: true }); check()
    }))
    let terminal = await waitForMining()
    if (terminal.startsWith("Mining failed") && gasRequests === 0 && lastStage === `Mining ${network} faucet challenge` && (/signal timed out/i.test(terminal) || (/Failed to fetch|rate limit/i.test(terminal) && networkErrors.at(-1)?.includes(`faucet.${network}.sui.io/`)))) {
      console.log(`${network}: retrying the real faucet once after a transient failure`)
      await Bun.sleep(10000)
      await page.getByRole("button", { name: "Start mining", exact: true }).click()
      terminal = await waitForMining()
    }
    expect(terminal).toBe(`${network} funding complete`)
    const funded = await page.evaluate(async () => (await fetch("/mining/status")).json())
    expect(BigInt(funded.balances[network])).toBe(amount)
    expect(operations.filter(path => path.endsWith("/Deposit"))).toHaveLength(1)
    expect(operations.filter(path => path.endsWith("/BuyPoints"))).toHaveLength(1)
    expect(operations.filter(path => path === "/mining/redeem")).toHaveLength(1)
    expect(forbidden).toEqual([])
    await page.goto(appOrigin + "/__papp/gateway-config")
    const recovered = await paid()
    expect(recovered.status, JSON.stringify(recovered.body)).toBe(200)
    expect(recovered.body.proofValid).toBe(true)
    expect(recovered.body.cookiePresent).toBe(false)
    expect(recovered.body.coinEnvironment).toBe(network === "devnet" ? "3" : "2")
    const forwarded = JSON.parse(recovered.body.priceCondition)
    expect(forwarded[network]?.enabled).toBe(true)
    expect(forwarded[network === "devnet" ? "testnet" : "devnet"]?.enabled ?? false).toBe(false)
    expect(forwarded.mainnet?.enabled ?? false).toBe(false)
    expect(await counter()).toBe(initialRequests + 1)
    const identity = await fixtureFunding(cookie.value, appOrigin, "203.0.113.10", "203.0.113.11", "testing/feature14/no-cheating-cashier.json")
    const environment = network === "devnet" ? 3 : 2
    const providerCall = async (method: string, body: object) => {
      const url = "http://203.0.113.10:8080/account.v1.AccountService/" + method
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${await generateProof(identity.keypair, url, "POST")}`, "x-request-id": crypto.randomUUID(), "x-paid-price-condition": JSON.stringify({ coinType: "COIN_TYPE_SUI", [network]: { enabled: true, priceConditions: [1,2,3,4,5,6,7].map(meterType => ({ meterType, useMarketPrice: true })) } }) }, body: JSON.stringify(body) })
      expect(response.status).toBe(200)
      return response.json() as Promise<any>
    }
    await page.goto(configOrigin)
    let settled = false
    let lastSettlement: unknown
    for (let attempt = 0; attempt < 45; attempt++) {
      const feedback = (await providerCall("GetMeterFeedback", { externalRequestId: recovered.body.requestId })).feedback
      const downstream = BigInt(feedback?.totalPrice ?? 0)
      const balance = await page.evaluate(async () => (await fetch("/mining/status")).json())
      lastSettlement = { feedback, userBalance: balance.balances[network], expectedUserBalance: String(amount - 100_000n - downstream) }
      if (downstream > 0n && BigInt(balance.balances[network]) === amount - 100_000n - downstream) {
        expect(feedback.coinEnvironment).toBe(environment)
        expect(BigInt((await providerCall("GetBalance", { coinType: 1, coinEnvironment: environment })).balance)).toBe(amount - downstream)
        settled = true
        break
      }
      await Bun.sleep(1000)
    }
    expect(settled, JSON.stringify(lastSettlement)).toBe(true)
    expect(forbidden).toEqual([])
    console.log(`${network}: real receipt funded the user and real Cashier funding recovered the paid request`)
  } catch (error) {
    console.error(JSON.stringify(networkErrors.slice(-15)))
    const page = browser?.context.pages()[0]
    if (page) {
      const url = new URL(page.url())
      console.error(`Failed page: ${url.origin}${url.pathname}`)
      console.error((await page.locator("body").innerText({ timeout: 3000 }).catch(() => "")).slice(0, 1000))
    }
    throw error
  } finally {
    await browser?.close()
    for (const edge of edges) edge.closeAllConnections()
    for (const edge of edges) await new Promise<void>(resolve => edge.close(() => resolve()))
    idp.kill(); await idp.exited
    await rm(directory, { recursive: true, force: true })
  }
}, 2700000)
