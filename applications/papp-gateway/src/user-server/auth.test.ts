import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { UserAuth } from "./auth.ts"

test("OIDC code flow verifies the identity and issues a tamper-resistant session", async () => {
  const directory = mkdtempSync(tmpdir() + "/paid-oidc-")
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", keys.privateKey)
  delete jwk.key_ops
  await Bun.write(directory + "/key.json", JSON.stringify(jwk))
  const reservation = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = reservation.port
  reservation.stop()
  const issuer = `http://127.0.0.1:${port}`
  const callbackUrl = "https://config.example.com/login/callback"
  const child = Bun.spawn([process.execPath, "testing/shared/oidc-idp.ts"], { env: { ...globalThis.process.env, PORT: String(port), OIDC_KEY_FILE: directory + "/key.json", OIDC_ISSUER: issuer, OIDC_CALLBACK: callbackUrl }, stdout: "ignore", stderr: "pipe" })
  try {
    let ready = false
    for (let i = 0; i < 100; i++) {
      try { ready = (await fetch(issuer + "/healthz")).ok } catch {}
      if (ready) break
      await Bun.sleep(50)
    }
    if (!ready) throw new Error(`OIDC fixture did not start: ${await new Response(child.stderr).text()}`)
    const auth = new UserAuth({ issuer, clientId: "realworld", callbackUrl, sessionSecret: "test-session-secret-longer-than-32-bytes" })
    const login = await auth.begin("https://app.paid.example.com/article")
    expect(login.status).toBe(303)
    const transactionCookie = login.headers.get("set-cookie")!.split(";")[0]
    const authorize = new URL(login.headers.get("location")!)
    const form = new URLSearchParams(authorize.searchParams)
    form.set("email", "user@example.com"); form.set("password", "secret"); form.set("username", "tester"); form.set("mode", "register")
    const authorized = await fetch(authorize, { method: "POST", body: form, redirect: "manual" })
    expect(authorized.status).toBe(303)
    const result = await auth.callback(new Request(authorized.headers.get("location")!, { headers: { cookie: transactionCookie } }))
    expect(result.status).toBe(303)
    expect(result.headers.get("location")).toBe("https://app.paid.example.com/article")
    const sessionCookie = result.headers.getSetCookie().find(value => value.startsWith("paid_session="))!
    expect(sessionCookie).toContain("SameSite=Strict")
    expect(sessionCookie).toContain("Secure")
    expect(sessionCookie).toContain("HttpOnly")
    expect(sessionCookie).not.toMatch(/(?:^|;)\s*Domain=/i)
    const cookie = sessionCookie.split(";")[0]
    expect((await auth.session(new Request(callbackUrl, { headers: { cookie } })))?.issuer).toBe(issuer)
    expect(await auth.session(new Request(callbackUrl, { headers: { cookie: cookie + "tampered" } }))).toBeNull()
  } finally {
    child.kill()
    await child.exited
    rmSync(directory, { recursive: true, force: true })
  }
}, 15000)
