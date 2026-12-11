import type { Functionality } from "../../../applications/router/src/types.ts"

declare global {
  var PAID_CONFIG: { functionality: Functionality }
}

const form = document.querySelector("form")!
const message = document.querySelector<HTMLInputElement>("#message")!
const output = document.querySelector("output")!

form.addEventListener("submit", async event => {
  event.preventDefault()
  try {
    const response = await fetch("https://paid.invalid/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-paid-functionality": JSON.stringify(globalThis.PAID_CONFIG.functionality),
      },
      body: JSON.stringify({ message: message.value }),
    })
    if (!response.ok) throw new Error(`Echo request failed: ${response.status}`)
    const echo = await response.json() as { message: string; providerPrincipal: string; echoedAt: string }
    output.textContent = `${echo.message}\nProvider: ${echo.providerPrincipal}\nTime: ${echo.echoedAt}`
  } catch (error) {
    output.textContent = String(error)
  }
})
document.documentElement.dataset.ready = "true"
