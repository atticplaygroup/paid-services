import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { generateKeyPair } from "dpop"
import { DirectAccessTokenProvider, createAuthenticatedFetch } from "../../applications/client-auth/src/lib.ts"
import { createUserServer } from "../fixtures/legacy-user-server.ts"
import { launchBrowser } from "../shared/browsers.ts"
import { createHttpsEdge } from "../shared/https-edge.ts"
import { createLocalTls } from "../shared/tls.ts"

const deployed = process.env.FEATURE12_DEPLOYED_TEST === "1" ? test : test.skip

deployed("published website, Echo and SuiNS alias work through deployed parties", async () => {
  const fixture = await Bun.file("/fixture/publication.json").json() as {
    siteID: string; siteRoot: string; echoID: string; echoURL: string; conduitURL: string;
    index: string; storage: string; echoOrigin: string; echoPrincipal: string; suinsLabel: string; scoring: any;
  }
  const directory = await mkdtemp(join(tmpdir(), "paid-feature12-browser-"))
  const { ca, certificate, privateKey, spki } = await createLocalTls(directory, ["sui.localhost", "*.sui.localhost"])
  const key = await generateKeyPair("ES256", { extractable: true })
  const paid = createAuthenticatedFetch(key)
  for (const origin of [fixture.index, fixture.storage, fixture.echoOrigin]) {
    const response = await paid(origin + "/account.v1.AccountService/CreditBalance", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ amount: "1000000000000" }) })
    if (!response.ok) throw new Error(`Browser funding failed at ${origin}: ${response.status}`)
  }
  const user = createUserServer({ database: ":memory:", config: { indices: [fixture.index], recursiveDiscovery: true, providerScorings: [fixture.scoring], dailyBudget: "1000000000" }, tokenProvider: async () => new DirectAccessTokenProvider(key) })
  const userService = Bun.serve({ hostname: "0.0.0.0", port: 3002, tls: { cert: Bun.file(certificate), key: Bun.file(privateKey) }, fetch: user.fetch })
  const edge = createHttpsEdge({ host: "feature12-gateway-envoy.feature12-gateway.svc.cluster.local", port: 8080, cert: await Bun.file(certificate).text(), key: await Bun.file(privateKey).text() })
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
  try {
    await new Promise<void>((resolve, reject) => { edge.once("error", reject); edge.listen(3003, "0.0.0.0", resolve) })
    const aliasOrigin = `https://${fixture.suinsLabel}.sui.localhost:3003`
    const alias = await fetch("https://localhost:3003/docs?tab=1", { headers: { host: `${fixture.suinsLabel}.sui.localhost:3003` }, redirect: "manual", tls: { ca: await Bun.file(ca).text() } })
    expect(alias.status).toBe(302)
    expect(new URL(alias.headers.get("location")!, aliasOrigin).href).toBe(`https://${fixture.echoID}.paid.localhost:3003/docs?tab=1`)
    browser = await launchBrowser("chromium", { ca, spki })
    const page = await browser.context.newPage()
    page.setDefaultTimeout(15000)
    const siteOrigin = `https://${fixture.siteID}.paid.localhost:3003`
    await page.goto(siteOrigin + "/")
    await page.getByLabel("User server address").fill("https://localhost:3002")
    await page.getByRole("button", { name: "Save and continue" }).click()
    await page.getByRole("heading", { name: "PAID Services" }).waitFor()
    await page.goto(`${siteOrigin}/ipfs/${fixture.siteRoot}/index.html`)
    await page.getByRole("heading", { name: "PAID Services" }).waitFor()
    expect(await page.getByRole("link", { name: "Open Conduit" }).getAttribute("href")).toBe(fixture.conduitURL)
    const css = await page.evaluate(async () => (await fetch("/css/site.css")).text())
    expect(css).toContain(".site-header")
    await page.getByRole("link", { name: "Run the quickstart" }).click()
    expect(await page.locator("body").innerText()).toContain("Welcome, PAID user!")
    await page.goto(siteOrigin + "/")
    await page.getByRole("link", { name: "Read the documentation" }).click()
    await page.getByRole("link", { name: "Concepts", exact: true }).first().click()
    await page.getByRole("link", { name: "Overview", exact: true }).first().click()
    await page.goto(siteOrigin + "/")
    await page.getByRole("link", { name: "Open Echo" }).click()
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true")
    await page.getByLabel("Message").fill("Hello from deployed Echo")
    await page.getByRole("button", { name: "Send" }).click()
    await page.waitForFunction(() => document.querySelector("output")?.textContent?.includes("Time: "))
    const output = await page.locator("output").innerText()
    expect(output).toContain("Hello from deployed Echo")
    expect(output).toContain(`Provider: ${fixture.echoPrincipal}`)
    expect(output).toMatch(/Time: \d{4}-\d\d-\d\dT/)
    await page.goto(aliasOrigin + "/")
    await page.waitForURL(fixture.echoURL)
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true")
  } finally {
    await browser?.close()
    await new Promise<void>(resolve => edge.close(() => resolve()))
    await userService.stop(true)
    user.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 180000)
