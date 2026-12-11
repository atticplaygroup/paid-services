import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { UserStore, accountId } from "./store.ts"

const databaseUrl = process.env.USER_SERVER_TEST_MYSQL
const mysqlTest = databaseUrl ? test : test.skip

mysqlTest("MySQL persists isolated user settings, approvals, profiles and spending", async () => {
  const identity = { issuer: "https://idp.test", subject: crypto.randomUUID() }
  const other = { issuer: identity.issuer, subject: crypto.randomUUID() }
  const otherIssuer = { issuer: "https://another-idp.test", subject: identity.subject }
  const config = { indices: ["https://index.test"], providerScorings: [], dailyBudget: "1000" }
  let store = new UserStore(databaseUrl!, true)
  try {
    await store.migrate()
    const user = await store.ensureAccount(identity, config)
    const otherUser = await store.ensureAccount(other, config)
    const otherIssuerUser = await store.ensureAccount(otherIssuer, config)
    expect(otherIssuerUser).not.toBe(user)
    await store.setConfig(user, { ...config, dailyBudget: "1250" })
    await store.approve(user, "https://app.example.test", 2)
    const profile = await store.profile(user, "https://app.example.test", "proposer")
    await store.recordDeposit(user, "https://app.example.test", "proposer", "2026-12-07", 60n)
    await store.close()
    store = new UserStore(databaseUrl!, true)
    expect((await store.config(user)).dailyBudget).toBe("1250")
    expect((await store.config(otherUser)).dailyBudget).toBe("1000")
    expect((await store.config(otherIssuerUser)).dailyBudget).toBe("1000")
    expect(await store.profile(user, "https://app.example.test", "proposer")).toBe(profile)
    expect(await store.approvals(user)).toEqual([{ origin: "https://app.example.test", weight: 2 }])
    expect(await store.approvals(otherUser)).toEqual([])
    expect(await store.approvals(otherIssuerUser)).toEqual([])
    expect(await store.spending(user, "2026-12-07")).toEqual([{ app: "https://app.example.test", proposer: "proposer", amount: "60" }])
    expect(await store.spending(otherUser, "2026-12-07")).toEqual([])
    expect(await store.spending(otherIssuerUser, "2026-12-07")).toEqual([])
  } finally {
    await store.close()
  }
})

mysqlTest("SQLite import preserves account settings and spending transactionally", async () => {
  const directory = mkdtempSync(tmpdir() + "/paid-import-")
  const file = directory + "/legacy.sqlite"
  const db = new Database(file)
  db.run("CREATE TABLE settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL)")
  db.run("CREATE TABLE profiles (id TEXT PRIMARY KEY, app TEXT, proposer TEXT)")
  db.run("CREATE TABLE spending (day TEXT, app TEXT, proposer TEXT, amount TEXT)")
  db.run("INSERT INTO settings VALUES (1, ?)", [JSON.stringify({ indices: [], providerScorings: [], dailyBudget: "200" })])
  const legacyProfile = crypto.randomUUID()
  db.run("INSERT INTO profiles VALUES (?, 'app', 'proposer')", [legacyProfile])
  db.run("INSERT INTO spending VALUES ('2026-12-07', 'app', 'proposer', '25')")
  db.close()
  const store = new UserStore(databaseUrl!, true)
  const identity = { issuer: "https://idp.test", subject: crypto.randomUUID() }
  try {
    await store.migrate()
    await store.importSqlite(file, identity, "paid.example.com")
    expect((await store.config(accountId(identity))).dailyBudget).toBe("200")
    expect((await store.spending(accountId(identity), "2026-12-07"))[0].amount).toBe("25")
    expect(await store.profile(accountId(identity), "https://app.paid.example.com", "provider.example", { id: legacyProfile, proposer: "proposer" })).toBe(legacyProfile)
    expect(await store.profile(accountId(identity), "https://other.paid.example.com", "provider.example", { id: legacyProfile, proposer: "proposer" })).not.toBe(legacyProfile)
    await expect(store.importSqlite(file, { ...identity, subject: crypto.randomUUID() }, "paid.example.com")).rejects.toThrow()
    await expect(store.importSqlite(file, identity, "paid.example.com")).rejects.toThrow()
  } finally {
    await store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

mysqlTest("failed SQLite import rolls back the account and permits a corrected import", async () => {
  const directory = mkdtempSync(tmpdir() + "/paid-import-rollback-")
  const file = directory + "/legacy.sqlite"
  const store = new UserStore(databaseUrl!, true)
  const source = { issuer: "https://idp.test", subject: crypto.randomUUID() }
  const target = { issuer: source.issuer, subject: crypto.randomUUID() }
  const config = { indices: [], providerScorings: [], dailyBudget: "200" }
  try {
    await store.migrate()
    const existing = await store.ensureAccount(source, config)
    const duplicate = await store.profile(existing, "https://source.paid.example.com", "provider")
    const db = new Database(file)
    try {
      db.run("CREATE TABLE settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL)")
      db.run("CREATE TABLE profiles (id TEXT PRIMARY KEY, app TEXT, proposer TEXT)")
      db.run("CREATE TABLE spending (day TEXT, app TEXT, proposer TEXT, amount TEXT)")
      db.run("INSERT INTO settings VALUES (1, ?)", [JSON.stringify(config)])
      db.run("INSERT INTO profiles VALUES (?, 'app', 'provider')", [duplicate])
      db.run("INSERT INTO spending VALUES ('2026-12-07', 'app', 'provider', '25')")
    } finally { db.close() }

    await expect(store.importSqlite(file, target, "paid.example.com")).rejects.toThrow()
    const rows = await store.sql`SELECT id FROM user_server_accounts WHERE id = ${accountId(target)}`
    expect(rows).toHaveLength(0)
    expect(await store.spending(accountId(target), "2026-12-07")).toEqual([])
    expect(await store.profile(existing, "https://source.paid.example.com", "provider")).toBe(duplicate)

    const corrected = new Database(file)
    try { corrected.run("UPDATE profiles SET id = ?", [crypto.randomUUID()]) } finally { corrected.close() }
    await store.importSqlite(file, target, "paid.example.com")
    expect(await store.config(accountId(target))).toEqual(config)
    expect((await store.spending(accountId(target), "2026-12-07"))[0].amount).toBe("25")
  } finally {
    await store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

mysqlTest("MySQL migration preserves existing profiles and can be rerun", async () => {
  const database = `user_upgrade_${crypto.randomUUID().replaceAll("-", "")}`
  const admin = new UserStore(databaseUrl!, true)
  const url = new URL(databaseUrl!)
  url.pathname = "/" + database
  let store: UserStore | undefined
  try {
    await admin.sql.unsafe(`CREATE DATABASE \`${database}\``)
    store = new UserStore(url.toString(), true)
    await store.migrate()
    const identity = { issuer: "https://idp.test", subject: crypto.randomUUID() }
    const config = { indices: ["https://index.test"], providerScorings: [], dailyBudget: "1500" }
    const user = await store.ensureAccount(identity, config)
    await store.approve(user, "https://app.paid.example.com", 2)
    const profile = await store.profile(user, "https://app.paid.example.com", "provider")
    await store.recordDeposit(user, "https://app.paid.example.com", "provider", "2026-12-07", 25n)

    // Restore the version 1 schema to exercise the upgrade against populated data.
    await store.sql`ALTER TABLE user_server_profiles DROP INDEX unique_profile_id`
    await store.sql`DELETE FROM user_server_migrations WHERE version = 2`
    await store.migrate()
    await store.migrate()

    expect(await store.config(user)).toEqual(config)
    expect(await store.approvals(user)).toEqual([{ origin: "https://app.paid.example.com", weight: 2 }])
    expect(await store.profile(user, "https://app.paid.example.com", "provider")).toBe(profile)
    expect(await store.spending(user, "2026-12-07")).toEqual([{ app: "https://app.paid.example.com", proposer: "provider", amount: "25" }])
    const versions = await store.sql`SELECT version FROM user_server_migrations ORDER BY version`
    expect(versions.map(row => row.version)).toEqual([1, 2])
    const indexes = await store.sql`SELECT NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_server_profiles' AND INDEX_NAME = 'unique_profile_id'`
    expect(indexes).toHaveLength(1)
    expect(indexes[0].NON_UNIQUE).toBe(0)
  } finally {
    await store?.close()
    await admin.sql.unsafe(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.close()
  }
})
