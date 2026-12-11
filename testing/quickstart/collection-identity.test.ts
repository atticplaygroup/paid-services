import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { X509Certificate, createPublicKey } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { proposerPrincipal } from "../../applications/papp-sdk/src/manifest.ts"
import { behaviorID, discoveryBehaviors } from "../../applications/router/src/discovery.ts"
import { certificatePrincipal, createCollectionIdentity } from "./collection-identity.mjs"

test("Quickstart retention signer uses the advertised provider identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paid-quickstart-identity-"))
  try {
    const identity = createCollectionIdentity(directory)
    const certificate = new X509Certificate(await readFile(identity.certPath))
    const key = createPublicKey(await readFile(identity.keyPath)).export({ format: "jwk" })
    expect(certificate.ca).toBe(true)
    expect(certificate.publicKey.export({ format: "jwk" })).toEqual(key)
    const provider = await proposerPrincipal(key)
    expect(certificatePrincipal(await readFile(identity.certPath))).toBe(provider)
    const prepare = Bun.spawn([process.execPath, "testing/quickstart/chart/files/prepare-values.mjs"], { stdout: "pipe" })
    const values = JSON.parse(await new Response(prepare.stdout).text())
    expect(await prepare.exited).toBe(0)
    expect(values.provider.env.validAudience).toBe(provider)
    expect(JSON.parse(values.provider.env.providerManifest).id).toBe(provider)
    const origin = "http://index.example.test:8080"
    const index = Bun.spawn([process.execPath, "testing/quickstart/collection-index-values.mjs", origin, identity.certPath], { stdout: "pipe" })
    const indexValues = JSON.parse(await new Response(index.stdout).text())
    expect(await index.exited).toBe(0)
    expect(indexValues.publication.indices).toEqual([origin])
    expect(indexValues.publication.advertisements[0]).toMatchObject({
      index_provider_principal: provider, origins: [origin],
      functionality_behavior_id: await behaviorID(discoveryBehaviors.kvstoreIndex),
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30000)
