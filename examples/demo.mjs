// Run `npm run demo` from the repository root.

import assert from 'node:assert/strict'
import { Catalog, fqn, fromContract, fromDbt, fromExpectations, qualified } from 'openmetadata-typescript'

const service = 'warehouse'
const database = 'shop'
const raw = qualified(service, database, 'raw')
const reporting = qualified(service, database, 'reporting')

// The contract and the dbt source describe the same physical table.
const source = fromContract(
  {
    schema: [
      {
        name: 'orders',
        description: 'Orders accepted at checkout',
        properties: [
          { name: 'orderId', physicalName: 'order_id', logicalType: 'integer', primaryKey: true },
          { name: 'total', physicalType: 'DECIMAL(19,2)', required: true },
        ],
      },
    ],
  },
  raw,
)
const models = fromDbt(
  {
    sources: {
      'source.shop.sales.orders': {
        resource_type: 'source',
        name: 'orders',
        schema: 'raw',
        columns: { total: { data_type: 'decimal(19,2)' } },
      },
    },
    nodes: {
      'model.shop.paid_orders': {
        resource_type: 'model',
        name: 'paid_orders',
        config: { materialized: 'view' },
        depends_on: { nodes: ['source.shop.sales.orders'] },
        columns: { order_id: { data_type: 'bigint' }, amount: { data_type: 'decimal(19,2)' } },
        compiled_code: 'select order_id, total as amount from raw.orders where total > 0',
      },
    },
  },
  { service, database, schema: 'reporting' },
)
const catalog = new Catalog().add(source).add(models)
const orders = fqn(source.tables[0])
assert.deepEqual(catalog.get(orders).tableConstraints[0].columns, ['order_id'])

const run = { runId: 'c12a3cc1-66ad-465e-bdea-1064381da402' }
const namespace = 'postgres://warehouse/shop/reporting'
const input = { namespace, name: 'paid_orders' }
function resolve(dataset) {
  assert.equal(dataset.namespace, namespace)
  return { databaseSchema: reporting, name: dataset.name }
}
catalog.observe(
  {
    run,
    eventTime: '2026-03-02T07:00:00Z',
    eventType: 'START',
    inputs: [input],
  },
  resolve,
)

// The worker that receives COMPLETE can recover the input from an earlier snapshot.
const saved = JSON.stringify(catalog.snapshot())
const restored = Catalog.restore(JSON.parse(saved))
restored.observe(
  {
    run,
    eventTime: '2026-03-02T07:00:04Z',
    eventType: 'COMPLETE',
    outputs: [
      {
        namespace,
        name: 'revenue',
        facets: {
          schema: { fields: [{ name: 'gross', type: 'decimal(28,2)' }] },
          columnLineage: { fields: { gross: { inputFields: [{ ...input, field: 'amount' }] } } },
        },
      },
    ],
  },
  resolve,
)

const validation = {
  success: false,
  meta: { expectation_suite_name: 'checkout', row_count: 1240 },
  statistics: { evaluated_expectations: 3, successful_expectations: 2, unsuccessful_expectations: 1 },
}
const check = fromExpectations(validation, orders + '.checkout', Date.parse('2026-03-02T07:01:00Z'))
restored.record(orders, check)

const matches = restored.search('checkout', { status: 'Failed', column: 'total' })
assert.deepEqual(matches.map(fqn), [orders])
const affected = restored.lineage(fqn(matches[0]), 'downstream', 2)
assert.deepEqual(
  affected.map((edge) => edge.source),
  ['DbtLineage', 'OpenLineage'],
)
assert.deepEqual(affected[1].columns, [
  {
    fromColumns: [reporting + '.paid_orders.amount'],
    toColumn: reporting + '.revenue.gross',
  },
])

console.log(check.result, 'across', validation.meta.row_count, 'rows')
for (const edge of affected) console.log(edge.source, edge.from, '->', edge.to)
console.log('Report column', affected[1].columns[0].toColumn)
