import { create, equals } from "@bufbuild/protobuf"
import { createClient } from "@connectrpc/connect"
import { createConnectTransport } from "@connectrpc/connect-web"
import { fromJson } from "@bufbuild/protobuf"
import * as dpop from "dpop"
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519"
import { SuiGrpcClient } from "@mysten/sui/grpc"
import { requestSuiFromFaucetV2, requestSuiFromFaucetV3 } from "@mysten/sui/faucet"
import { Transaction } from "@mysten/sui/transactions"
import { verifyPersonalMessageSignature } from "@mysten/sui/verify"
import type { CashierConfig, PaymentConfig } from "./config.js"
import { bytesToHex, base64UrlDecode, dpopSeed, importDpopSeed, normalizeHtu, providerId, sha256, thumbprintFromJwk } from "./identity.js"
import {
  AccountService,
  GetBalanceRequestSchema,
  GetMarginRequestSchema,
  DepositOrCreateAccountRequestSchema,
} from "./proto/gen/es/account/v1/account_pb.js"
import {
  BuyPointsRequestSchema,
  DepositRequestSchema,
  ExchangeService,
  GetChallengeRequestSchema,
  ListPaymentMethodsRequestSchema,
  PaymentCoin,
  PaymentCoinSchema,
  PaymentEnvironment,
  PaymentEnvironmentSchema,
  CoinEnvironment,
  CoinType,
} from "./proto/gen/es/exchange/v1/exchange_pb.js"
import {
  GetAccessTokenResponseSchema,
  ProviderManifest,
  GetFundsResponseSchema,
  GetChainBalanceResponseSchema,
  ProviderManifestSchema,
} from "./proto/gen/es/cashier/v1/cashier_pb.js"

interface ManifestExchange {
  id: string
  hosts: string[]
  paymentCoin: PaymentCoin
  paymentEnvironment: PaymentEnvironment
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

type SuiTransactionResult = { Transaction?: { digest: string }; FailedTransaction?: unknown }

export type SuiClientLike = {
  getBalance?(input: { owner: string; signal?: AbortSignal }): Promise<{ balance: { balance: string } }>
  waitForTransaction?(input: { digest: string; timeout?: number }): Promise<SuiTransactionResult>
  signAndExecuteTransaction(input: {
    transaction: Transaction
    signer: Ed25519Keypair
    options?: { showEffects?: boolean }
  }): Promise<SuiTransactionResult>
}

export interface CashierDeps {
  onProviderDeposit?: (event: { provider: string; amount: bigint }) => void | Promise<void>
  providerDepositLimit?: () => bigint | Promise<bigint>
  fetch?: FetchLike
  suiClientFactory?: (payment: PaymentConfig) => SuiClientLike
  faucetRequest?: (payment: PaymentConfig, recipient: string) => Promise<unknown>
  clock?: () => Date
}

export class FaucetNotImplementedError extends Error {}

// User-server profiles have separate Cashier instances but share a Sui wallet.
// Serialize funding so concurrent transactions cannot select the same gas object.
const walletQueues = new Map<string, Promise<void>>()

function coinEnvironment(payment: PaymentConfig): CoinEnvironment {
  switch (payment.paymentEnvironment) {
    case PaymentEnvironment.MAINNET: return CoinEnvironment.MAINNET
    case PaymentEnvironment.DEVNET: return CoinEnvironment.DEVNET
    case PaymentEnvironment.TESTNET: return CoinEnvironment.TESTNET
    case PaymentEnvironment.LOCALNET: return CoinEnvironment.LOCALNET
    default: throw new Error("unsupported payment environment")
  }
}

function marketCondition(payment: PaymentConfig): string {
  const environment = coinEnvironment(payment)
  const tier = environment === CoinEnvironment.DEVNET ? "devnet" : environment === CoinEnvironment.TESTNET ? "testnet" : environment === CoinEnvironment.MAINNET ? "mainnet" : undefined
  if (!tier) throw new Error("localnet is not a multi-environment payment tier")
  return JSON.stringify({ coinType: "COIN_TYPE_SUI", [tier]: { enabled: true, priceConditions: [1, 2, 3, 4, 5, 6, 7].map(meterType => ({ meterType, useMarketPrice: true })) } })
}

export class Cashier implements CashierServiceImplementation {
  readonly #config: CashierConfig
  readonly #deps: Required<Pick<CashierDeps, "clock">> & CashierDeps
  readonly #walletFunding = new Map<string, Promise<void>>()
  readonly #keypairs = new Map<string, Promise<dpop.KeyPair>>()
  readonly #accountClients = new Map<string, ReturnType<typeof createClient<typeof AccountService>>>()
  readonly #exchangeClients = new Map<string, ReturnType<typeof createClient<typeof ExchangeService>>>()

  constructor(config: CashierConfig, deps: CashierDeps = {}) {
    this.#config = config
    this.#deps = { clock: deps.clock ?? (() => new Date()), ...deps }
  }

  #account(principal: string) {
    const account = this.#config.accounts.find((entry) => entry.principal === principal)
    if (!account) throw new Error("unknown principal")
    return account
  }

  #payment(account: { payments: PaymentConfig[] }, coin: PaymentCoin, environment: PaymentEnvironment) {
    return account.payments.find((payment) => payment.paymentCoin === coin && payment.paymentEnvironment === environment)
  }

  #keypair(account: { masterSecret: Uint8Array }, hostname: string): Promise<dpop.KeyPair> {
    const cacheKey = `${bytesToHex(account.masterSecret)}:${hostname}`
    let promise = this.#keypairs.get(cacheKey)
    if (!promise) {
      const seed = dpopSeed(this.#config.accountSalt, account.masterSecret, hostname)
      promise = importDpopSeed(seed)
      this.#keypairs.set(cacheKey, promise)
    }
    return promise
  }

  async #principal(keypair: dpop.KeyPair): Promise<string> {
    const jwk = await crypto.subtle.exportKey("jwk", keypair.publicKey)
    return providerId(thumbprintFromJwk({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
  }

  async #accountBalance(hostname: string, account: { masterSecret: Uint8Array }, routeHtu: string, payment?: PaymentConfig): Promise<bigint> {
    const client = this.#accountClient(hostname)
    const keypair = await this.#keypair(account, hostname)
    const principal = await this.#principal(keypair)
    const proof = await dpop.generateProof(keypair, normalizeHtu(routeHtu), "POST")
    try {
      const response = await client.getBalance(create(GetBalanceRequestSchema, payment ? { coinType: CoinType.SUI, coinEnvironment: coinEnvironment(payment) } : {}), {
        headers: {
          Authorization: `Bearer ${proof}`,
          "x-request-id": crypto.randomUUID(),
          "x-user-id": principal,
        },
      })
      console.log("account balance request succeeded", { hostname, routeHtu })
      return response.balance
    } catch (error) {
      console.log("account balance request failed", { hostname, routeHtu, error })
      if (error instanceof Error && (error.message.includes("account not found") || error.message.includes("balance not found"))) return 0n
      throw error
    }
  }

  async #providerMargin(hostname: string, account: { masterSecret: Uint8Array }, payment: PaymentConfig): Promise<bigint> {
    const url = `${this.#serviceOrigin(hostname)}/account.v1.AccountService/GetMargin`
    const keypair = await this.#keypair(account, hostname)
    const proof = await dpop.generateProof(keypair, normalizeHtu(url), "POST")
    const response = await this.#accountClient(hostname).getMargin(create(GetMarginRequestSchema, { coinType: CoinType.SUI, coinEnvironment: coinEnvironment(payment) }), {
      headers: { Authorization: `Bearer ${proof}`, "x-request-id": crypto.randomUUID(), "x-user-id": await this.#principal(keypair) },
    })
    if (response.margin < 0n) throw new Error("provider margin is negative")
    return response.margin
  }

  async #providerManifest(manifestOrigin: string) {
    const { host, hostname } = new URL(manifestOrigin)
    const overrides = this.#config.manifestOriginOverrides
    const origin = overrides?.[manifestOrigin] ?? overrides?.[host] ?? overrides?.[hostname] ?? manifestOrigin
    const manifestUrl = `${origin.replace(/\/$/, "")}/.well-known/paid_provider_manifest.json`
    const response = await (this.#deps.fetch?.call(globalThis, manifestUrl) ?? globalThis.fetch(manifestUrl))
    if (!response.ok) throw new Error(`provider manifest fetch failed: ${response.status}`)
    return fromJson(ProviderManifestSchema, await response.json())
  }

  async #verifyManifest(manifestOrigin: string) {
    const raw = await this.#providerManifest(manifestOrigin)
    const [header, payload, signature, extra] = raw.signature.split(".")
    if (!header || !payload || !signature || extra) throw new Error("invalid provider manifest signature")
    const unsigned = fromJson(ProviderManifestSchema, { version: raw.version, id: raw.id, exchanges: raw.exchanges.map((exchange) => ({ id: exchange.id, hosts: exchange.hosts, payment_coin: this.enumName(PaymentCoinSchema, exchange.paymentCoin), payment_environment: this.enumName(PaymentEnvironmentSchema, exchange.paymentEnvironment) })) })
    const encodedHeader = JSON.parse(new TextDecoder().decode(base64UrlDecode(header))) as { alg?: string; jwk?: { kty?: string; crv?: string; x?: string; y?: string } }
    if (encodedHeader.alg !== "ES256" || encodedHeader.jwk?.kty !== "EC" || encodedHeader.jwk?.crv !== "P-256" || !encodedHeader.jwk?.x || !encodedHeader.jwk.y) throw new Error("provider manifest does not include issuer JWK")
    const publicJwk = { crv: "P-256", kty: "EC", x: encodedHeader.jwk.x, y: encodedHeader.jwk.y }
    const publicKey = await crypto.subtle.importKey("jwk", publicJwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"])
    const data = new TextEncoder().encode(`${header}.${payload}`)
    const signatureBytes = base64UrlDecode(signature)
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signatureBytes, data)
    if (!valid) throw new Error("provider manifest signature verification failed")
    const signed = fromJson(ProviderManifestSchema, JSON.parse(new TextDecoder().decode(base64UrlDecode(payload))))
    if (!equals(ProviderManifestSchema, signed, unsigned)) throw new Error("provider manifest does not match signed payload")
    const thumbprint = thumbprintFromJwk({ crv: "P-256", kty: "EC", x: encodedHeader.jwk.x, y: encodedHeader.jwk.y })
    if (raw.id !== providerId(thumbprint)) throw new Error("provider manifest id does not match signer identity")
    return { manifest: raw, exchanges: raw.exchanges }
  }

  enumName(schema: { values: readonly { name: string; number: number }[] }, value: number): string {
    return schema.values.find((entry) => entry.number === value)?.name ?? ""
  }

  #accountClient(hostname: string) {
    const key = `${AccountService.typeName}:${hostname}`
    let client = this.#accountClients.get(key)
    if (!client) {
      client = createClient(AccountService, createConnectTransport({
        baseUrl: this.#serviceOrigin(hostname),
        useBinaryFormat: true,
        fetch: this.#deps.fetch ? Object.assign((input: RequestInfo | URL, init?: RequestInit) => this.#deps.fetch!.call(globalThis, input, init), { preconnect: globalThis.fetch.preconnect }) : undefined,
      }))
      this.#accountClients.set(key, client)
    }
    return client
  }

  #exchangeClient(exchangeOrigin: string) {
    const key = `${ExchangeService.typeName}:${exchangeOrigin}`
    let client = this.#exchangeClients.get(key)
    if (!client) {
      client = createClient(ExchangeService, createConnectTransport({
        baseUrl: exchangeOrigin,
        useBinaryFormat: true,
        fetch: this.#deps.fetch ? Object.assign((input: RequestInfo | URL, init?: RequestInit) => this.#deps.fetch!.call(globalThis, input, init), { preconnect: globalThis.fetch.preconnect }) : undefined,
      }))
      this.#exchangeClients.set(key, client)
    }
    return client
  }

  #serviceOrigin(hostname: string): string {
    const overrides = this.#config.accountOriginOverrides ?? {}
    const fallbackHostname = hostname.includes(":") ? new URL(`http://${hostname}`).hostname : hostname
    const override = overrides[hostname] ?? overrides[fallbackHostname]
    if (typeof override === "string") return override
    return `https://account.${hostname}`
  }

  #keyHostname(hostname: string): string {
    return hostname.includes(":") ? new URL(`http://${hostname}`).hostname : hostname
  }

  async getFeedbackAccess(providerOrigin: string, principal: string) {
    const provider = new URL(providerOrigin)
    const hostname = provider.hostname
    const origin = provider.origin
    const url = new URL("/account.v1.AccountService/GetMeterFeedback", origin).href
    const keypair = await this.#keypair(this.#account(principal), hostname)
    const proof = await dpop.generateProof(keypair, normalizeHtu(url), "POST")
    return { origin, proof }
  }

  async getAccessToken(request: { htu: string; htm: string; preferredPaymentCoin: PaymentCoin; preferredPaymentEnvironment: PaymentEnvironment }, principal: string) {
    const account = this.#account(principal)
    const htu = new URL(request.htu)
    const manifestOrigin = htu.origin
    const hostname = this.#keyHostname(htu.host)
    const keypair = await this.#keypair(account, hostname)
    const providerBalanceHtu = `${this.#serviceOrigin(hostname)}/account.v1.AccountService/GetBalance`
    if (this.#config.multiEnvironment) {
      await this.#topUpEnvironments(manifestOrigin, hostname, account, providerBalanceHtu)
      const proof = await dpop.generateProof(keypair, normalizeHtu(request.htu), request.htm)
      return create(GetAccessTokenResponseSchema, { accessToken: proof })
    }
    if (await this.#accountBalance(hostname, account, providerBalanceHtu) > 0n) {
      const proof = await dpop.generateProof(keypair, normalizeHtu(request.htu), request.htm)
      return create(GetAccessTokenResponseSchema, { accessToken: proof })
    }
    const verified = await this.#verifyManifest(manifestOrigin)
    const exchange = this.#chooseExchange(verified.exchanges, request.preferredPaymentCoin, request.preferredPaymentEnvironment, account)
    const payment = exchange.payment
    const exchangeOrigin = exchange.origin
    const exchangeHostname = new URL(exchangeOrigin).hostname
    const exchangeAccount = { masterSecret: account.masterSecret }
    const exchangeBalanceHtu = `${this.#serviceOrigin(exchangeHostname)}/account.v1.AccountService/GetBalance`
    const address = Ed25519Keypair.deriveKeypair(payment.mnemonic).toSuiAddress()
    const walletKey = `${payment.paymentEnvironment}:${address}`
    const previous = walletQueues.get(walletKey) ?? Promise.resolve()
    const funding = previous.then(async () => {
      const providerBalance = await this.#accountBalance(hostname, account, providerBalanceHtu)
      if (providerBalance > 0n) return
      const minimum = 1n - providerBalance
      if (minimum > this.#config.defaultProviderDepositAmount) {
        throw new Error("Provider debt exceeds the configured top-up amount")
      }
      if (await this.#accountBalance(exchangeHostname, exchangeAccount, exchangeBalanceHtu, payment) < minimum) {
        await this.#depositToExchange(exchangeOrigin, exchangeAccount, payment)
      }
      await this.#buyAndDeposit(verified.manifest.id, hostname, exchangeOrigin, exchangeAccount, minimum, payment)
      if (providerBalance < 0n && await this.#accountBalance(hostname, account, providerBalanceHtu) <= 0n) {
        throw new Error("Provider balance is still negative or zero after top-up")
      }
    })
    const settled = funding.catch(() => {})
    walletQueues.set(walletKey, settled)
    try {
      await funding
    } finally {
      if (walletQueues.get(walletKey) === settled) walletQueues.delete(walletKey)
    }
    const proof = await dpop.generateProof(keypair, normalizeHtu(request.htu), request.htm)
    return create(GetAccessTokenResponseSchema, { accessToken: proof })
  }

  async #topUpEnvironments(manifestOrigin: string, hostname: string, account: { masterSecret: Uint8Array; payments: PaymentConfig[] }, balanceHtu: string) {
    const verified = await this.#verifyManifest(manifestOrigin)
    for (const payment of account.payments) {
      if (payment.paymentEnvironment === PaymentEnvironment.LOCALNET) continue
      if (!verified.exchanges.some(exchange => exchange.paymentCoin === payment.paymentCoin && exchange.paymentEnvironment === payment.paymentEnvironment)) continue
      const margin = await this.#providerMargin(hostname, account, payment)
      const desired = margin + (this.#config.providerMargin ?? this.#config.defaultProviderDepositAmount)
      const cap = this.#config.providerBalanceCap ?? this.#config.defaultProviderDepositAmount
      const target = desired < cap ? desired : cap
      const exchange = this.#chooseExchange(verified.exchanges, payment.paymentCoin, payment.paymentEnvironment, { payments: [payment] })
      const exchangeHostname = new URL(exchange.origin).hostname
      const walletAddress = Ed25519Keypair.deriveKeypair(payment.mnemonic).toSuiAddress()
      const queueKey = `${payment.paymentEnvironment}:${walletAddress}`
      const previous = walletQueues.get(queueKey) ?? Promise.resolve()
      const funding = previous.then(async () => {
        const current = await this.#accountBalance(hostname, account, balanceHtu, payment)
        if (current >= target) return
        const exchangeBalanceHtu = `${this.#serviceOrigin(exchangeHostname)}/account.v1.AccountService/GetBalance`
        let available = await this.#accountBalance(exchangeHostname, account, exchangeBalanceHtu, payment)
        if (available <= 0n) {
          const wallet = await this.#inspectChainWallet(payment)
          if ((payment.autoFaucet && payment.paymentEnvironment !== PaymentEnvironment.MAINNET) || BigInt(wallet.balance) >= this.#config.defaultChainDepositAmount + 10_000_000n) {
            await this.#depositToExchange(exchange.origin, account, payment)
            available = await this.#accountBalance(exchangeHostname, account, exchangeBalanceHtu, payment)
          }
        }
        let amount = target - current
        if (available < amount) amount = available
        if (this.#deps.providerDepositLimit) {
          const limit = await this.#deps.providerDepositLimit()
          if (limit < amount) amount = limit
        }
        if (amount > 0n) await this.#buyAndDeposit(verified.manifest.id, hostname, exchange.origin, account, amount, payment, true)
      })
      const settled = funding.catch(() => {})
      walletQueues.set(queueKey, settled)
      try { await funding } finally { if (walletQueues.get(queueKey) === settled) walletQueues.delete(queueKey) }
    }
  }

  #chooseExchange(exchanges: ProviderExchange[], preferredCoin: PaymentCoin, preferredEnvironment: PaymentEnvironment, account: { payments: PaymentConfig[] }) {
    const candidates = exchanges.flatMap((exchange) => {
      const origin = exchange.hosts.map((host) => {
        try {
          const url = new URL(host)
          return ["http:", "https:"].includes(url.protocol) ? url.origin : undefined
        } catch { return undefined }
      }).find(Boolean)
      if (!origin) return []
      return account.payments.flatMap((payment) => {
        if (payment.paymentCoin !== exchange.paymentCoin || payment.paymentEnvironment !== exchange.paymentEnvironment) return []
        const exact = payment.paymentCoin === preferredCoin && payment.paymentEnvironment === preferredEnvironment
        return [{ exchange, origin, payment, exact }]
      })
    })
    const selected = candidates.find((entry) => entry.exact) ?? candidates[0]
    if (!selected) throw new Error("no exchange supported by cashier")
    return { origin: selected.origin, payment: selected.payment, exchange: selected.exchange }
  }


  async #depositToExchange(exchangeOrigin: string, account: { masterSecret: Uint8Array }, payment: PaymentConfig) {
    const hostname = new URL(exchangeOrigin).hostname
    const client = this.#exchangeClient(exchangeOrigin)
    const exchangeKey = await this.#keypair(account, hostname)
    const bootstrapHeaders = async (method: string) => ({
      Authorization: `Bearer ${await dpop.generateProof(exchangeKey, normalizeHtu(`${exchangeOrigin}/exchange.v1.ExchangeService/${method}`), "POST")}`,
      "x-request-id": crypto.randomUUID(),
      "x-user-id": await this.#principal(exchangeKey),
    })
    const methods = await client.listPaymentMethods(create(ListPaymentMethodsRequestSchema, {}), {
      headers: await bootstrapHeaders("ListPaymentMethods"),
    })
    const method = methods.paymentMethods.find((entry) => entry.coin === payment.paymentCoin && entry.environment === payment.paymentEnvironment)
    if (!method?.address) throw new Error("exchange has no matching payment method")
    const keypair = Ed25519Keypair.deriveKeypair(payment.mnemonic)
    const suiClient = this.#deps.suiClientFactory?.(payment) ?? new SuiGrpcClient({ baseUrl: payment.suiRpcUrl ?? this.suiUrl(payment.paymentEnvironment), network: this.suiNetwork(payment.paymentEnvironment) })
    if (payment.autoFaucet && payment.paymentEnvironment !== PaymentEnvironment.MAINNET) {
      await this.#ensureWalletFunds(payment, keypair, suiClient)
    }
    const transaction = new Transaction()
    transaction.setSenderIfNotSet(keypair.toSuiAddress())
    const [coin] = transaction.splitCoins(transaction.gas, [this.#config.defaultChainDepositAmount])
    transaction.transferObjects([coin], method.address)
    const result = await suiClient.signAndExecuteTransaction({
      transaction,
      signer: keypair,
      options: { showEffects: true },
    })
    if (!result.Transaction) throw new Error("SUI transaction failed")
    if (!suiClient.waitForTransaction) throw new Error("SUI client cannot confirm transactions")
    const confirmed = await suiClient.waitForTransaction({ digest: result.Transaction.digest, timeout: 20_000 })
    if (!confirmed.Transaction) throw new Error("SUI transaction did not succeed")
    const challenge = await client.getChallenge(create(GetChallengeRequestSchema, { address: keypair.toSuiAddress(), coinEnvironment: coinEnvironment(payment) }), {
      headers: await bootstrapHeaders("GetChallenge"),
    })
    const signed = await keypair.signPersonalMessage(challenge.challenge)
    await verifyPersonalMessageSignature(challenge.challenge, signed.signature, { address: keypair.toSuiAddress() })
    await client.deposit(create(DepositRequestSchema, {
      ttl: { seconds: BigInt(24 * 3600) },
      coinEnvironment: coinEnvironment(payment),
      proof: {
        chainDigest: result.Transaction.digest,
        startTime: challenge.startTime,
        challenge: challenge.challenge,
        signature: signed.signature,
      },
    }), {
      headers: await bootstrapHeaders("Deposit"),
    })
  }

  async #ensureWalletFunds(payment: PaymentConfig, keypair: Ed25519Keypair, client: SuiClientLike) {
    if (!client.getBalance) throw new Error("SUI client cannot check wallet balance")
    const owner = keypair.toSuiAddress()
    const walletKey = `${payment.paymentEnvironment}:${payment.suiRpcUrl ?? ""}:${owner}`
    const pending = this.#walletFunding.get(walletKey)
    if (pending) return pending
    const funding = (async () => {
      // Leave enough SUI for gas as well as the configured exchange deposit.
      const required = this.#config.defaultChainDepositAmount + 10_000_000n
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 200_000)
      const sufficient = async () => BigInt((await this.#inspectChainWallet(payment, client, controller.signal)).balance) >= required
      try {
        if (await sufficient()) return
        const request = this.#requestFaucet(payment, owner, controller.signal)
        await Promise.race([
          request,
          new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("Wallet funding timed out; retry shortly")), { once: true })),
        ])
        while (!controller.signal.aborted) {
          if (await sufficient()) return
          await new Promise((resolve) => setTimeout(resolve, 1000))
        }
        throw new Error("Wallet funding timed out; retry shortly")
      } finally {
        clearTimeout(timeout)
      }
    })()
    this.#walletFunding.set(walletKey, funding)
    try { await funding } finally { this.#walletFunding.delete(walletKey) }
  }

  async #buyAndDeposit(providerId: string, providerHostname: string, exchangeOrigin: string, account: { masterSecret: Uint8Array }, minimum: bigint, payment?: PaymentConfig, exact = false) {
    providerHostname = this.#keyHostname(providerHostname)
    const exchangeHostname = new URL(exchangeOrigin).hostname
    const exchangeClient = this.#exchangeClient(exchangeOrigin)
    const keypair = await this.#keypair(account, exchangeHostname)
    const exchangeBalanceHtu = `${this.#serviceOrigin(exchangeHostname)}/account.v1.AccountService/GetBalance`
    const exchangeHtu = normalizeHtu(`${exchangeOrigin}/exchange.v1.ExchangeService/BuyPoints`)
    const proof = await dpop.generateProof(keypair, exchangeHtu, "POST")
    const exchangeBalance = await this.#accountBalance(exchangeHostname, account, exchangeBalanceHtu, payment)
    let amount = exact ? minimum : exchangeBalance < this.#config.defaultProviderDepositAmount ? exchangeBalance : this.#config.defaultProviderDepositAmount
    if (this.#deps.providerDepositLimit) {
      const limit = await this.#deps.providerDepositLimit()
      if (limit < amount) amount = limit
    }
    if (amount < minimum) throw new Error("Exchange balance is too low to restore a positive provider balance")
    const tokenResponse = await exchangeClient.buyPoints(create(BuyPointsRequestSchema, {
      audience: providerId,
      amount,
      ...(payment ? { coinType: CoinType.SUI, coinEnvironment: coinEnvironment(payment) } : {}),
    }), {
      headers: {
        Authorization: `Bearer ${proof}`,
        "x-request-id": crypto.randomUUID(),
        "x-user-id": await this.#principal(await this.#keypair(account, exchangeHostname)),
        ...(payment && payment.paymentEnvironment !== PaymentEnvironment.LOCALNET ? { "x-paid-price-condition": marketCondition(payment) } : {}),
      },
    })
    const providerClient = this.#accountClient(providerHostname)
    const providerKeypair = await this.#keypair(account, providerHostname)
    const providerProof = await dpop.generateProof(providerKeypair, normalizeHtu(`${this.#serviceOrigin(providerHostname)}/account.v1.AccountService/DepositOrCreateAccount`), "POST")
    await providerClient.depositOrCreateAccount(create(DepositOrCreateAccountRequestSchema, { jwt: tokenResponse.token }), {
      headers: {
        Authorization: `Bearer ${providerProof}`,
        "x-request-id": crypto.randomUUID(),
        "x-user-id": await this.#principal(await this.#keypair(account, providerHostname)),
      },
    })
    await this.#deps.onProviderDeposit?.({ provider: providerId, amount })
  }

  suiNetwork(environment: PaymentEnvironment): "mainnet" | "testnet" | "devnet" | "localnet" {
    switch (environment) {
      case PaymentEnvironment.MAINNET: return "mainnet"
      case PaymentEnvironment.TESTNET: return "testnet"
      case PaymentEnvironment.DEVNET: return "devnet"
      case PaymentEnvironment.LOCALNET: return "localnet"
      default: throw new Error("unsupported SUI environment")
    }
  }

  suiFaucetUrl(payment: PaymentConfig): string {
    if (payment.suiFaucetUrl) return payment.suiFaucetUrl
    const environment = payment.paymentEnvironment
    switch (environment) {
      case PaymentEnvironment.MAINNET: throw new Error("faucet is unavailable for mainnet")
      case PaymentEnvironment.TESTNET: return "https://faucet.testnet.sui.io"
      case PaymentEnvironment.DEVNET: return "https://faucet.devnet.sui.io"
      case PaymentEnvironment.LOCALNET: return "http://127.0.0.1:9123"
      default: throw new Error("unsupported SUI environment")
    }
  }

  suiUrl(environment: PaymentEnvironment): string {
    switch (environment) {
      case PaymentEnvironment.MAINNET:
        return "https://fullnode.mainnet.sui.io"
      case PaymentEnvironment.TESTNET:
        return "https://fullnode.testnet.sui.io"
      case PaymentEnvironment.DEVNET:
        return "https://fullnode.devnet.sui.io:443"
      case PaymentEnvironment.LOCALNET:
        return "http://localhost:9000"
      default:
        throw new Error("unsupported SUI environment")
    }
  }

  /** Inspect a configured SUI wallet. Balance is a decimal string in MIST. */
  async #inspectChainWallet(payment: PaymentConfig, client?: SuiClientLike, signal?: AbortSignal) {
    if (payment.paymentCoin !== PaymentCoin.SUI) throw new Error("unsupported payment coin")
    const address = Ed25519Keypair.deriveKeypair(payment.mnemonic).toSuiAddress()
    client ??= this.#deps.suiClientFactory?.(payment) ?? new SuiGrpcClient({
      baseUrl: payment.suiRpcUrl ?? this.suiUrl(payment.paymentEnvironment),
      network: this.suiNetwork(payment.paymentEnvironment),
    })
    if (!client.getBalance) throw new Error("SUI client cannot check wallet balance")
    const { balance } = await client.getBalance({ owner: address, signal })
    return create(GetChainBalanceResponseSchema, { address, balance: balance.balance })
  }

  async getChainBalance(request: GetFundsRequest, principal: string) {
    const account = this.#account(principal)
    const payment = this.#payment(account, request.preferredPaymentCoin, request.preferredPaymentEnvironment)
    if (!payment) throw new Error("no matching payment configuration")
    return this.#inspectChainWallet(payment)
  }

  async #requestFaucet(payment: PaymentConfig, recipient: string, signal?: AbortSignal) {
    if (payment.paymentEnvironment === PaymentEnvironment.MAINNET) throw new FaucetNotImplementedError("faucet is not implemented for mainnet")
    if (this.#deps.faucetRequest) return this.#deps.faucetRequest(payment, recipient)
    const host = this.suiFaucetUrl(payment)
    // Local Sui's bundled faucet exposes V2; public devnet/testnet require V3 PoW.
    if (payment.paymentEnvironment === PaymentEnvironment.LOCALNET) return requestSuiFromFaucetV2({ host, recipient })
    return requestSuiFromFaucetV3({ host, recipient, signal, timeout: 180_000 })
  }

  async getFunds(request: { preferredPaymentCoin: PaymentCoin; preferredPaymentEnvironment: PaymentEnvironment }, principal: string) {
    const account = this.#account(principal)
    const payment = this.#payment(account, request.preferredPaymentCoin, request.preferredPaymentEnvironment)
    if (!payment) throw new Error("no matching payment configuration")
    if (payment.paymentEnvironment === PaymentEnvironment.MAINNET) {
      throw new FaucetNotImplementedError("faucet is not implemented for mainnet")
    }
    const keypair = Ed25519Keypair.deriveKeypair(payment.mnemonic)
    await this.#requestFaucet(payment, keypair.toSuiAddress())
    return create(GetFundsResponseSchema, {})
  }
}


type GetAccessTokenRequest = { htu: string; htm: string; preferredPaymentCoin: PaymentCoin; preferredPaymentEnvironment: PaymentEnvironment }
type ProviderExchange = ProviderManifest["exchanges"][number]
type GetFundsRequest = { preferredPaymentCoin: PaymentCoin; preferredPaymentEnvironment: PaymentEnvironment }

type CashierServiceImplementation = {
  getAccessToken(request: GetAccessTokenRequest, principal: string): ReturnType<Cashier["getAccessToken"]>
  getChainBalance(request: GetFundsRequest, principal: string): ReturnType<Cashier["getChainBalance"]>
  getFunds(request: GetFundsRequest, principal: string): ReturnType<Cashier["getFunds"]>
}
