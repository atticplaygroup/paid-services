import { createServer } from "node:https"
import { request as httpRequest, type IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"

/** TLS termination for an HTTP Envoy service, including transparent upgrades. */
export function createHttpsEdge(options: { cert: string; key: string; host: string; port: number }) {
  function forward(request: IncomingMessage) {
    return httpRequest({ host: options.host, port: options.port, method: request.method, path: request.url, headers: request.headers })
  }
  const server = createServer({ cert: options.cert, key: options.key }, (request, response) => {
    const upstream = forward(request)
    upstream.on("response", incoming => {
      response.writeHead(incoming.statusCode ?? 502, incoming.statusMessage, incoming.headers)
      incoming.pipe(response)
    })
    upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end() })
    request.pipe(upstream)
  })
  server.on("upgrade", (request, socket: Duplex, head) => {
    const upstream = forward(request)
    const writeHeaders = (response: IncomingMessage) => {
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage ?? ""}`]
      for (let i = 0; i < response.rawHeaders.length; i += 2) lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`)
      socket.write(lines.join("\r\n") + "\r\n\r\n")
    }
    upstream.on("upgrade", (response, remote, remoteHead) => {
      writeHeaders(response)
      if (head.length) remote.write(head)
      if (remoteHead.length) socket.write(remoteHead)
      remote.on("error", () => socket.destroy())
      socket.on("error", () => remote.destroy())
      socket.pipe(remote).pipe(socket)
    })
    upstream.on("response", response => { writeHeaders(response); response.pipe(socket) })
    upstream.on("error", () => { socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n") })
    upstream.end()
  })
  return server
}
