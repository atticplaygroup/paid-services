import type { Functionality } from "../../../router/src/lib.ts"

export interface UserConfig {
  indices: string[]
  providerScorings: Functionality[]
  dailyBudget: string
  appPercentages?: Record<string, number>
  proposerPercentages?: Record<string, number>
  recursiveDiscovery?: boolean
}
