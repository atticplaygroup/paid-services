import { createAuthenticatedFetch } from "../../applications/client-auth/src/lib.ts"
import { loadLatestRelease } from "../../applications/papp-gateway/src/releases.ts"
import echoApp from "../../examples/echo-server/server.ts"
import { generateKeyPair } from "dpop"
import { advertise, fund, index, keyFromFile, principal, signAdvertisement, storage } from "../routing/helpers.ts"
import { refreshRealworldAdvertisements } from "./refresh.ts"
import { setupPapp } from "./papp-fixture.ts"

// Keep the E2E's fixture-funded services available for manual browser use.
const config = await Bun.file("/etc/realworld-papp/fixture.json").json()
await refreshRealworldAdvertisements(config)
const customer = await generateKeyPair("ES256", { extractable: true })
for (const origin of [index, storage, "http://realworld-replica-envoy.puller-ns.svc.cluster.local:8080"]) {
  await fund(customer, origin, "100000000000000")
}
const tls = process.env.PAPP_DEMO_TLS_DIR ? { cert: process.env.PAPP_DEMO_TLS_DIR + "/cert.pem", key: process.env.PAPP_DEMO_TLS_DIR + "/key.pem" } : undefined
const combined = process.env.PAID_COMBINED_DEMO === "1"
const owner = combined ? await keyFromFile("pusher") : undefined
const proposer = owner ? await principal(owner) : undefined
const echo = proposer ? {
  behavior: { name: "echo", maintainer: proposer, tag: "v1" },
  variant: { name: "public-echo", maintainer: proposer, tag: "v1" },
} : undefined
if (proposer) process.env.PROVIDER_PRINCIPAL = proposer
const echoServer = echo && Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: echoApp.fetch })
async function refreshEcho() {
  if (!owner || !proposer || !echo || !echoServer) return
  await advertise(owner, await signAdvertisement(owner, {
    functionality: echo,
    providers: [{
      origin: echoServer.url.origin, principal: proposer, coinType: 1, coinEnvironment: 4, price: 1,
      updateTime: new Date().toISOString(), expireTime: new Date(Date.now() + 3600000).toISOString(),
    }],
  }))
}
await refreshEcho()
const papp = await setupPapp(config, customer, "http://realworld-baseapp.pusher-ns.svc.cluster.local:3000", { tls, echo })
try {
  const id = new URL(papp.base).hostname.split(".")[0]
  await loadLatestRelease(id, config.indices, createAuthenticatedFetch(customer))
} catch (error) {
  await papp.close()
  echoServer?.stop(true)
  throw new Error("The published demo release could not be read back from its index", { cause: error })
}
const caPath = process.env.PAPP_DEMO_TLS_DIR ? process.env.PAPP_DEMO_TLS_DIR + "/ca.pem" : papp.ca
await Bun.write("/tmp/papp-demo.json", JSON.stringify({ url: papp.base, spki: papp.spki, ...(await Bun.file(caPath).exists() ? { ca: caPath } : {}) }))
console.log(`RealWorld pApp ready: ${papp.base}`)
// Release providers expire after one hour; manual demos can run much longer.
// Renew the same signed releases rather than creating new versions.
let refreshing = false
const renewal = setInterval(async () => {
  if (refreshing) return
  refreshing = true
  try {
    await refreshEcho()
    await papp.refreshAdvertisements()
    await refreshRealworldAdvertisements(config)
  } catch (error) {
    console.error("Demo advertisement renewal failed; retrying next minute", error)
  } finally { refreshing = false }
}, 60000)
await new Promise<void>(resolve => {
  process.once("SIGINT", resolve)
  process.once("SIGTERM", resolve)
})
clearInterval(renewal)
await papp.close()
echoServer?.stop(true)
