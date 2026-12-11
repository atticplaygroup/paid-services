import { UserStore } from "./store.ts"

const [database, issuer, subject, pappDomain] = process.argv.slice(2)
if (!database || !issuer || !subject || !pappDomain || !process.env.USER_SERVER_MYSQL_URL) {
  throw new Error("Usage: USER_SERVER_MYSQL_URL=... bun import-sqlite.ts <sqlite-file> <oidc-issuer> <oidc-subject> <papp-domain>")
}
const store = new UserStore(process.env.USER_SERVER_MYSQL_URL, process.env.USER_SERVER_MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === "true")
try {
  await store.migrate()
  await store.importSqlite(database, { issuer, subject }, pappDomain)
  console.log("Imported SQLite user server state")
} finally {
  await store.close()
}
