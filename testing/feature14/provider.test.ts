import { expect, test } from "bun:test"
import { generateKeyPair, generateProof } from "dpop"

test("provider fixture checks request-bound proofs and echoes WebSocket messages", async () => {
  const reservation = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = reservation.port!
  reservation.stop()
  const origin = `http://127.0.0.1:${port}`
  const child = Bun.spawn([process.execPath, "testing/feature14/provider.ts"], { env: { ...process.env, PORT: String(port) }, stdout: "ignore", stderr: "pipe" })
  try {
    let ready = false
    for (let i = 0; i < 100; i++) {
      if (await fetch(origin).then(() => true).catch(() => false)) { ready = true; break }
      await Bun.sleep(50)
    }
    if (!ready) throw new Error("Provider fixture did not start")
    expect(await (await fetch(origin + "/__test/upgrades")).json()).toEqual({ upgrades: 0, requests: 0 })
    const key = await generateKeyPair("ES256", { extractable: true })
    const proof = await generateProof(key, origin + "/value", "GET")
    const response = await fetch(origin + "/value", { headers: { authorization: "Bearer " + proof, "x-user-id": "provider-user", "x-external-request-id": "request-1" } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ proofValid: true, cookiePresent: false, principal: "provider-user", requestId: "request-1", coinEnvironment: null, priceCondition: null })
    expect((await fetch(origin + "/other", { headers: { authorization: "Bearer " + proof } })).status).toBe(401)
    const socketProof = await generateProof(key, origin + "/ws", "GET")
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { protocols: ["paid-echo"], headers: { authorization: "Bearer " + socketProof } })
    const messages: string[] = []
    const echoed = new Promise<void>(resolve => socket.addEventListener("message", event => { messages.push(String(event.data)); if (messages.length === 2) resolve() }))
    await new Promise<void>((resolve, reject) => { socket.addEventListener("open", () => resolve(), { once: true }); socket.addEventListener("error", reject, { once: true }) })
    expect(await (await fetch(origin + "/__test/upgrades")).json()).toEqual({ upgrades: 1, requests: 1 })
    expect(socket.protocol).toBe("paid-echo")
    socket.send("hello")
    await echoed
    expect(JSON.parse(messages[0]).proofValid).toBe(true)
    expect(messages[1]).toBe("hello")
    socket.close()
  } finally {
    child.kill(); await child.exited
  }
}, 30000)
