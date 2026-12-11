import { chromium } from "playwright"
import { mkdir, chmod } from "node:fs/promises"
import { randomBytes, createHash, X509Certificate } from "node:crypto"

const state = process.env.PAID_DEMOS_STATE_DIR ?? `${process.env.HOME}/.local/state/paid-demos`
const origin = process.env.PAID_DEMOS_CONFIG_ORIGIN ?? "https://config.demo.localhost:36301"
const certificate = process.env.PAID_DEMOS_BROWSER_CERT ?? `${state}/tls/demo16-server.crt`
const args: string[] = []
if (new URL(origin).hostname.endsWith(".localhost")) {
  const spki = createHash("sha256").update(new X509Certificate(await Bun.file(certificate).text()).publicKey.export({ type: "spki", format: "der" })).digest("base64")
  const port = new URL(origin).port
  args.push(`--ignore-certificate-errors-spki-list=${spki}`, `--host-resolver-rules=MAP oidc.paid-feature12.test 127.0.0.1:${port}, MAP conduit.paid-feature12.test 127.0.0.1:${port}`)
}
const browser = await chromium.launch({ args })
const context = await browser.newContext()
const page = await context.newPage()
const credentials = { email: `demo-mining-${crypto.randomUUID()}@example.test`, username: "mining-demo", password: randomBytes(18).toString("hex") }
let deposits = 0, purchases = 0, redeems = 0
let gasRequests = 0, gasAtMiningStart = 0, miningEnvironment = ""
const retries = new Set<string>()
const failures: string[] = []
context.on("request", request => {
  const path = new URL(request.url()).pathname
  if (path.endsWith("/CreditBalance")) failures.push("Unexpected direct balance credit")
  if (path.endsWith("/Deposit")) deposits++
  if (path.endsWith("/BuyPoints")) purchases++
  if (path === "/mining/redeem") redeems++
  if (path === "/v3/gas") gasRequests++
})
context.on("requestfailed", request => {
  const url = new URL(request.url())
  if (failures.length < 10) failures.push(`${request.method()} ${url.origin}${url.pathname}: ${request.failure()?.errorText}`)
})
try {
  await page.goto(origin, { waitUntil: "domcontentloaded" })
  await page.getByLabel("Email").fill(credentials.email)
  await page.getByLabel("Password").fill(credentials.password)
  await page.getByLabel("Username (registration)").fill(credentials.username)
  await page.getByRole("button", { name: "Register", exact: true }).click()
  await page.waitForURL(url => url.origin === origin, { timeout: 30000 })
  const before = await page.evaluate(async () => {
    const response = await fetch("/mining/status")
    if (!response.ok) throw new Error(`Mining status returned ${response.status}`)
    return response.json()
  })
  if (Object.values(before.balances).some(value => BigInt(String(value)) !== 0n)) throw new Error("Fresh user was credited before mining")
  const cookie = (await context.cookies(origin)).find(item => item.name === "paid_session")
  if (!cookie?.secure || !cookie.httpOnly || cookie.domain !== new URL(origin).hostname) throw new Error("Missing host-only config session")
  await mkdir(`${state}/demo16`, { recursive: true })
  await Bun.write(`${state}/demo16/browser-user.json`, JSON.stringify(credentials))
  await chmod(`${state}/demo16/browser-user.json`, 0o600)
  console.log("Fresh signed-in account has zero balances and a host-only session")
  await page.exposeFunction("reportMiningStage", (message: string) => {
    const environment = message.match(/^Mining (devnet|testnet) faucet challenge$/)?.[1]
    if (environment) { miningEnvironment = environment; gasAtMiningStart = gasRequests }
    console.log("Mining:", message)
  })
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const status = document.querySelector("#mining-status")
      if (!status) return
      let last = ""
      new MutationObserver(() => {
        const message = status.textContent ?? ""
        if (message !== last) { last = message; void (window as any).reportMiningStage(message) }
      }).observe(status, { childList: true, subtree: true, characterData: true })
    })
  })
  await page.goto(origin + "/mining", { waitUntil: "domcontentloaded" })
  let status = ""
  for (let attempt = 0; attempt <= before.environments.length; attempt++) {
    const snapshot = await page.evaluate(async () => (await fetch("/mining/status")).json())
    const configurations = before.environments.map((item: { environment: string; buyAmount: string }) => ({ ...item, funded: BigInt(String(snapshot.balances[item.environment])) === BigInt(item.buyAmount) }))
    try {
      status = await page.evaluate((configurations: { environment: string; funded: boolean }[]) => new Promise<string>((resolve, reject) => {
    const element = document.querySelector("#mining-status")!
    const environments = configurations.map(item => item.environment)
    const completed = new Set(configurations.filter(item => item.funded).map(item => item.environment))
    let last = ""
    const timeout = setTimeout(() => { observer.disconnect(); reject(new Error("Browser funding timed out")) }, 5400000)
    const observer = new MutationObserver(check)
    function check() {
      const message = element.textContent ?? ""
      if (message === last) return
      last = message
      if (message.includes("Mining failed")) {
        clearTimeout(timeout)
        observer.disconnect()
        reject(new Error(message))
        return
      }
      for (const environment of environments) if (message === `${environment} funding complete`) completed.add(environment)
      if (completed.size === environments.length) {
        clearTimeout(timeout)
        observer.disconnect()
        resolve(message)
      }
    }
    observer.observe(element, { childList: true, subtree: true, characterData: true })
    check()
      }), configurations)
      break
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("signal timed out") || !miningEnvironment || retries.has(miningEnvironment) || gasRequests !== gasAtMiningStart || attempt === before.environments.length) throw error
      retries.add(miningEnvironment)
      console.log(`Retrying real ${miningEnvironment} proof of work once; no payout was submitted`)
      await page.waitForFunction(() => !(document.querySelector<HTMLButtonElement>("#mining-start")!).disabled, undefined, { timeout: 30000 })
      await page.getByRole("button", { name: "Start mining", exact: true }).click()
      await page.waitForFunction(() => document.querySelector("#mining-status")?.textContent?.startsWith("Mining ") && !document.querySelector("#mining-status")?.textContent?.includes("failed"), undefined, { timeout: 30000 })
    }
  }
  if (status.includes("failed")) throw new Error(status)
  const after = await page.evaluate(async () => (await fetch("/mining/status")).json())
  for (const configuration of before.environments) {
    if (BigInt(String(after.balances[configuration.environment])) !== BigInt(configuration.buyAmount)) throw new Error(`${configuration.environment} receipt did not credit the exact purchased amount`)
  }
  if (deposits !== before.environments.length || purchases !== deposits || redeems !== deposits || failures.some(item => item === "Unexpected direct balance credit")) throw new Error("Funding did not follow the Exchange receipt flow for every environment")
  if (await page.getByRole("button", { name: "Stop", exact: true }).isEnabled()) await page.getByRole("button", { name: "Stop", exact: true }).click()
  console.log(JSON.stringify({ status, balances: after.balances, deposits, purchases, redeems }))
  const demo = await Bun.file(`${state}/demo-urls.json`).json()
  const app = new URL(process.env.PAID_DEMOS_PAPP_URL ?? demo.conduitURL)
  app.port = new URL(origin).port
  const paidRead = context.waitForEvent("response", { predicate: response => {
    if (!response.ok() || !response.url().endsWith("/outproxy")) return false
    try { return String(response.request().postDataJSON()?.url).includes("replica.") } catch { return false }
  }, timeout: 180000 }).catch(() => null)
  await page.goto(app.origin + "/conduit/", { waitUntil: "domcontentloaded" })
  await page.getByRole("button", { name: "Approve", exact: true }).click({ timeout: 60000 })
  if (!await paidRead) throw new Error("Conduit did not complete a paid replica read")
  await page.getByRole("link", { name: "Global Feed", exact: true }).first().waitFor({ timeout: 60000 })
  console.log("Approved Conduit rendered its feed after a successful paid replica read")
  const balanceResponse = await context.request.get(origin + "/mining/status")
  if (!balanceResponse.ok()) throw new Error("Could not verify balances after the paid read")
  const settled = await balanceResponse.json()
  if (BigInt(settled.balances.devnet) >= BigInt(after.balances.devnet)) throw new Error("Paid requests did not debit devnet points")
  if (settled.balances.testnet !== after.balances.testnet) throw new Error("Devnet paid requests changed the user's testnet balance")
  if (failures.some(item => item === "Unexpected direct balance credit")) throw new Error("Paid recovery called CreditBalance")
  console.log(JSON.stringify({ remainingBalances: settled.balances }))
  console.log(`Credentials saved privately to ${state}/demo16/browser-user.json`)
} catch (error) {
  console.error("Browser funding check failed:", error instanceof Error ? error.message : String(error))
  console.error(JSON.stringify(failures))
  const url = new URL(page.url())
  console.error(`Page: ${url.origin}${url.pathname}`)
  console.error((await page.locator("body").innerText({ timeout: 3000 }).catch(() => "")).slice(0, 1000))
  throw error
} finally {
  await browser.close()
}
