import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { request } from "node:https"
import { createHttpsEdge } from "./https-edge.ts"
import { createLocalTls } from "./tls.ts"

test("TLS edge preserves HTTP hosts, WebSocket messages and rejected upgrades", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paid-edge-"))
  const tls = await createLocalTls(directory)
  const backend = Bun.serve<{ origin: string }>({
    port: 0, hostname: "127.0.0.1",
    fetch(req, server) {
      if (new URL(req.url).pathname === "/socket" && server.upgrade(req, { data: { origin: req.headers.get("host") ?? "" }, headers: { "sec-websocket-protocol": "echo" } })) return
      if (new URL(req.url).pathname === "/denied") return new Response("denied", { status: 403 })
      return new Response(req.headers.get("host"))
    },
    websocket: { open(ws) { ws.send(ws.data.origin) }, message(ws, data) { ws.send(data) } },
  })
  const edge = createHttpsEdge({ host: "127.0.0.1", port: backend.port!, cert: await Bun.file(tls.certificate).text(), key: await Bun.file(tls.privateKey).text() })
  try {
    await new Promise<void>((resolve, reject) => { edge.once("error", reject); edge.listen(0, "127.0.0.1", resolve) })
    const port = (edge.address() as { port: number }).port
    const host = `app.paid.localhost:${port}`
    const response = await fetch(`https://127.0.0.1:${port}/`, { headers: { host }, tls: { rejectUnauthorized: false } })
    expect(await response.text()).toBe(host)
    const socket = new WebSocket(`wss://127.0.0.1:${port}/socket`, { headers: { host }, protocols: ["echo"], tls: { rejectUnauthorized: false } })
    socket.binaryType = "arraybuffer"
    const messages: (string | number[])[] = []
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("error", reject)
      socket.addEventListener("open", () => { expect(socket.protocol).toBe("echo"); socket.send("hello"); socket.send(new Uint8Array([0, 127, 255])) })
      socket.addEventListener("message", event => { messages.push(typeof event.data === "string" ? event.data : [...new Uint8Array(event.data)]); if (messages.length === 3) resolve() })
    })
    expect(messages).toEqual([host, "hello", [0, 127, 255]])
    socket.close()
    await new Promise<void>(resolve => socket.addEventListener("close", () => resolve(), { once: true }))
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/denied", rejectUnauthorized: false, headers: { host, connection: "Upgrade", upgrade: "websocket" } }, res => { res.resume(); resolve(res.statusCode) })
      req.on("error", reject); req.end()
    })
    expect(status).toBe(403)
  } finally {
    await new Promise<void>(resolve => edge.close(() => resolve()))
    backend.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 20000)
