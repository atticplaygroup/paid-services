import { expect, test } from "bun:test"

const configPath = process.env.PAID_QUICKSTART_E2E_CONFIG

test.skipIf(!configPath)("the public HTTPS outproxy serves the published Quickstart file", async () => {
  const config = await Bun.file(configPath!).json() as {
    url: string
    proxy: string
    resolve?: string
    proxyCA?: string
    interceptionCA?: string
  }
  expect(new URL(config.url).protocol).toBe("https:")
  expect(new URL(config.proxy).protocol).toBe("https:")
  const curl = ["curl", "--fail", "--silent", "--show-error", "--max-time", "45",
    "--noproxy", "", "--proxy", config.proxy]
  if (config.resolve) curl.push("--resolve", config.resolve)
  if (config.proxyCA) curl.push("--proxy-cacert", config.proxyCA)
  if (config.interceptionCA) curl.push("--cacert", config.interceptionCA)
  const result = Bun.spawnSync([...curl, "--", config.url])
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toBe("Welcome, PAID user!\n")
}, 50_000)
