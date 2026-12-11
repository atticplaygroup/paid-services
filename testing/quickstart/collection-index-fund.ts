// Runs inside the index party and uses its cashier's derived provider identity.
import { parseCashierConfig } from "../src/config.ts"
import { dpopSeed, importDpopSeed } from "../src/identity.ts"
import { generateProof } from "dpop"

const origin = "http://quickstart-index-envoy.quickstart-index.svc.cluster.local:8080"
const config = parseCashierConfig(await Bun.file("/fixture/config.json").text())
const key = await importDpopSeed(dpopSeed(config.accountSalt, config.accounts[0].masterSecret, new URL(origin).hostname))
const url = origin + "/account.v1.AccountService/CreditBalance"
const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${await generateProof(key, url, "POST")}`, "content-type": "application/json", "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ amount: "1000000000000" }) })
if (!response.ok) throw new Error(`Index cashier funding failed: ${response.status} ${await response.text()}`)
console.log("Funded the index operator's cashier identity")
