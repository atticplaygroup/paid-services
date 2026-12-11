import { publishRaw } from "../../applications/ipfs/src/pack.ts"
import { pappId, proposerPrincipal, verifyManifest, type PappManifest } from "../../applications/papp-sdk/src/lib.ts"
import { releaseTag, signReleaseVariant, variantKey } from "../../applications/papp-sdk/src/variant.ts"
import { postJSON, publishCollection, signPublication, type CollectionPublication } from "./collection.ts"
export async function signManifest(key: CryptoKeyPair, value: Omit<PappManifest, "signature">): Promise<PappManifest> {
  return { ...value, signature: await signPublication(key, value) }
}

export async function publishPAppRelease(
  files: Record<string, Uint8Array>,
  options: CollectionPublication & { name: string; version: number },
  key: CryptoKeyPair,
  paid: typeof fetch,
) {
  const proposer = await proposerPrincipal(await crypto.subtle.exportKey("jwk", key.publicKey))
  const id = await pappId(options.name, proposer)
  const now = new Date()
  const functionality = {
    behavior: { name: "papp-render", maintainer: proposer, tag: "v1" },
    variant: { name: id, maintainer: proposer, tag: releaseTag(now) },
  }
  const site = await publishCollection(files, options, key, paid)
  const manifest = await signManifest(key, {
    name: options.name, proposer, functionality, version: options.version, webpage: `ipfs://${site.rootCID}`,
  })
  const release = await publishManifest(manifest, options.storage, paid, key)
  const environments = { mainnet: 1, testnet: 2, devnet: 3, localnet: 4 }
  const signature = await signPublication(key, {
    version: "paid.provider.discovery.v1",
    publisher_principal: proposer,
    advertisement: {
      functionality,
      providers: [{
        principal: options.providerPrincipal, origin: options.storage,
        coinType: 1, coinEnvironment: environments[options.coinEnvironment], price: String(options.prices.read_price),
        updateTime: now.toISOString(), expireTime: new Date(Date.now() + options.advertisementLifetimeSeconds * 1000).toISOString(),
      }],
    },
  })
  await postJSON(paid, options.index + "/v1/discovery/providers", { signature })
  return { id, release, site }
}
export async function publishManifest(manifest: PappManifest, storage: string, paid: typeof fetch, key: CryptoKeyPair) {
  const id = await pappId(manifest.name, manifest.proposer)
  await verifyManifest(manifest, id)
  if (manifest.functionality.variant?.name !== id || manifest.functionality.variant?.maintainer !== manifest.proposer) throw new Error("manifest functionality must identify its pApp and proposer")
  variantKey(manifest.functionality)
  const bytes = new TextEncoder().encode(JSON.stringify(manifest))
  const cid = await publishRaw(bytes, storage, paid)
  const anchor = await signReleaseVariant(key, manifest.functionality, cid)
  const response = await paid(storage + "/kvstore.v1.MeteredStorageService/CreateProtectedValueAnchor", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ anchor }) })
  if (!response.ok) throw new Error(`publish pApp variant: ${response.status} ${await response.text()}`)
  return { cid, functionality: manifest.functionality }
}

export { packFiles, carBytes, publishBlocks } from "../../applications/ipfs/src/pack.ts"
