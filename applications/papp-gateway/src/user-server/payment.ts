import { createClient } from "@connectrpc/connect"
import { createConnectTransport } from "@connectrpc/connect-web"
import { SuiGrpcClient } from "@mysten/sui/grpc"
import { Transaction } from "@mysten/sui/transactions"
import { signAndExecuteTransaction, type WalletAccount, type WalletWithFeatures, type SuiWalletFeatures } from "@mysten/wallet-standard"
import * as dpop from "../../../cashier/src/ephemeral.ts"
import { ExchangeService, CoinEnvironment, CoinType, PaymentCoin, PaymentEnvironment } from "../../../cashier/src/proto/gen/es/exchange/v1/exchange_pb.ts"

export type MainnetPaymentConfig = {
  audience: string
  exchangeUrl: string
  rpcUrl: string
  depositAmount: string
  buyAmount: string
}

export function formatSui(amount: string): string {
  const value = BigInt(amount)
  const fraction = (value % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "")
  return `${value / 1_000_000_000n}${fraction ? "." + fraction : ""}`
}

export function parseMainnetPaymentConfig(raw: string): MainnetPaymentConfig {
  const config = JSON.parse(raw) as MainnetPaymentConfig
  if (!/^[a-z2-7]{62}$/.test(config.audience)) throw new Error("Mainnet payment requires a provider audience")
  for (const value of [config.exchangeUrl, config.rpcUrl]) {
    const url = new URL(value)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid payment service URL")
  }
  for (const value of [config.depositAmount, config.buyAmount]) {
    if (typeof value !== "string" || !/^[0-9]+$/.test(value) || BigInt(value) <= 0n) throw new Error("Payment amounts must be positive integer strings")
  }
  return config
}

/** The connected wallet signs real mainnet payments; each purchase uses a fresh Exchange identity. */
export async function purchaseMainnet(config: MainnetPaymentConfig, wallet: WalletWithFeatures<Partial<SuiWalletFeatures>>, account: WalletAccount, signal: AbortSignal, progress: (message: string) => void): Promise<string> {
  if (!account.chains.includes("sui:mainnet") || !/^0x[0-9a-fA-F]{64}$/.test(account.address)) throw new Error("Choose a Sui mainnet wallet account")
  const personal = wallet.features["sui:signPersonalMessage"]
  if (!personal || (!wallet.features["sui:signAndExecuteTransaction"] && !wallet.features["sui:signAndExecuteTransactionBlock"])) throw new Error("This wallet cannot sign Sui payments")
  signal.throwIfAborted()
  const identity = await dpop.generateKeyPair("ES256")
  const origin = new URL(config.exchangeUrl).origin
  const exchange = createClient(ExchangeService, createConnectTransport({ baseUrl: origin, useBinaryFormat: true }))
  const auth = async (method: string) => ({ Authorization: `Bearer ${await dpop.generateProof(identity, `${origin}/exchange.v1.ExchangeService/${method}`, "POST")}`, "x-request-id": crypto.randomUUID() })
  progress("Finding Exchange payment address")
  const methods = await exchange.listPaymentMethods({}, { headers: await auth("ListPaymentMethods"), signal })
  const address = methods.paymentMethods.find(method => method.coin === PaymentCoin.SUI && method.environment === PaymentEnvironment.MAINNET)?.address
  if (!address) throw new Error("Exchange has no mainnet payment address")
  signal.throwIfAborted()
  const client = new SuiGrpcClient({ baseUrl: config.rpcUrl, network: "mainnet" })
  const transaction = new Transaction()
  transaction.setSender(account.address)
  const [coin] = transaction.splitCoins(transaction.gas, [BigInt(config.depositAmount)])
  transaction.transferObjects([coin], address)
  progress("Confirm the mainnet transfer in your wallet")
  const result = await signAndExecuteTransaction(wallet, { transaction: { toJSON: () => transaction.toJSON({ client }) }, account, chain: "sui:mainnet", signal })
  signal.throwIfAborted()
  progress("Confirming mainnet transfer")
  const confirmed = await client.waitForTransaction({ digest: result.digest, timeout: 60_000 })
  if (!confirmed.Transaction) throw new Error("Mainnet transfer was not confirmed")
  signal.throwIfAborted()
  progress("Confirm the Exchange deposit proof in your wallet")
  const challenge = await exchange.getChallenge({ address: account.address, coinEnvironment: CoinEnvironment.MAINNET }, { headers: await auth("GetChallenge"), signal })
  const signed = await personal.signPersonalMessage({ message: challenge.challenge, account, chain: "sui:mainnet" })
  signal.throwIfAborted()
  const deposit = await exchange.deposit({ ttl: { seconds: 86400n }, coinEnvironment: CoinEnvironment.MAINNET, proof: { chainDigest: result.digest, challenge: challenge.challenge, startTime: challenge.startTime, signature: signed.signature } }, { headers: await auth("Deposit"), signal })
  if ((deposit.account?.balance ?? 0n) < BigInt(config.buyAmount)) throw new Error("Exchange deposit does not cover the purchase")
  progress("Purchasing mainnet points")
  const condition = JSON.stringify({ coinType: "COIN_TYPE_SUI", mainnet: { enabled: true, priceConditions: [1,2,3,4,5,6,7].map(meterType => ({ meterType, useMarketPrice: true })) } })
  const purchase = await exchange.buyPoints({ audience: config.audience, amount: BigInt(config.buyAmount), coinType: CoinType.SUI, coinEnvironment: CoinEnvironment.MAINNET }, { headers: { ...await auth("BuyPoints"), "x-paid-price-condition": condition }, signal })
  if (!purchase.token) throw new Error("Exchange returned an empty receipt")
  signal.throwIfAborted()
  return purchase.token
}
