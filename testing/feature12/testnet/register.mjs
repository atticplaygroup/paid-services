import { randomBytes, randomInt } from "node:crypto"
import { bcs } from "@mysten/sui/bcs"
import { requestSuiFromFaucetV3 } from "@mysten/sui/faucet"
import { SuiGrpcClient } from "@mysten/sui/grpc"
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519"
import { Transaction } from "@mysten/sui/transactions"
import { fromHex, parseStructTag } from "@mysten/sui/utils"
import { suins, SuinsTransaction } from "@mysten/suins"
import { fundWallet } from "./funding.mjs"

const contentHash = process.argv[2]
if (!contentHash || !/^b[a-z2-7]+$/.test(contentHash)) throw new Error("Expected an alias collection CID")

const wallet = Ed25519Keypair.generate()
const address = wallet.toSuiAddress()
const label = `${"abcdefghijklmnopqrstuvwxyz"[randomInt(26)]}${randomBytes(10).toString("hex")}`
const name = `${label}.sui`
const rpc = process.env.SUINS_TESTNET_RPC ?? "https://fullnode.testnet.sui.io:443"
const client = new SuiGrpcClient({ network: "testnet", baseUrl: rpc }).$extend(suins())
const coin = client.suins.config.coins.SUI

// The SUI price feed is publicly maintained on testnet. Resolve the live price
// object from Pyth's on-chain table rather than depending on a fixed object ID.
const table = await client.core.getDynamicObjectField({
  parentId: client.suins.config.pyth.pythStateId,
  name: { type: "vector<u8>", bcs: bcs.string().serialize("price_info").toBytes() },
})
if (!table.object) throw new Error("Pyth price table is unavailable")
const identifier = parseStructTag(table.object.type).typeParams[0]
if (typeof identifier !== "object" || identifier.name !== "PriceIdentifier") throw new Error("Unexpected Pyth price table type")
const field = await client.core.getDynamicField({
  parentId: table.object.objectId,
  name: { type: `${identifier.address}::price_identifier::PriceIdentifier`, bcs: bcs.byteVector().serialize(fromHex(coin.feed)).toBytes() },
})
if (!field.dynamicField) throw new Error("SUI price feed is unavailable")
const priceObject = bcs.Address.parse(field.dynamicField.value.bcs)
const feed = await client.core.getObject({ objectId: priceObject, include: { json: true } })
const price = feed.object?.json?.price_info?.price_feed?.price
const magnitude = BigInt(price?.price?.magnitude ?? 0)
const exponent = Number(price?.expo?.magnitude ?? 0) * (price?.expo?.negative ? -1 : 1)
if (price?.price?.negative || magnitude <= 0n || exponent > 0 || exponent < -18) throw new Error("Invalid SUI price feed")
const basePrice = BigInt(await client.suins.calculatePrice({ name, years: 1 }))
const estimate = (basePrice * 1000n * 10n ** BigInt(-exponent) + magnitude - 1n) / magnitude
// The SDK splits the actual on-chain price, not the maximum price guard.
// Reserve 10% for price movement and 0.1 SUI for both transaction fees.
const target = estimate * 11n / 10n + 100_000_000n
const balance = async () => BigInt((await client.core.getBalance({ owner: address })).balance.balance)
const confirmPayout = async digest => {
  const result = await client.core.waitForTransaction({ digest, timeout: 60_000 })
  if (result.$kind !== "Transaction") throw new Error(`Faucet transaction ${digest} failed: ${JSON.stringify(result.FailedTransaction)}`)
}

console.log(`Funding disposable testnet wallet for ${name}; target ${target} MIST`)
await fundWallet({
  balance, target, confirm: confirmPayout,
  request: () => requestSuiFromFaucetV3({ host: "https://faucet.testnet.sui.io", recipient: address, timeout: 1_200_000 }),
})

const tx = new Transaction()
const registration = new SuinsTransaction(client.suins, tx)
const nft = registration.register({ domain: name, years: 1, coinConfig: coin, coin: tx.gas, priceInfoObjectId: priceObject, maxAmount: estimate * 13n / 10n })
tx.transferObjects([nft], address)
const result = await client.core.signAndExecuteTransaction({ transaction: tx, signer: wallet, include: { effects: true } })
if (result.$kind !== "Transaction") throw new Error(`SuiNS registration failed: ${JSON.stringify(result.FailedTransaction)}`)
console.log(`SuiNS registration transaction ${result.Transaction.digest}`)
await client.core.waitForTransaction({ result, timeout: 60_000 })
let nftId
for (let attempt = 0; attempt < 60 && !nftId; attempt++) {
  nftId = (await client.suins.getNameRecord(name))?.nftId
  if (!nftId) await new Promise(resolve => setTimeout(resolve, 1000))
}
if (!nftId) throw new Error(`SuiNS registration ${name} did not become readable`)
const update = new Transaction()
new SuinsTransaction(client.suins, update).setUserData({ nft: nftId, key: "content_hash", value: contentHash })
const updated = await client.core.signAndExecuteTransaction({ transaction: update, signer: wallet, include: { effects: true } })
if (updated.$kind !== "Transaction") throw new Error(`SuiNS record update failed: ${JSON.stringify(updated.FailedTransaction)}`)
console.log(`SuiNS record update transaction ${updated.Transaction.digest}`)
await client.core.waitForTransaction({ result: updated, timeout: 60_000 })
for (let attempt = 0; attempt < 60; attempt++) {
  const record = await client.suins.getNameRecord(name)
  if (record?.contentHash === contentHash) {
    console.log(`SUINS_TESTNET_LABEL=${label}`)
    process.exit(0)
  }
  await new Promise(resolve => setTimeout(resolve, 1000))
}
throw new Error(`SuiNS record ${name} did not contain the published CID`)
