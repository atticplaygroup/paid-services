import { Cashier, type CashierConfig } from "../../../cashier/src/lib.ts"
import { sha256 } from "../../../cashier/src/identity.ts"
import type { AccessTokenProvider } from "../../../client-auth/src/lib.ts"
import type { UserConfig } from "./config.ts"
import { UserAuth } from "./auth.ts"
import { type AccountIdentity, UserStore } from "./store.ts"
import { publicFetch, resolvePublicTarget } from "./network.ts"
import { meterPrincipal, type MeterSelection, type UserMeter } from "./meter.ts"
import { CoinEnvironment } from "../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts"
import type { MiningConfig } from "./mining.ts"
import type { MainnetPaymentConfig } from "./payment.ts"

class InvalidReturnTarget extends Error {}

export interface PublicUserServerOptions {
  store: UserStore
  auth: UserAuth
  configOrigin: string
  pappDomain: string
  defaults: UserConfig
  wallet?: CashierConfig
  tokenProvider?: (profile: string) => Promise<AccessTokenProvider>
  allowDebugToken?: boolean
  fetch?: typeof fetch
  clock?: () => Date
  meter?: UserMeter
  mining?: MiningConfig
  miningScript?: string
  mainnetPayment?: MainnetPaymentConfig
  mainnetPaymentScript?: string
}

export function createPublicUserServer(options: PublicUserServerOptions) {
  type Provider = AccessTokenProvider & { getFeedbackAccess?: (providerOrigin: string) => Promise<{ origin: string; proof: string }> }
  const providers = new Map<string, Promise<Provider>>()
  const clock = options.clock ?? (() => new Date())

  function validPappOrigin(value: string): boolean {
    try {
      const url = new URL(value)
      const config = new URL(options.configOrigin)
      const suffix = "." + options.pappDomain
      const label = url.hostname.endsWith(suffix) ? url.hostname.slice(0, -suffix.length) : ""
      return url.origin === value && url.protocol === config.protocol && url.port === config.port && label !== "config" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
    } catch { return false }
  }

  function redirectTarget(value: string | null): string {
    if (!value) return options.configOrigin + "/"
    let url: URL
    try { url = new URL(value) } catch { throw new InvalidReturnTarget("Invalid pApp return URL") }
    if (!validPappOrigin(url.origin) || url.username || url.password) throw new InvalidReturnTarget("Invalid pApp return URL")
    return url.href
  }

  function cors(request: Request): Headers {
    const headers = new Headers({ vary: "Origin" })
    const origin = request.headers.get("origin") ?? ""
    if (validPappOrigin(origin)) {
      headers.set("access-control-allow-origin", origin)
      headers.set("access-control-allow-credentials", "true")
      headers.set("access-control-allow-methods", "GET, POST, OPTIONS")
      headers.set("access-control-allow-headers", "content-type,x-paid-proposer,x-paid-profile")
    }
    return headers
  }

  function legacyProfile(request: Request) {
    const id = request.headers.get("x-paid-profile")
    const proposer = request.headers.get("x-paid-proposer")
    return id && proposer ? { id, proposer } : undefined
  }

  function json(request: Request, value: unknown, status = 200) {
    const headers = cors(request)
    headers.set("content-type", "application/json")
    return new Response(JSON.stringify(value), { status, headers })
  }

  function provider(profile: string, account: string, app: string, proposer: string) {
    const key = JSON.stringify([account, profile])
    let instance = providers.get(key)
    if (!instance) {
      instance = (async () => {
        if (options.tokenProvider) return options.tokenProvider(profile)
        const wallet = options.wallet
        if (!wallet) throw new Error("Configure a cashier wallet")
        const source = wallet.accounts[0], payment = source?.payments[0]
        if (!source || !payment) throw new Error("Configure a payment method")
        const masterSecret = sha256(source.masterSecret, new TextEncoder().encode(profile))
        const cashier = new Cashier({ ...wallet, multiEnvironment: options.meter?.multiEnvironment || wallet.multiEnvironment, accounts: [{ ...source, principal: profile, masterSecret }] }, {
          fetch: options.fetch ?? publicFetch,
          providerDepositLimit: async () => BigInt((await budget(account, app)).remaining),
          onProviderDeposit: event => options.store.recordDeposit(account, app, proposer, clock().toISOString().slice(0, 10), event.amount),
        })
        return {
          async getAccessToken(request) { return (await cashier.getAccessToken({ htu: request.url, htm: request.method, preferredPaymentCoin: payment.paymentCoin, preferredPaymentEnvironment: payment.paymentEnvironment }, profile)).accessToken },
          async getFeedbackAccess(origin) { return cashier.getFeedbackAccess(origin, profile) },
        } satisfies Provider
      })()
      providers.set(key, instance)
      instance.catch(() => providers.delete(key))
    }
    return instance
  }

  async function scheduleFeedback(meter: UserMeter, paidProvider: Provider, principal: string, requestId: string, providerOrigin: string, selection?: MeterSelection) {
    const feedbackUrl = new URL("/account.v1.AccountService/GetMeterFeedback", providerOrigin).href
    const access = paidProvider.getFeedbackAccess
      ? await paidProvider.getFeedbackAccess(providerOrigin)
      : { origin: providerOrigin, proof: await paidProvider.getAccessToken({ url: feedbackUrl, method: "POST", headers: new Headers() }) }
    await meter.scheduleFeedback(principal, requestId, access.origin, `Bearer ${access.proof}`, selection)
  }

  async function budget(account: string, app: string) {
    const config = await options.store.config(account)
    const approvals = await options.store.approvals(account)
    const total = BigInt(config.dailyBudget)
    const sumWeights = approvals.reduce((sum, item) => sum + item.weight, 0)
    const weight = approvals.find(item => item.origin === app)?.weight ?? 0
    const scale = 1000000n
    const fraction = sumWeights > 0 ? BigInt(Math.floor(weight / sumWeights * Number(scale))) : 0n
    const daily = total * fraction / scale
    const entries = await options.store.spending(account, clock().toISOString().slice(0, 10))
    const spent = entries.filter(row => row.app === app).reduce((sum, row) => sum + BigInt(row.amount), 0n)
    const totalSpent = entries.reduce((sum, row) => sum + BigInt(row.amount), 0n)
    const remaining = [daily - spent, total - totalSpent].reduce((a, b) => a < b ? a : b)
    return { dailyBudget: daily.toString(), spent: spent.toString(), remaining: (remaining > 0n ? remaining : 0n).toString() }
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) })
    try {
      if (url.pathname === "/login") return options.auth.begin(redirectTarget(url.searchParams.get("return")))
      if (url.pathname === "/login/callback") return options.auth.callback(request)
      if (url.pathname === "/.well-known/paid-prices.json" && request.method === "GET" && options.meter) return options.meter.prices()
      const session = await options.auth.session(request)
      if (!session) {
        if (url.pathname === "/" && request.method === "GET") {
          const login = new URL("/login", options.configOrigin)
          const target = url.searchParams.get("return")
          if (target) login.searchParams.set("return", redirectTarget(target))
          return new Response(null, { status: 303, headers: { location: login.href } })
        }
        return json(request, { code: "SIGN_IN_REQUIRED" }, 401)
      }
      const identity: AccountIdentity = { issuer: session.issuer, subject: session.subject }
      const account = await options.store.ensureAccount(identity, options.defaults)
      if (url.pathname.startsWith("/payment")) {
        if (!options.mainnetPayment || !options.mainnetPaymentScript || !options.meter?.multiEnvironment) return json(request, { error: "Mainnet payment is not configured" }, 404)
        if (url.pathname === "/payment" && request.method === "GET") {
          return new Response('<!doctype html><title>Pay with mainnet SUI</title><h1>Pay with mainnet SUI</h1><p>Use mainnet points when lower tiers are unavailable.</p><p id="payment-balance"></p><p id="payment-amount"></p><label>Sui wallet <select id="payment-wallet"></select></label><button id="payment-start">Pay with mainnet SUI</button><p id="payment-status" role="status"></p><a href="/">Settings</a><script type="module" src="/payment/script.js"></script>', { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
        }
        if (url.pathname === "/payment/script.js" && request.method === "GET") return new Response(options.mainnetPaymentScript, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } })
        if (url.pathname === "/payment/config" && request.method === "GET") {
          const origin = request.headers.get("origin")
          if (origin && origin !== options.configOrigin) return json(request, { error: "Invalid origin" }, 403)
          return json(request, { ...options.mainnetPayment, csrf: session.csrf, balance: (await options.meter.balance(meterPrincipal(identity), CoinEnvironment.MAINNET)).toString() })
        }
        if (url.pathname === "/payment/redeem" && request.method === "POST") {
          if (request.headers.get("origin") !== options.configOrigin || request.headers.get("x-csrf-token") !== session.csrf) return json(request, { error: "Invalid origin or CSRF token" }, 403)
          const body = await request.json() as { receipt?: unknown }
          if (typeof body.receipt !== "string" || !body.receipt || body.receipt.length > 16384) return json(request, { error: "Invalid receipt" }, 400)
          let environment: unknown
          try { environment = JSON.parse(Buffer.from(body.receipt.split(".")[1], "base64url").toString()).env } catch { return json(request, { error: "Invalid receipt" }, 400) }
          if (environment !== CoinEnvironment.MAINNET) return json(request, { error: "A mainnet receipt is required" }, 400)
          // Account verifies issuer, audience, signature and replay before crediting.
          await options.meter.redeem(meterPrincipal(identity), body.receipt)
          return json(request, { ok: true })
        }
        return json(request, { error: "Not found" }, 404)
      }
      if (url.pathname.startsWith("/mining")) {
        if (!options.mining || !options.miningScript || !options.meter) return json(request, { error: "Mining is not configured" }, 404)
        if (url.pathname === "/mining" && request.method === "GET") {
          return new Response('<!doctype html><title>Mine points</title><h1>Mine points</h1><p id="mining-balances"></p><h2>Daily budgets</h2><ul id="mining-budgets"></ul><p id="mining-status" role="status">Preparing</p><button id="mining-start">Start mining</button><button id="mining-stop" disabled>Stop</button><script type="module" src="/mining/script.js"></script>', { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
        }
        if (url.pathname === "/mining/script.js" && request.method === "GET") return new Response(options.miningScript, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } })
        if (url.pathname === "/mining/status" && request.method === "GET") {
          const balances: Record<string, string> = {}
          for (const env of options.mining.environments) {
            const coinEnvironment = env.environment === "devnet" ? CoinEnvironment.DEVNET : CoinEnvironment.TESTNET
            balances[env.environment] = (await options.meter.balance(meterPrincipal(identity), coinEnvironment)).toString()
          }
          const budgets = await Promise.all((await options.store.approvals(account)).map(async item => ({ origin: item.origin, ...await budget(account, item.origin) })))
          budgets.sort((a, b) => BigInt(a.spent) === BigInt(b.spent) ? a.origin.localeCompare(b.origin) : BigInt(a.spent) > BigInt(b.spent) ? -1 : 1)
          return json(request, { ...options.mining, csrf: session.csrf, balances, budgets })
        }
        if (url.pathname === "/mining/redeem" && request.method === "POST") {
          if (request.headers.get("origin") !== options.configOrigin || request.headers.get("x-csrf-token") !== session.csrf) return json(request, { error: "Invalid origin or CSRF token" }, 403)
          const body = await request.json() as { receipt?: unknown }
          if (typeof body.receipt !== "string" || !body.receipt || body.receipt.length > 16384) return json(request, { error: "Invalid receipt" }, 400)
          await options.meter.redeem(meterPrincipal(identity), body.receipt)
          return json(request, { ok: true })
        }
        return json(request, { error: "Not found" }, 404)
      }
      const origin = request.headers.get("origin") ?? ""
      if (url.pathname === "/config" && request.method === "PUT") {
        if (origin !== options.configOrigin || request.headers.get("x-csrf-token") !== session.csrf) return json(request, { error: "Invalid origin or CSRF token" }, 403)
        const config = await request.json() as UserConfig
        if (!Array.isArray(config.indices) || !Array.isArray(config.providerScorings) || !/^\d+$/.test(config.dailyBudget)) return json(request, { error: "Invalid configuration" }, 400)
        await options.store.setConfig(account, config)
        return json(request, { ok: true })
      }
      if (url.pathname === "/approve" && request.method === "POST") {
        if (origin !== options.configOrigin) return json(request, { error: "Invalid origin" }, 403)
        const form = await request.formData()
        if (form.get("csrf") !== session.csrf) return json(request, { error: "Invalid CSRF token" }, 403)
        const app = String(form.get("origin") ?? "")
        if (!validPappOrigin(app)) return json(request, { error: "Invalid pApp origin" }, 400)
        const target = redirectTarget(String(form.get("return") ?? ""))
        if (form.get("action") === "remove") await options.store.removeApproval(account, app)
        else {
          const weight = Number(form.get("weight") ?? 1)
          if (!Number.isFinite(weight) || weight < 0) return json(request, { error: "Invalid usage weight" }, 400)
          await options.store.approve(account, app, weight)
        }
        return new Response(null, { status: 303, headers: { location: target } })
      }
      if (url.pathname === "/" && request.method === "GET") {
        const target = redirectTarget(url.searchParams.get("return"))
        const app = new URL(target).origin
        const approvals = await options.store.approvals(account)
        const config = await options.store.config(account)
        const escaped = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
        const approvalForm = (item: { origin: string; weight: number }) => `<form method="post" action="/approve"><label>${escaped(item.origin)} weight <input type="number" min="0" step="any" name="weight" value="${item.weight}"></label><input type="hidden" name="csrf" value="${escaped(session.csrf)}"><input type="hidden" name="origin" value="${escaped(item.origin)}"><button name="action" value="save">Save</button><button name="action" value="remove">Remove</button></form>`
        return new Response(`<!doctype html><title>PAID settings</title><h1>PAID settings</h1>${options.mining ? '<p><a href="/mining">Mine points</a></p>' : ""}${options.mainnetPayment ? '<p><a href="/payment">Pay with mainnet SUI</a></p>' : ""}<h2>Approved pApps</h2>${approvals.map(approvalForm).join("")}${validPappOrigin(app) && !approvals.some(item => item.origin === app) ? `<form method="post" action="/approve"><p>Allow ${escaped(app)} to use your points?</p><input type="hidden" name="csrf" value="${escaped(session.csrf)}"><input type="hidden" name="origin" value="${escaped(app)}"><input type="hidden" name="return" value="${escaped(target)}"><button>Approve</button></form>` : ""}<details><summary>Advanced settings</summary><label>Daily budget <input id="daily-budget" type="number" min="0" step="1" value="${escaped(config.dailyBudget)}"></label><label>Routing configuration<textarea id="settings" rows="12" cols="60">${escaped(JSON.stringify(config, null, 2))}</textarea></label><button id="save">Save settings</button><p id="status"></p></details><script>document.querySelector('#save').onclick=async()=>{try{const config=JSON.parse(document.querySelector('#settings').value);config.dailyBudget=document.querySelector('#daily-budget').value;const response=await fetch('/config',{method:'PUT',headers:{'content-type':'application/json','x-csrf-token':${JSON.stringify(session.csrf)}},body:JSON.stringify(config)});document.querySelector('#status').textContent=response.ok?'Saved':'Could not save settings';}catch{document.querySelector('#status').textContent='Could not save settings';}}</script>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
      }
      if (!validPappOrigin(origin)) return json(request, { error: "Invalid pApp origin" }, 403)
      const approved = (await options.store.approvals(account)).some(item => item.origin === origin)
      if (!approved) return json(request, { code: "APPROVAL_REQUIRED" }, 403)
      if (url.pathname === "/healthz") return json(request, { ok: true })
      if (url.pathname === "/config" && request.method === "GET") return json(request, await options.store.config(account))
      if (url.pathname === "/budget" && request.method === "GET") return json(request, await budget(account, origin))
      if (url.pathname === "/token" && request.method === "POST") {
        if (!options.allowDebugToken) return json(request, { error: "Token endpoint disabled" }, 404)
        if ((await budget(account, origin)).remaining === "0") return json(request, { error: "Daily budget exhausted" }, 402)
        const body = await request.json() as { url: string; method: string }
        const target = new URL(body.url)
        if (!["http:", "https:"].includes(target.protocol) || !body.method) return json(request, { error: "Invalid target" }, 400)
        if (!options.fetch) await resolvePublicTarget(target)
        const profile = await options.store.profile(account, origin, target.hostname, legacyProfile(request))
        const accessToken = await (await provider(profile, account, origin, target.hostname)).getAccessToken({ url: target.href, method: body.method, headers: new Headers() })
        return json(request, { accessToken })
      }
      if (url.pathname === "/outproxy" && request.method === "POST") {
        if ((await budget(account, origin)).remaining === "0") return json(request, { error: "Daily budget exhausted" }, 402)
        const principal = meterPrincipal(identity)
        const started = Date.now()
        const body = await request.json() as { url: string; method: string; headers: [string, string][]; body?: string; paid?: boolean }
        const headers = new Headers(body.headers)
        let selection: MeterSelection | undefined
        if (options.meter?.multiEnvironment) {
          const selected = await options.meter.admit(principal, headers.get("x-paid-price-condition"))
          if (!selected) return json(request, { code: "INSUFFICIENT_BALANCE" }, 402)
          selection = selected
        } else if (options.meter && !await options.meter.hasBalance(principal)) return json(request, { code: "INSUFFICIENT_BALANCE" }, 402)
        const target = new URL(body.url)
        if (!["http:", "https:"].includes(target.protocol)) return json(request, { error: "Invalid target" }, 400)
        if (!options.fetch) await resolvePublicTarget(target)
        if (selection) headers.set("x-paid-price-condition", selection.priceCondition)
        const requestId = crypto.randomUUID()
        let paidProvider: Provider | undefined
        if (options.meter && body.paid) headers.set("x-external-request-id", requestId)
        if (body.paid) {
          const profile = await options.store.profile(account, origin, target.hostname, legacyProfile(request))
          paidProvider = await provider(profile, account, origin, target.hostname)
          const token = await paidProvider.getAccessToken({ url: target.href, method: body.method, headers })
          headers.set("authorization", `Bearer ${token}`)
        }
        const response = await (options.fetch ?? publicFetch)(target, { method: body.method, headers, body: body.body ? Uint8Array.fromBase64(body.body) : undefined, redirect: "manual", signal: request.signal })
        const responseHeaders = new Headers(response.headers)
        for (const name of ["set-cookie", "content-encoding", "content-length", "transfer-encoding"]) responseHeaders.delete(name)
        for (const [name, value] of cors(request)) responseHeaders.set(name, value)
        let responseBody = response.body
        if (options.meter) {
          const meter = options.meter
          const ingress = body.body ? Uint8Array.fromBase64(body.body).length : 0
          let egress = 0
          let completion: Promise<void> | undefined
          const finish = () => completion ??= (async () => {
            if (paidProvider) {
              try {
                await scheduleFeedback(meter, paidProvider, principal, requestId, target.origin, selection)
              } catch (error) { console.error("Unable to schedule provider feedback", error) }
            }
            try { await meter.report(principal, requestId, ingress, egress, Date.now() - started, selection) }
            catch (error) { console.error("Unable to report proxy usage", error) }
          })()
          if (responseBody) {
            const reader = responseBody.getReader()
            responseBody = new ReadableStream({
              async pull(controller) {
                try {
                  const { done, value } = await reader.read()
                  if (done) { await finish(); controller.close(); return }
                  egress += value.byteLength
                  controller.enqueue(value)
                } catch (error) { await finish(); controller.error(error) }
              },
              async cancel(reason) {
                try { await reader.cancel(reason) } finally { await finish() }
              },
            }, { highWaterMark: 0 })
          } else await finish()
        }
        return new Response(responseBody, { status: response.status, headers: responseHeaders })
      }
      return json(request, { error: "Not found" }, 404)
    } catch (error) {
      if (error instanceof InvalidReturnTarget) return json(request, { error: error.message }, 400)
      console.error("User server request failed", error)
      return json(request, { error: "User server unavailable" }, 503)
    }
  }

  async function openWebSocket(request: Request) {
    const session = await options.auth.session(request)
    if (!session) return { error: json(request, { code: "SIGN_IN_REQUIRED" }, 401) }
    const origin = request.headers.get("origin") ?? ""
    if (!validPappOrigin(origin)) return { error: json(request, { error: "Invalid pApp origin" }, 403) }
    const identity = { issuer: session.issuer, subject: session.subject }
    const account = await options.store.ensureAccount(identity, options.defaults)
    if (!(await options.store.approvals(account)).some(item => item.origin === origin)) return { error: json(request, { code: "APPROVAL_REQUIRED" }, 403) }
    if ((await budget(account, origin)).remaining === "0") return { error: json(request, { error: "Daily budget exhausted" }, 402) }
    const principal = meterPrincipal(identity)
    let selection: MeterSelection | undefined
    if (options.meter?.multiEnvironment) {
      const selected = await options.meter.admit(principal, request.headers.get("x-paid-price-condition"))
      if (!selected) return { error: json(request, { code: "INSUFFICIENT_BALANCE" }, 402) }
      selection = selected
    } else if (options.meter && !await options.meter.hasBalance(principal)) return { error: json(request, { code: "INSUFFICIENT_BALANCE" }, 402) }
    const target = new URL(new URL(request.url).searchParams.get("url") ?? "")
    if (!["ws:", "wss:"].includes(target.protocol)) return { error: json(request, { error: "Invalid WebSocket target" }, 400) }
    const httpTarget = new URL(target.href)
    httpTarget.protocol = target.protocol === "wss:" ? "https:" : "http:"
    const address = options.fetch ? undefined : await resolvePublicTarget(httpTarget)
    const profile = await options.store.profile(account, origin, target.hostname)
    const requestId = crypto.randomUUID()
    const headers = new Headers()
    if (selection) headers.set("x-paid-price-condition", selection.priceCondition)
    if (options.meter) headers.set("x-external-request-id", requestId)
    const paidProvider = await provider(profile, account, origin, target.hostname)
    const token = await paidProvider.getAccessToken({ url: httpTarget.href, method: "GET", headers })
    headers.set("authorization", `Bearer ${token}`)
    const protocols = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map(value => value.trim()).filter(Boolean)
    const upstreamTarget = new URL(target)
    if (address) {
      headers.set("host", target.host)
      upstreamTarget.hostname = address.family === 6 ? `[${address.address}]` : address.address
    }
    const upstream = new WebSocket(upstreamTarget.href, { headers, protocols, ...(address && target.protocol === "wss:" ? { tls: { servername: target.hostname } } : {}) })
    upstream.binaryType = "arraybuffer"
    const pendingMessages: MessageEvent[] = []
    const bufferMessage = (event: MessageEvent) => pendingMessages.push(event)
    upstream.addEventListener("message", bufferMessage)
    await new Promise<void>((resolve, reject) => {
      upstream.addEventListener("open", () => resolve(), { once: true })
      upstream.addEventListener("error", () => reject(new Error("Provider WebSocket connection failed")), { once: true })
    })
    const scheduleSocketFeedback = async () => {
      if (!options.meter) return
      try {
        await scheduleFeedback(options.meter, paidProvider, principal, requestId, httpTarget.origin, selection)
      } catch (error) { console.error("Unable to schedule provider feedback", error) }
    }
    const startRelay = (listener: (event: MessageEvent) => void) => {
      upstream.removeEventListener("message", bufferMessage)
      upstream.addEventListener("message", listener)
      for (const event of pendingMessages.splice(0)) listener(event)
    }
    return { upstream, principal, requestId, selection, startRelay, scheduleFeedback: scheduleSocketFeedback }
  }

  return { fetch: handle, budget, validPappOrigin, openWebSocket }
}
