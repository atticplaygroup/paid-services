import { SuiGrpcClient } from "@mysten/sui/grpc"
import { ObjectError } from "@mysten/sui/client"
import { suins } from "@mysten/suins"
import { CID } from "multiformats/cid"
import { CashierAccessTokenProvider, createAuthenticatedFetch } from "../../client-auth/src/lib.ts"
import { createPaidVerifiedFetch } from "../../ipfs/src/lib.ts"
import { pappId } from "../../papp-sdk/src/manifest.ts"

export interface SuiAliasResolver {
  domain: string
  resolve(label: string, signal?: AbortSignal): Promise<string | null>
}

interface SuiAliasOptions {
  domain: string
  readName(name: string): Promise<{ contentHash?: string; expirationTimestampMs: number } | null>
  readManifest(root: string, signal?: AbortSignal): Promise<unknown>
}

export async function readSuiAliasManifest(root: string, indices: string[], paidFetch: typeof fetch, signal?: AbortSignal) {
  const broker = await createPaidVerifiedFetch({ fetch: paidFetch, indices, collectionRoot: root })
  try {
    const response = await broker.fetch(`ipfs://${root}/manifest.json`, { signal })
    if (!response.ok) throw new Error(`SuiNS manifest fetch returned HTTP ${response.status}`)
    return await response.json()
  } finally {
    await broker.stop()
  }
}

export function createSuiAliasResolver(options: SuiAliasOptions): SuiAliasResolver {
  return {
    domain: options.domain,
    async resolve(label, signal) {
      const record = await options.readName(label + ".sui")
      signal?.throwIfAborted()
      if (!record?.contentHash || record.expirationTimestampMs <= Date.now()) return null

      const root = CID.parse(record.contentHash.replace(/^ipfs:\/\//, "")).toV1()
      if (root.code !== 0x70) throw new Error("SuiNS content hash must address a DAG-PB collection")
      const manifest = await options.readManifest(root.toString(), signal) as { name?: unknown; proposer?: unknown } | null
      if (typeof manifest?.name !== "string" || typeof manifest.proposer !== "string") {
        throw new Error("SuiNS manifest requires a pApp name and proposer")
      }
      if (CID.parse(manifest.proposer).code !== 0xeb51) throw new Error("Invalid pApp proposer principal")
      return pappId(manifest.name, manifest.proposer)
    },
  }
}

export function suiAliasFromEnvironment(env: Record<string, string | undefined>): SuiAliasResolver | undefined {
  const domain = env.PAPP_SUINS_DOMAIN
  if (!domain) return undefined
  if (domain !== domain.toLowerCase() || new URL("https://" + domain).hostname !== domain) {
    throw new Error("PAPP_SUINS_DOMAIN must be a lowercase DNS hostname")
  }
  const network = env.PAPP_SUINS_NETWORK
  if (network !== "testnet" && network !== "mainnet") throw new Error("PAPP_SUINS_NETWORK must be testnet or mainnet")
  const indices: unknown = JSON.parse(env.PAPP_SUINS_INDICES ?? "[]")
  const address = env.PAPP_SUINS_CASHIER_ADDRESS
  const principal = env.PAPP_SUINS_CASHIER_PRINCIPAL
  if (!Array.isArray(indices) || !indices.length || indices.some(index => typeof index !== "string" || new URL(index).origin !== index) || !address || !principal) {
    throw new Error("SuiNS requires discovery index origins and a private cashier address and principal")
  }
  const paidFetch = createAuthenticatedFetch(new CashierAccessTokenProvider(address, principal, fetch))
  const client = new SuiGrpcClient({
    network,
    baseUrl: env.PAPP_SUINS_RPC_URL ?? `https://fullnode.${network}.sui.io:443`,
    timeout: 8000,
  }).$extend(suins())
  return createSuiAliasResolver({
    domain,
    async readName(name) {
      try {
        return await client.suins.getNameRecord(name)
      } catch (error) {
        if (error instanceof ObjectError && error.reason === "notFound") return null
        throw error
      }
    },
    readManifest: (root, signal) => readSuiAliasManifest(root, indices, paidFetch, signal),
  })
}
