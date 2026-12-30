import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Catalog,
  fqn,
  fromContract,
  fromDbt,
  fromExpectations,
  qualified,
  segment,
  sqlColumn,
  validateTable,
} from 'openmetadata-typescript'

const databaseSchema = 'warehouse.db.public'
const table = (name) => ({ name, databaseSchema, columns: [] })
const source = databaseSchema + '.orders'
const target = databaseSchema + '.revenue'
const resolve = ({ name }) => ({ databaseSchema, name })
const contract = {
  schema: [
    {
      name: 'orders',
      description: 'Daily sales',
      properties: [
        {
          name: 'number',
          physicalName: 'order_id',
          logicalType: 'integer',
          primaryKey: true,
          primaryKeyPosition: 2,
        },
        { name: 'tenant', logicalType: 'string', primaryKey: true, primaryKeyPosition: 1 },
        { name: 'total', physicalType: 'decimal(19, 4)', required: true },
        { name: 'tags', logicalType: 'array', items: { logicalType: 'string' } },
        {
          name: 'owner',
          logicalType: 'object',
          properties: [{ name: 'id', logicalType: 'integer', logicalTypeOptions: { format: 'u64' } }],
        },
      ],
    },
  ],
}
const dbt = {
  sources: {
    'source.orders': {
      name: 'raw',
      identifier: 'orders',
      resource_type: 'source',
      columns: { total: { data_type: 'decimal(19,4)' } },
    },
  },
  nodes: {
    a: {
      name: 'calc',
      resource_type: 'model',
      config: { materialized: 'ephemeral' },
      depends_on: { nodes: ['source.orders', 'b'] },
    },
    b: {
      name: 'again',
      resource_type: 'model',
      config: { materialized: 'ephemeral' },
      depends_on: { nodes: ['a'] },
    },
    c: {
      name: 'rev',
      alias: 'revenue',
      resource_type: 'model',
      config: { materialized: 'view' },
      depends_on: { nodes: ['a', 'source.orders'] },
      columns: { value: { data_type: 'DECIMAL(19,4)' } },
      compiled_code: 'select total as value from orders',
    },
    d: { name: 'disabled', resource_type: 'model', config: { enabled: false } },
    e: { name: 'checks', resource_type: 'test' },
  },
}
const transform = () => fromDbt(dbt, { service: 'warehouse', database: 'db', schema: 'public' })
const start = {
  run: { runId: 'job-1' },
  eventType: 'START',
  eventTime: '2026-01-01T12:00:00Z',
  inputs: [
    {
      namespace: 'wh',
      name: 'orders',
      facets: { schema: { fields: [{ name: 'total', type: 'decimal(19,4)' }] } },
    },
  ],
}
const finish = {
  run: start.run,
  eventType: 'COMPLETE',
  eventTime: '2026-01-01T12:00:02Z',
  outputs: [
    {
      name: 'revenue',
      namespace: 'wh',
      facets: {
        columnLineage: {
          fields: {
            value: {
              inputFields: [
                { namespace: 'wh', name: 'orders', field: 'total' },
                { namespace: 'other', name: 'orders', field: 'noise' },
              ],
            },
          },
        },
      },
    },
  ],
}
const validation = {
  success: false,
  meta: { expectation_suite_name: 'orders', row_count: 10 },
  statistics: { evaluated_expectations: 3, successful_expectations: 2, unsuccessful_expectations: 1 },
}

test('ODCS physical names, ordered keys, nested fields and decimals survive catalog import', () => {
  const slice = fromContract(contract, databaseSchema)
  const [t] = slice.tables
  assert.deepEqual(t.tableConstraints[0].columns, ['tenant', 'order_id'])
  assert.equal(t.columns[0].constraint, 'NOT_NULL')
  assert.equal(t.columns[2].precision, 19)
  assert.equal(t.columns[2].scale, 4)
  assert.equal(t.columns[3].arrayDataType, 'STRING')
  assert.equal(t.columns[4].children[0].precision, 20)
  const c = new Catalog().add(slice).add(transform()).add(transform())
  assert.equal(c.size, 2)
  assert.deepEqual(c.search('DAILY total', { column: 'tenant' }).map(fqn), [source])
  assert.equal(c.get(source).columns[2].constraint, 'NOT_NULL')
  t.description = 'external'
  c.get(source).columns.length = 0
  assert.equal(c.get(source).columns.length, 5)
  assert.equal(c.get(source).description, 'Daily sales')
})

test('server constraints are applied before writes', () => {
  assert.equal(qualified('my.service', 'db', 'a.b'), '"my.service".db."a.b"')
  for (const n of ['', '   ', 'x::b', 'a>b', 'x"b', '\u001f', '\udabc', 'n'.repeat(257)])
    assert.throws(() => segment(n))
  assert.throws(() => fqn({ name: 't', databaseSchema: 'd'.repeat(3071) }))
  for (const t of [
    'VARCHAR',
    'bytes',
    'VARBINARY',
    'binary(20)',
    'char(5)',
    'array',
    'struct',
    'timestamp with time zone',
  ]) {
    validateTable({ ...table('ok'), columns: [sqlColumn('field', t)] })
  }
  assert.equal(sqlColumn('hash', 'binary(20)').dataLength, 20)
  assert.equal(sqlColumn('x', 'TIMESTAMP WITH TIME ZONE').dataType, 'TIMESTAMPZ')
  for (const col of [
    { dataType: 'CHAR' },
    { dataType: 'ARRAY' },
    { dataType: 'STRUCT' },
    { dataType: 'BINARY', dataLength: 0 },
    { dataType: 'DECIMAL', precision: 3, scale: 4 },
    { dataType: 'NUMERIC', scale: 3 },
  ])
    assert.throws(() => validateTable({ ...table('bad'), columns: [{ ...col, name: 'x' }] }))
  const pk = { name: 'id', dataType: 'BIGINT', constraint: 'PRIMARY_KEY' }
  assert.throws(() => validateTable({ ...table('bad'), columns: [pk, { ...pk, name: 'other' }] }))
  assert.throws(() =>
    validateTable({
      ...table('bad'),
      columns: [pk],
      tableConstraints: [{ constraintType: 'PRIMARY_KEY', columns: ['id'] }],
    }),
  )
})

test('dbt dependencies traverse ephemeral cycles once and preserve the compiled SQL', () => {
  const { tables, edges } = transform()
  assert.deepEqual(tables.map(fqn), [source, target])
  assert.equal(tables[1].tableType, 'View')
  assert.deepEqual(edges, [
    { from: source, to: target, source: 'DbtLineage', sqlQuery: dbt.nodes.c.compiled_code },
  ])
})

test('incomplete OpenLineage inputs survive a JSON checkpoint until successful completion', () => {
  const c = new Catalog().add(transform())
  assert.equal(c.observe(start, resolve), true)
  const saved = c.snapshot()
  const recovered = Catalog.restore(JSON.parse(JSON.stringify(saved)))
  assert.equal(recovered.observe(finish, resolve), true)
  assert.equal(recovered.observe(finish, resolve), false)
  assert.equal(recovered.observe({ ...start, eventTime: '2026-01-01T12:30:00Z' }, resolve), false)
  const [edge] = recovered.lineage(target)
  assert.equal(edge.sqlQuery, dbt.nodes.c.compiled_code)
  assert.deepEqual(edge.columns, [{ fromColumns: [source + '.total'], toColumn: target + '.value' }])
  assert.equal(recovered.run('job-1').eventType, 'COMPLETE')
  assert.equal(recovered.run('job-1').pending, undefined)
  assert.deepEqual(recovered.lineage(source, 'downstream'), [edge])
  assert.deepEqual(recovered.lineage(target, 'upstream', 0), [])
  saved.runs[0].eventType = 'MISSING'
  assert.throws(() => Catalog.restore(saved))
})

test('failed runs preserve table discovery and leave successful dependencies intact', () => {
  const c = new Catalog()
  c.observe(start, resolve)
  c.observe({ ...finish, eventType: 'FAIL' }, resolve)
  assert.equal(c.size, 2)
  assert.deepEqual(c.lineage(target), [])
  assert.equal(c.observe(finish, resolve), false)
  assert.equal(c.run('job-1').eventType, 'FAIL')
  assert.throws(() => c.observe({ ...start, eventTime: 'yesterday' }, resolve))
})

test('catalog additions are atomic on conflicts and missing or malformed lineage', () => {
  const c = new Catalog().add(transform())
  const before = c.snapshot()
  const unknown = table('another')
  const conflict = { ...table('orders'), columns: [sqlColumn('total', 'boolean')] }
  for (const changes of [
    { tables: [unknown, conflict], edges: [] },
    { tables: [unknown], edges: [{ from: source, to: 'unknown', source: 'Manual' }] },
    {
      tables: [unknown],
      edges: [
        {
          from: source,
          to: target,
          source: 'Manual',
          columns: [{ fromColumns: ['other.id'], toColumn: target + '.a' }],
        },
      ],
    },
    { tables: [unknown], edges: [{ from: source, to: source, source: 'Manual' }] },
  ]) {
    assert.throws(() => c.add(changes))
    assert.deepEqual(c.snapshot(), before)
  }
})

test('checks keep the latest timestamp per case and distinguish evaluation errors', () => {
  const c = new Catalog().add(transform())
  const failed = fromExpectations(validation, source + '.unique', 1000)
  assert.equal(c.record(source, failed), true)
  assert.equal(c.record(source, { ...failed, timestamp: 900, testCaseStatus: 'Success' }), false)
  assert.deepEqual(c.search('', { status: 'Failed' }).map(fqn), [source])
  assert.equal(c.record(source, { ...failed, timestamp: 2000, testCaseStatus: 'Success' }), true)
  assert.deepEqual(c.search('', { status: 'Failed' }), [])
  assert.deepEqual(Catalog.restore(c.snapshot()).snapshot(), c.snapshot())
  assert.equal(
    fromExpectations({ ...validation, results: [{ exception_info: { raised_exception: true } }] }, 'test', 1)
      .testCaseStatus,
    'Aborted',
  )
  assert.throws(() => fromExpectations({ ...validation, success: true }, 'test', 1))
  assert.throws(() => c.record(source, { ...failed, testResultValue: [{}] }))
})

test('lineage depth bounds traversal through cycles', () => {
  const tables = ['a', 'b', 'c'].map(table)
  const names = tables.map(fqn)
  const edges = names.map((from, i) => ({ from, to: names[(i + 1) % 3], source: 'Manual' }))
  const c = new Catalog().add({ tables, edges })
  assert.equal(c.lineage(names[0], 'downstream', 2).length, 2)
  assert.equal(c.lineage(names[0], 'upstream', 10).length, 3)
  assert.equal(c.search('', { limit: 0 }).length, 0)
  assert.throws(() => c.search('', { limit: -1 }))
})

test('OpenLineage nested schema fields retain children and accept an empty schema facet', () => {
  const nested = {
    namespace: 'wh',
    name: 'accounts',
    facets: { schema: { fields: [{ name: 'owner', fields: [{ name: 'email', type: 'STRING' }] }] } },
  }
  const empty = { namespace: 'wh', name: 'labels', facets: { schema: {} } }
  const c = new Catalog()
  assert.ok(c.observe({ ...finish, inputs: [nested, empty] }, resolve))
  assert.equal(c.get(databaseSchema + '.accounts').columns[0].children[0].name, 'email')
  assert.deepEqual(c.get(databaseSchema + '.labels').columns, [])
})

test('lineage lookups retain breadth-first order, enrichments and isolation through restore', () => {
  const tables = ['a', 'b', 'c', 'd'].map(table)
  const [a, b, c, d] = tables.map(fqn)
  const edge = (from, to) => ({ from, to, source: 'Manual' })
  const edges = [edge(a, c), edge(a, b), edge(b, d), edge(c, d), edge(d, a)]
  const catalog = new Catalog().add({ tables, edges })
  const first = catalog.lineage(a, 'downstream', 2)
  assert.deepEqual(first, [edges[0], edges[1], edges[3], edges[2]])
  first[0].source = 'DbtLineage'
  const enriched = { ...edges[3], sqlQuery: 'select * from c', source: 'DbtLineage' }
  catalog.add({ tables: [], edges: [edges[0], enriched, enriched] })
  assert.throws(() => catalog.add({ tables: [], edges: [edge(d, c), edge(a, 'unknown')] }))
  for (const copy of [catalog, Catalog.restore(JSON.parse(JSON.stringify(catalog.snapshot())))]) {
    assert.deepEqual(copy.lineage(a, 'downstream', 10), [edges[0], edges[1], enriched, edges[2], edges[4]])
    assert.deepEqual(copy.lineage(d, 'upstream', 2), [edges[2], enriched, edges[1], edges[0]])
    const direct = edge(a, d)
    copy.add({ tables: [], edges: [direct, direct] })
    assert.deepEqual(copy.lineage(a, 'downstream'), [edges[0], edges[1], direct])
    assert.deepEqual(copy.lineage(d), [edges[2], enriched, direct])
  }
})

test('submillisecond run ordering rejects an earlier terminal event across a restore', () => {
  const catalog = new Catalog()
  const active = { ...start, eventType: 'RUNNING', eventTime: '2026-01-01T12:00:00.000100Z' }
  assert.ok(catalog.observe(active, resolve))
  const restored = Catalog.restore(JSON.parse(JSON.stringify(catalog.snapshot())))
  assert.equal(restored.observe({ ...active, eventTime: '2026-01-01T13:00:00.0001+01:00' }, resolve), false)
  assert.equal(restored.observe({ ...finish, eventTime: '2026-01-01T07:00:00.000099999-05:00' }, resolve), false)
  assert.deepEqual(restored.snapshot(), catalog.snapshot())
  assert.equal(restored.observe({ ...finish, eventTime: '2026-01-01T12:00:00.000100001Z' }, resolve), true)
  assert.equal(restored.lineage(source, 'downstream').length, 1)
})
