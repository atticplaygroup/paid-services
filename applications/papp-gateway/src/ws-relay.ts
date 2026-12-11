import type { MeterSelection, UserMeter } from "./user-server/meter.ts"
import type { createPublicUserServer } from "./user-server/public.ts"

type SocketData = {
  upstream: WebSocket
  startRelay: (listener: (event: MessageEvent) => void) => void
  scheduleFeedback: () => Promise<void>
  principal: string
  requestId: string
  selection?: MeterSelection
  started: number
  ingress: number
  egress: number
  timer?: ReturnType<typeof setTimeout>
}

export function createWebSocketRelay(user: ReturnType<typeof createPublicUserServer>, meter?: UserMeter, maxSeconds = 10) {
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) throw new Error("USER_SERVER_WS_MAX_SECONDS must be positive")
  return {
    async upgrade(request: Request, server: Bun.Server<SocketData>) {
      try {
        const result = await user.openWebSocket(request)
        if (result.error) return result.error
        const headers = result.upstream.protocol ? { "sec-websocket-protocol": result.upstream.protocol } : undefined
        if (server.upgrade(request, { headers, data: { upstream: result.upstream, startRelay: result.startRelay, scheduleFeedback: result.scheduleFeedback, principal: result.principal, requestId: result.requestId, selection: result.selection, started: Date.now(), ingress: 0, egress: 0 } })) return
        result.upstream.close()
        void result.scheduleFeedback()
        return new Response("WebSocket upgrade failed", { status: 400 })
      } catch (error) {
        console.error("WebSocket connection failed", error)
        return new Response("WebSocket connection failed", { status: 502 })
      }
    },
    websocket: {
      open(socket: Bun.ServerWebSocket<SocketData>) {
        const data = socket.data
        data.startRelay(event => {
          const value = event.data as string | ArrayBuffer
          data.egress += typeof value === "string" ? new TextEncoder().encode(value).length : value.byteLength
          socket.send(value)
        })
        data.upstream.addEventListener("close", event => socket.close(event.code === 1006 ? 1011 : event.code, event.reason))
        if (data.upstream.readyState !== WebSocket.OPEN) socket.close(1011, "Provider connection closed")
        data.timer = setTimeout(() => socket.close(1000, "Connection duration limit"), maxSeconds * 1000)
      },
      message(socket: Bun.ServerWebSocket<SocketData>, message: string | Buffer) {
        if (socket.data.upstream.readyState !== WebSocket.OPEN) {
          socket.close(1011, "Provider connection closed")
          return
        }
        socket.data.ingress += typeof message === "string" ? new TextEncoder().encode(message).length : message.byteLength
        socket.data.upstream.send(message)
      },
      close(socket: Bun.ServerWebSocket<SocketData>) {
        const data = socket.data
        if (data.timer) clearTimeout(data.timer)
        data.upstream.close()
        void data.scheduleFeedback()
        if (meter) meter.report(data.principal, data.requestId, data.ingress, data.egress, Date.now() - data.started, data.selection).catch(error => console.error("WebSocket metering failed", error))
      },
    },
  }
}
