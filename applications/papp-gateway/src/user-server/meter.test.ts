import { expect, test } from "bun:test"
import { create, fromBinary, toBinary } from "@bufbuild/protobuf"
import { UserMeter } from "./meter.ts"
import { SelectEnvironmentRequestSchema, SelectEnvironmentResponseSchema, ReportUsageRequestSchema, ReportUsageResponseSchema, ScheduleExternalDeductionRequestSchema, ScheduleExternalDeductionResponseSchema } from "../../../cashier/src/proto/gen/es/account/v1/meter_pb.ts"
import { CoinEnvironment, CoinType } from "../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts"

test("admission forwards only the selected tier and reports that same tier", async () => {
  const seen: string[] = []
  const server = Bun.serve({ port: 0, fetch: async request => {
    const path = new URL(request.url).pathname
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (path.endsWith("/SelectEnvironment")) {
      const input = fromBinary(SelectEnvironmentRequestSchema, bytes)
      expect(input.priceCondition?.devnet?.enabled).toBe(true)
      expect(input.priceCondition?.testnet?.priceConditions[0].upperCap).toBe(12n)
      seen.push("admission")
      return new Response(toBinary(SelectEnvironmentResponseSchema, create(SelectEnvironmentResponseSchema, { coinEnvironment: CoinEnvironment.TESTNET })), { headers: { "content-type": "application/proto" } })
    }
    if (path.endsWith("/ReportUsage")) {
      const input = fromBinary(ReportUsageRequestSchema, bytes)
      expect(input.coinType).toBe(CoinType.SUI)
      expect(input.coinEnvironment).toBe(CoinEnvironment.TESTNET)
      seen.push("report")
      return new Response(toBinary(ReportUsageResponseSchema, create(ReportUsageResponseSchema)), { headers: { "content-type": "application/proto" } })
    }
    if (path.endsWith("/ScheduleExternalDeduction")) {
      const input = fromBinary(ScheduleExternalDeductionRequestSchema, bytes)
      expect(input.coinEnvironment).toBe(CoinEnvironment.TESTNET)
      expect(JSON.parse(input.priceCondition).devnet).toBeUndefined()
      seen.push("feedback")
      return new Response(toBinary(ScheduleExternalDeductionResponseSchema, create(ScheduleExternalDeductionResponseSchema)), { headers: { "content-type": "application/proto" } })
    }
    return new Response("missing", { status: 404 })
  } })
  try {
    const meter = new UserMeter(server.url.href, server.url.href, 0, true)
    const selection = await meter.admit("user", JSON.stringify({ coinType: "COIN_TYPE_SUI", devnet: { enabled: true }, testnet: { enabled: true, priceConditions: [{ meterType: "METER_TYPE_GET", upperCap: "12" }] }, mainnet: { enabled: true } }))
    expect(selection?.coinEnvironment).toBe(CoinEnvironment.TESTNET)
    const forwarded = JSON.parse(selection!.priceCondition)
    expect(forwarded.devnet).toBeUndefined()
    expect(forwarded.mainnet).toBeUndefined()
    expect(forwarded.testnet.priceConditions[0].upperCap).toBe("12")
    await meter.report("user", "request", 1, 2, 3, selection!)
    await meter.scheduleFeedback("user", "request", "https://provider.example", "Bearer proof", selection!)
    expect(seen).toEqual(["admission", "report", "feedback"])
  } finally { server.stop(true) }
})
