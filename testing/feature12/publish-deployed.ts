// Publish the exact artifacts consumed by the deployed website/Echo scenario.
// The caller supplies party endpoints and fixture identities; all writes use
// their public Envoy endpoints and normal publication APIs.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateKeyPair, generateProof } from "dpop"
import { pappId, proposerPrincipal } from "../../applications/papp-sdk/src/manifest.ts"
import { packFrontend } from "../../proposer/app-packer/index.ts"
import { postJSON, publishCollection, signPublication, type CollectionPublication } from "../../proposer/app-packer/collection.ts"
import { publishPAppRelease } from "../../proposer/app-packer/papp.ts"

export interface DeployedPublicationOptions {
  collection: CollectionPublication
  echoOrigin: string
  echoPrincipal: string
  gatewayOrigin: string
  conduitURL: string
  hugo?: string
}

export async function publishDeployedSite(options: DeployedPublicationOptions, key: CryptoKeyPair, paid: typeof fetch) {
  const proposer = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
  const echoID = await pappId("Echo", proposer)
  const echoURL = new URL(options.gatewayOrigin)
  echoURL.hostname = `${echoID}.${echoURL.hostname}`
  const functionality = {
    behavior: { name: "echo", maintainer: proposer, tag: "v1" },
    variant: { name: "public-echo", maintainer: proposer, tag: "v1" },
  }
  const frontend = new URL("../../examples/echo-server/frontend/", import.meta.url)
  const echoFiles = await packFrontend(new URL("index.ts", frontend).pathname, { functionality }, await Bun.file(new URL("index.html", frontend)).text())
  const echo = await publishPAppRelease(echoFiles, { ...options.collection, name: "Echo", version: 1 }, key, paid)
  if (echo.id !== echoID) throw new Error("Published Echo identity changed")
  const now = Date.now()
  const environments = { mainnet: 1, devnet: 2, testnet: 3, localnet: 4 }
  const advertisement = {
    functionality,
    providers: [{
      principal: options.echoPrincipal, origin: options.echoOrigin, coinType: 1,
      coinEnvironment: environments[options.collection.coinEnvironment], price: "0",
      updateTime: new Date(now).toISOString(),
      expireTime: new Date(now + options.collection.advertisementLifetimeSeconds * 1000).toISOString(),
    }],
  }
  const signature = await signPublication(key, { version: "paid.provider.discovery.v1", publisher_principal: proposer, advertisement })
  await postJSON(paid, options.collection.index + "/v1/discovery/providers", { signature })

  const directory = await mkdtemp(join(tmpdir(), "paid-feature12-site-"))
  try {
    const build = Bun.spawn([options.hugo ?? "hugo", "--source", "website", "--destination", directory], {
      env: { ...process.env, HUGO_PARAMS_ECHOURL: echoURL.href, HUGO_PARAMS_CONDUITURL: options.conduitURL },
      stdout: "pipe", stderr: "pipe",
    })
    const [stdout, stderr, status] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text(), build.exited])
    if (status !== 0) throw new Error(`Hugo failed: ${stdout}\n${stderr}`)
    const siteFiles: Record<string, Uint8Array> = {}
    for await (const name of new Bun.Glob("**/*").scan({ cwd: directory, onlyFiles: true })) siteFiles[name] = await Bun.file(join(directory, name)).bytes()
    if (!siteFiles["index.html"] || !siteFiles["docs/quickstart/index.html"] || !siteFiles["css/site.css"]) throw new Error("Hugo output is missing required site assets")
    const site = await publishPAppRelease(siteFiles, { ...options.collection, name: "PAID website", version: 1 }, key, paid)
    const alias = await publishCollection({ "manifest.json": new TextEncoder().encode(JSON.stringify({ name: "Echo", proposer })) }, options.collection, key, paid)
    return { proposer, echoID, echoURL: echoURL.href, siteID: site.id, siteRoot: site.site.rootCID, aliasRoot: alias.rootCID, conduitURL: options.conduitURL }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const options = JSON.parse(await Bun.file(process.env.FEATURE12_PUBLICATION_CONFIG ?? "/fixture/publication.json").text()) as DeployedPublicationOptions
  const key = await generateKeyPair("ES256", { extractable: true })
  const paid = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    request.headers.set("authorization", `Bearer ${await generateProof(key, request.url.split("?")[0], request.method)}`)
    request.headers.set("x-request-id", crypto.randomUUID())
    return fetch(request)
  }) as typeof fetch
  for (const origin of [options.collection.index, options.collection.storage, options.echoOrigin]) {
    await postJSON(paid, origin + "/account.v1.AccountService/CreditBalance", { amount: "1000000000000" })
  }
  console.log("FEATURE12_PUBLICATION=" + Buffer.from(JSON.stringify(await publishDeployedSite(options, key, paid))).toString("base64"))
}
