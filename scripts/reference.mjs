// Capture the public client's serialized requests, then check them against upstream.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  OpenMetadataClient,
  fqn,
  fromContract,
  fromDbt,
  fromExpectations,
  fromOpenLineage,
  fromOpenLineageQuality,
  sqlColumn,
} from 'openmetadata-typescript'

const databaseSchema = 'warehouse.finance.public'
const [contract] = fromContract(
  {
    schema: [
      {
        name: 'order.lines',
        description: 'Imported line items',
        properties: [
          { name: 'order_id', logicalType: 'integer', primaryKey: true, primaryKeyPosition: 1 },
          { name: 'line', logicalType: 'integer', primaryKey: true, primaryKeyPosition: 2 },
          { name: 'total', physicalType: 'decimal(28, 6)' },
          { name: 'tags', logicalType: 'array', items: { logicalType: 'string' } },
          {
            name: 'address',
            logicalType: 'object',
            properties: [{ name: 'zip', physicalType: 'varchar(10)' }],
          },
        ],
      },
    ],
  },
  databaseSchema,
).tables
const dbt = fromDbt(
  {
    nodes: {
      raw: { name: 'items', resource_type: 'seed', columns: { order_id: { data_type: 'int64' } } },
      view: {
        name: 'orders',
        resource_type: 'model',
        config: { materialized: 'view' },
        columns: { id: { data_type: 'bigint' } },
        compiled_code: 'select order_id as id from items',
        depends_on: { nodes: ['raw'] },
      },
    },
  },
  { service: 'warehouse', database: 'finance', schema: 'public' },
)
const input = { namespace: 'warehouse', name: 'orders' }
const lineage = fromOpenLineage(
  {
    run: { runId: 'ed8c56de-52d9-41c9-a241-d01d75730505' },
    eventType: 'COMPLETE',
    eventTime: '2025-03-09T12:00:00Z',
    inputs: [input],
    outputs: [
      {
        namespace: 'warehouse',
        name: 'order.lines',
        facets: {
          columnLineage: {
            fields: { order_id: { inputFields: [{ ...input, field: 'id' }] } },
          },
        },
      },
    ],
  },
  ({ name }) => ({ name, databaseSchema }),
)
const types = [
  'varchar',
  'char',
  'binary',
  'varbinary',
  'varchar(24)',
  'char(3)',
  'binary(4)',
  'varbinary(32)',
  'bytes',
  'struct',
  'record',
  'list',
  'array',
  'timestamp with time zone',
  'bool',
  'date',
  'decimal(8,3)',
  'float64',
  'double precision',
  'interval',
  'geography',
  'uuid',
  'vendor_type',
]
const matrix = { name: 'types', databaseSchema, columns: types.map((t, i) => sqlColumn('field_' + i, t)) }
const requests = []
let operation, expectedFqn
const id = '2f620808-3409-4cc4-8101-e0bdcd7720c8'
const other = 'c041df18-1c3f-44ff-b74e-8e7ded992126'
const client = new OpenMetadataClient({
  baseUrl: 'https://metadata.example/v1',
  async fetch(url, init) {
    const { pathname, searchParams } = new URL(url)
    const body = init.body && JSON.parse(init.body)
    requests.push({
      operation,
      fqn: expectedFqn,
      path: pathname,
      query: [...searchParams.keys()],
      method: init.method,
      body,
    })
    if (operation === 'listTables') return Response.json({ data: [], paging: {} })
    if (operation === 'createOrUpdateTable' || operation === 'getTableByFQN') {
      const table = body ?? contract
      return Response.json({ ...table, id, fullyQualifiedName: fqn(table) })
    }
    return new Response(null, { status: 200 })
  },
})
operation = 'listTables'
await Array.fromAsync(client.tables({ limit: 4, fields: ['owners'], databaseSchema, after: 'abc==' }))
operation = 'getTableByFQN'
expectedFqn = 'warehouse.finance.public."order.lines"'
await client.table(fqn(contract), ['owners'])
expectedFqn = undefined
operation = 'createOrUpdateTable'
for (const table of [contract, ...dbt.tables, matrix]) await client.putTable(table)
operation = 'addLineageEdge'
for (const edge of [...dbt.edges, ...lineage.edges]) await client.putLineage(edge, id, other)
operation = 'addTestCaseResult'
expectedFqn = 'warehouse.finance.public."order.lines".total.amount_check'
for (const state of ['Success', 'Failed', 'Aborted']) {
  const pass = state === 'Success'
  const quality = fromExpectations(
    {
      success: pass,
      meta: { expectation_suite_name: 'amount_check', row_count: 123 },
      statistics: {
        evaluated_expectations: 1,
        successful_expectations: +pass,
        unsuccessful_expectations: +!pass,
      },
      results: [{ exception_info: { raised_exception: state === 'Aborted' } }],
    },
    expectedFqn,
    1741521600000,
  )
  assert.equal(quality.testCaseStatus, state)
  await client.addResult(quality)
}
const [{ result }] = fromOpenLineageQuality(
  {
    run: { runId: id },
    eventTime: '2025-03-09T13:00:00.000000123+01:00',
    eventType: 'COMPLETE',
    inputs: [{
      ...input,
      facets: { version: { datasetVersion: '9007199254740993' } },
      inputFacets: {
        inputStatistics: { rowCount: 123 },
        dataQualityAssertions: {
          assertions: [{ assertion: 'amount_check', column: 'total', success: false, severity: 'warn' }],
        },
      },
    }],
  },
  () => contract,
  ({ table, column, assertion }) => [table, column, assertion].join('.'),
)
assert.equal(result.timestamp, 1741521600000)
assert.equal(
  result.testResultValue.find((item) => item.name === 'openLineageEventTime').value,
  '2025-03-09T13:00:00.000000123+01:00',
)
await client.addResult(result)
assert.equal(requests.length, 12)
execFileSync(process.env.PYTHON ?? 'python3', [fileURLToPath(new URL('reference.py', import.meta.url))], {
  input: JSON.stringify(requests),
  stdio: ['pipe', 'inherit', 'inherit'],
})
