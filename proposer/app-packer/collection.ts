import { packFiles, publishBlocks } from "../../applications/ipfs/src/pack.ts"
import { proposerPrincipal } from "../../applications/papp-sdk/src/manifest.ts"
import { behaviorID, discoveryBehaviors, discoveryVersion } from "../../applications/router/src/discovery.ts"

const retainDAG = "/kvstore.v1.MeteredStorageService/RetainDAG"

export interface CollectionPublication {
  storage: string
  index: string
  providerPrincipal: string
  exchangePrincipals: string[]
  coinType: string
  coinEnvironment: "mainnet" | "devnet" | "testnet" | "localnet"
  blockRetentionSeconds: number
  minimumRetentionSeconds: number
  advertisementLifetimeSeconds: number
  prices: {
    ingress_price: number
    duration_price: number
    egress_price: number
    read_price: number
    write_price: number
    storage_price: number
  }
}

export async function postJSON(paid: typeof fetch, endpoint: string, body: unknown) {
  const result = await paid(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!result.ok) throw new Error(`Publication request to ${endpoint} failed: ${result.status} ${await result.text()}`)
  return result.json()
}

export async function signPublication(key: CryptoKeyPair, value: unknown): Promise<string> {
  const publicKey = await crypto.subtle.exportKey("jwk", key.publicKey)
  const header = Buffer.from(JSON.stringify({ alg: "ES256", jwk: publicKey })).toString("base64url")
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url")
  const input = `${header}.${payload}`
  const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(input))).toString("base64url")
  return `${input}.${signature}`
}

export async function publishCollection(
  files: Record<string, Uint8Array>,
  options: CollectionPublication,
  key: CryptoKeyPair,
  paid: typeof fetch,
) {
  const durations = [options.minimumRetentionSeconds, options.blockRetentionSeconds, options.advertisementLifetimeSeconds]
  if (durations.some(duration => !Number.isSafeInteger(duration) || duration <= 0)) {
    throw new Error("Retention and advertisement lifetime must be positive whole seconds")
  }
  const packed = await packFiles(files)
  const rootCID = packed.root.toString()
  await publishBlocks(packed.blocks, options.storage, paid, options.blockRetentionSeconds)
  const { receipt } = await postJSON(paid, options.storage + retainDAG, {
    rootCid: rootCID,
    minimumRetention: `${options.minimumRetentionSeconds}s`,
    storageBackend: "STORAGE_BACKEND_BLOB_STORAGE",
  }) as { receipt: string }
  const claim = JSON.parse(Buffer.from(receipt.split(".")[1], "base64url").toString()) as {
    version: string; cid: string; serving_policy: string; origins: string[]; min_valid_until: string
  }
  const deadline = Date.parse(claim.min_valid_until)
  if (claim.version !== "paid.kvstore.retention.v1" || claim.cid !== rootCID || claim.serving_policy !== "all_served_and_here" ||
      !claim.origins.includes(options.storage) || !Number.isFinite(deadline) || deadline <= Date.now()) {
    throw new Error("The Kvstore receipt does not cover the published collection")
  }

  const publicKey = await crypto.subtle.exportKey("jwk", key.publicKey)
  const advertisement = {
    version: "paid.kvstore.discovery.v1",
    behavior_id: await behaviorID(discoveryBehaviors.kvstore),
    behavior_version: discoveryVersion,
    provider_principal: options.providerPrincipal,
    provider_receipt: receipt,
    proposer_principal: await proposerPrincipal(publicKey),
    cid: rootCID,
    serving_policy: claim.serving_policy,
    min_valid_until: claim.min_valid_until,
    origins: [options.storage],
    exchange_provider_principals: options.exchangePrincipals,
    coin_type: options.coinType,
    coin_environment: options.coinEnvironment,
    expire_time: new Date(Math.min(Date.now() + options.advertisementLifetimeSeconds * 1000, deadline)).toISOString(),
    ...options.prices,
  }
  const signature = await signPublication(key, advertisement)
  const result = await postJSON(paid, options.index + "/v1/discovery/collections", { signature }) as { id: string }
  return { rootCID, receipt, advertisementID: result.id }
}
