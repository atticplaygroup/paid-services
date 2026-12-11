import { initMining } from "../../applications/papp-gateway/src/user-server/mining-browser.ts"

// Replace only the Sui chain client. Faucet proof-of-work and Exchange calls
// still go through their normal browser code and fixture network endpoints.
initMining({ suiClient: (() => ({
  signAndExecuteTransaction: async () => ({ Transaction: { digest: "1".repeat(32) } }),
  waitForTransaction: async () => ({ Transaction: { digest: "1".repeat(32) } }),
})) as any })
