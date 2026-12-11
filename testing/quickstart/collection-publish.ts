import { generateKeyPair, generateProof } from "dpop"
import { CID } from "multiformats/cid"
import { sha256 } from "multiformats/hashes/sha2"
import { decode } from "../../applications/ipfs/node_modules/@ipld/dag-pb/src/index.js"
import { discoverCollectionProviders } from "../../applications/router/src/discovery.ts"
import { publishCollection } from "../../proposer/app-packer/collection.ts"

const index = "http://quickstart-index-envoy.quickstart-index.svc.cluster.local:8080"
const storage = "https://quickstart-provider-envoy:8443"
const proxy = "http://quickstart:8080"
const provider = process.env.QUICKSTART_PROVIDER_PRINCIPAL
if (!provider) throw new Error("QUICKSTART_PROVIDER_PRINCIPAL is required")
const ca = await Bun.file("/tls/ca.crt").text()
const key = await generateKeyPair("ES256", { extractable: true })
const paid = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  if (new URL(request.url).origin === index) {
    request.headers.set("authorization", `Bearer ${await generateProof(key, request.url.split("?")[0], request.method)}`)
    request.headers.set("x-request-id", crypto.randomUUID())
    return fetch(request)
  }
  if (new URL(request.url).origin !== storage) throw new Error(`Unexpected provider origin ${new URL(request.url).origin}`)
  request.headers.set("x-request-id", crypto.randomUUID())
  return fetch(request, { proxy, tls: { ca } })
}) as typeof fetch
const credit = await paid(index + "/account.v1.AccountService/CreditBalance", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ amount: "1000000000000" }) })
if (!credit.ok) throw new Error(`Index funding: ${credit.status} ${await credit.text()}`)
const bytes = await Bun.file("testing/quickstart/welcome.txt").bytes()
const publication = await publishCollection({ "welcome.txt": bytes }, {
  storage, index, providerPrincipal: provider, exchangePrincipals: [], coinType: "sui", coinEnvironment: "devnet",
  blockRetentionSeconds: 2592000, minimumRetentionSeconds: 1728000, advertisementLifetimeSeconds: 3600,
  prices: { ingress_price: 0, duration_price: 0, egress_price: 0, read_price: 0, write_price: 0, storage_price: 0 },
}, key, paid)
const providers = await discoverCollectionProviders({ indices: [index], fetch: paid }, publication.rootCID)
const resolved = providers.find(item => item.origin === storage && item.principal === provider)
if (!resolved) throw new Error("Published collection was not discovered through the meta index")
const rootResponse = await paid(`${resolved.origin}/applications/user/public/value/${publication.rootCID}`)
if (!rootResponse.ok) throw new Error(`Collection root read failed: ${rootResponse.status} ${await rootResponse.text()}`)
const root = new Uint8Array(await rootResponse.arrayBuffer())
const rootCID = CID.parse(publication.rootCID)
if (!Buffer.from((await sha256.digest(root)).bytes).equals(Buffer.from(rootCID.multihash.bytes))) throw new Error("Collection root failed its CID integrity check")
const cid = decode(root).Links.find(link => link.Name === "welcome.txt")?.Hash.toString()
if (!cid) throw new Error("Published collection does not link to welcome.txt")
const curl = Bun.spawn(["curl", "--fail-with-body", "--silent", "--show-error", "--proxy", proxy, "--cacert", "/tls/ca.crt", "--noproxy", "", "--connect-timeout", "15", "--max-time", "120", `${resolved.origin}/applications/user/public/value/${cid}`], { stdout: "pipe", stderr: "pipe" })
const [output, errors, status] = await Promise.all([new Response(curl.stdout).arrayBuffer(), new Response(curl.stderr).text(), curl.exited])
if (status !== 0) throw new Error(`HTTPS collection read failed: ${errors}`)
if (!Buffer.from(output).equals(Buffer.from(bytes))) throw new Error("Collection read returned unexpected welcome bytes")
console.log(`Published and discovered collection ${publication.rootCID}; read welcome CID ${cid} through HTTPS outproxy`)
