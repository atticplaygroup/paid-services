import { expect, test } from "bun:test"
import { fixtureFunding } from "./funding.ts"

test("funding identities are scoped to the session, app and provider", async () => {
  const session = (issuer: string, subject: string) => `header.${Buffer.from(JSON.stringify({ oidcIssuer: issuer, oidcSubject: subject })).toString("base64url")}.signature`
  const first = await fixtureFunding(session("issuer-a", "subject"), "https://app.paid.localhost", "203.0.113.10", "203.0.113.11")
  const same = await fixtureFunding(session("issuer-a", "subject"), "https://app.paid.localhost", "203.0.113.10", "203.0.113.11")
  const otherApp = await fixtureFunding(session("issuer-a", "subject"), "https://other.paid.localhost", "203.0.113.10")
  const otherIssuer = await fixtureFunding(session("issuer-b", "subject"), "https://app.paid.localhost", "203.0.113.10")
  expect(same.providerPrincipal).toBe(first.providerPrincipal)
  expect(same.exchangePrincipal).toBe(first.exchangePrincipal)
  expect(first.exchangePrincipal).toBeTruthy()
  expect(first.exchangePrincipal).not.toBe(first.providerPrincipal)
  expect(otherApp.providerPrincipal).not.toBe(first.providerPrincipal)
  expect(otherApp.userPrincipal).toBe(first.userPrincipal)
  expect(otherIssuer.userPrincipal).not.toBe(first.userPrincipal)
  expect(otherIssuer.providerPrincipal).not.toBe(first.providerPrincipal)
}, 30000)
