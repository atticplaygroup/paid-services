import { lookup } from "node:dns/promises"
import { BlockList, isIP } from "node:net"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { Readable } from "node:stream"

const blocked4 = new BlockList()
const blocked6 = new BlockList()
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) blocked4.addSubnet(network, prefix, "ipv4")
for (const [network, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["::ffff:0:0", 96]] as const) blocked6.addSubnet(network, prefix, "ipv6")

/** Resolve once and connect to the validated address, preventing DNS rebinding. */
export async function resolvePublicTarget(url: URL) {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid provider URL")
  const hostname = url.hostname.replace(/^\[|\]$/g, "")
  const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await lookup(hostname, { all: true, verbatim: true })
  if (!addresses.length || addresses.some(item => item.family === 6 ? blocked6.check(item.address, "ipv6") : blocked4.check(item.address, "ipv4"))) throw new Error("Provider resolves to a private address")
  return addresses[0]
}

export async function publicFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init)
  const url = new URL(request.url)
  const address = await resolvePublicTarget(url)
  const headers = Object.fromEntries(request.headers)
  delete headers.host
  const body = ["GET", "HEAD"].includes(request.method) ? undefined : Buffer.from(await request.arrayBuffer())
  return await new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest
    const upstream = send(url, {
      method: request.method,
      headers,
      signal: request.signal,
      family: address.family,
      lookup(_hostname, _options, callback) { callback(null, address.address, address.family) },
    }, response => {
      const responseHeaders = new Headers()
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item)
        else if (value !== undefined) responseHeaders.set(name, value)
      }
      const status = response.statusCode ?? 502
      const stream = [204, 205, 304].includes(status) || request.method === "HEAD" ? null : Readable.toWeb(response) as ReadableStream
      resolve(new Response(stream, { status, headers: responseHeaders }))
    })
    upstream.once("error", reject)
    upstream.end(body)
  })
}
