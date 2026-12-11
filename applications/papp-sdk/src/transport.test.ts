import { expect, test } from "bun:test"
import { userConnection } from "./transport.ts"

test("outproxy preserves request bytes when Request.body is unavailable in Firefox", async () => {
  const NativeRequest = globalThis.Request
  class FirefoxRequest extends NativeRequest {}
  Object.defineProperty(FirefoxRequest.prototype, "body", { get: () => undefined })
  globalThis.Request = FirefoxRequest
  try {
    const remote = userConnection("https://user.test", { app: "app", proposer: "proposer", profile: "profile" }, (async (input, init) => {
      expect(String(input)).toBe("https://user.test/outproxy")
      const value = JSON.parse(String(init?.body))
      expect(value.url).toBe("https://provider.test/sql")
      expect(value.method).toBe("POST")
      expect(value.headers).toContainEqual(["content-type", "application/json"])
      expect(atob(value.body)).toBe('{"sql":"SELECT 1"}')
      return new Response("provider rejected query", { status: 400 })
    }) as typeof fetch)
    const response = await remote.outproxy("https://provider.test/sql", {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"sql":"SELECT 1"}',
    })
    expect(response.status).toBe(400)
    expect(await response.text()).toBe("provider rejected query")
  } finally {
    globalThis.Request = NativeRequest
  }
})

test("paid requests use the proxy without exposing a provider proof", async () => {
  const paths: string[] = []
  const remote = userConnection("https://user.test", { app: "app", proposer: "proposer", profile: "profile" }, (async (input, init) => {
    paths.push(new URL(String(input)).pathname)
    expect(init?.credentials).toBe("include")
    const body = JSON.parse(String(init?.body))
    expect(body.paid).toBe(true)
    expect(body.headers).not.toContainEqual(["authorization", expect.anything()])
    return new Response("ok")
  }) as typeof fetch)
  expect(await (await remote.authenticated("https://provider.test/value")).text()).toBe("ok")
  expect(paths).toEqual(["/outproxy"])
})
