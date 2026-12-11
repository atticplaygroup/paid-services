import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"

test("Phase 2 project site links to both pApps and serves nested documentation", async () => {
  const destination = await mkdtemp(join(tmpdir(), "paid-feature12-site-"))
  const echo = "https://echo.sui.example.test/"
  const conduit = "https://conduit.sui.example.test/"
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      const file = Bun.file(join(destination, path, path.endsWith("/") ? "index.html" : ""))
      return await file.exists() ? new Response(file) : new Response(null, { status: 404 })
    },
  })
  try {
    const generator = Bun.spawn([
      process.env.HUGO ?? "hugo", "--source", resolve(import.meta.dir, "../../website"),
      "--destination", destination, "--baseURL", site.url.href,
    ], { env: { ...process.env, HUGO_PARAMS_ECHOURL: echo, HUGO_PARAMS_CONDUITURL: conduit } })
    const output = await new Response(generator.stdout).text()
    if (await generator.exited !== 0) throw new Error(output)
    const read = async (path: string) => {
      const response = await fetch(new URL(path, site.url))
      expect(response.status).toBe(200)
      return response.text()
    }
    const landing = await read("/")
    expect(landing).toContain(`href="${echo}"`)
    expect(landing).toContain(`href="${conduit}"`)
    expect(landing).toContain('href="/docs/quickstart/"')
    expect(await read("/docs/")).toContain('href="/docs/concepts/"')
    expect(await read("/docs/concepts/")).toContain('href="/docs/concepts/overview/">Overview</a>')
    expect(await read("/docs/concepts/overview/")).toContain('href="/docs/concepts/exchange/"')
    expect(await read("/docs/quickstart/")).toContain("Welcome, PAID user!")
    expect(await read("/css/site.css")).toContain(".site-header")
  } finally {
    await site.stop(true)
    await rm(destination, { recursive: true, force: true })
  }
})
