import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { launchBrowser } from "../shared/browsers.ts"
import { createLocalTls } from "../shared/tls.ts"
import { createHttpsEdge } from "../shared/https-edge.ts"
import { fixtureFunding } from "./funding.ts"
import { generateKeyPair, generateProof } from "dpop"
import { decodeJwt, SignJWT } from "jose"
import type { Page } from "playwright"

const configOrigin = "https://config.example.test:3003"
const appOrigin = "https://feature14.paid.example.test:3003"
const issuer = "http://feature14-browser.feature14-ci.svc.cluster.local:4000"
const providerOrigin = "http://203.0.113.10:8080"
const userAccount = "http://feature14-account.feature14-ci.svc.cluster.local:8080/account.v1.AccountService/"
const exchangeAccount = "http://203.0.113.11:8080/account.v1.AccountService/"
const providerFixture = providerOrigin + "/__test/upgrades"
const counterKey = generateKeyPair("ES256", { extractable: true })

const deployedTest = process.env.FEATURE14_DEPLOYED_TEST === "1" ? test : test.skip

async function expectSocketRejected(page: Page) {
  const count = async () => {
    const response = await fetch(providerFixture, { headers: { authorization: `Bearer ${await generateProof(await counterKey, providerFixture, "GET")}`, "x-request-id": crypto.randomUUID() } })
    if (!response.ok) throw new Error(`Provider fixture counter returned ${response.status}`)
    return (await response.json() as { upgrades: number }).upgrades
  }
  const before = await count()
  const opened = await page.evaluate(async ({ config, provider }) => new Promise<boolean>((resolve, reject) => {
    const url = new URL(config + "/ws")
    url.protocol = "wss:"
    url.searchParams.set("url", provider.replace(/^http:/, "ws:") + "/ws")
    const socket = new WebSocket(url, ["paid-echo"])
    const timer = setTimeout(() => { socket.close(); reject(new Error("WebSocket rejection timed out")) }, 10000)
    socket.onopen = () => { clearTimeout(timer); socket.close(); resolve(true) }
    socket.onclose = () => { clearTimeout(timer); resolve(false) }
  }), { config: configOrigin, provider: providerOrigin })
  expect(opened).toBe(false)
  expect(await count()).toBe(before)
}

async function restartGateway() {
  const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount"
  const token = (await Bun.file(serviceAccount + "/token").text()).trim()
  const ca = await Bun.file(serviceAccount + "/ca.crt").text()
  const url = "https://kubernetes.default.svc/apis/apps/v1/namespaces/feature14-ci/deployments/feature14"
  const headers = { authorization: `Bearer ${token}` }
  const patched = await fetch(url, {
    method: "PATCH", headers: { ...headers, "content-type": "application/merge-patch+json" }, tls: { ca },
    body: JSON.stringify({ spec: { template: { metadata: { annotations: { "feature14-test-restart": crypto.randomUUID() } } } } }),
  })
  if (!patched.ok) throw new Error(`Gateway restart failed: ${patched.status} ${await patched.text()}`)
  const generation = (await patched.json() as { metadata: { generation: number } }).metadata.generation
  for (let attempt = 0; attempt < 180; attempt++) {
    const response = await fetch(url, { headers, tls: { ca } })
    if (!response.ok) throw new Error(`Gateway rollout check failed: ${response.status}`)
    const deployment = await response.json() as { status: { observedGeneration?: number; replicas?: number; updatedReplicas?: number; readyReplicas?: number } }
    const status = deployment.status
    if ((status.observedGeneration ?? 0) >= generation && status.replicas === 1 && status.updatedReplicas === 1 && status.readyReplicas === 1) return
    await Bun.sleep(1000)
  }
  throw new Error("Gateway restart did not become ready")
}

async function deployedJourney(kind: "http" | "websocket" | "deposit") {
  const directory = await mkdtemp(join(tmpdir(), "feature14-deployed-"))
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", key.privateKey)
  delete jwk.key_ops
  await Bun.write(join(directory, "idp.json"), JSON.stringify(jwk))
  const { ca, certificate, privateKey, spki } = await createLocalTls(directory, ["config.example.test", "*.paid.example.test"])
  const idp = Bun.spawn([process.execPath, "testing/shared/oidc-idp.ts"], {
    env: { ...process.env, PORT: "4000", OIDC_KEY_FILE: join(directory, "idp.json"), OIDC_ISSUER: issuer, OIDC_CALLBACK: configOrigin + "/login/callback" },
    stdout: "ignore", stderr: "pipe",
  })
  const edge = createHttpsEdge({ host: "feature14.feature14-ci.svc.cluster.local", port: 3003, cert: await Bun.file(certificate).text(), key: await Bun.file(privateKey).text() })
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
  try {
    await new Promise<void>((resolve, reject) => { edge.once("error", reject); edge.listen(3003, "0.0.0.0", resolve) })
    browser = await launchBrowser("chromium", { ca, spki, hostResolverRules: "MAP *.example.test 127.0.0.1" })
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await fetch(issuer + "/healthz").then(response => response.ok).catch(() => false)) break
      if (attempt === 99) throw new Error("OIDC fixture did not become reachable through its Kubernetes service")
      await Bun.sleep(100)
    }
    const page = await browser.context.newPage()
    await page.goto(appOrigin + "/__papp/gateway-config")
    const signedOut = await page.evaluate(async origin => {
      const response = await fetch(origin + "/healthz", { credentials: "include" })
      return { status: response.status, body: await response.json() }
    }, configOrigin)
    expect(signedOut.status).toBe(401)
    expect(signedOut.body.code).toBe("SIGN_IN_REQUIRED")
    if (kind === "websocket") await expectSocketRejected(page)
    await page.goto(appOrigin + "/")
    await page.getByLabel("Email").waitFor()
    expect((await browser.context.cookies()).find(item => item.name === "paid_login")).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax" })
    await page.getByLabel("Email").fill(`${crypto.randomUUID()}@example.test`)
    await page.getByLabel("Password").fill("fixture-password")
    await page.getByLabel("Username (registration)").fill("feature14")
    await page.getByRole("button", { name: "Register" }).click()
    await page.getByRole("button", { name: "Approve" }).click()
    await page.goto(configOrigin)
    expect(await page.getByText(appOrigin, { exact: false }).count()).toBeGreaterThan(0)
    const cookie = (await browser.context.cookies()).find(item => item.name === "paid_session")
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict" })
    await page.goto(appOrigin + "/__papp/gateway-config")
    const contract = await page.evaluate(async origin => {
      const get = (path: string, method = "GET") => fetch(origin + path, { method, credentials: "include" }).then(response => response.status)
      return Promise.all([get("/healthz"), get("/config"), get("/budget"), get("/token", "POST")])
    }, configOrigin)
    expect(contract).toEqual([200, 200, 200, 404])
    const other = await browser.context.newPage()
    await other.goto("https://other.paid.example.test:3003/__papp/gateway-config")
    const rejected = await other.evaluate(async origin => {
      const response = await fetch(origin + "/healthz", { credentials: "include" })
      return { status: response.status, body: await response.json() }
    }, configOrigin)
    expect(rejected.status).toBe(403)
    expect(rejected.body.code).toBe("APPROVAL_REQUIRED")
    if (kind === "websocket") await expectSocketRejected(other)
    await other.close()
    const result = await page.evaluate(async origin => {
      const response = await fetch(origin + "/outproxy", {
        method: "POST", credentials: "include", headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/", method: "GET", headers: [], paid: true }),
      })
      return { status: response.status, body: await response.json() }
    }, configOrigin)
    expect(result.status).toBe(402)
    expect(result.body.code).toBe("INSUFFICIENT_BALANCE")
    if (kind === "websocket") await expectSocketRejected(page)

    const funding = await fixtureFunding(cookie!.value, appOrigin, "203.0.113.10", "203.0.113.11")
    async function post(url: string, body: object, headers: Record<string, string>) {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-request-id": crypto.randomUUID(), ...headers }, body: JSON.stringify(body) })
      if (!response.ok) throw new Error(`Fixture account request failed: ${response.status} ${await response.text()}`)
      return response.json() as Promise<any>
    }
    const localHeaders = { "x-user-id": funding.userPrincipal }
    await post(userAccount + "CreditBalance", { amount: "1000000000000" }, localHeaders)
    const creditUrl = providerOrigin + "/account.v1.AccountService/CreditBalance"
    if (kind === "deposit") {
      const balanceUrl = providerOrigin + "/account.v1.AccountService/GetBalance"
      const response = await fetch(balanceUrl, {
        method: "POST", headers: { "content-type": "application/json", "x-request-id": crypto.randomUUID(), authorization: `Bearer ${await generateProof(funding.keypair, balanceUrl, "POST")}` }, body: "{}",
      })
      if (response.ok) expect(BigInt((await response.json() as { balance: string }).balance)).toBe(0n)
      else {
        expect(response.status).toBe(403)
        expect(await response.text()).toContain("account not found")
      }
      const exchangeCredit = exchangeAccount + "CreditBalance"
      await post(exchangeCredit, { amount: "1000000000", coinType: 1, coinEnvironment: 3 }, { authorization: `Bearer ${await generateProof(funding.exchangeKeypair!, exchangeCredit, "POST")}` })
    } else {
      await post(creditUrl, { amount: "1000000000000" }, { authorization: `Bearer ${await generateProof(funding.keypair, creditUrl, "POST")}` })
    }
    if (kind === "websocket") {
      // Exercise the budget gate with both meters funded, independently of the
      // insufficient-balance check above.
      await page.goto(configOrigin)
      await page.getByText("Advanced settings").click()
      const budgetInput = page.getByLabel("Daily budget")
      const previousBudget = await budgetInput.inputValue()
      const saveBudget = async () => {
        const [response] = await Promise.all([
          page.waitForResponse(response => response.url() === configOrigin + "/config" && response.request().method() === "PUT"),
          page.getByRole("button", { name: "Save settings" }).click(),
        ])
        expect(response.status()).toBe(200)
      }
      await budgetInput.fill("0")
      await saveBudget()
      const appPage = await browser.context.newPage()
      await appPage.goto(appOrigin + "/__papp/gateway-config")
      const budget = await appPage.evaluate(async origin => (await fetch(origin + "/budget", { credentials: "include" })).json(), configOrigin)
      expect(budget.remaining).toBe("0")
      await expectSocketRejected(appPage)
      await appPage.close()
      await budgetInput.fill(previousBudget)
      await saveBudget()
      await page.goto(appOrigin + "/__papp/gateway-config")
    }
    const balance = async () => BigInt((await post(userAccount + "GetBalance", {}, localHeaders)).balance)
    async function waitForCharges(before: bigint, requestId: string) {
      const feedbackUrl = providerOrigin + "/account.v1.AccountService/GetMeterFeedback"
      let downstream = 0n, after = before
      for (let attempt = 0; attempt < 150; attempt++) {
        const feedback = await post(feedbackUrl, { externalRequestId: requestId }, { authorization: `Bearer ${await generateProof(funding.keypair, feedbackUrl, "POST")}` })
        downstream = BigInt(feedback.feedback?.totalPrice ?? "0")
        after = await balance()
        if (downstream > 0n && after === before - 100000n - downstream) return
        await Bun.sleep(200)
      }
      throw new Error(`Local usage and provider feedback did not reconcile: before=${before}, after=${after}, provider=${downstream}`)
    }
    if (kind === "http" || kind === "deposit") {
      const beforeHttp = await balance()
      const paid = await page.evaluate(async ({ config, provider }) => {
        const response = await fetch(config + "/outproxy", {
          method: "POST", credentials: "include", headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: provider + "/value", method: "GET", headers: [], paid: true }),
        })
        return { status: response.status, body: await response.json() }
      }, { config: configOrigin, provider: providerOrigin })
      expect(paid.status).toBe(200)
      expect(paid.body).toMatchObject({ proofValid: true, cookiePresent: false, principal: funding.providerPrincipal })
      expect(paid.body.principal).not.toBe(funding.userPrincipal)
      expect(paid.body.requestId).toBeTruthy()
      await waitForCharges(beforeHttp, paid.body.requestId)
      if (kind === "deposit") {
        const readBudget = () => page.evaluate(async origin => (await fetch(origin + "/budget", { credentials: "include" })).json(), configOrigin)
        const beforeRestart = await readBudget()
        expect(BigInt(beforeRestart.spent)).toBeGreaterThan(0n)
        await restartGateway()
        // Deployment readiness can precede Service endpoint propagation. Wait
        // for the same browser session to reach the replacement through Envoy.
        let healthStatus = 0
        for (let attempt = 0; attempt < 60 && healthStatus !== 200; attempt++) {
          healthStatus = await page.evaluate(async origin => {
            try { return (await fetch(origin + "/healthz", { credentials: "include" })).status }
            catch { return 0 }
          }, configOrigin)
          if (healthStatus !== 200) await Bun.sleep(500)
        }
        expect(healthStatus).toBe(200)
        expect(await readBudget()).toEqual(beforeRestart)
        const health = await page.evaluate(async origin => (await fetch(origin + "/healthz", { credentials: "include" })).status, configOrigin)
        expect(health).toBe(200)
        const afterRestart = await page.evaluate(async ({ config, provider }) => {
          const response = await fetch(config + "/outproxy", {
            method: "POST", credentials: "include", headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: provider + "/value", method: "GET", headers: [], paid: true }),
          })
          return { status: response.status, body: await response.json() }
        }, { config: configOrigin, provider: providerOrigin })
        expect(afterRestart.status).toBe(200)
        expect(afterRestart.body).toMatchObject({ proofValid: true, principal: funding.providerPrincipal })
        expect(await readBudget()).toEqual(beforeRestart)
      }
    } else {
      const beforeSocket = await balance()
      const socketResult = await page.evaluate(async ({ config, provider }) => new Promise<{ observation: any; protocol: string; text: string; binary: number[] }>((resolve, reject) => {
      const url = new URL(config + "/ws")
      url.protocol = "wss:"
      url.searchParams.set("url", provider.replace(/^http:/, "ws:") + "/ws")
      const socket = new WebSocket(url, ["paid-echo"])
      socket.binaryType = "arraybuffer"
      let observation: any, text = "", binary: number[] = []
      socket.onerror = () => reject(new Error("WebSocket failed"))
      socket.onmessage = event => {
        if (!observation) {
          observation = JSON.parse(event.data)
          socket.send("hello")
          socket.send(new Uint8Array([0, 127, 255]))
        } else if (typeof event.data === "string") text = event.data
        else binary = [...new Uint8Array(event.data)]
        if (text && binary.length) socket.close(1000, "done")
      }
      socket.onclose = event => event.code === 1000 && observation && text && binary.length
        ? resolve({ observation, protocol: socket.protocol, text, binary })
        : reject(new Error(`WebSocket closed unexpectedly: ${event.code}`))
      }), { config: configOrigin, provider: providerOrigin })
      expect(socketResult.protocol).toBe("paid-echo")
      expect(socketResult.text).toBe("hello")
      expect(socketResult.binary).toEqual([0, 127, 255])
      expect(socketResult.observation).toMatchObject({ proofValid: true, cookiePresent: false, principal: funding.providerPrincipal })
      expect(socketResult.observation.principal).not.toBe(funding.userPrincipal)
      expect(socketResult.observation.requestId).toBeTruthy()
      await waitForCharges(beforeSocket, socketResult.observation.requestId)
      const expired = await new SignJWT({ ...decodeJwt(cookie!.value), exp: Math.floor(Date.now() / 1000) - 60 })
        .setProtectedHeader({ alg: "HS256" })
        .sign(new TextEncoder().encode("feature14-test-session-secret-32-bytes"))
      await browser.context.addCookies([{ name: cookie!.name, value: expired, domain: cookie!.domain, path: cookie!.path, secure: true, httpOnly: true, sameSite: "Strict" }])
      await expectSocketRejected(page)
    }
  } finally {
    await browser?.close()
    await new Promise<void>(resolve => edge.close(() => resolve()))
    idp.kill()
    await idp.exited
    await rm(directory, { recursive: true, force: true })
  }
}

deployedTest("deployed OIDC approval and funded HTTP reconcile through both parties", () => deployedJourney("http"), 150000)
deployedTest("deployed browser WebSocket relays and reconciles through both parties", () => deployedJourney("websocket"), 150000)
deployedTest("Cashier deposit and user budget survive a gateway restart", () => deployedJourney("deposit"), 300000)
