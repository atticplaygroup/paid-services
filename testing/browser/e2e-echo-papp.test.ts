import { expect, test } from "bun:test"
import { chromium } from "playwright"
import { startEchoDemo } from "./echo-demo.ts"

test("Echo uses the pApp worker to discover and call the provider", async () => {
  const demo = await startEchoDemo()
  const browser = await chromium.launch().catch(async error => { await demo.close(); throw error })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const diagnostics: string[] = []
    page.on("pageerror", error => diagnostics.push(error.message))
    page.on("console", message => { if (message.type() === "error") diagnostics.push(message.text()) })
    page.on("requestfailed", request => diagnostics.push(`${request.url()} ${request.failure()?.errorText}`))
    const detail = async (error: Error) => {
      throw new Error(`${page.url()}\n${await page.locator("body").innerText()}\n${diagnostics.join("\n")}`, { cause: error })
    }
    await page.goto(demo.url)
    await page.getByLabel("User server address").fill(demo.userServer).catch(detail)
    await page.getByRole("button", { name: "Save and continue" }).click()
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true").catch(detail)
    await page.getByLabel("Message").fill("Hello from an Echo pApp")
    await page.getByRole("button", { name: "Send" }).click()
    await page.waitForFunction(() => document.querySelector("output")?.textContent?.includes("Time: ")).catch(detail)
    const output = await page.locator("output").textContent()
    expect(output).toContain("Hello from an Echo pApp")
    expect(output).toContain(`Provider: ${demo.proposer}`)
    expect(output).toMatch(/Time: \d{4}-\d\d-\d\dT/)
    expect(demo.proof).toMatch(/^Bearer ey/)
  } finally {
    await browser.close()
    await demo.close()
  }
}, 30_000)
