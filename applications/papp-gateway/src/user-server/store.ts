import { SQL } from "bun"
import { Database } from "bun:sqlite"
import { sha256, bytesToHex } from "../../../cashier/src/identity.ts"
import type { UserConfig } from "./config.ts"

export interface AccountIdentity { issuer: string; subject: string }

export function accountId(identity: AccountIdentity): string {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([identity.issuer, identity.subject]))))
}

/** MySQL stores account state independently of application and process lifetime. */
export class UserStore {
  readonly sql: SQL

  constructor(url: string, allowPublicKeyRetrieval = false) {
    this.sql = new SQL(url, { allowPublicKeyRetrieval })
  }

  async migrate() {
    await this.sql`CREATE TABLE IF NOT EXISTS user_server_migrations (version INT PRIMARY KEY)`
    await this.sql`CREATE TABLE IF NOT EXISTS user_server_demo_credit_claims (account_id CHAR(64) PRIMARY KEY)`
    // All DDL is idempotent so an interrupted initialization can be resumed.
    await this.sql`CREATE TABLE IF NOT EXISTS user_server_accounts (id CHAR(64) PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL, config JSON NOT NULL)`
    await this.sql`CREATE TABLE IF NOT EXISTS user_server_approvals (account_id CHAR(64) NOT NULL, origin VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, weight DOUBLE NOT NULL DEFAULT 1, PRIMARY KEY (account_id, origin))`
    await this.sql`CREATE TABLE IF NOT EXISTS user_server_profiles (id VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, account_id CHAR(64) NOT NULL, app VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, proposer TEXT NOT NULL, PRIMARY KEY (account_id, id))`
    await this.sql`CREATE TABLE IF NOT EXISTS user_server_spending (id BIGINT AUTO_INCREMENT PRIMARY KEY, account_id CHAR(64) NOT NULL, day CHAR(10) NOT NULL, app VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, proposer TEXT NOT NULL, amount DECIMAL(65,0) NOT NULL, INDEX account_day (account_id, day))`
    await this.sql`INSERT IGNORE INTO user_server_migrations (version) VALUES (1)`
    const indexes = await this.sql`SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_server_profiles' AND INDEX_NAME = 'unique_profile_id'`
    if (!indexes.length) {
      try { await this.sql`ALTER TABLE user_server_profiles ADD UNIQUE INDEX unique_profile_id (id)` }
      catch (error) {
        // Another replica may have installed the same index concurrently.
        if ((error as { errno?: number }).errno !== 1061) throw error
      }
    }
    await this.sql`INSERT IGNORE INTO user_server_migrations (version) VALUES (2)`
  }

  async ensureAccount(identity: AccountIdentity, defaults: UserConfig) {
    const id = accountId(identity)
    await this.sql`INSERT IGNORE INTO user_server_accounts (id, issuer, subject, config) VALUES (${id}, ${identity.issuer}, ${identity.subject}, ${JSON.stringify(defaults)})`
    return id
  }

  async claimDemoStarterCredit(account: string): Promise<boolean> {
    const result = await this.sql`INSERT IGNORE INTO user_server_demo_credit_claims (account_id) VALUES (${account})`
    return result.affectedRows === 1
  }

  async config(id: string): Promise<UserConfig> {
    const rows = await this.sql`SELECT config FROM user_server_accounts WHERE id = ${id}`
    if (!rows.length) throw new Error("Unknown user account")
    const config = typeof rows[0].config === "string" ? JSON.parse(rows[0].config) : rows[0].config
    // Flux can render a substituted budget as a number before it reaches MySQL.
    return { ...config, dailyBudget: String(config.dailyBudget) }
  }

  async setConfig(id: string, config: UserConfig) {
    await this.sql`UPDATE user_server_accounts SET config = ${JSON.stringify(config)} WHERE id = ${id}`
  }

  async approvals(id: string): Promise<{ origin: string; weight: number }[]> {
    const rows = await this.sql`SELECT origin, weight FROM user_server_approvals WHERE account_id = ${id} ORDER BY origin`
    return rows.map(row => ({ origin: row.origin, weight: Number(row.weight) }))
  }

  async approve(id: string, origin: string, weight = 1) {
    await this.sql`INSERT INTO user_server_approvals (account_id, origin, weight) VALUES (${id}, ${origin}, ${weight}) ON DUPLICATE KEY UPDATE weight = VALUES(weight)`
  }

  async removeApproval(id: string, origin: string) {
    await this.sql`DELETE FROM user_server_approvals WHERE account_id = ${id} AND origin = ${origin}`
  }

  async profile(account: string, app: string, proposer: string, legacy?: { id: string; proposer: string }) {
    if (legacy) {
      const imported = await this.sql`SELECT id FROM user_server_profiles WHERE account_id = ${account} AND app = ${app} AND id = ${legacy.id} AND proposer = ${legacy.proposer} LIMIT 1`
      if (imported.length) return imported[0].id as string
    }
    const previous = await this.sql`SELECT id FROM user_server_profiles WHERE account_id = ${account} AND app = ${app} AND proposer = ${proposer} ORDER BY id LIMIT 1`
    if (previous.length) return previous[0].id as string
    const id = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([account, app, proposer]))))
    await this.sql`INSERT IGNORE INTO user_server_profiles (id, account_id, app, proposer) VALUES (${id}, ${account}, ${app}, ${proposer})`
    return id
  }

  async recordDeposit(account: string, app: string, proposer: string, day: string, amount: bigint) {
    await this.sql`INSERT INTO user_server_spending (account_id, app, proposer, day, amount) VALUES (${account}, ${app}, ${proposer}, ${day}, ${amount.toString()})`
  }

  async spending(account: string, day: string): Promise<{ app: string; proposer: string; amount: string }[]> {
    const rows = await this.sql`SELECT app, proposer, CAST(amount AS CHAR) AS amount FROM user_server_spending WHERE account_id = ${account} AND day = ${day}`
    return rows.map(row => ({ app: row.app, proposer: row.proposer, amount: row.amount }))
  }

  async importSqlite(path: string, identity: AccountIdentity, pappDomain: string, scheme = "https", port = "") {
    const db = new Database(path, { readonly: true })
    try {
      const config = db.query("SELECT value FROM settings WHERE id=1").get() as { value: string } | null
      if (!config) throw new Error("SQLite settings are missing")
      const profiles = db.query("SELECT id, app, proposer FROM profiles").all() as { id: string; app: string; proposer: string }[]
      const spending = db.query("SELECT day, app, proposer, amount FROM spending").all() as { day: string; app: string; proposer: string; amount: string }[]
      const id = accountId(identity)
      await this.sql.begin(async tx => {
        await tx`INSERT INTO user_server_accounts (id, issuer, subject, config) VALUES (${id}, ${identity.issuer}, ${identity.subject}, ${config.value})`
        for (const profile of profiles) {
          // Preserve legacy profile ids to retain the derived provider identities.
          const app = `${scheme}://${profile.app}.${pappDomain}${port ? `:${port}` : ""}`
          await tx`INSERT INTO user_server_profiles (id, account_id, app, proposer) VALUES (${profile.id}, ${id}, ${app}, ${profile.proposer})`
        }
        for (const row of spending) {
          const app = `${scheme}://${row.app}.${pappDomain}${port ? `:${port}` : ""}`
          await tx`INSERT INTO user_server_spending (account_id, day, app, proposer, amount) VALUES (${id}, ${row.day}, ${app}, ${row.proposer}, ${row.amount})`
        }
      })
    } finally {
      db.close()
    }
  }

  async close() { await this.sql.close() }
}
