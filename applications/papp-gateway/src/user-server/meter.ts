import { createClient } from "@connectrpc/connect"
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf"
import { createConnectTransport } from "@connectrpc/connect-web"
import { AccountService } from "../../../cashier/src/proto/gen/es/account/v1/account_pb.ts"
import { DeductionService, Usage_MeterType, RequestPriceConditionSchema } from "../../../cashier/src/proto/gen/es/account/v1/meter_pb.ts"
import { CoinEnvironment, CoinType } from "../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts"
import { StorageBackend } from "../../../cashier/src/proto/gen/es/kvstore/v1/kvstore_pb.ts"
import { providerId, sha256 } from "../../../cashier/src/identity.ts"
import type { AccountIdentity } from "./store.ts"

export function meterPrincipal(identity: AccountIdentity) {
  return providerId(sha256(new TextEncoder().encode(JSON.stringify([identity.issuer, identity.subject]))))
}

export type MeterSelection = { coinType: CoinType; coinEnvironment: CoinEnvironment; priceCondition: string }

function marketConditions() {
  const tier = () => ({ enabled: true, priceConditions: [1, 2, 3, 4, 5, 6, 7].map(meterType => ({ meterType, useMarketPrice: true })) })
  return create(RequestPriceConditionSchema, { coinType: CoinType.SUI, devnet: tier(), testnet: tier(), mainnet: tier() })
}

export class UserMeter {
  private account
  private deduction
  constructor(readonly accountUrl: string, deductionUrl: string, readonly feedbackDelaySeconds = 5, readonly multiEnvironment = false) {
    this.account = createClient(AccountService, createConnectTransport({ baseUrl: accountUrl, useBinaryFormat: true }))
    this.deduction = createClient(DeductionService, createConnectTransport({ baseUrl: deductionUrl, useBinaryFormat: true }))
  }

  async prices(): Promise<Response> {
    return fetch(new URL("/.well-known/paid-prices.json", this.accountUrl), { signal: AbortSignal.timeout(5000) })
  }

  async admit(userId: string, rawCondition?: string | null): Promise<MeterSelection | null> {
    const condition = rawCondition ? fromJsonString(RequestPriceConditionSchema, rawCondition) : marketConditions()
    let coinEnvironment: CoinEnvironment
    try {
      const response = await this.deduction.selectEnvironment({ userId, storageBackend: StorageBackend.BLOB_STORAGE, priceCondition: condition })
      coinEnvironment = response.coinEnvironment
    } catch (error) {
      if ((error as any)?.code === 7) return null
      throw error
    }
    const tier = coinEnvironment === CoinEnvironment.DEVNET ? "devnet" : coinEnvironment === CoinEnvironment.TESTNET ? "testnet" : coinEnvironment === CoinEnvironment.MAINNET ? "mainnet" : undefined
    if (!tier || !condition[tier]?.enabled) throw new Error("invalid admission environment")
    const forwarded = create(RequestPriceConditionSchema, { coinType: condition.coinType, [tier]: condition[tier] })
    return { coinType: condition.coinType, coinEnvironment, priceCondition: toJsonString(RequestPriceConditionSchema, forwarded) }
  }

  async creditDemoStarter(userId: string, amount: bigint): Promise<void> {
    await this.account.creditBalance({ amount }, { headers: { "x-user-id": userId, "x-request-id": crypto.randomUUID() } })
  }

  async balance(userId: string, environment: CoinEnvironment): Promise<bigint> {
    try {
      const response = await this.account.getBalance(this.multiEnvironment ? { coinType: CoinType.SUI, coinEnvironment: environment } : {}, { headers: { "x-user-id": userId, "x-request-id": crypto.randomUUID() } })
      return response.balance
    } catch (error) {
      if ((error as any)?.code === 7) return 0n
      throw error
    }
  }

  async redeem(userId: string, jwt: string): Promise<void> {
    await this.account.depositOrCreateAccount({ jwt }, { headers: { "x-user-id": userId, "x-request-id": crypto.randomUUID() } })
  }

  async hasBalance(userId: string): Promise<boolean> {
    try {
      const response = await this.account.getBalance({}, { headers: { "x-user-id": userId, "x-request-id": crypto.randomUUID() } })
      return response.balance > 0n
    } catch (error) {
      if ((error as any)?.code === 7) return false
      throw error
    }
  }

  async report(userId: string, requestId: string, ingress: number, egress: number, durationMs: number, selection?: MeterSelection) {
    const usage = [
      { meterType: Usage_MeterType.GET, unitCount: 1n },
      { meterType: Usage_MeterType.INGRESS_BYTES, unitCount: BigInt(ingress) },
      { meterType: Usage_MeterType.EGRESS_BYTES, unitCount: BigInt(egress) },
      { meterType: Usage_MeterType.DURATION_MS, unitCount: BigInt(durationMs) },
    ].map(item => ({ ...item, storageBackend: StorageBackend.BLOB_STORAGE }))
    await this.deduction.reportUsage({ requestId, userId, usage, coinType: selection?.coinType, coinEnvironment: selection?.coinEnvironment })
  }

  async scheduleFeedback(userId: string, requestId: string, providerOrigin: string, authorization?: string, selection?: MeterSelection) {
    await this.deduction.scheduleExternalDeduction({ externalRequestId: requestId, userId, feedbackServiceAddress: providerOrigin, delaySeconds: this.feedbackDelaySeconds, coinType: selection?.coinType, coinEnvironment: selection?.coinEnvironment, priceCondition: selection?.priceCondition }, authorization ? { headers: { authorization } } : undefined)
  }
}
