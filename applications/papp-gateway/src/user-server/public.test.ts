import { expect, test } from "bun:test"
import { UserStore } from "./store.ts"
import { createPublicUserServer } from "./public.ts"
import type { UserAuth } from "./auth.ts"
import type { UserMeter } from "./meter.ts"
import { createWebSocketRelay } from "../ws-relay.ts"

const databaseUrl = process.env.USER_SERVER_TEST_MYSQL
const mysqlTest = databaseUrl ? test : test.skip

test("database outage returns unavailable rather than requesting approval", async () => {
  const auth = { async session() { return { issuer: "https://idp.test", subject: "user", csrf: "csrf" } } } as unknown as UserAuth
  const store = { async ensureAccount() { throw new Error("database unavailable") } } as unknown as UserStore
  const server = createPublicUserServer({ store, auth, configOrigin: "https://config.example.com", pappDomain: "paid.example.com", defaults: { indices: [], providerScorings: [], dailyBudget: "100" } })
  const response = await server.fetch(new Request("https://config.example.com/healthz", { headers: { origin: "https://app.paid.example.com" } }))
  expect(response.status).toBe(503)
  expect((await response.json()).code).not.toBe("APPROVAL_REQUIRED")
})

test("CORS and approval decisions use the actual origin and reject forged app and CSRF headers", async () => {
  const configOrigin = "https://config.example.com"
  const approved = "https://approved.paid.example.com"
  const other = "https://other.paid.example.com"
  let writes = 0
  const loginTargets: string[] = []
  const store = {
    async ensureAccount() { return "account" },
    async approvals() { return [{ origin: approved, weight: 1 }] },
    async setConfig() { writes++ },
    async approve() { writes++ },
    async removeApproval() { writes++ },
  } as unknown as UserStore
  const auth = { async session(req: Request) { return req.headers.get("cookie") === "session=valid" ? { issuer: "idp", subject: "user", csrf: "actual-csrf" } : null }, async begin(target: string) { loginTargets.push(target); return new Response(null, { status: 303 }) } } as unknown as UserAuth
  const server = createPublicUserServer({ store, auth, configOrigin, pappDomain: "paid.example.com", defaults: { indices: [], providerScorings: [], dailyBudget: "100" } })
  const call = (path: string, init: RequestInit = {}) => server.fetch(new Request(configOrigin + path, init))
  for (const path of ["/healthz", "/config", "/budget", "/outproxy"]) {
    const preflight = await call(path, { method: "OPTIONS", headers: { origin: approved, "access-control-request-method": path === "/outproxy" ? "POST" : "GET" } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe(approved)
    expect(preflight.headers.get("access-control-allow-credentials")).toBe("true")
    expect(preflight.headers.get("vary")).toBe("Origin")
  }
  const signedOut = await call("/healthz", { headers: { origin: approved } })
  expect(signedOut.status).toBe(401)
  expect((await signedOut.json()).code).toBe("SIGN_IN_REQUIRED")
  const unapproved = await call("/healthz", { headers: { origin: other, cookie: "session=valid", "x-paid-app": approved } })
  expect(unapproved.status).toBe(403)
  expect((await unapproved.json()).code).toBe("APPROVAL_REQUIRED")
  const invalidOrigins = [
    "https://attacker.example.net",
    "https://nested.approved.paid.example.com",
    "https://approved.paid.example.com.evil.test",
    "https://config.paid.example.com",
    "http://approved.paid.example.com",
    "https://approved.paid.example.com:8443",
    "https://approved.paid.example.com/path",
    "not an origin",
  ]
  for (const origin of [undefined, ...invalidOrigins]) {
    const response = await call("/healthz", { headers: { cookie: "session=valid", ...(origin ? { origin } : {}) } })
    expect(response.status).toBe(403)
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
    expect(response.headers.get("access-control-allow-credentials")).toBeNull()
    const preflight = await call("/healthz", { method: "OPTIONS", headers: { ...(origin ? { origin } : {}), "access-control-request-method": "GET" } })
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull()
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull()
  }
  const config = { indices: [], providerScorings: [], dailyBudget: "10" }
  expect((await call("/config", { method: "PUT", headers: { origin: configOrigin, cookie: "session=valid", "content-type": "application/json", "x-csrf-token": "wrong" }, body: JSON.stringify(config) })).status).toBe(403)
  const form = new FormData()
  form.set("csrf", "wrong"); form.set("origin", other); form.set("return", other + "/")
  expect((await call("/approve", { method: "POST", headers: { origin: configOrigin, cookie: "session=valid" }, body: form })).status).toBe(403)
  for (const target of ["not a URL", "https://attacker.example.net/", "https://approved.paid.example.com@attacker.example.net/", "https://user@approved.paid.example.com/", ...invalidOrigins.filter(origin => !origin.endsWith("/path"))]) {
    expect((await call("/login?return=" + encodeURIComponent(target))).status).toBe(400)
    expect((await call("/?return=" + encodeURIComponent(target))).status).toBe(400)
    for (const action of ["save", "remove"]) {
      const invalid = new FormData()
      invalid.set("csrf", "actual-csrf"); invalid.set("origin", other); invalid.set("return", target); invalid.set("action", action)
      expect((await call("/approve", { method: "POST", headers: { origin: configOrigin, cookie: "session=valid" }, body: invalid })).status).toBe(400)
    }
  }
  expect(loginTargets).toEqual([])
  expect(writes).toBe(0)
  const returnTo = approved + "/docs?tab=1"
  expect((await call("/login?return=" + encodeURIComponent(returnTo))).status).toBe(303)
  expect(loginTargets).toEqual([returnTo])
})

test("WebSocket authorization and balance failures occur before contacting the provider", async () => {
  const origin = "https://app.paid.example.com"
  let approved = false, balance = true, dailyBudget = "100", providerCalls = 0
  const store = {
    async ensureAccount() { return "account" },
    async approvals() { return approved ? [{ origin, weight: 1 }] : [] },
    async config() { return { indices: [], providerScorings: [], dailyBudget } },
    async spending() { return [] },
    async profile() { return "profile" },
  } as unknown as UserStore
  const auth = { async session(request: Request) { return request.headers.get("cookie") === "session=valid" ? { issuer: "idp", subject: "user", csrf: "csrf" } : null } } as unknown as UserAuth
  const meter = { async hasBalance() { return balance } } as unknown as UserMeter
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, socket) { providerCalls++; if (socket.upgrade(request)) return; return new Response(null, { status: 400 }) },
    websocket: { message() {} },
  })
  const server = createPublicUserServer({ store, auth, meter, configOrigin: "https://config.example.com", pappDomain: "paid.example.com", defaults: { indices: [], providerScorings: [], dailyBudget }, fetch, tokenProvider: async () => ({ async getAccessToken() { return "fixture-proof" } }) })
  const target = encodeURIComponent(`ws://127.0.0.1:${upstream.port}/echo`)
  const request = (cookie?: string, requestOrigin = origin) => new Request(`https://config.example.com/ws?url=${target}`, { headers: { origin: requestOrigin, ...(cookie ? { cookie } : {}) } })
  try {
    expect((await server.openWebSocket(request())).error?.status).toBe(401)
    expect((await server.openWebSocket(request("session=expired"))).error?.status).toBe(401)
    expect((await server.openWebSocket(request("session=valid", "https://attacker.example.net"))).error?.status).toBe(403)
    expect((await server.openWebSocket(request("session=valid"))).error?.status).toBe(403)
    approved = true
    dailyBudget = "0"
    expect((await server.openWebSocket(request("session=valid"))).error?.status).toBe(402)
    dailyBudget = "100"
    balance = false
    const insufficient = await server.openWebSocket(request("session=valid"))
    expect(insufficient.error?.status).toBe(402)
    expect((await insufficient.error!.json()).code).toBe("INSUFFICIENT_BALANCE")
    expect(providerCalls).toBe(0)
    balance = true
    const allowed = await server.openWebSocket(request("session=valid"))
    expect(allowed.upstream).toBeDefined()
    expect(providerCalls).toBe(1)
    allowed.upstream?.close()
  } finally {
    upstream.stop(true)
  }
})

mysqlTest("weighted deposit budgets share a daily cap and reset at UTC midnight", async () => {
  const store = new UserStore(databaseUrl!, true)
  const identity = { issuer: "https://idp.test", subject: crypto.randomUUID() }
  const defaults = { indices: [], providerScorings: [], dailyBudget: "1000" }
  const a = "https://first.paid.example.com", b = "https://second.paid.example.com"
  let now = new Date("2026-12-07T23:59:59.000Z")
  const auth = {} as UserAuth
  try {
    await store.migrate()
    const account = await store.ensureAccount(identity, defaults)
    await store.approve(account, a, 1)
    await store.approve(account, b, 3)
    const server = createPublicUserServer({ store, auth, defaults, configOrigin: "https://config.example.com", pappDomain: "paid.example.com", clock: () => now })
    await store.recordDeposit(account, a, "provider-one", "2026-12-07", 50n)
    await store.recordDeposit(account, a, "provider-two", "2026-12-07", 100n)
    await store.recordDeposit(account, b, "provider-one", "2026-12-07", 600n)
    expect(await server.budget(account, a)).toEqual({ dailyBudget: "250", spent: "150", remaining: "100" })
    expect(await server.budget(account, b)).toEqual({ dailyBudget: "750", spent: "600", remaining: "150" })
    await store.approve(account, a, 3)
    expect(await server.budget(account, a)).toEqual({ dailyBudget: "500", spent: "150", remaining: "250" })
    expect(await server.budget(account, b)).toEqual({ dailyBudget: "500", spent: "600", remaining: "0" })
    await store.recordDeposit(account, a, "provider-two", "2026-12-07", 250n)
    expect((await server.budget(account, a)).remaining).toBe("0")
    now = new Date("2026-12-08T00:00:00.000Z")
    expect(await server.budget(account, a)).toEqual({ dailyBudget: "500", spent: "0", remaining: "500" })
    expect(await server.budget(account, b)).toEqual({ dailyBudget: "500", spent: "0", remaining: "500" })
  } finally { await store.close() }
})

mysqlTest("public proxy isolates approvals and signs paid requests on the server", async () => {
  const store = new UserStore(databaseUrl!, true)
  await store.migrate()
  const identity = { issuer: "https://idp.test", subject: crypto.randomUUID(), csrf: "csrf-token" }
  const origin = "https://app.paid.example.com"
  const calls: { url: string; authorization: string | null }[] = []
  const meterCalls: string[] = []
  const meter = {
    async hasBalance() { meterCalls.push("balance"); return true },
    async scheduleFeedback(_user: string, _request: string, providerOrigin: string, authorization: string) { expect(providerOrigin).toBe("https://provider.test"); expect(authorization).toBe("Bearer provider-proof"); meterCalls.push("feedback") },
    async report() { meterCalls.push("usage") },
  } as unknown as UserMeter
  const auth = { async session(request: Request) { return request.headers.get("cookie") === "session=valid" ? identity : null } } as unknown as UserAuth
  const server = createPublicUserServer({ store, auth, meter, configOrigin: "https://config.example.com", pappDomain: "paid.example.com", defaults: { indices: [], providerScorings: [], dailyBudget: "100" }, tokenProvider: async () => ({ async getAccessToken() { return "provider-proof" } }), fetch: (async (input, init) => {
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") })
    if (String(input).endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("part")) } }), { headers: { "set-cookie": "evil=1" } })
    return new Response("data", { headers: { "set-cookie": "evil=1" } })
  }) as typeof fetch })
  const call = (path: string, init: RequestInit = {}) => server.fetch(new Request("https://config.example.com" + path, init))
  try {
    const settings = await call("/")
    expect(settings.status).toBe(303)
    expect(settings.headers.get("location")).toBe("https://config.example.com/login")
    const headers = { origin, cookie: "session=valid" }
    const denied = await call("/outproxy", { method: "POST", headers, body: "{}" })
    expect(denied.status).toBe(403)
    expect(denied.headers.get("access-control-allow-origin")).toBe(origin)
    expect((await denied.json()).code).toBe("APPROVAL_REQUIRED")
    const form = new FormData()
    form.set("csrf", identity.csrf); form.set("origin", origin); form.set("return", origin + "/")
    expect((await call("/approve", { method: "POST", headers: { origin, cookie: "session=valid" }, body: form })).status).toBe(403)
    expect((await call("/approve", { method: "POST", headers: { origin: "https://config.example.com", cookie: "session=valid" }, body: form })).status).toBe(303)
    const tokenRequest = () => new Request("https://config.example.com/token", { method: "POST", headers, body: JSON.stringify({ url: "https://provider.test/value", method: "GET" }) })
    expect((await server.fetch(tokenRequest())).status).toBe(404)
    const debug = createPublicUserServer({ store, auth, allowDebugToken: true, configOrigin: "https://config.example.com", pappDomain: "paid.example.com", defaults: { indices: [], providerScorings: [], dailyBudget: "100" }, tokenProvider: async () => ({ async getAccessToken() { return "debug-proof" } }), fetch })
    const debugResponse = await debug.fetch(tokenRequest())
    expect(debugResponse.status).toBe(200)
    expect(await debugResponse.json()).toEqual({ accessToken: "debug-proof" })
    const guarded = createPublicUserServer({ store, auth, allowDebugToken: true, configOrigin: "https://config.example.com", pappDomain: "paid.example.com", defaults: { indices: [], providerScorings: [], dailyBudget: "100" }, tokenProvider: async () => ({ async getAccessToken() { throw new Error("must not issue proof") } }) })
    expect((await guarded.fetch(new Request("https://config.example.com/token", { method: "POST", headers, body: JSON.stringify({ url: "http://127.0.0.1/private", method: "GET" }) }))).status).toBe(503)
    const response = await call("/outproxy", { method: "POST", headers, body: JSON.stringify({ url: "https://provider.test/value", method: "GET", headers: [], paid: true }) })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("data")
    expect(meterCalls).toEqual(["balance", "feedback", "usage"])
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(calls).toEqual([{ url: "https://provider.test/value", authorization: "Bearer provider-proof" }])
    meterCalls.length = 0
    const streaming = await call("/outproxy", { method: "POST", headers, body: JSON.stringify({ url: "https://provider.test/stream", method: "GET", headers: [], paid: true }) })
    const reader = streaming.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("part")
    expect(meterCalls).toEqual(["balance"])
    await reader.cancel()
    expect(meterCalls).toEqual(["balance", "feedback", "usage"])
    meter.scheduleFeedback = async () => { throw new Error("feedback unavailable") }
    const completed = await call("/outproxy", { method: "POST", headers, body: JSON.stringify({ url: "https://provider.test/value", method: "POST", headers: [], paid: true }) })
    expect(completed.status).toBe(200)
    expect(await completed.text()).toBe("data")
    const unauthorized = await call("/budget", { headers: { origin } })
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get("access-control-allow-credentials")).toBe("true")
  } finally { await store.close() }
})

mysqlTest("WebSocket handshake requires an approved session and signs the upstream connection", async () => {
  const store = new UserStore(databaseUrl!, true)
  await store.migrate()
  const identity = { issuer: "https://idp.test", subject: crypto.randomUUID(), csrf: "csrf" }
  const origin = "https://app.paid.example.com"
  let authorization: string | null = null
  const provider = Bun.serve({
    port: 0,
    fetch(request, server) {
      authorization = request.headers.get("authorization")
      const protocol = request.headers.get("sec-websocket-protocol")
      if (server.upgrade(request, protocol ? { headers: { "sec-websocket-protocol": protocol } } : undefined)) return
      return new Response("upgrade required", { status: 400 })
    },
    websocket: { open(socket) { socket.send("ready") }, message(socket, message) { socket.send(message) } },
  })
  const auth = { async session(request: Request) { return request.headers.get("cookie") === "session=valid" ? identity : null } } as unknown as UserAuth
  let feedbackScheduled = false
  let resolveFeedback!: () => void
  const feedback = new Promise<void>(resolve => { resolveFeedback = resolve })
  const userMeter = { async hasBalance() { return true }, async scheduleFeedback(_user: string, _request: string, _origin: string, proof: string) { expect(proof).toBe("Bearer websocket-proof"); feedbackScheduled = true; resolveFeedback() } } as unknown as UserMeter
  const user = createPublicUserServer({ store, auth, meter: userMeter, configOrigin: "https://config.example.com", pappDomain: "paid.example.com", defaults: { indices: [], providerScorings: [], dailyBudget: "100" }, tokenProvider: async () => ({ async getAccessToken() { return "websocket-proof" } }), fetch })
  const target = `ws://127.0.0.1:${provider.port}/socket`
  const request = (cookie?: string) => new Request(`https://config.example.com/ws?url=${encodeURIComponent(target)}`, { headers: { origin, ...(cookie ? { cookie } : {}) } })
  let upstream: WebSocket | undefined
  let relayServer: ReturnType<typeof Bun.serve> | undefined
  let browserSocket: WebSocket | undefined
  try {
    expect((await user.openWebSocket(request())).error?.status).toBe(401)
    expect((await user.openWebSocket(request("session=valid"))).error?.status).toBe(403)
    const account = await store.ensureAccount(identity, { indices: [], providerScorings: [], dailyBudget: "100" })
    await store.approve(account, origin)
    const result = await user.openWebSocket(request("session=valid"))
    upstream = result.upstream
    expect(upstream).toBeDefined()
    expect(authorization).toBe("Bearer websocket-proof")
    // Let the provider send its greeting before the downstream relay is ready.
    await Bun.sleep(20)
    const messages: string[] = []
    let onReply: ((value: string) => void) | undefined
    result.startRelay!(event => { messages.push(String(event.data)); onReply?.(String(event.data)) })
    expect(messages).toEqual(["ready"])
    const reply = new Promise<string>(resolve => { onReply = resolve })
    upstream!.send("hello")
    expect(await reply).toBe("hello")
    let resolveReport!: (usage: { ingress: number; egress: number }) => void
    const reported = new Promise<{ ingress: number; egress: number }>(resolve => { resolveReport = resolve })
    const relayMeter = { async report(_user: string, _request: string, ingress: number, egress: number) { resolveReport({ ingress, egress }) } } as unknown as UserMeter
    const relay = createWebSocketRelay(user, relayMeter, 0.2)
    relayServer = Bun.serve({ port: 0, fetch: (request, server) => relay.upgrade(request, server), websocket: relay.websocket })
    browserSocket = new WebSocket(`ws://127.0.0.1:${relayServer.port}/ws?url=${encodeURIComponent(target)}`, { headers: { origin, cookie: "session=valid" }, protocols: ["paid-echo"] })
    browserSocket.binaryType = "arraybuffer"
    const received: string[] = []
    let binary: number[] = []
    const closed = new Promise<CloseEvent>(resolve => browserSocket!.addEventListener("close", resolve, { once: true }))
    const echoed = new Promise<void>(resolve => browserSocket!.addEventListener("message", event => {
      if (event.data instanceof ArrayBuffer) { binary = [...new Uint8Array(event.data)]; resolve(); return }
      received.push(String(event.data))
      if (event.data === "ready") browserSocket!.send("through relay")
      if (event.data === "through relay") browserSocket!.send(new Uint8Array([0, 127, 255]))
    }))
    await echoed
    expect(received).toEqual(["ready", "through relay"])
    expect(binary).toEqual([0, 127, 255])
    expect(browserSocket.protocol).toBe("paid-echo")
    expect(feedbackScheduled).toBe(false)
    expect((await closed).reason).toBe("Connection duration limit")
    expect(await reported).toEqual({ ingress: 16, egress: 21 })
    await feedback
    expect(feedbackScheduled).toBe(true)
  } finally {
    browserSocket?.close()
    relayServer?.stop(true)
    upstream?.close()
    provider.stop(true)
    await store.close()
  }
})

test("multi-environment proxy forwards and reports the admitted environment", async () => {
  const origin = "https://app.paid.example.com"
  const selection = { coinType: 1, coinEnvironment: 2, priceCondition: '{"coinType":"COIN_TYPE_SUI","testnet":{"enabled":true}}' }
  let allow = false, providerCalls = 0, reports = 0, feedback = 0
  const store = {
    async ensureAccount() { return "account" },
    async approvals() { return [{ origin, weight: 1 }] },
    async config() { return { indices: [], providerScorings: [], dailyBudget: "100" } },
    async spending() { return [] },
    async profile() { return "profile" },
  } as unknown as UserStore
  const auth = { async session() { return { issuer: "idp", subject: "user", csrf: "csrf" } } } as unknown as UserAuth
  const meter = {
    multiEnvironment: true,
    async admit(_user: string, condition: string) { expect(condition).toBe("caller-condition"); return allow ? selection : null },
    async report(_user: string, _id: string, _ingress: number, _egress: number, _duration: number, actual: unknown) { expect(actual).toEqual(selection); reports++ },
    async scheduleFeedback(_user: string, _id: string, _origin: string, _authorization: string, actual: unknown) { expect(actual).toEqual(selection); feedback++ },
  } as unknown as UserMeter
  const user = createPublicUserServer({ store, auth, meter, configOrigin: "https://config.example.com", pappDomain: "paid.example.com", defaults: { indices: [], providerScorings: [], dailyBudget: "100" }, tokenProvider: async () => ({ async getAccessToken() { return "proof" } }), fetch: (async (_input, init) => {
    providerCalls++
    expect(new Headers(init?.headers).get("x-paid-price-condition")).toBe(selection.priceCondition)
    return new Response("ok")
  }) as typeof fetch })
  const request = () => new Request("https://config.example.com/outproxy", { method: "POST", headers: { origin }, body: JSON.stringify({ url: "https://provider.example/value", method: "GET", paid: true, headers: [["x-paid-price-condition", "caller-condition"]] }) })
  expect((await user.fetch(request())).status).toBe(402)
  expect(providerCalls).toBe(0)
  allow = true
  const response = await user.fetch(request())
  expect(await response.text()).toBe("ok")
  expect([providerCalls, reports, feedback]).toEqual([1, 1, 1])
})
