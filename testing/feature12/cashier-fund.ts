// Executed inside the Cashier image; fund its provider-specific DPoP identities.
import { parseCashierConfig } from "../src/config.ts"
import { dpopSeed, importDpopSeed } from "../src/identity.ts"
import { generateProof } from "dpop"

const config = parseCashierConfig(await Bun.file("/fixture/config.json").text())
const origins = JSON.parse(process.env.FEATURE12_FUND_ORIGINS ?? "[]") as string[]
if (!origins.length) throw new Error("No fixture provider origins")
for (const origin of origins) {
  const key = await importDpopSeed(dpopSeed(config.accountSalt, config.accounts[0].masterSecret, new URL(origin).hostname))
  const url = origin + "/account.v1.AccountService/CreditBalance"
  const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${await generateProof(key, url, "POST")}`, "content-type": "application/json", "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ amount: "1000000000000" }) })
  if (!response.ok) throw new Error(`Cashier funding at ${origin}: ${response.status} ${await response.text()}`)
}
