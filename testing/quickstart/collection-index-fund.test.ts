import { expect, test } from "bun:test"
import { jwtVerify } from "jose"
import { Cashier } from "../../applications/cashier/src/lib.ts"
import { parseCashierConfig } from "../../applications/cashier/src/config.ts"
import { dpopSeed, importDpopSeed } from "../../applications/cashier/src/identity.ts"
import { create, toBinary } from "../../applications/cashier/node_modules/@bufbuild/protobuf/dist/esm/index.js"
import { GetBalanceResponseSchema } from "../../applications/cashier/src/proto/gen/es/account/v1/account_pb.ts"

test("index fixture funding uses the identity the production cashier presents", async () => {
  const config = parseCashierConfig(await Bun.file("testing/quickstart/collection-index-cashier.json").text())
  const origin = "http://quickstart-index-envoy.quickstart-index.svc.cluster.local:8080"
  const key = await importDpopSeed(dpopSeed(config.accountSalt, config.accounts[0].masterSecret, new URL(origin).hostname))
  const cashier = new Cashier(config, { fetch: async (input, init) => {
    expect(String(input)).toBe(origin + "/account.v1.AccountService/GetBalance")
    const authorization = new Headers(init?.headers).get("authorization")!
    const proof = await jwtVerify(authorization.slice(7), key.publicKey, { algorithms: ["ES256"] })
    expect(proof.payload.htu).toBe(String(input))
    return new Response(toBinary(GetBalanceResponseSchema, create(GetBalanceResponseSchema, { balance: 100n })), { headers: { "content-type": "application/proto" } })
  } })
  const url = origin + "/v1/discovery/indices"
  const response = await cashier.getAccessToken({ htu: url, htm: "POST", preferredPaymentCoin: 1, preferredPaymentEnvironment: 2 }, "index-client")
  const proof = await jwtVerify(response.accessToken, key.publicKey, { algorithms: ["ES256"] })
  expect(proof.payload.htu).toBe(url)
  expect(proof.payload.htm).toBe("POST")
})
