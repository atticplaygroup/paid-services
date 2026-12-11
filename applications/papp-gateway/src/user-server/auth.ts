import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose"
import type { AccountIdentity } from "./store.ts"

export interface AuthOptions {
  issuer: string
  clientId: string
  clientSecret?: string
  callbackUrl: string
  sessionSecret: string
  secureCookies?: boolean
}

export interface Session extends AccountIdentity { csrf: string }

function cookies(request: Request): Map<string, string> {
  return new Map((request.headers.get("cookie") ?? "").split(";").map(part => {
    const index = part.indexOf("=")
    return index < 0 ? [part.trim(), ""] : [part.slice(0, index).trim(), part.slice(index + 1).trim()]
  }))
}

export class UserAuth {
  private readonly secret: Uint8Array
  private discovery?: Promise<{ authorization_endpoint: string; token_endpoint: string; jwks_uri: string; issuer: string }>
  constructor(readonly options: AuthOptions) {
    this.secret = new TextEncoder().encode(options.sessionSecret)
    if (this.secret.length < 32) throw new Error("Session secret must contain at least 32 bytes")
  }

  private metadata() {
    return this.discovery ??= (async () => {
      const response = await fetch(this.options.issuer.replace(/\/$/, "") + "/.well-known/openid-configuration")
      if (!response.ok) throw new Error("OIDC discovery failed")
      const metadata = await response.json()
      if (metadata.issuer !== this.options.issuer) throw new Error("OIDC issuer mismatch")
      return metadata
    })().catch(error => { this.discovery = undefined; throw error })
  }

  private async sign(payload: Record<string, unknown>, lifetime: string) {
    return new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).setIssuer(this.options.callbackUrl).setAudience(this.options.clientId).setIssuedAt().setExpirationTime(lifetime).sign(this.secret)
  }

  private async verify(token: string) {
    return (await jwtVerify(token, this.secret, { algorithms: ["HS256"], issuer: this.options.callbackUrl, audience: this.options.clientId })).payload
  }

  private cookie(name: string, value: string, sameSite: "Strict" | "Lax" | "None", maxAge: number) {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${this.options.secureCookies === false ? "" : "; Secure"}`
  }

  async session(request: Request): Promise<Session | null> {
    const token = cookies(request).get("paid_session")
    if (!token) return null
    try {
      const payload = await this.verify(token)
      if (typeof payload.oidcIssuer !== "string" || typeof payload.oidcSubject !== "string" || typeof payload.csrf !== "string") return null
      return { issuer: payload.oidcIssuer, subject: payload.oidcSubject, csrf: payload.csrf }
    } catch { return null }
  }

  async begin(returnUrl: string): Promise<Response> {
    const metadata = await this.metadata()
    const verifier = crypto.randomUUID() + crypto.randomUUID()
    const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url")
    const state = crypto.randomUUID(), nonce = crypto.randomUUID()
    const transaction = await this.sign({ state, nonce, verifier, returnUrl }, "10m")
    const url = new URL(metadata.authorization_endpoint)
    for (const [key, value] of Object.entries({ client_id: this.options.clientId, redirect_uri: this.options.callbackUrl, response_type: "code", scope: "openid", state, nonce, code_challenge: challenge, code_challenge_method: "S256" })) url.searchParams.set(key, value)
    return new Response(null, { status: 303, headers: { location: url.href, "set-cookie": this.cookie("paid_login", transaction, "Lax", 600) } })
  }

  async callback(request: Request): Promise<Response> {
    const transaction = cookies(request).get("paid_login")
    if (!transaction) return new Response("Missing login transaction", { status: 400 })
    const pending = await this.verify(transaction)
    const url = new URL(request.url)
    if (pending.state !== url.searchParams.get("state") || typeof pending.verifier !== "string" || typeof pending.returnUrl !== "string" || typeof pending.nonce !== "string") return new Response("Invalid login transaction", { status: 400 })
    const metadata = await this.metadata()
    const params = new URLSearchParams({ grant_type: "authorization_code", code: url.searchParams.get("code") ?? "", client_id: this.options.clientId, redirect_uri: this.options.callbackUrl, code_verifier: pending.verifier })
    if (this.options.clientSecret) params.set("client_secret", this.options.clientSecret)
    const response = await fetch(metadata.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: params })
    if (!response.ok) throw new Error("OIDC token exchange failed")
    const tokens = await response.json()
    const { payload } = await jwtVerify(tokens.id_token, createRemoteJWKSet(new URL(metadata.jwks_uri)), { issuer: this.options.issuer, audience: this.options.clientId })
    if (!payload.sub || payload.nonce !== pending.nonce) throw new Error("Invalid OIDC identity token")
    const session = await this.sign({ oidcIssuer: payload.iss, oidcSubject: payload.sub, csrf: crypto.randomUUID() }, "1h")
    const headers = new Headers({ location: pending.returnUrl })
    headers.append("set-cookie", this.cookie("paid_session", session, "Strict", 3600))
    headers.append("set-cookie", this.cookie("paid_login", "", "Lax", 0))
    return new Response(null, { status: 303, headers })
  }
}
