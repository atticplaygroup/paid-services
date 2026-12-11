import { expect, test } from "bun:test"
import { resolvePublicTarget } from "./network.ts"

test("proxy rejects loopback, private and mapped private addresses", async () => {
  for (const target of ["http://127.0.0.1/", "http://10.0.0.1/", "http://169.254.169.254/", "http://[::1]/", "http://[::ffff:127.0.0.1]/"]) {
    await expect(resolvePublicTarget(new URL(target))).rejects.toThrow("private address")
  }
  expect((await resolvePublicTarget(new URL("https://8.8.8.8/"))).address).toBe("8.8.8.8")
})
