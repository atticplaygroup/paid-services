import { expect, test } from "bun:test"
import { createWebSocketRelay } from "./ws-relay.ts"
import type { createPublicUserServer } from "./user-server/public.ts"
import type { UserMeter } from "./user-server/meter.ts"

test("browser and provider closes each close the peer and report usage once", async () => {
  let providerCloses = 0, feedbacks = 0
  const reports: { request: string; ingress: number; egress: number }[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) { if (server.upgrade(request)) return; return new Response(null, { status: 400 }) },
    websocket: {
      message(socket, value) { if (value === "close-provider") socket.close(1001, "provider done"); else socket.send(value) },
      close() { providerCloses++ },
    },
  })
  const user = {
    async openWebSocket() {
      const upstream = new WebSocket(`ws://127.0.0.1:${provider.port}/`)
      upstream.binaryType = "arraybuffer"
      await new Promise<void>((resolve, reject) => { upstream.addEventListener("open", () => resolve(), { once: true }); upstream.addEventListener("error", reject, { once: true }) })
      return { upstream, principal: "user", requestId: crypto.randomUUID(), startRelay: (listener: (event: MessageEvent) => void) => upstream.addEventListener("message", listener), async scheduleFeedback() { feedbacks++ } }
    },
  } as unknown as ReturnType<typeof createPublicUserServer>
  const meter = { async report(_user: string, request: string, ingress: number, egress: number) { reports.push({ request, ingress, egress }) } } as unknown as UserMeter
  const relay = createWebSocketRelay(user, meter, 5)
  const edge = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => relay.upgrade(request, server), websocket: relay.websocket })
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 100 && !condition(); i++) await Bun.sleep(20)
    expect(condition()).toBe(true)
  }
  try {
    const client = new WebSocket(`ws://127.0.0.1:${edge.port}/`)
    await new Promise<void>((resolve, reject) => { client.addEventListener("open", () => resolve(), { once: true }); client.addEventListener("error", reject, { once: true }) })
    const echoed = new Promise<string>(resolve => client.addEventListener("message", event => resolve(String(event.data)), { once: true }))
    client.send("hello")
    expect(await echoed).toBe("hello")
    client.close(1000, "browser done")
    await until(() => reports.length === 1 && feedbacks === 1 && providerCloses === 1)
    expect(reports[0]).toMatchObject({ ingress: 5, egress: 5 })

    const second = new WebSocket(`ws://127.0.0.1:${edge.port}/`)
    const closed = new Promise<CloseEvent>(resolve => second.addEventListener("close", resolve, { once: true }))
    await new Promise<void>((resolve, reject) => { second.addEventListener("open", () => resolve(), { once: true }); second.addEventListener("error", reject, { once: true }) })
    second.send("close-provider")
    const event = await closed
    expect(event.code).toBe(1001)
    expect(event.reason).toBe("provider done")
    await until(() => reports.length === 2 && feedbacks === 2 && providerCloses === 2)
    expect(reports[1]).toMatchObject({ ingress: 14, egress: 0 })
    expect(reports[0].request).not.toBe(reports[1].request)
    await Bun.sleep(50)
    expect(reports).toHaveLength(2)
    expect(feedbacks).toBe(2)

    const limitedRelay = createWebSocketRelay(user, meter, 0.5)
    const limitedEdge = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => limitedRelay.upgrade(request, server), websocket: limitedRelay.websocket })
    try {
      const limited = new WebSocket(`ws://127.0.0.1:${limitedEdge.port}/`)
      limited.binaryType = "arraybuffer"
      const timedOut = new Promise<CloseEvent>(resolve => limited.addEventListener("close", resolve, { once: true }))
      await new Promise<void>((resolve, reject) => { limited.addEventListener("open", () => resolve(), { once: true }); limited.addEventListener("error", reject, { once: true }) })
      const binary = new Promise<Uint8Array>(resolve => limited.addEventListener("message", event => resolve(new Uint8Array(event.data as ArrayBuffer)), { once: true }))
      limited.send(new Uint8Array([0, 127, 255]))
      expect([...await binary]).toEqual([0, 127, 255])
      const timeout = await timedOut
      expect(timeout.code).toBe(1000)
      expect(timeout.reason).toBe("Connection duration limit")
      await until(() => reports.length === 3 && feedbacks === 3 && providerCloses === 3)
      expect(reports[2]).toMatchObject({ ingress: 3, egress: 3 })
      expect(new Set(reports.map(report => report.request)).size).toBe(3)
      await Bun.sleep(50)
      expect(reports).toHaveLength(3)
      expect(feedbacks).toBe(3)
    } finally { limitedEdge.stop(true) }
  } finally {
    edge.stop(true)
    provider.stop(true)
  }
}, 10000)
