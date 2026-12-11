import test from "node:test"
import assert from "node:assert/strict"
import { FaucetError } from "@mysten/sui/faucet"
import { fundWallet } from "./funding.mjs"

const log = { log() {}, warn() {} }

test("retries a definite availability failure and waits for funding", async () => {
  let amount = 0n, requests = 0
  const waits = []
  await fundWallet({
    target: 1n, balance: async () => amount, log,
    request: async () => {
      if (++requests === 1) throw new FaucetError("not ready", { status: 503, code: "not_ready" })
      return { digest: "payout" }
    },
    confirm: async digest => { assert.equal(digest, "payout"); amount = 1n },
    sleep: async ms => { waits.push(ms) },
  })
  assert.equal(requests, 2)
  assert.deepEqual(waits, [10000])
})

test("resolves a reported payout digest before requesting more", async () => {
  let amount = 0n, requests = 0
  await fundWallet({
    target: 1n, balance: async () => amount, log,
    request: async () => { requests++; throw new FaucetError("pending", { status: 502, code: "payout_status_unknown", digest: "pending" }) },
    confirm: async digest => { assert.equal(digest, "pending"); amount = 1n },
  })
  assert.equal(requests, 1)
})

test("does not resubmit an ambiguous payout or an unresolved digest", async () => {
  for (const failure of [new Error("connection lost"), new FaucetError("pending", { status: 502, code: "payout_status_unknown", digest: "pending" })]) {
    let requests = 0
    await assert.rejects(fundWallet({
      target: 1n, balance: async () => 0n, log,
      request: async () => { requests++; throw failure },
      confirm: async () => { throw new Error("transaction not resolved") },
    }))
    assert.equal(requests, 1)
  }
})
