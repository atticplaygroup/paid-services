import { createAverageScoreRanker, createRoutedFetch } from "../../router/src/lib.ts"
export class UserServerSessionError extends Error {
  constructor(readonly code: "SIGN_IN_REQUIRED" | "APPROVAL_REQUIRED", readonly server: string) {
    super(code)
  }
}
export interface WorkerIdentity { app: string; proposer: string; profile: string }
export function userConnection(server: string, identity: WorkerIdentity, network: typeof fetch = fetch) {
  const headers = { "content-type": "application/json", "x-paid-proposer": identity.proposer, "x-paid-profile": identity.profile }
  async function call(path: string, init: RequestInit = {}, preserveStatus = false) {
    let response: Response
    try { response = await network(new URL(path, server), { redirect: "error", credentials: "include", ...init, headers: { ...headers, ...Object.fromEntries(new Headers(init.headers)) } }) }
    catch { throw new Error("User server unavailable. Check its address and connection, then reload.") }
    if (response.status === 401 || response.status === 403) {
      const body = await response.clone().json().catch(() => null)
      if (body?.code === "SIGN_IN_REQUIRED" || body?.code === "APPROVAL_REQUIRED") throw new UserServerSessionError(body.code, server)
    }
    if (!response.ok && !preserveStatus) throw new Error(`User server: ${response.status} ${await response.text()}`)
    return response
  }
  const proxy = (paid: boolean): typeof fetch => (async (input, init) => {
    const request = new Request(input, init)
    // Firefox can read body bytes while not exposing Request.body at all.
    const body = ["GET", "HEAD"].includes(request.method) ? undefined : new Uint8Array(await request.arrayBuffer())
    return call("/outproxy", { method: "POST", body: JSON.stringify({ url: request.url, method: request.method, headers: [...request.headers], body: body ? btoa(Array.from(body, b => String.fromCharCode(b)).join("")) : undefined, paid }), signal: request.signal }, true)
  }) as typeof fetch
  const outproxy = proxy(false)
  const authenticated = proxy(true)
  return { call, authenticated, outproxy, async routed() {
    const config = await (await call("/config")).json()
    const routed = createRoutedFetch({ ...config, providerRanker: createAverageScoreRanker(config), fetch: authenticated, discoveryFetch: authenticated, timeoutMs: config.timeoutMs ?? 35000 })
    return (async (input, init) => {
      const request = new Request(input, init), h = request.headers.get("x-paid-functionality")
      if (!h) throw new Error("X-PAID-Functionality is required")
      request.headers.delete("x-paid-functionality")
      const retry = request.headers.get("x-paid-retry"); request.headers.delete("x-paid-retry")
      return routed(request, { functionality: JSON.parse(h), routerRetry: retry === "true" ? true : retry === "false" ? false : undefined })
    }) as typeof fetch
  } }
}
