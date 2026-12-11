import { createHash, X509Certificate } from "node:crypto"
import { join } from "node:path"

/** Create a disposable CA and certificate for the local PAID hostnames. */
export async function createLocalTls(directory: string, extraDnsNames: string[] = []) {
  const ca = join(directory, "ca.crt")
  const certificate = join(directory, "server.crt")
  const privateKey = join(directory, "server.key")
  const extension = join(directory, "server.ext")
  if (extraDnsNames.some(name => !/^(?:\*\.)?[a-z0-9.-]+$/.test(name))) throw new Error("Invalid TLS fixture hostname")
  const names = ["localhost", "paid.localhost", "*.paid.localhost", ...extraDnsNames]
  await Bun.write(extension, `subjectAltName=${names.map(name => `DNS:${name}`).join(",")}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`)
  for (const args of [
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(directory, "ca.key"), "-out", ca, "-days", "2", "-subj", "/CN=PAID test CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"],
    ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", privateKey, "-out", join(directory, "server.csr"), "-subj", "/CN=paid.localhost"],
    ["x509", "-req", "-in", join(directory, "server.csr"), "-CA", ca, "-CAkey", join(directory, "ca.key"), "-CAcreateserial", "-out", certificate, "-days", "2", "-extfile", extension],
  ]) {
    const child = Bun.spawn(["openssl", ...args], { stdout: "ignore", stderr: "pipe" })
    const error = await new Response(child.stderr).text()
    if (await child.exited) throw new Error(`openssl failed: ${error}`)
  }
  const key = new X509Certificate(await Bun.file(certificate).text()).publicKey
  const spki = createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("base64")
  return { ca, certificate, privateKey, spki }
}
