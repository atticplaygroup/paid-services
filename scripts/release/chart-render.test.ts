import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { stageCharts } from "./release"

function command(args: string[]) {
  const result = Bun.spawnSync(args)
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString()
}

test("all release charts render versioned PAID images, including dependencies", () => {
  const directory = mkdtempSync(join(tmpdir(), "paid-release-render-"))
  const settings: Record<string, string> = {
    cashier: "",
    "echo-server": "providerPrincipal=echo-provider",
    "papp-gateway": "domain=paid.example.test",
    "index-client": "signingSecret=signer,cashier.address=http://cashier:8080,cashier.principal=publisher",
    index: "env.mysqlDsn=user:password@tcp(mysql:3306)/routing,mysqlHttp.enabled=true,mysqlHttp.adminDsn=root:password@tcp(mysql:3306)/routing,mysqlHttp.access.tables.routing[0]=advertisements",
    meter: "",
    "mysql-proposer": "packer.ociAddress=registry.example:5000",
    "mysql-replica": "importer.ociAddress=registry.example:5000,mysqlHttp.enabled=true,mysqlHttp.adminDsn=root:password@tcp(mysql-replica:3306)/,mysqlHttp.access.schemas[0]=public_catalog,meter.enabled=true",
    kvstore: "env.validAudience=provider,env.accountDomains[0]=provider.example,s3.endpoint=s3.example:9000,s3.existingSecret=s3,redisAddress=redis:6379",
    exchange: "databaseURL=postgres://example,tokenIssuer=https://exchange.example,identitySecret=identity,env.accountDomains[0]=exchange.example",
    oci: "env.kvstoreAddress=http://storage.example,env.deductionAddress=meter:9193,env.dpopMasterSecret=example,env.accountDomains[0]=oci.example",
    "outproxy-with-faucet": "cashier.existingSecret=cashier,outproxyExistingSecret=outproxy,cashierAccountSalt=example,tls.existingProxySecret=proxy",
  }
  try {
    for (const chart of stageCharts("v0.1.123", directory)) {
      command(["helm", "dependency", "update", chart])
      const args = ["helm", "template", "test", chart]
      if (settings[basename(chart)]) args.push("--set", settings[basename(chart)])
      const rendered = command(args)
      if (["exchange", "index", "oci", "kvstore", "mysql-replica"].includes(basename(chart))) {
        expect(rendered).toMatch(/path: "\/account\.v1\.AccountService\/CreditBalance" }\s+direct_response: { status: 404 }/)
      }
      const paidImages = [...rendered.matchAll(/image:\s*["']?(ghcr\.io\/atticplaygroup\/[^\s"']+)/g)].map(match => match[1])
      expect(paidImages.length).toBeGreaterThan(0)
      for (const image of paidImages) expect(image).toMatch(/^ghcr\.io\/atticplaygroup\/paid-services\/[a-z0-9-]+:v0\.1\.123$/)
      if (basename(chart) === "papp-gateway") {
        const hosted = command([...args, "--set", "userServer.enabled=true,userServer.meterEnabled=true,userServer.origin=https://config.example.test:8443,userServer.oidcIssuer=https://idp.example.test,userServer.oidcClientId=demo,userServer.secretName=user-server,userServer.wsMaxSeconds=25,ingress.enabled=true,ingress.tlsSecret=gateway-tls,ingress.userServerTLSSecret=config-tls"])
        expect(hosted).toContain('name: USER_SERVER_WS_MAX_SECONDS, value: "25"')
        expect(hosted).toContain('host: "config.example.test"')
        expect(hosted).not.toContain('host: "config.example.test:8443"')
      }
      if (["index", "mysql-replica"].includes(basename(chart))) {
        expect(rendered).toContain('command: ["/mysql-http", "--provision"]')
        expect(rendered).toContain('command: ["/mysql-http"]')
        expect(rendered).toContain('path: "/sql"')
        expect(rendered).toContain('paid.meter: { service: mysql }')
        expect(rendered).toContain('tag: meter_service')
        expect(rendered).toContain('MAX_RESULT_BYTES, value: "8388608"')
      }
      if (basename(chart) === "index") {
        expect(rendered).toContain("name: test-account")
        expect(rendered).toContain("address: test-account")
        expect(rendered).toContain("address: test-authz-http")
        expect(rendered).toContain("address: test-deduction")
      }
      if (basename(chart) === "kvstore") {
        const multi = command([...args, "--set", "meter.multiEnvironment=true"])
        const resources = multi.split(/^---$/m).map(text => Bun.YAML.parse(text) as any)
        const config = resources.find(item => item?.kind === "ConfigMap" && item.data?.["envoy.yaml"])
        const envoy = Bun.YAML.parse(config.data["envoy.yaml"]) as any
        const routes = envoy.static_resources.listeners[0].filter_chains[0].filters[0].typed_config.route_config.virtual_hosts.flatMap((host: any) => host.routes)
        const feedback = routes.filter((item: any) => item.match.path === "/account.v1.AccountService/GetMeterFeedback")
        expect(feedback).toHaveLength(2)
        for (const route of feedback) expect(route.metadata.filter_metadata["paid.meter"].service).toBe("3:3")
        for (const method of ["CreateCASValue", "GetCASValue", "RetainDAG", "CreateProtectedValueAnchor", "GetProtectedValueAnchor"]) {
          const route = routes.find((item: any) => item.match.path === `/kvstore.v1.MeteredStorageService/${method}`)
          expect(route.metadata.filter_metadata["paid.meter"].service).toBe(method.includes("Protected") ? "3:1" : "3:3")
        }
      }
      if (basename(chart) === "mysql-replica") {
        const discovery = command([...args, "--set", "importer.ociAddress=,importer.discoveryConfigMap=oci-discovery,importer.discoveryCashierAddress=http://sync-proxy-internal:8081,importer.discoveryCashierPrincipal=replica"])
        expect(discovery).toContain('configMap: { name: "oci-discovery" }')
        expect(discovery).toContain("value: /etc/paid-discovery/config.json")
        expect(discovery).toContain('value: "http://sync-proxy-internal:8081"')
        expect(discovery).not.toContain("name: OCI_ADDRESS")
      }
      if (basename(chart) === "exchange") {
        const shared = command([...args, "--set", "env.meterService=exchange"])
        const resources = shared.split(/^---$/m).map(text => Bun.YAML.parse(text) as any)
        const config = resources.find(item => item?.kind === "ConfigMap" && item.data?.["envoy.yaml"])
        const envoy = Bun.YAML.parse(config.data["envoy.yaml"]) as any
        const manager = envoy.static_resources.listeners[0].filter_chains[0].filters[0].typed_config
        const routes = manager.route_config.virtual_hosts.flatMap((host: any) => host.routes).filter((route: any) => ["/", "/account.v1.AccountService/"].includes(route.match.prefix))
        expect(routes).toHaveLength(3)
        for (const route of routes) expect(route.metadata.filter_metadata["paid.meter"].service).toBe("exchange")
        const access = manager.access_log.find((item: any) => item.name === "envoy.access_loggers.http_grpc")
        expect(access.typed_config.common_config.custom_tags.find((item: any) => item.tag === "meter_service").metadata.kind).toEqual({ route: {} })
        expect(manager.http_filters.find((item: any) => item.name === "envoy.filters.http.ext_authz").typed_config.route_metadata_context_namespaces).toContain("paid.meter")
      }
      if (basename(chart) === "oci") {
        const reader = command([...args, "--set", "env.backendMeterService=oci,env.readOnlyMode=true"])
        expect(reader).toContain('paid.meter: { service: "oci" }')
        expect(reader).toContain('path: "/.well-known/paid_provider_manifest.json"')
        expect(reader).toMatch(/name: READ_ONLY_MODE\s+value: "true"/)
        expect(reader).toMatch(/name: DISABLE_METERING\s+value: "false"/)
        const converter = command([...args, "--set", "env.disableMetering=true,env.outproxyAddress=http://sync-proxy:8080,env.dpopPrivateKeySecret=converter-anchor-signer"])
        expect(converter).toMatch(/name: DISABLE_METERING\s+value: "true"/)
        expect(converter).toMatch(/name: OUTPROXY_ADDRESS\s+value: "http:\/\/sync-proxy:8080"/)
        expect(converter).toContain('name: "converter-anchor-signer"')
        expect(converter).not.toContain("name: DPOP_MASTER_SECRET")
      }
      if (basename(chart) === "outproxy-with-faucet") {
        expect(rendered).toContain("name: proxy, port: 8080, targetPort: proxy")
        const tlsOnly = command([...args, "--set", "serviceType=LoadBalancer,exposePlaintext=false,proxyTls.enabled=true,proxyTls.existingSecret=public-tls"])
        expect(tlsOnly).toContain("name: proxy-tls, port: 8443, targetPort: proxy-tls")
        expect(tlsOnly).not.toContain("name: proxy, port: 8080, targetPort: proxy")
      }
      if (basename(chart) === "kvstore") {
        // External storage references independently provisioned read-only
        // credentials; disabling direct access must remove their dependency.
        expect(rendered).toContain("name: s3-readonly")
        expect(rendered).toContain("envoy.filters.http.aws_request_signing")
        const disabled = command([...args, "--set", "s3.directAccess.enabled=false"])
        expect(disabled).not.toContain("s3-readonly")
        expect(disabled).not.toContain("envoy.filters.http.aws_request_signing")
        expect(disabled).not.toContain("AWS_ACCESS_KEY_ID")

        const embedded = command([...args, "--set", "s3.enabled=true,s3.secure=false,s3.existingSecret=,s3.accessKey=writer,s3.secretKey=writer-secret"])
        const identities = JSON.parse(embedded.match(/s3\.json: \|\s*([^\n]+)/)![1]).identities
        const reader = identities.find((identity: { name: string }) => identity.name === "direct-readonly")
        expect(reader.actions).toEqual(["Read:applications", "List:applications"])
        expect(reader.credentials[0].accessKey).not.toBe("writer")
        expect(reader.credentials[0].secretKey).not.toBe("writer-secret")
        expect(embedded).toContain(`accessKey: "${reader.credentials[0].accessKey}"`)
        expect(embedded).toContain(`secretKey: "${reader.credentials[0].secretKey}"`)
      }
      expect(rendered).not.toContain("172.19.0.2")
      expect(rendered).not.toMatch(/image:.*:(?:main|dev)["']?\s*$/m)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)


test("gateway preserves exact mining amounts across YAML number conversion", () => {
  const directory = mkdtempSync(join(tmpdir(), "paid-mining-render-"))
  try {
    stageCharts("v0.1.123", directory)
    const chart = join(directory, "papp-gateway")
    command(["helm", "dependency", "update", chart])
    const args = ["helm", "template", "test", chart, "--set", "domain=paid.example.test,userServer.enabled=true,userServer.meterEnabled=true,userServer.origin=https://config.example.test,userServer.oidcIssuer=https://idp.example.test,userServer.oidcClientId=demo,userServer.secretName=user-server"]
    const mining = (depositAmount: number | string) => JSON.stringify({ environments: [{ depositAmount, buyAmount: 100000000, threshold: 1000000 }] })
    const render = (value: number | string) => command([...args, "--set-json", `userServer.mining=${mining(value)}`])
    for (const amount of [100000000, "9007199254740993"]) {
      const resources = render(amount).split(/^---$/m).map(text => Bun.YAML.parse(text) as any)
      const deployment = resources.find(item => item?.kind === "Deployment" && item.metadata.name === "test")
      const env = deployment.spec.template.spec.containers.find((item: any) => item.name === "papp-gateway").env
      const configuration = JSON.parse(env.find((item: any) => item.name === "USER_SERVER_MINING_CONFIG").value)
      expect(configuration.environments[0]).toEqual({ depositAmount: String(amount), buyAmount: "100000000", threshold: "1000000" })
    }
    for (const amount of [-1, 1.5, 9007199254740992]) expect(() => render(amount)).toThrow("mining amounts must be nonnegative integers")
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
