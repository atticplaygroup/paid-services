import { createClient } from "@connectrpc/connect"
import { createConnectTransport } from "@connectrpc/connect-web"
import { requestSuiFromFaucetV3 } from "@mysten/sui/faucet"
import { SuiGrpcClient } from "@mysten/sui/grpc"
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519"
import { Transaction } from "@mysten/sui/transactions"
import * as dpop from "../../../cashier/src/ephemeral.ts"
import { ExchangeService, CoinEnvironment, CoinType, PaymentCoin, PaymentEnvironment } from "../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts"

export type MiningEnvironment = {
  environment: "devnet" | "testnet"
  faucetUrl: string
  rpcUrl: string
  exchangeUrl: string
  depositAmount: string
  buyAmount: string
  threshold: string
}
export type MiningConfig = { audience: string; environments: MiningEnvironment[] }
export type MiningDependencies = {
  faucet?: typeof requestSuiFromFaucetV3
  suiClient?: (environment: MiningEnvironment) => Pick<SuiGrpcClient, "signAndExecuteTransaction" | "waitForTransaction">
  fetch?: typeof fetch
}

export function parseMiningConfig(raw: string): MiningConfig {
  const config = JSON.parse(raw) as MiningConfig
  if (!/^[a-z2-7]{62}$/.test(config.audience) || !Array.isArray(config.environments) || config.environments.length === 0) throw new Error("mining requires an audience and environments")
  const seen = new Set<string>()
  for (const env of config.environments) {
    if (!["devnet", "testnet"].includes(env.environment) || seen.has(env.environment)) throw new Error("invalid or duplicate mining environment")
    seen.add(env.environment)
    for (const value of [env.faucetUrl, env.rpcUrl, env.exchangeUrl]) {
      const url = new URL(value)
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("invalid mining service URL")
    }
    for (const value of [env.depositAmount, env.buyAmount, env.threshold]) {
      if (typeof value !== "string" || !/^[0-9]+$/.test(value)) throw new Error("invalid mining amount")
    }
    if (BigInt(env.depositAmount) <= 0n || BigInt(env.buyAmount) <= 0n) throw new Error("mining deposit and purchase amounts must be positive")
  }
  return config
}

/** All wallet keys and the temporary exchange identity exist only for this attempt. */
export async function mineAndPurchase(config: MiningConfig, env: MiningEnvironment, signal: AbortSignal, progress: (message: string) => void, dependencies: MiningDependencies = {}): Promise<string> {
  const network = env.environment
  const coinEnvironment = network === "devnet" ? CoinEnvironment.DEVNET : CoinEnvironment.TESTNET
  const paymentEnvironment = network === "devnet" ? PaymentEnvironment.DEVNET : PaymentEnvironment.TESTNET
  const wallet = new Ed25519Keypair()
  const identity = await dpop.generateKeyPair("ES256")
  signal.throwIfAborted()
  const exchangeOrigin = new URL(env.exchangeUrl).origin
  const exchange = createClient(ExchangeService, createConnectTransport({ baseUrl: exchangeOrigin, useBinaryFormat: true, fetch: dependencies.fetch }))
  const auth = async (method: string) => ({ Authorization: `Bearer ${await dpop.generateProof(identity, `${exchangeOrigin}/exchange.v1.ExchangeService/${method}`, "POST")}`, "x-request-id": crypto.randomUUID() })
  progress(`Mining ${network} faucet challenge`)
  await (dependencies.faucet ?? requestSuiFromFaucetV3)({ host: env.faucetUrl, recipient: wallet.toSuiAddress(), signal, timeout: 1_200_000 })
  signal.throwIfAborted()
  progress("Finding exchange payment address")
  const methods = await exchange.listPaymentMethods({}, { headers: await auth("ListPaymentMethods"), signal })
  const address = methods.paymentMethods.find(method => method.coin === PaymentCoin.SUI && method.environment === paymentEnvironment)?.address
  if (!address) throw new Error("Exchange has no matching payment address")
  signal.throwIfAborted()
  progress("Transferring faucet funds")
  const client = dependencies.suiClient?.(env) ?? new SuiGrpcClient({ baseUrl: env.rpcUrl, network })
  const transaction = new Transaction()
  transaction.setSenderIfNotSet(wallet.toSuiAddress())
  const [coin] = transaction.splitCoins(transaction.gas, [BigInt(env.depositAmount)])
  transaction.transferObjects([coin], address)
  const result = await client.signAndExecuteTransaction({ transaction, signer: wallet, options: { showEffects: true } })
  if (!result.Transaction) throw new Error("Sui transfer failed")
  const confirmed = await client.waitForTransaction({ digest: result.Transaction.digest, timeout: 60_000 })
  if (!confirmed.Transaction) throw new Error("Sui transfer was not confirmed")
  signal.throwIfAborted()
  progress("Depositing to exchange")
  const challenge = await exchange.getChallenge({ address: wallet.toSuiAddress(), coinEnvironment }, { headers: await auth("GetChallenge"), signal })
  const signed = await wallet.signPersonalMessage(challenge.challenge)
  signal.throwIfAborted()
  const deposit = await exchange.deposit({ ttl: { seconds: 86400n }, coinEnvironment, proof: { chainDigest: result.Transaction.digest, challenge: challenge.challenge, startTime: challenge.startTime, signature: signed.signature } }, { headers: await auth("Deposit"), signal })
  signal.throwIfAborted()
  const amount = BigInt(env.buyAmount)
  if (amount <= 0n || (deposit.account?.balance ?? 0n) < amount) throw new Error("Exchange deposit does not cover purchase")
  progress("Purchasing points")
  const condition = JSON.stringify({ coinType: "COIN_TYPE_SUI", [network]: { enabled: true, priceConditions: [1, 2, 3, 4, 5, 6, 7].map(meterType => ({ meterType, useMarketPrice: true })) } })
  const purchase = await exchange.buyPoints({ audience: config.audience, amount, coinType: CoinType.SUI, coinEnvironment }, { headers: { ...await auth("BuyPoints"), "x-paid-price-condition": condition }, signal })
  signal.throwIfAborted()
  if (!purchase.token) throw new Error("Exchange returned an empty receipt")
  return purchase.token
}
