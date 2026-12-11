import { decodeProtectedHeader, importJWK, jwtVerify } from "jose"

// A provider-party backend. Envoy authenticates and meters every public call;
// this fixture also checks the proof and reports only non-secret observations.
type Observation = { proofValid: boolean; cookiePresent: boolean; principal: string | null; requestId: string | null; coinEnvironment: string | null; priceCondition: string | null }
let upgrades = 0
let requests = 0
const held = new Map<string, () => void>()
Bun.serve<Observation>({
  hostname: "0.0.0.0", port: Number(process.env.PORT ?? 3000),
  async fetch(request, server) {
    const fixtureUrl = new URL(request.url)
    if (fixtureUrl.pathname === "/__test/held") return Response.json({ requestIds: [...held.keys()] })
    if (fixtureUrl.pathname === "/__test/release") {
      const id = fixtureUrl.searchParams.get("requestId") ?? ""
      const release = held.get(id)
      if (!release) return new Response("not held", { status: 404 })
      held.delete(id)
      release()
      return new Response(null, { status: 204 })
    }
    // Envoy authenticates the test harness before it reaches this fixture.
    if (new URL(request.url).pathname === "/__test/upgrades") return Response.json({ upgrades, requests })
    const raw = request.headers.get("authorization") ?? ""
    if (!raw.startsWith("Bearer ")) return new Response("missing proof", { status: 401 })
    try {
      const token = raw.slice(7)
      const header = decodeProtectedHeader(token)
      if (!header.jwk) throw new Error("missing JWK")
      const key = await importJWK(header.jwk, "ES256")
      const { payload } = await jwtVerify(token, key, { algorithms: ["ES256"] })
      const target = new URL(request.url)
      target.search = ""; target.hash = ""
      if (payload.htu !== target.href.replace(/\/$/, "") || payload.htm !== request.method) throw new Error("proof target mismatch")
      const observed = {
        proofValid: true,
        cookiePresent: request.headers.has("cookie"),
        principal: request.headers.get("x-user-id"),
        requestId: request.headers.get("x-external-request-id"),
        coinEnvironment: request.headers.get("x-paid-coin-environment"),
        priceCondition: request.headers.get("x-paid-price-condition"),
      }
      if (target.pathname === "/ws") {
        if (server.upgrade(request, { data: observed, headers: { "sec-websocket-protocol": "paid-echo" } })) { upgrades++; return }
        return new Response("upgrade required", { status: 400 })
      }
      if (target.pathname === "/hold") {
        if (!observed.requestId) return new Response("missing request id", { status: 400 })
        await new Promise<void>(resolve => held.set(observed.requestId!, resolve))
      }
      requests++
      return Response.json(observed)
    } catch (error) {
      return new Response(`invalid proof: ${(error as Error).message}`, { status: 401 })
    }
  },
  websocket: { open(socket) { socket.send(JSON.stringify(socket.data)) }, message(socket, value) { socket.send(value) } },
})
