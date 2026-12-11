import { mineAndPurchase, type MiningConfig, type MiningEnvironment, type MiningDependencies } from "./mining.ts"

type State = MiningConfig & { csrf: string; balances: Record<string, string>; budgets: { origin: string; dailyBudget: string; spent: string; remaining: string }[] }
export function initMining(dependencies: MiningDependencies = {}) {
  const status = document.querySelector<HTMLElement>("#mining-status")!
  const balances = document.querySelector<HTMLElement>("#mining-balances")!
  const budgets = document.querySelector<HTMLElement>("#mining-budgets")!
  const start = document.querySelector<HTMLButtonElement>("#mining-start")!
  const stop = document.querySelector<HTMLButtonElement>("#mining-stop")!
  let state: State | undefined
  let controller: AbortController | undefined
  const attempted = new Set<string>()

  async function refresh() {
    const response = await fetch("/mining/status", { credentials: "same-origin" })
    if (!response.ok) throw new Error("Unable to load mining status")
    state = await response.json() as State
    balances.textContent = state.environments.map(env => `${env.environment}: ${state!.balances[env.environment] ?? "0"}`).join(" · ")
    budgets.replaceChildren(...state.budgets.map(item => {
      const row = document.createElement("li")
      row.textContent = `${item.origin}: ${item.spent} spent of ${item.dailyBudget} daily`
      return row
    }))
    for (const env of state.environments) if (BigInt(state.balances[env.environment] ?? "0") >= BigInt(env.threshold)) attempted.delete(env.environment)
  }

  async function run(env: MiningEnvironment) {
    if (!state || controller) return
    const config = state
    controller = new AbortController()
    const signal = controller.signal
    attempted.add(env.environment)
    start.disabled = true
    stop.disabled = false
    try {
      const receipt = await mineAndPurchase(config, env, signal, message => { status.textContent = message }, dependencies)
      signal.throwIfAborted()
      status.textContent = "Redeeming receipt"
      const response = await fetch("/mining/redeem", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": config.csrf }, body: JSON.stringify({ receipt }), signal })
      if (!response.ok) throw new Error("Receipt redemption failed")
      status.textContent = `${env.environment} funding complete`
      await refresh()
    } catch (error) {
      status.textContent = signal.aborted ? "Mining stopped" : `Mining failed: ${error instanceof Error ? error.message : "unknown error"}`
    } finally {
      controller = undefined
      start.disabled = false
      stop.disabled = true
    }
  }

  start.onclick = () => { const env = state?.environments.find(item => BigInt(state!.balances[item.environment] ?? "0") < BigInt(item.threshold)) ?? state?.environments[0]; if (env) void run(env) }
  stop.onclick = () => controller?.abort()
  async function watch() {
    try {
      await refresh()
      if (!controller && state) {
        const next = state.environments.find(env => !attempted.has(env.environment) && BigInt(state!.balances[env.environment] ?? "0") < BigInt(env.threshold))
        if (next) void run(next)
      }
    } catch (error) { status.textContent = error instanceof Error ? error.message : "Unable to load mining status" }
  }
  void watch()
  setInterval(() => { void watch() }, 5000)
}
