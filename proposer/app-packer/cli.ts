import { readdir } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { CashierAccessTokenProvider, createAuthenticatedFetch } from "../../applications/client-auth/src/lib.ts"
import { publishCollection, type CollectionPublication } from "./collection.ts"
import { publishPAppRelease } from "./papp.ts"

interface Config extends CollectionPublication {
  directory: string
  proposerKeyFile: string
  cashierAddress: string
  cashierPrincipal: string
  papp?: { name: string; version: number }
}

const configFile = process.argv[2]
if (!configFile || process.argv.length !== 3) throw new Error("Usage: bun run proposer/app-packer/cli.ts CONFIG.json")
const config = await Bun.file(configFile).json() as Config
const privateJWK = await Bun.file(config.proposerKeyFile).json() as JsonWebKey
const { d: _privateValue, key_ops: _operations, ...publicJWK } = privateJWK
const algorithm = { name: "ECDSA", namedCurve: "P-256" }
const key = {
  privateKey: await crypto.subtle.importKey("jwk", privateJWK, algorithm, false, ["sign"]),
  publicKey: await crypto.subtle.importKey("jwk", publicJWK, algorithm, true, ["verify"]),
}
const paid = createAuthenticatedFetch(new CashierAccessTokenProvider(config.cashierAddress, config.cashierPrincipal, fetch))
const directory = resolve(config.directory)
const files: Record<string, Uint8Array> = Object.create(null)
for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue
  const path = join(entry.parentPath, entry.name)
  files[relative(directory, path)] = new Uint8Array(await Bun.file(path).arrayBuffer())
}
const published = config.papp
  ? await publishPAppRelease(files, { ...config, ...config.papp }, key, paid)
  : await publishCollection(files, config, key, paid)
console.log(JSON.stringify(published, null, 2))
