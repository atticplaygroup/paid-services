import { parseCashierConfig } from "../../applications/cashier/src/config.ts"
import { bytesToHex, dpopSeed, importDpopSeed, providerId, sha256, thumbprintFromJwk } from "../../applications/cashier/src/identity.ts"

/** Derive the disposable meter identities from the actual signed-in session. */
export async function fixtureFunding(session: string, appOrigin: string, providerHost: string, exchangeHost?: string, configPath = "testing/feature14/cashier-config.json") {
  const claims = JSON.parse(Buffer.from(session.split(".")[1], "base64url").toString()) as { oidcIssuer: string; oidcSubject: string }
  if (!claims.oidcIssuer || !claims.oidcSubject) throw new Error("Session lacks an OIDC identity")
  const bytes = new TextEncoder()
  const accountDigest = sha256(bytes.encode(JSON.stringify([claims.oidcIssuer, claims.oidcSubject])))
  const account = bytesToHex(accountDigest)
  const profile = bytesToHex(sha256(bytes.encode(JSON.stringify([account, appOrigin, providerHost]))))
  const config = parseCashierConfig(await Bun.file(configPath).text())
  const masterSecret = sha256(config.accounts[0].masterSecret, bytes.encode(profile))
  const keypair = await importDpopSeed(dpopSeed(config.accountSalt, masterSecret, providerHost))
  const publicJwk = await crypto.subtle.exportKey("jwk", keypair.publicKey)
  const exchangeKeypair = exchangeHost ? await importDpopSeed(dpopSeed(config.accountSalt, masterSecret, exchangeHost)) : undefined
  const exchangeJwk = exchangeKeypair ? await crypto.subtle.exportKey("jwk", exchangeKeypair.publicKey) : undefined
  return {
    userPrincipal: providerId(accountDigest),
    providerPrincipal: providerId(thumbprintFromJwk(publicJwk)),
    keypair,
    exchangeKeypair,
    exchangePrincipal: exchangeJwk ? providerId(thumbprintFromJwk(exchangeJwk)) : undefined,
  }
}
