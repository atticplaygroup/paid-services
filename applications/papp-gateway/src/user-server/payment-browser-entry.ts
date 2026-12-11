import { getWallets, isWalletWithRequiredFeatureSet, type SuiWalletFeatures } from "@mysten/wallet-standard"
import { formatSui, purchaseMainnet, type MainnetPaymentConfig } from "./payment.ts"

const select = document.querySelector<HTMLSelectElement>("#payment-wallet")!
const button = document.querySelector<HTMLButtonElement>("#payment-start")!
const status = document.querySelector<HTMLElement>("#payment-status")!
const balance = document.querySelector<HTMLElement>("#payment-balance")!
const amount = document.querySelector<HTMLElement>("#payment-amount")!
async function loadConfig() {
  const response = await fetch("/payment/config", { credentials: "same-origin" })
  if (!response.ok) throw new Error("Unable to load payment configuration")
  const config = await response.json() as MainnetPaymentConfig & { csrf: string; balance: string }
  balance.textContent = `Mainnet balance: ${config.balance} points`
  amount.textContent = `Transfer ${formatSui(config.depositAmount)} SUI to purchase ${config.buyAmount} points. Your wallet also pays the network fee.`
  return config
}
const registry = getWallets()
let paying = false
const wallets = () => registry.get().filter(wallet => isWalletWithRequiredFeatureSet(wallet, ["sui:signPersonalMessage"]) && ("sui:signAndExecuteTransaction" in wallet.features || "sui:signAndExecuteTransactionBlock" in wallet.features))
const refreshWallets = () => {
  select.replaceChildren(...wallets().map((wallet, index) => {
    const option = document.createElement("option")
    option.value = String(index)
    option.textContent = wallet.name
    return option
  }))
  button.disabled = paying || select.options.length === 0
  if (!select.options.length) status.textContent = "Install a Sui wallet to pay with mainnet SUI"
}
registry.on("register", refreshWallets)
registry.on("unregister", refreshWallets)
refreshWallets()
void loadConfig().catch(error => { status.textContent = error.message })
button.onclick = async () => {
  if (paying) return
  paying = true
  button.disabled = true
  try {
    const wallet = wallets()[Number(select.value)]
    if (!wallet || !isWalletWithRequiredFeatureSet<SuiWalletFeatures>(wallet, ["sui:signPersonalMessage"])) throw new Error("Choose a Sui wallet")
    const config = await loadConfig()
    status.textContent = "Connect your Sui wallet"
    const connected = await wallet.features["standard:connect"].connect()
    const account = connected.accounts.find(account => account.chains.includes("sui:mainnet"))
    if (!account) throw new Error("Choose a Sui mainnet wallet account")
    const receipt = await purchaseMainnet(config, wallet, account, AbortSignal.timeout(240000), message => { status.textContent = message })
    status.textContent = "Redeeming mainnet receipt"
    const redeemed = await fetch("/payment/redeem", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": config.csrf }, body: JSON.stringify({ receipt }) })
    if (!redeemed.ok) throw new Error("Mainnet receipt redemption failed")
    await loadConfig()
    status.textContent = "Mainnet payment complete"
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "Mainnet payment failed"
  } finally { paying = false; button.disabled = select.options.length === 0 }
}
