import { CID } from "multiformats/cid"
import { createWebSocketRelay } from "./ws-relay.ts"
import { suiAliasFromEnvironment, type SuiAliasResolver } from "./suins.ts"
export interface GatewayOptions { gateway: string; worker: string; objects?: unknown; blockGateway?: string; delegatedRoutingUrl?: string; suiAlias?: SuiAliasResolver; userServer?: (request: Request) => Promise<Response>; userServerOrigin?: string }
function configHost(gateway: string) {
  return gateway.startsWith("paid.") ? `config.${gateway.slice(5)}` : `config.${gateway}`
}

export function createGateway(options: GatewayOptions) {
  return async (request: Request) => {
    const url = new URL(request.url), host = url.hostname
    try {
      if (options.userServer && options.userServerOrigin && host === new URL(options.userServerOrigin).hostname) return options.userServer(request)
      if (url.pathname === "/healthz") return Response.json({ ok: true })
      const alias = options.suiAlias
      if (alias && host.endsWith("." + alias.domain)) {
        const label = host.slice(0, -alias.domain.length - 1)
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
          return new Response("Invalid SuiNS hostname", { status: 404 })
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } })
        }
        try {
          const id = await alias.resolve(label, AbortSignal.any([request.signal, AbortSignal.timeout(10000)]))
          if (!id) return new Response("SuiNS name has no active pApp", { status: 404 })
          url.hostname = id + "." + options.gateway
          // TLS can terminate at an edge before this HTTP server. A network-path
          // reference preserves the browser's original scheme without trusting
          // a client-supplied forwarded-protocol header.
          return new Response(null, { status: 302, headers: { location: `//${url.host}${url.pathname}${url.search}`, "cache-control": "no-store" } })
        } catch (error) {
          console.error("SuiNS resolution failed", { label, error })
          return new Response("Unable to resolve SuiNS name", { status: 502 })
        }
      }
      const configHostname = configHost(options.gateway)
      if (host === configHostname && !options.userServer) return new Response(configPage(options.gateway), { headers: { "content-type": "text/html" } })
      if (host !== options.gateway) {
        const suffix = `.${options.gateway}`
        const label = host.endsWith(suffix) ? host.slice(0, -suffix.length) : ""
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label === "config") {
          return new Response("Invalid pApp hostname", { status: 404 })
        }
      }
      // Deployment transport settings must not survive in a browser profile.
      if (url.pathname === "/__papp/gateway-config") return Response.json({ objects: options.objects ?? null, blockGateway: options.blockGateway ?? null, delegatedRoutingUrl: options.delegatedRoutingUrl ?? null }, { headers: { "cache-control": "no-store" } })
      if (url.pathname === "/bootstrap.js") return new Response(bootstrapScript(options.gateway, options.objects, options.blockGateway, options.delegatedRoutingUrl, options.userServerOrigin), { headers: { "content-type": "text/javascript" } })
      if (url.pathname === "/sw.js") return new Response(options.worker, { headers: { "content-type": "text/javascript", "service-worker-allowed": "/", "cache-control": "no-cache" } })
      if (url.pathname === "/redirect") {
        const id = CID.parse(url.searchParams.get("id") ?? "").toString()
        const target = new URL(url); target.hostname = id + "." + options.gateway; target.pathname = "/"; target.search = ""
        return Response.redirect(target, 303)
      }
      if (host === options.gateway) return new Response('<!doctype html><title>PAID pApps</title><h1>Open a pApp</h1><form action="/redirect"><label>pApp ID<input name="id" required></label><button>Open</button></form>', { headers: { "content-type": "text/html" } })
      return new Response(`<!doctype html><title>Loading PAID pApp</title><p id="status">Connecting to your user server…</p><script src="/bootstrap.js"></script>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
    } catch (error) { return new Response((error as Error).message, { status: 400 }) }
  }
}
export function configPage(gateway: string) { return `<!doctype html><title>PAID configuration</title><h1>PAID configuration</h1><form><label>User server address<input id="server" type="url" required></label><button>Save and continue</button></form><h2>Seen pApps</h2><pre id="seen"></pre><script>
const target=new URL(new URL(location.href).searchParams.get('return')||location.origin);
const suffix='.'+${JSON.stringify(gateway)},label=target.hostname.endsWith(suffix)?target.hostname.slice(0,-suffix.length):'';
const allowed=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)&&label!=='config'&&target.protocol===location.protocol&&target.port===location.port;
const apps=JSON.parse(localStorage.getItem('apps')||'[]');if(allowed&&!apps.includes(target.hostname)){apps.push(target.hostname);localStorage.setItem('apps',JSON.stringify(apps))}seen.textContent=apps.join('\\n');
function go(value){if(!allowed)return;target.searchParams.set('__paid_config',JSON.stringify({server:value}));location.replace(target)}
server.value=localStorage.getItem('server')||'';if(server.value&&allowed)go(server.value);
document.querySelector('form').onsubmit=e=>{e.preventDefault();localStorage.setItem('server',server.value);go(server.value)};
</script>` }
export function bootstrapScript(gateway: string, objects?: unknown, blockGateway?: string, delegatedRoutingUrl?: string, hostedUserServer?: string) { return `(async()=>{try{
${hostedUserServer ? `const userServer = new URL(${JSON.stringify(hostedUserServer)});
const check = await fetch(new URL('/healthz', userServer), { credentials: 'include' });
if (!check.ok) { const error = await check.json(); if (error.code === 'SIGN_IN_REQUIRED' || error.code === 'APPROVAL_REQUIRED') { const target = new URL(error.code === 'SIGN_IN_REQUIRED' ? '/login' : '/', userServer); target.searchParams.set('return', location.href); location.replace(target.href); return; } throw new Error('User server: ' + check.status); }` : ''}
await navigator.serviceWorker.register('/sw.js',{scope:'/'});await navigator.serviceWorker.ready;
if(!navigator.serviceWorker.controller)await new Promise(r=>navigator.serviceWorker.addEventListener('controllerchange',r,{once:true}));
${hostedUserServer ? `const saved = await fetch('/__papp/config', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({server:userServer.origin})}); if (!saved.ok) throw new Error(await saved.text()); location.reload(); return;` : ''}
const u=new URL(location.href),raw=u.searchParams.get('__paid_config');
if(raw){const c=JSON.parse(raw);c.objects=${JSON.stringify(objects ?? null)};c.blockGateway=${JSON.stringify(blockGateway ?? null)};c.delegatedRoutingUrl=${JSON.stringify(delegatedRoutingUrl ?? null)};const r=await fetch('/__papp/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(c)});if(!r.ok)throw new Error(await r.text());u.searchParams.delete('__paid_config');history.replaceState(null,'',u);location.reload();return}
const configured=await fetch('/__papp/config');if(configured.ok){location.reload();return}const cfg=new URL(location.href);cfg.hostname=${JSON.stringify(configHost(gateway))};cfg.pathname='/';cfg.search='';cfg.searchParams.set('return',location.href);location.replace(cfg);
}catch(e){document.querySelector('#status').textContent=e.message;return}
})()` }
export async function buildGatewayWorker(): Promise<string> {
  // Isolate browser dependency resolution from the gateway's server imports.
  const entry = new URL("sw.ts", import.meta.url).pathname
  const builder = Bun.spawn([process.execPath, "build", entry, "--target", "browser", "--minify"], {
    stdout: "pipe", stderr: "pipe",
  })
  const [worker, diagnostics, status] = await Promise.all([
    new Response(builder.stdout).text(), new Response(builder.stderr).text(), builder.exited,
  ])
  if (status !== 0) throw new Error(`worker build failed: ${diagnostics}`)
  return worker
}
if (import.meta.main) {
  const gateway = process.env.PAPP_GATEWAY ?? "paid.localhost"
  let userServer: GatewayOptions["userServer"]
  let publicServer: Awaited<ReturnType<typeof import("./user-server/public.ts").createPublicUserServer>> | undefined
  let meter: import("./user-server/meter.ts").UserMeter | undefined
  if (process.env.USER_SERVER_MYSQL_URL) {
    const { UserStore } = await import("./user-server/store.ts")
    const { UserAuth } = await import("./user-server/auth.ts")
    const { createPublicUserServer } = await import("./user-server/public.ts")
    const { UserMeter } = await import("./user-server/meter.ts")
    const { parseCashierConfig } = await import("../../cashier/src/lib.ts")
    const configOrigin = process.env.USER_SERVER_ORIGIN
    const issuer = process.env.USER_SERVER_OIDC_ISSUER
    const clientId = process.env.USER_SERVER_OIDC_CLIENT_ID
    const secret = process.env.USER_SERVER_SESSION_SECRET
    if (!configOrigin || !issuer || !clientId || !secret) throw new Error("Configure USER_SERVER_ORIGIN, USER_SERVER_OIDC_ISSUER, USER_SERVER_OIDC_CLIENT_ID and USER_SERVER_SESSION_SECRET")
    const store = new UserStore(process.env.USER_SERVER_MYSQL_URL, process.env.USER_SERVER_MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === "true")
    await store.migrate()
    const auth = new UserAuth({ issuer, clientId, clientSecret: process.env.USER_SERVER_OIDC_CLIENT_SECRET, callbackUrl: configOrigin + "/login/callback", sessionSecret: secret, secureCookies: new URL(configOrigin).protocol === "https:" })
    const wallet = process.env.CASHIER_CONFIG_FILE ? parseCashierConfig(await Bun.file(process.env.CASHIER_CONFIG_FILE).text()) : process.env.CASHIER_CONFIG ? parseCashierConfig(process.env.CASHIER_CONFIG) : undefined
    let mining: import("./user-server/mining.ts").MiningConfig | undefined
    let miningScript: string | undefined
    let mainnetPayment: import("./user-server/payment.ts").MainnetPaymentConfig | undefined
    let mainnetPaymentScript: string | undefined
    if (process.env.USER_SERVER_MAINNET_PAYMENT_CONFIG) {
      if (process.env.USER_SERVER_MULTI_ENVIRONMENT !== "true") throw new Error("Mainnet payment requires multi-environment metering")
      const { parseMainnetPaymentConfig } = await import("./user-server/payment.ts")
      mainnetPayment = parseMainnetPaymentConfig(process.env.USER_SERVER_MAINNET_PAYMENT_CONFIG)
      const build = await Bun.build({ entrypoints: [new URL("./user-server/payment-browser-entry.ts", import.meta.url).pathname], target: "browser", minify: true })
      if (!build.success || !build.outputs[0]) throw new Error(`mainnet payment browser build failed: ${build.logs.join("; ")}`)
      mainnetPaymentScript = await build.outputs[0].text()
    }
    if (process.env.USER_SERVER_MINING_CONFIG) {
      const { parseMiningConfig } = await import("./user-server/mining.ts")
      mining = parseMiningConfig(process.env.USER_SERVER_MINING_CONFIG)
      const build = await Bun.build({ entrypoints: [new URL("./user-server/mining-browser-entry.ts", import.meta.url).pathname], target: "browser", minify: true })
      if (!build.success || !build.outputs[0]) throw new Error(`mining browser build failed: ${build.logs.join("; ")}`)
      miningScript = await build.outputs[0].text()
    }
    const defaults = JSON.parse(process.env.USER_SERVER_CONFIG ?? '{"indices":[],"providerScorings":[],"dailyBudget":"100000"}')
    if (process.env.USER_SERVER_METER_DISABLED !== "true") {
      if (!process.env.METER_ACCOUNT_URL || !process.env.METER_DEDUCTION_URL) throw new Error("Configure METER_ACCOUNT_URL and METER_DEDUCTION_URL or disable metering")
      meter = new UserMeter(process.env.METER_ACCOUNT_URL, process.env.METER_DEDUCTION_URL, 5, process.env.USER_SERVER_MULTI_ENVIRONMENT === "true")
    }
    publicServer = createPublicUserServer({ store, auth, wallet, defaults, configOrigin, pappDomain: gateway, meter, mining, miningScript, mainnetPayment, mainnetPaymentScript, allowDebugToken: process.env.USER_SERVER_ALLOW_DEBUG_TOKEN === "true" })
    userServer = publicServer.fetch
  }
  const app = createGateway({ gateway, userServer, userServerOrigin: process.env.USER_SERVER_ORIGIN, worker: await buildGatewayWorker(), objects: process.env.PAPP_OBJECTS ? JSON.parse(process.env.PAPP_OBJECTS) : undefined, delegatedRoutingUrl: process.env.PAPP_DELEGATED_ROUTING_URL, suiAlias: suiAliasFromEnvironment(process.env) })
  const relay = publicServer ? createWebSocketRelay(publicServer, meter, Number(process.env.USER_SERVER_WS_MAX_SECONDS ?? 10)) : undefined
  Bun.serve({
    port: Number(process.env.PORT ?? 3003), hostname: "0.0.0.0",
    ...(process.env.TLS_CERT && process.env.TLS_KEY ? { tls: { cert: Bun.file(process.env.TLS_CERT), key: Bun.file(process.env.TLS_KEY) } } : {}),
    async fetch(request, server) {
      const url = new URL(request.url)
      if (relay && process.env.USER_SERVER_ORIGIN && url.hostname === new URL(process.env.USER_SERVER_ORIGIN).hostname && url.pathname === "/ws" && request.headers.get("upgrade")?.toLowerCase() === "websocket") return relay.upgrade(request, server)
      return app(request)
    },
    websocket: relay?.websocket,
  })
}
