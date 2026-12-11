import { test, expect } from "bun:test"
import { CID } from "multiformats/cid"
import { sha256 } from "multiformats/hashes/sha2"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { createGateway, buildGatewayWorker } from "../../applications/papp-gateway/src/server.ts"
import { UserStore, accountId } from "../../applications/papp-gateway/src/user-server/store.ts"
import { UserAuth } from "../../applications/papp-gateway/src/user-server/auth.ts"
import { createPublicUserServer } from "../../applications/papp-gateway/src/user-server/public.ts"
import { pappId, proposerPrincipal } from "../../applications/papp-sdk/src/lib.ts"
import { releaseTag, signReleaseVariant } from "../../applications/papp-sdk/src/variant.ts"
import { signManifest } from "../../proposer/app-packer/papp.ts"
import { packFiles } from "../../applications/ipfs/src/pack.ts"
import { DirectAccessTokenProvider } from "../../applications/client-auth/src/lib.ts"
import { jwtVerify } from "jose"
import { launchBrowser } from "../shared/browsers.ts"
import { createLocalTls } from "../shared/tls.ts"

const databaseUrl = process.env.USER_SERVER_TEST_MYSQL
const browserTest = databaseUrl ? test : test.skip

browserTest("browser signs in, approves a pApp and fetches its IPFS content through the paid proxy", async () => {
  const directory = mkdtempSync(tmpdir() + "/paid-feature14-browser-")
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", keys.privateKey)
  delete jwk.key_ops
  await Bun.write(directory + "/key.json", JSON.stringify(jwk))
  const reserve = () => { const server = Bun.serve({ port: 0, fetch: () => new Response() }); const port = server.port; server.stop(); return port }
  const port = reserve(), idpPort = reserve()
  const configOrigin = `https://config.example.test:${port}`
  const issuer = `http://127.0.0.1:${idpPort}`
  const idp = Bun.spawn([process.execPath, "testing/shared/oidc-idp.ts"], { env: { ...process.env, PORT: String(idpPort), OIDC_KEY_FILE: directory + "/key.json", OIDC_ISSUER: issuer, OIDC_CALLBACK: configOrigin + "/login/callback" }, stdout: "ignore", stderr: "pipe" })
  const store = new UserStore(databaseUrl!, true)
  let gateway: ReturnType<typeof Bun.serve> | undefined
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
  try {
    const { ca, certificate, privateKey, spki } = await createLocalTls(directory, ["config.example.test", "*.paid.example.test"])
    await store.migrate()
    let ready = false
    for (let i = 0; i < 100; i++) {
      try { ready = (await fetch(issuer + "/healthz")).ok } catch {}
      if (ready) break
      await Bun.sleep(50)
    }
    if (!ready) throw new Error(`OIDC fixture failed: ${await new Response(idp.stderr).text()}`)
    const owner = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
    const proposer = await proposerPrincipal(await crypto.subtle.exportKey("jwk", owner.publicKey))
    const id = await pappId("feature14-browser", proposer)
    const packed = await packFiles({ "index.html": new TextEncoder().encode("<h1>Feature 14 app</h1>"), "hello.txt": new TextEncoder().encode("IPFS content"), "fresh.txt": new TextEncoder().encode("Fresh IPFS content") })
    const functionality = { behavior: { name: "papp-render", maintainer: proposer, tag: "v1" }, variant: { name: id, maintainer: proposer, tag: releaseTag(new Date()) } }
    const manifest = await signManifest(owner, { name: "feature14-browser", proposer, version: 1, webpage: `ipfs://${packed.root}`, functionality })
    const bytes = new TextEncoder().encode(JSON.stringify(manifest))
    const manifestCid = CID.createV1(0x55, await sha256.digest(bytes)).toString()
    const blocks = new Map(packed.blocks)
    blocks.set(manifestCid, bytes)
    const anchor = await signReleaseVariant(owner, functionality, manifestCid)
    const advertisement = { functionality, providers: [{ origin: "https://storage.test", principal: proposer, expireTime: new Date(Date.now() + 3600000).toISOString() }] }
    const requests: string[] = []
    const providerKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
    const auth = new UserAuth({ issuer, clientId: "realworld", callbackUrl: configOrigin + "/login/callback", sessionSecret: "feature14-browser-session-secret-32-bytes" })
    const user = createPublicUserServer({ store, auth, configOrigin, pappDomain: "paid.example.test", defaults: { indices: ["https://index.test"], providerScorings: [], dailyBudget: "100000" }, tokenProvider: async () => new DirectAccessTokenProvider(providerKey), fetch: (async (input, init) => {
      const url = String(input)
      const authorization = new Headers(init?.headers).get("authorization") ?? ""
      expect(authorization).toStartWith("Bearer ")
      const { payload } = await jwtVerify(authorization.slice("Bearer ".length), providerKey.publicKey)
      const expected = new URL(url); expected.search = ""; expected.hash = ""
      expect(payload.htu).toBe(expected.href)
      expect(payload.htm).toBe(init?.method ?? "GET")
      requests.push(url)
      if (url === "https://index.test/sql") return Response.json({ columns: ["advertisement"], rows: [[advertisement]] })
      if (url.endsWith("/GetProtectedValueAnchor")) return Response.json({ anchor })
      if (url.startsWith("https://storage.test/applications/user/public/value/")) {
        const cid = url.split("/").pop()!
        return blocks.has(cid) ? new Response(blocks.get(cid)) : new Response(null, { status: 404 })
      }
      throw new Error("Unexpected upstream " + url)
    }) as typeof fetch })
    const app = createGateway({ gateway: "paid.example.test", userServer: user.fetch, userServerOrigin: configOrigin, worker: await buildGatewayWorker() })
    gateway = Bun.serve({ hostname: "0.0.0.0", port, tls: { cert: Bun.file(certificate), key: Bun.file(privateKey) }, fetch: app })
    browser = await launchBrowser("chromium", { ca, spki, hostResolverRules: "MAP *.example.test 127.0.0.1" })
    const page = await browser.context.newPage()
    await page.goto(`https://${id}.paid.example.test:${port}/`)
    await page.getByLabel("Email").fill("feature14@example.com")
    await page.getByLabel("Password").fill("password")
    await page.getByLabel("Username (registration)").fill("feature14")
    await page.getByRole("button", { name: "Register" }).click()
    try {
      await page.getByRole("button", { name: "Approve" }).click({ timeout: 10000 })
    } catch (error) {
      throw new Error(`Approval unavailable at ${page.url()}: ${await page.locator("body").innerText()}`, { cause: error })
    }
    try {
      await page.getByRole("heading", { name: "Feature 14 app" }).waitFor({ timeout: 10000 })
    } catch (error) {
      throw new Error(`App did not load at ${page.url()}: ${await page.locator("body").innerText()}`, { cause: error })
    }
    expect(await page.evaluate(async root => (await fetch(`/ipfs/${root}/hello.txt`)).text(), packed.root.toString())).toBe("IPFS content")
    expect(requests.some(url => url.startsWith("https://storage.test/"))).toBe(true)
    const issuerCookie = await page.context().cookies()
    expect(issuerCookie.some(cookie => cookie.name === "paid_session" && cookie.httpOnly && cookie.secure && cookie.sameSite === "Strict")).toBe(true)
    const appOrigin = `https://${id}.paid.example.test:${port}`
    const rows = await store.sql`SELECT account_id FROM user_server_approvals WHERE origin = ${appOrigin}`
    expect(rows.length).toBe(1)
    const original = appOrigin + "/restore?tab=1"
    await page.goto(original)
    const settingsPage = await browser.context.newPage()
    await settingsPage.goto(configOrigin)
    await settingsPage.locator("form").filter({ hasText: appOrigin }).getByRole("button", { name: "Remove" }).click()
    await settingsPage.close()
    await page.evaluate(root => { void fetch(`/ipfs/${root}/fresh.txt`).catch(() => {}) }, packed.root.toString())
    await page.getByRole("button", { name: "Approve" }).waitFor({ timeout: 10000 })
    await page.getByRole("button", { name: "Approve" }).click()
    await page.getByRole("heading", { name: "Feature 14 app" }).waitFor({ timeout: 10000 })
    expect(page.url()).toBe(original)
    await page.context().clearCookies({ name: "paid_session" })
    await page.evaluate(() => {
      fetch("https://paid.invalid/budget", { headers: { "x-paid-functionality": JSON.stringify({ behavior: { name: "papp-budget" } }) } }).catch(() => {})
    })
    await page.getByLabel("Email").fill("feature14@example.com")
    await page.getByLabel("Password").fill("password")
    await page.getByRole("button", { name: "Log in" }).click()
    await page.getByRole("heading", { name: "Feature 14 app" }).waitFor({ timeout: 10000 })
    await page.goto(configOrigin)
    await page.getByText("Advanced settings").click()
    await page.getByLabel("Daily budget").fill("90000")
    await page.getByRole("button", { name: "Save settings" }).click()
    await page.getByText("Saved", { exact: true }).waitFor()
    await page.reload()
    await page.getByText("Advanced settings").click()
    expect(await page.getByLabel("Daily budget").inputValue()).toBe("90000")

    const second = await browser.context.browser()!.newContext()
    try {
      expect((await second.cookies()).some(cookie => cookie.name === "paid_session")).toBe(false)
      const otherPage = await second.newPage()
      await otherPage.goto(appOrigin + "/")
      await otherPage.getByLabel("Email").fill("feature14-second@example.com")
      await otherPage.getByLabel("Password").fill("password")
      await otherPage.getByLabel("Username (registration)").fill("second")
      await otherPage.getByRole("button", { name: "Register" }).click()
      await otherPage.getByRole("button", { name: "Approve" }).click()
      await otherPage.getByRole("heading", { name: "Feature 14 app" }).waitFor({ timeout: 10000 })
      await otherPage.goto(configOrigin)
      await otherPage.getByText("Advanced settings").click()
      expect(await otherPage.getByLabel("Daily budget").inputValue()).toBe("100000")
      const otherOrigin = `https://other.paid.example.test:${port}`
      await otherPage.goto(otherOrigin + "/__papp/gateway-config")
      const health = () => otherPage.evaluate(async origin => (await fetch(origin + "/healthz", { credentials: "include" })).status, configOrigin)
      expect(await health()).toBe(403)
      const target = otherOrigin + "/deep?tab=1"
      await otherPage.goto(configOrigin + "/?return=" + encodeURIComponent(target))
      await otherPage.getByRole("button", { name: "Approve" }).click()
      await otherPage.waitForURL(target)
      expect(await health()).toBe(200)
      const firstOther = await browser.context.newPage()
      await firstOther.goto(otherOrigin + "/__papp/gateway-config")
      expect(await firstOther.evaluate(async origin => (await fetch(origin + "/healthz", { credentials: "include" })).status, configOrigin)).toBe(403)
      await firstOther.close()
    } finally { await second.close() }
  } finally {
    await browser?.close()
    gateway?.stop(true)
    await store.close()
    idp.kill(); await idp.exited
    rmSync(directory, { recursive: true, force: true })
  }
}, 60000)
