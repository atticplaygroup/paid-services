import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { certificatePrincipal } from './collection-identity.mjs'

const origin = process.argv[2]
const cert = process.argv[3]
if (!origin || !cert || new URL(origin).origin !== origin) throw new Error('Expected index origin and certificate')
const contract = createHash('sha256').update('paid.kvstore-index.mysql').digest('hex')
console.log(JSON.stringify({
  signingSecret: 'quickstart-index-identity',
  cashier: { address: 'http://index-cashier:8080', principal: 'index-client' },
  publication: {
    lifetime: '1h', indices: [origin], advertisements: [{
      version: 'paid.index.discovery.v1', functionality_behavior_id: contract, functionality_behavior_version: '1',
      index_behavior_id: contract, index_behavior_version: '1', index_provider_principal: certificatePrincipal(readFileSync(cert)),
      coin_type: 'sui', coin_environment: 'devnet', exchange_provider_principals: [], origins: [origin],
      ingress_price: 0, duration_price: 0, egress_price: 0, read_price: 0, write_price: 0,
    }],
  },
}))
