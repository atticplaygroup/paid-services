import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { certificatePrincipal } from '../quickstart/collection-identity.mjs'

const [origin, cert] = process.argv.slice(2)
if (!origin || !cert || new URL(origin).origin !== origin) throw new Error('Expected index origin and signer certificate')
const principal = certificatePrincipal(readFileSync(cert))
const advertisements = ['paid.kvstore-index.mysql', 'paid.provider-index.connect'].map(name => {
  const contract = createHash('sha256').update(name).digest('hex')
  return {
    version: 'paid.index.discovery.v1', functionality_behavior_id: contract, functionality_behavior_version: '1',
    index_behavior_id: contract, index_behavior_version: '1', index_provider_principal: principal,
    coin_type: 'sui', coin_environment: 'devnet', exchange_provider_principals: [], origins: [origin],
    ingress_price: 0, duration_price: 0, egress_price: 0, read_price: 0, write_price: 0,
  }
})
console.log(JSON.stringify({ signingSecret: 'site-index-identity', cashier: { address: 'http://cashier:8080', principal: 'index-client' }, publication: { lifetime: '1h', indices: [origin], advertisements } }))
