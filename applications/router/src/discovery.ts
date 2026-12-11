import type { Fetch } from "./types.ts"

// The behavior names identify the contracts. Versions identify the SQL
// schema and ranking rule implemented by a particular index.
export const discoveryBehaviors = {
  metaIndex: "paid.meta-index.mysql",
  kvstoreIndex: "paid.kvstore-index.mysql",
  providerIndex: "paid.provider-index.connect",
  kvstore: "paid.kvstore",
} as const

export const discoveryVersion = "1"

export async function behaviorID(name: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

export interface DiscoveryOptions {
  indices: string[]
  fetch: Fetch
  signal?: AbortSignal
}

type Column = string | null
type Row = Record<string, Column>

async function query(options: DiscoveryOptions, origin: string, sql: string, parameters: string[]): Promise<Row[]> {
  const response = await options.fetch(origin + "/sql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql, parameters }),
    signal: options.signal,
  })
  if (!response.ok) {
    let detail = ""
    if (response.status === 402) {
      const body = await response.json().catch(() => null)
      if (body?.code === "INSUFFICIENT_BALANCE") detail = " (insufficient points balance)"
      else if (body?.error === "Daily budget exhausted") detail = " (daily budget exhausted)"
    }
    throw new Error(`Index query at ${origin} returned HTTP ${response.status}${detail}`)
  }
  const { columns, rows } = await response.json() as { columns: string[]; rows: Column[][] }
  return rows.map(row => Object.fromEntries(columns.map((column, index) => [column, row[index]])))
}

function readOrigins(value: Column | undefined): string[] {
  try {
    const items: unknown = JSON.parse(value ?? "[]")
    if (!Array.isArray(items)) return []
    return items.flatMap(item => {
      if (typeof item !== "string") return []
      try {
        const origin = new URL(item)
        if ((origin.protocol === "https:" || origin.protocol === "http:") && origin.origin === item) return [item]
      } catch {}
      return []
    })
  } catch {
    return []
  }
}

async function queryIndices(options: DiscoveryOptions, origins: string[], sql: string, parameters: string[]): Promise<Row[]> {
  const results = await Promise.allSettled(origins.map(origin => query(options, origin, sql, parameters)))
  options.signal?.throwIfAborted()
  const available = results.filter(result => result.status === "fulfilled")
  if (!available.length && origins.length) {
    throw new AggregateError(results.flatMap(result => result.status === "rejected" ? [result.reason] : []), "All discovery indices failed")
  }
  return available.flatMap(result => result.value)
}

export async function discoverProviderIndices(
  options: DiscoveryOptions,
  functionalityBehaviorID: string,
  indexBehaviorID: string,
): Promise<string[]> {
  const rows = await queryIndices(options, options.indices, `
    SELECT origins, score FROM index_advertisements
    WHERE functionality_behavior_id = ? AND index_behavior_id = ?
      AND index_behavior_version = ? AND expire_time > CURRENT_TIMESTAMP(6)
    ORDER BY score DESC, id LIMIT 100`,
    [functionalityBehaviorID, indexBehaviorID, discoveryVersion])
  rows.sort((a, b) => Number(b.score) - Number(a.score))
  return [...new Set(rows.flatMap(row => readOrigins(row.origins)))]
}

export async function discoverServiceIndices(options: DiscoveryOptions): Promise<string[]> {
  const contract = await behaviorID(discoveryBehaviors.providerIndex)
  return discoverProviderIndices(options, contract, contract)
}

export interface CollectionProvider {
  origin: string
  principal: string
  proposer: string
  receipt: string
  proposerSignature: string
}

export async function discoverCollectionProviders(options: DiscoveryOptions, rootCID: string): Promise<CollectionProvider[]> {
  const [indexBehavior, kvstoreBehavior] = await Promise.all([
    behaviorID(discoveryBehaviors.kvstoreIndex),
    behaviorID(discoveryBehaviors.kvstore),
  ])
  const providerIndices = await discoverProviderIndices(options, indexBehavior, indexBehavior)
  const rows = await queryIndices(options, providerIndices, `
    SELECT origins, provider_principal, proposer_principal, provider_receipts, proposer_signature, score
    FROM kvstore_advertisements
    WHERE cid = ? AND behavior_id = ? AND behavior_version = ?
      AND serving_policy = 'all_served_and_here'
      AND expire_time > CURRENT_TIMESTAMP(6) AND min_valid_until > CURRENT_TIMESTAMP(6)
    ORDER BY score DESC, id LIMIT 100`,
    [rootCID, kvstoreBehavior, discoveryVersion])
  rows.sort((a, b) => Number(b.score) - Number(a.score))
  const seen = new Set<string>()
  const providers: CollectionProvider[] = []
  for (const row of rows) {
    if (!row.provider_principal || !row.proposer_principal || !row.provider_receipts || !row.proposer_signature) continue
    for (const origin of readOrigins(row.origins)) {
      if (seen.has(origin)) continue
      seen.add(origin)
      providers.push({
        origin,
        principal: row.provider_principal,
        proposer: row.proposer_principal,
        receipt: row.provider_receipts,
        proposerSignature: row.proposer_signature,
      })
    }
  }
  return providers
}
