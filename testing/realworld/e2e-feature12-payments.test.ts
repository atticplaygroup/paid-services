import { expect, test } from "bun:test"
import { generateMnemonic } from "@scure/bip39"
import { wordlist } from "@scure/bip39/wordlists/english.js"
import { parseCashierConfig } from "../../applications/cashier/src/config.ts"
import { createUserServer, type UserConfig } from "../fixtures/legacy-user-server.ts"
import { userConnection } from "../../applications/papp-sdk/src/transport.ts"
import type { Functionality } from "../../applications/router/src/types.ts"

interface LiveConfig {
  indexOrigin: string
  replicaFunctionality: Functionality
  providerScorings: UserConfig["providerScorings"]
  proposerOrigin: string
  proposerPrincipal: string
  oidcTokenFile: string
  accountOriginOverrides?: Record<string, string>
  manifestOriginOverrides?: Record<string, string>
  suiRpcUrl?: string
  providerDepositAmount?: string
}

const configFile = process.env.PAID_FEATURE12_E2E_CONFIG
// Publication, artifact sync, and import each run on a five-minute schedule.
const replicationTimeout = 18 * 60_000

test.skipIf(!configFile)("fresh devnet wallet funds discovery and reads a newly replicated Conduit article", async () => {
  const config = await Bun.file(configFile!).json() as LiveConfig
  const token = (await Bun.file(config.oidcTokenFile).text()).trim()
  const wallet = parseCashierConfig(JSON.stringify({
    accounts: [{
      principal: "integration-run",
      masterSecretMnemonic: generateMnemonic(wordlist),
      payments: [{
        mnemonic: generateMnemonic(wordlist), paymentCoin: "PAYMENT_COIN_SUI",
        paymentEnvironment: "PAYMENT_ENVIRONMENT_DEVNET", autoFaucet: true, suiRpcUrl: config.suiRpcUrl,
      }],
    }],
    defaultChainDepositAmount: "200000000",
    defaultProviderDepositAmount: config.providerDepositAmount ?? "50000000",
    accountOriginOverrides: config.accountOriginOverrides,
    manifestOriginOverrides: config.manifestOriginOverrides,
  }))
  const called = new Set<string>()
  const sqlOrigins = new Set<string>()
  const network = Object.assign((async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname.includes("CreditBalance") || url.pathname === "/v1/faucet:credit") {
      throw new Error("The public workflow cannot use fixture credit")
    }
    const response = await fetch(request, { redirect: "error" })
    if (response.ok) {
      called.add(url.pathname)
      if (url.pathname === "/sql") sqlOrigins.add(url.origin)
    }
    return response
  }) as typeof fetch, { preconnect: fetch.preconnect })
  const user = createUserServer({
    database: ":memory:", wallet, fetch: network,
    config: { indices: [config.indexOrigin], providerScorings: config.providerScorings, dailyBudget: "2000000000", recursiveDiscovery: true },
  })
  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: user.fetch })
  const profile = crypto.randomUUID()
  const identity = { app: "conduit-feature12-integration", proposer: config.proposerPrincipal, profile }
  let slug: string | undefined
  async function mutation(query: string, variables: Record<string, unknown>) {
    const response = await fetch(config.proposerOrigin + "/api", {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    })
    const result = await response.json()
    if (!response.ok || result.errors) throw new Error(`Proposer rejected mutation: ${JSON.stringify(result.errors ?? response.status)}`)
    return result.data
  }
  try {
    const session = await fetch(config.proposerOrigin + "/api/session", {
      method: "POST", redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: "{}",
    })
    expect(session.ok).toBe(true)
    const title = "Paid devnet integration " + crypto.randomUUID()
    const created = await mutation("mutation($input: ArticleInput!) { createArticle(input: $input) { slug } }", {
      input: { title, description: "Devnet replication", body: "Published through the proposer", tagList: ["feature12"] },
    })
    slug = created.createArticle.slug
    const browserLikeFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      headers.set("origin", `https://${identity.app}.paid.example.com`)
      return fetch(input, { ...init, headers })
    }) as typeof fetch
    const routed = await userConnection(local.url.origin, identity, browserLikeFetch).routed()
    let found = false
    let lastFailure = ""
    const deadline = Date.now() + replicationTimeout
    while (Date.now() < deadline) {
      try {
        const response = await routed("https://paid.invalid/sql", {
          method: "POST",
          headers: {
            "content-type": "application/json", "x-paid-retry": "true",
            "x-paid-functionality": JSON.stringify(config.replicaFunctionality),
          },
          body: JSON.stringify({ sql: "SELECT title FROM realworld.blog_article WHERE slug = ?", parameters: [slug] }),
        })
        if (!response.ok) throw new Error(`Replica HTTP ${response.status}: ${await response.text()}`)
        const data = await response.json() as { rows: string[][] }
        if (data.rows.some(row => row[0] === title)) { found = true; break }
        lastFailure = "article not yet present"
      } catch (error) {
        lastFailure = String(error)
      }
      await Bun.sleep(10_000)
    }
    expect(found, lastFailure).toBe(true)
    const bootstrapOrigin = new URL(config.indexOrigin).origin
    expect(sqlOrigins.has(bootstrapOrigin)).toBe(true)
    expect([...sqlOrigins].some(origin => origin !== bootstrapOrigin)).toBe(true)
    expect(called.has("/index.v1.IndexService/SearchProvider")).toBe(true)
    expect(called.has("/exchange.v1.ExchangeService/Deposit")).toBe(true)
    expect(called.has("/exchange.v1.ExchangeService/BuyPoints")).toBe(true)
    expect(called.has("/account.v1.AccountService/DepositOrCreateAccount")).toBe(true)
    expect(BigInt(user.budget(identity.app, identity.proposer).spent)).toBeGreaterThan(0n)
  } finally {
    if (slug) await mutation("mutation($slug: String!) { deleteArticle(slug: $slug) { id } }", { slug }).catch(error => console.warn(String(error)))
    await local.stop(true)
    user.close()
  }
}, replicationTimeout + 60_000)
