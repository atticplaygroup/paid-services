import { expect, test } from "bun:test"
import { bootstrapScript, createGateway } from "./server.ts"

test("gateway uses the sibling config host and accepts only pApp hostnames", async () => {
  const app = createGateway({ gateway: "paid.example.test", worker: "worker" })
  const get = (host: string, path = "/") => app(new Request(`https://${host}${path}`))

  expect((await get("config.example.test")).status).toBe(200)
  expect((await get("app.paid.example.test")).status).toBe(200)
  for (const host of ["config.paid.example.test", "nested.app.paid.example.test", "app.paid.example.test.evil.test"]) {
    expect((await get(host)).status).toBe(404)
  }
  expect(bootstrapScript("paid.example.test")).toContain('cfg.hostname="config.example.test"')
})

test("hosted user server is only routed on its configured host", async () => {
  const app = createGateway({
    gateway: "paid.example.test",
    worker: "worker",
    userServerOrigin: "https://config.example.test",
    userServer: async () => new Response("user server"),
  })
  expect(await (await app(new Request("https://config.example.test/login"))).text()).toBe("user server")
  expect((await app(new Request("https://config.paid.example.test/login"))).status).toBe(404)
})
