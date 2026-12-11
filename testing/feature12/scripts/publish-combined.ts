import { join, resolve } from "node:path"
import { parseCashierConfig } from "../../../applications/cashier/src/config.ts"
import { Cashier } from "../../../applications/cashier/src/cashier.ts"
import { dpopSeed, importDpopSeed } from "../../../applications/cashier/src/identity.ts"
import { createAuthenticatedFetch } from "../../../applications/client-auth/src/lib.ts"
import { pappId, proposerPrincipal } from "../../../applications/papp-sdk/src/manifest.ts"
import { publishPAppRelease } from "../../../proposer/app-packer/papp.ts"
import type { CollectionPublication } from "../../../proposer/app-packer/collection.ts"

interface Config {
  walletConfigFile: string
  directory: string
  gatewayOrigin: string
  version: number
  collection: CollectionPublication
  frontendConfig: Record<string, unknown>
}

const filename = process.argv[2]
if (!filename || process.argv.length !== 3) throw new Error("Usage: bun testing/feature12/scripts/publish-combined.ts CONFIG.json")
const options = await Bun.file(filename).json() as Config
if (!["devnet", "testnet"].includes(options.collection.coinEnvironment)) throw new Error("The demo requires real devnet or testnet funding")
const config = parseCashierConfig(await Bun.file(options.walletConfigFile).text())
if (!config.multiEnvironment) throw new Error("The demo Cashier must enable multiEnvironment")
const account = config.accounts[0]
const cashier = new Cashier(config)
const environment = options.collection.coinEnvironment
const authenticated = createAuthenticatedFetch({
  async getAccessToken({ url, method }) {
    const reply = await cashier.getAccessToken({ htu: url, htm: method, preferredPaymentCoin: 1, preferredPaymentEnvironment: environment === "devnet" ? 2 : 3 }, account.principal)
    return reply.accessToken
  },
})
const paid = ((input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  request.headers.set("x-paid-price-condition", JSON.stringify({ coinType: "COIN_TYPE_SUI", [environment]: { enabled: true, priceConditions: [1, 2, 3, 4, 5, 6, 7].map(meterType => ({ meterType, useMarketPrice: true })) } }))
  return authenticated(request)
}) as typeof fetch
const key = await importDpopSeed(dpopSeed(config.accountSalt, account.masterSecret, new URL(options.collection.storage).hostname))
const owner = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
const id = await pappId("Conduit", owner)
const url = new URL(options.gatewayOrigin)
url.hostname = `${id}.${url.hostname}`
const directory = resolve(options.directory)
const files: Record<string, Uint8Array> = {}
for await (const name of new Bun.Glob("**/*").scan({ cwd: directory, onlyFiles: true })) files[name] = await Bun.file(join(directory, name)).bytes()
if (!files["index.html"]) throw new Error("Build the combined demo frontend before publication")
files["config.js"] = new TextEncoder().encode("globalThis.PAID_CONFIG=" + JSON.stringify({ ...options.frontendConfig, callback: url.origin + "/conduit/callback" }))
const result = await publishPAppRelease(files, { ...options.collection, name: "Conduit", version: options.version }, key, paid)
console.log(JSON.stringify({ url: url.origin + "/conduit/", id: result.id, rootCID: result.site.rootCID, advertisementID: result.site.advertisementID }))
