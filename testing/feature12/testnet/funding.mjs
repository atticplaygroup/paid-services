import { FaucetError } from "@mysten/sui/faucet"

// Never request a new proof after an ambiguous submission without first
// resolving the digest supplied by the faucet.
export async function fundWallet({ balance, target, request, confirm, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = console }) {
  for (let payouts = 0, transientFailures = 0; await balance() < target && payouts < 8;) {
    const start = Date.now()
    const cpuStart = process.cpuUsage()
    const timing = () => {
      const cpu = process.cpuUsage(cpuStart)
      return `${Date.now() - start}ms elapsed, ${Math.round((cpu.user + cpu.system) / 1000)}ms CPU`
    }
    try {
      const result = await request()
      log.log(`Faucet payout ${result.digest} completed in ${timing()}`)
      await confirm(result.digest)
      payouts++
    } catch (error) {
      if (error instanceof FaucetError && error.digest) {
        log.warn(`Faucet returned HTTP ${error.status} after ${timing()}; resolving transaction ${error.digest}`)
        await confirm(error.digest)
        payouts++
        continue
      }
      if (error instanceof FaucetError && ["funds_unavailable", "not_ready", "overloaded", "stale_checkpoint"].includes(error.code) && transientFailures++ < 2) {
        log.warn(`Faucet ${error.code} after ${timing()}; retrying`)
        await sleep(10_000 * transientFailures)
        continue
      }
      const status = error instanceof FaucetError ? `HTTP ${error.status} (${error.code ?? "unknown code"})` : "unknown request status"
      throw new Error(`Testnet faucet failed after ${timing()}: ${status}; no payout was resubmitted`, { cause: error })
    }
  }
  if (await balance() < target) throw new Error("Faucet payouts did not cover registration and gas")
}
