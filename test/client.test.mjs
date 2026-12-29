import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { OpenMetadataClient, Catalog, fqn, MetadataError } from 'openmetadata-typescript'
const databaseSchema = 'lake.demo.public'
const tables = ['raw.orders', 'summary'].map((name) => ({
  name,
  databaseSchema,
  columns: [{ name: 'id', dataType: 'BIGINT' }],
}))
const [from, to] = tables.map(fqn)
const edge = {
  from,
  to,
  source: 'OpenLineage',
  columns: [{ fromColumns: [from + '.id'], toColumn: to + '.id' }],
}
const catalog = new Catalog().add({ tables, edges: [edge] })
const check = {
  fqn: to + '.unique/orders #1',
  timestamp: 2,
  testCaseStatus: 'Success',
  result: 'ok',
  testResultValue: [],
}
catalog.record(to, check)

test('synchronization resolves server UUIDs, preserves quoted names and posts only opt-in checks', async (t) => {
  const seen = []
  const ids = tables.map(() => randomUUID())
  const server = createServer(async (req, res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : undefined
    const url = new URL(req.url, 'http://localhost')
    seen.push({
      path: url.pathname,
      params: url.searchParams,
      method: req.method,
      auth: req.headers.authorization,
      body,
    })
    res.setHeader('content-type', 'application/json')
    if (req.method === 'PUT' && url.pathname === '/api/v1/tables') {
      const i = tables.findIndex((table) => table.name === body.name)
      res.end(JSON.stringify({ ...body, id: ids[i], fullyQualifiedName: fqn(body) }))
    } else if (req.method === 'GET' && url.pathname.endsWith('/tables')) {
      const next = url.searchParams.get('after')
      const i = next ? 1 : 0
      res.end(
        JSON.stringify({
          data: [{ ...tables[i], id: ids[i], fullyQualifiedName: fqn(tables[i]) }],
          paging: next ? {} : { after: 'a/+== b' },
        }),
      )
    } else if (req.method === 'GET') {
      res.end(JSON.stringify({ ...tables[0], id: ids[0], fullyQualifiedName: from }))
    } else {
      res.statusCode = 204
      res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const client = new OpenMetadataClient({
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/api/v1/',
    token: 'loopback',
  })
  assert.deepEqual(await client.sync(catalog, { includeResults: true }), { tables: 2, edges: 1, results: 1 })
  assert.deepEqual(
    seen.map((r) => r.method),
    ['PUT', 'PUT', 'PUT', 'POST'],
  )
  assert.equal(seen[2].path, '/api/v1/lineage')
  assert.deepEqual(seen[2].body.edge, {
    fromEntity: { id: ids[0], type: 'table' },
    toEntity: { id: ids[1], type: 'table' },
    lineageDetails: { source: edge.source, columnsLineage: edge.columns },
  })
  assert.equal(seen[3].path, '/api/v1/dataQuality/testCases/testCaseResults/' + encodeURIComponent(check.fqn))
  assert.deepEqual(seen[3].body, check)
  assert.equal((await client.sync(catalog.snapshot())).results, 0)
  assert.equal((await client.table(from, ['owners'])).id, ids[0])
  assert.equal(seen.at(-1).path, '/api/v1/tables/name/' + encodeURIComponent(from))
  const result = await Array.fromAsync(
    client.tables({ databaseSchema, limit: 1, fields: ['columns', 'owners'] }),
  )
  assert.deepEqual(
    result.map((item) => item.id),
    ids,
  )
  assert.equal(seen.at(-1).params.get('after'), 'a/+== b')
  assert.equal(seen.at(-1).params.get('databaseSchema'), databaseSchema)
  assert.equal(seen.at(-1).params.get('fields'), 'columns,owners')
  assert.ok(seen.every((item) => item.auth === 'Bearer loopback'))
})

const client = (fetch, extra = {}) =>
  new OpenMetadataClient({ baseUrl: 'https://warehouse.example/api/v1', fetch, ...extra })
test('pagination is lazy and handles cancellation and repeated cursors', async () => {
  let calls = 0
  const c = client(async () => {
    calls++
    return Response.json({ data: tables, paging: { after: 'same' } })
  })
  const page = c.tables()
  assert.equal(calls, 0)
  for await (const _ of page) break
  assert.equal(calls, 1)
  await assert.rejects(Array.fromAsync(c.tables()), /Repeated/)
  assert.equal(calls, 3)
  const abort = new AbortController()
  const seq = c.tables({ signal: abort.signal })
  await seq.next()
  abort.abort()
  await assert.rejects(seq.next(), { name: 'AbortError' })
  await assert.rejects(c.tables({ limit: 1000001 }).next(), /page size/)
  assert.equal(calls, 4)
})

test('HTTP problems include the route and stop dependent writes', async () => {
  let calls = 0
  const c = client(async () => {
    calls++
    return Response.json({ message: 'missing schema' }, { status: 404 })
  })
  await assert.rejects(
    c.sync(catalog),
    (e) =>
      e instanceof MetadataError &&
      e.status === 404 &&
      e.path === '/tables' &&
      /missing schema/.test(e.message),
  )
  assert.equal(calls, 1)
  const wrong = client(async () =>
    Response.json({ id: randomUUID(), name: tables[0].name, fullyQualifiedName: 'different' }),
  )
  await assert.rejects(wrong.sync(catalog), /Unexpected table/)
  await assert.rejects(c.putLineage(edge, 'A', 'B'), /IDs/)
  assert.equal(calls, 1)
})

test('a malformed saved graph is rejected before sync starts', async () => {
  const c = client(() => assert.fail('unexpected network call'))
  const copy = catalog.snapshot()
  copy.edges[0].to = 'missing'
  await assert.rejects(c.sync(copy), /Unknown lineage/)
  for (const baseUrl of ['file:///tmp', 'https://host/?a=b', 'https://user:pass@host/'])
    assert.throws(() => client(fetch, { baseUrl }))
  assert.throws(() => c.table('..'))
})
