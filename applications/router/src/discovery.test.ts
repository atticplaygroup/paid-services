import { expect, test } from "bun:test"
import { behaviorID, discoverCollectionProviders, discoveryBehaviors } from "./discovery.ts"

test("recursive collection discovery tolerates unavailable indexes and deduplicates providers", async () => {
  const root = "bafy-root"
  const calls: string[] = []
  const indexBehavior = await behaviorID(discoveryBehaviors.kvstoreIndex)
  const collectionBehavior = await behaviorID(discoveryBehaviors.kvstore)
  const fetcher = (async (input, init) => {
    const url = String(input)
    calls.push(url)
    if (url === "http://dead-meta.test/sql" || url === "http://dead-index.test/sql") throw new Error("unavailable")
    const query = JSON.parse(String(init?.body)) as { sql: string; parameters: string[] }
    if (url === "http://meta.test/sql") {
      expect(query.parameters).toEqual([indexBehavior, indexBehavior, "1"])
      return Response.json({ columns: ["origins", "score"], rows: [
        [JSON.stringify(["http://index.test", "http://index.test", "http://dead-index.test", "file:///invalid"]), "10"],
        [JSON.stringify(["http://second.test"]), "1"],
      ] })
    }
    expect(query.parameters).toEqual([root, collectionBehavior, "1"])
    const columns = ["origins", "provider_principal", "proposer_principal", "provider_receipts", "proposer_signature", "score"]
    if (url === "http://index.test/sql") return Response.json({ columns, rows: [
      [JSON.stringify(["https://first.test", "https://first.test"]), "provider-1", "proposer-1", "receipt-1", "signature-1", "8"],
      [JSON.stringify(["https://missing-receipt.test"]), "provider-1", "proposer-1", null, "signature-1", "7"],
    ] })
    if (url === "http://second.test/sql") return Response.json({ columns, rows: [
      [JSON.stringify(["https://first.test", "https://second.test"]), "provider-2", "proposer-2", "receipt-2", "signature-2", "2"],
    ] })
    throw new Error(`unexpected request ${url}`)
  }) as typeof fetch
  const providers = await discoverCollectionProviders({ indices: ["http://dead-meta.test", "http://meta.test"], fetch: fetcher }, root)
  expect(providers).toEqual([
    { origin: "https://first.test", principal: "provider-1", proposer: "proposer-1", receipt: "receipt-1", proposerSignature: "signature-1" },
    { origin: "https://second.test", principal: "provider-2", proposer: "proposer-2", receipt: "receipt-2", proposerSignature: "signature-2" },
  ])
  expect(calls.filter(url => url === "http://index.test/sql")).toHaveLength(1)
  expect(calls).toContain("http://dead-index.test/sql")
  await expect(discoverCollectionProviders({ indices: ["http://dead-meta.test"], fetch: fetcher }, root)).rejects.toThrow("All discovery indices failed")
})
