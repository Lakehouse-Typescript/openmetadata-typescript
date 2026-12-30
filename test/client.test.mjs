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
  timestamp: 1_798_599_660_003,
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

test('result posts require at least 12 digits of epoch milliseconds', async () => {
  const sent = []
  const c = client(async (_url, init) => {
    sent.push(JSON.parse(init.body).timestamp)
    return new Response(null, { status: 204 })
  })
  for (const timestamp of [2, 1_700_000_000, 99_999_999_999]) {
    await assert.rejects(c.addResult({ ...check, timestamp }), /12 digits/)
  }
  await c.addResult({ ...check, timestamp: 100_000_000_000 })
  assert.deepEqual(sent, [100_000_000_000])
})

test('sync checks every selected result timestamp before writing any tables', async () => {
  const pending = Catalog.restore(catalog.snapshot())
  pending.record(to, { ...check, fqn: to + '.volume', timestamp: 1_700_000_000 })
  const methods = []
  const c = client(async (url, init) => {
    methods.push(init.method)
    if (url.endsWith('/tables')) {
      const table = JSON.parse(init.body)
      return Response.json({ ...table, id: randomUUID(), fullyQualifiedName: fqn(table) })
    }
    return new Response(null, { status: 204 })
  })
  for (const input of [pending, pending.snapshot()]) {
    await assert.rejects(c.sync(input, { includeResults: true }), /12 digits.*volume/)
  }
  assert.deepEqual(methods, [])
  assert.deepEqual(await c.sync(pending), { tables: 2, edges: 1, results: 0 })
  assert.deepEqual(methods, ['PUT', 'PUT', 'PUT'])
})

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

const evidence = {
  ...check,
  passedRows: 10,
  failedRows: 0,
  testResultValue: [{ name: 'runId', value: 'abc' }, { name: 'version', value: '9007199254740993' }],
}
const stored = {
  ...evidence,
  testCaseFQN: evidence.fqn,
  testResultValue: evidence.testResultValue.toReversed(),
}
const conflict = () => Response.json({ message: 'Entity already exists' }, { status: 409 })
const isConflict = (e) => e instanceof MetadataError && e.status === 409

test('result conflict verification is opt-in and checks the original request across an async response', async () => {
  const calls = []
  const submitted = structuredClone(evidence)
  const c = client(async (input, init) => {
    const url = new URL(input)
    assert.ok(url.pathname.endsWith('/testCaseResults/' + encodeURIComponent(check.fqn)))
    calls.push(init.method)
    if (init.method === 'POST') {
      return conflict()
    }
    assert.equal(url.searchParams.get('startTs'), String(check.timestamp - 1))
    assert.equal(url.searchParams.get('endTs'), String(check.timestamp + 1))
    return Response.json({ data: [{ ...stored, timestamp: check.timestamp - 1 }, stored] })
  })
  await assert.rejects(c.addResult(submitted), isConflict)
  const task = c.addResult(submitted, { verifyExisting: true })
  submitted.testResultValue[0].value = 'next'
  submitted.timestamp++
  await task
  assert.deepEqual(calls, ['POST', 'POST', 'GET'])
})

test('ambiguous or differing same-millisecond results keep the conflict', async () => {
  const changes = [
    { testCaseFQN: from }, { timestamp: check.timestamp + 1 }, { testCaseStatus: 'Failed' },
    { result: 'different' }, { passedRows: 11 }, { failedRows: undefined },
    { testResultValue: stored.testResultValue.slice(0, 1) },
    { testResultValue: [{ name: 'version', value: '9007199254740992' }, stored.testResultValue[1]] },
    { testResultValue: [stored.testResultValue[0], stored.testResultValue[0]] },
    { testResultValue: [null, null] },
  ]
  for (const data of [[], [stored, stored], undefined, ...changes.map(change => [{ ...stored, ...change }])]) {
    const calls = []
    const c = client(async (_url, init) => {
      calls.push(init.method)
      return init.method === 'POST' ? conflict() : Response.json({ data })
    })
    await assert.rejects(c.addResult(evidence, { verifyExisting: true }), isConflict)
    assert.deepEqual(calls, ['POST', 'GET'])
  }
})

test('verified sync resumes through an existing result and publishes the remaining case', async () => {
  const snapshot = Catalog.restore(catalog.snapshot())
  assert.ok(snapshot.record(to, { ...evidence, timestamp: evidence.timestamp + 1 }))
  assert.ok(snapshot.record(to, { ...evidence, fqn: to + '.volume' }))
  const calls = []
  const c = client(async (url, init) => {
    calls.push(init.method)
    if (String(url).endsWith('/tables')) {
      const table = JSON.parse(init.body)
      return Response.json({ ...table, id: randomUUID(), fullyQualifiedName: fqn(table) })
    }
    if (init.method === 'GET') {
      return Response.json({ data: [{ ...stored, timestamp: evidence.timestamp + 1 }] })
    }
    if (init.method === 'POST' && JSON.parse(init.body).fqn === check.fqn) {
      return conflict()
    }
    return new Response(null, { status: 204 })
  })
  assert.deepEqual(await c.sync(snapshot, { includeResults: true, verifyExisting: true }),
    { tables: 2, edges: 1, results: 2 })
  assert.deepEqual(calls, ['PUT', 'PUT', 'PUT', 'POST', 'GET', 'POST'])
})

test('other errors and a failed confirmation stop publication', async () => {
  for (const code of [403, 429, 503]) {
    const c = client(async (_url, init) => {
      assert.equal(init.method, 'POST')
      return new Response(null, { status: code })
    })
    await assert.rejects(c.addResult(check, { verifyExisting: true }), { status: code })
  }
  const c = client(async (_url, init) =>
    init.method === 'POST' ? conflict() : new Response(null, { status: 403 }),
  )
  await assert.rejects(c.addResult(check, { verifyExisting: true }), { status: 403 })
})

test('parallel sync bounds competing writes and completes each phase before its dependents', async () => {
  const all = Array.from({ length: 11 }, (_, i) => ({ ...tables[0], name: 'table_' + i }))
  const edges = all.slice(1).map((item) => ({ from: fqn(all[0]), to: fqn(item), source: 'Manual' }))
  const graph = new Catalog().add({ tables: all, edges })
  for (const item of all) {
    graph.record(fqn(item), { ...check, fqn: fqn(item) + '.count' })
  }
  const completed = new Set()
  let pending = 0, peak = 0, links = 0, results = 0
  const c = client(async (url, init) => {
    const body = JSON.parse(init.body)
    pending++
    peak = Math.max(peak, pending)
    await new Promise((resolve) => setImmediate(resolve))
    pending--
    if (url.endsWith('/tables')) {
      const id = randomUUID()
      completed.add(id)
      return Response.json({ ...body, id, fullyQualifiedName: fqn(body) })
    }
    assert.equal(completed.size, all.length)
    if (url.endsWith('/lineage')) {
      assert.ok(completed.has(body.edge.fromEntity.id) && completed.has(body.edge.toEntity.id))
      links++
    } else {
      assert.equal(links, edges.length)
      results++
    }
    return new Response(null, { status: 204 })
  })
  for (const concurrency of [0, -1, 2.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(c.sync(graph, { concurrency }), RangeError)
  }
  assert.equal(peak, 0)
  const stats = await c.sync(graph, { concurrency: 3, includeResults: true })
  assert.deepEqual(stats, { tables: all.length, edges: edges.length, results: all.length })
  assert.equal(peak, 3)
  assert.equal(results, all.length)
  assert.equal(pending, 0)
})

test('a failed sync drains in-flight requests and stops the queue before rejecting', async () => {
  const all = Array.from({ length: 8 }, (_, i) => ({ ...tables[0], name: 'table_' + i }))
  const graph = new Catalog().add({ tables: all, edges: [] })
  let started = 0, finished = 0
  const c = client(async () => {
    const id = ++started
    if (id === 1) {
      return new Response(null, { status: 422 })
    }
    await new Promise((resolve) => setImmediate(resolve))
    finished++
    return new Response(null, { status: 503 })
  })
  await assert.rejects(c.sync(graph, { concurrency: 3 }), { status: 422 })
  assert.equal(started, 3)
  assert.equal(finished, 2)
})

test('one remote test case keeps result order under parallel sync', async () => {
  const graph = new Catalog().add({ tables, edges: [] })
  graph.record(from, check)
  graph.record(to, { ...check, timestamp: check.timestamp + 1 })
  const completed = []
  let active = 0
  const c = client(async (_url, init) => {
    const body = JSON.parse(init.body)
    if (init.method === 'PUT') {
      return Response.json({ ...body, id: randomUUID(), fullyQualifiedName: fqn(body) })
    }
    assert.equal(active, 0)
    active++
    await new Promise((resolve) => setImmediate(resolve))
    completed.push(body.timestamp)
    active--
    return new Response(null, { status: 204 })
  })
  await c.sync(graph, { includeResults: true, concurrency: 4 })
  assert.deepEqual(completed, [check.timestamp, check.timestamp + 1])
})

test('conflict verification preserves duplicate metrics and checks the original result message', async () => {
  const pair = { name: 'metric', value: 'é' }
  const input = { ...check, testResultValue: [pair, pair, { ...pair, value: 'e\u0301' }] }
  const saved = { ...input, testCaseFQN: check.fqn, testResultValue: input.testResultValue.toReversed() }
  const c = client(async (_url, init) => init.method === 'POST' ? conflict() : Response.json({ data: [saved] }))
  await c.addResult(input, { verifyExisting: true })
  const different = saved.testResultValue[0]
  const changed = { ...input, testResultValue: [pair, different, different] }
  await assert.rejects(c.addResult(changed, { verifyExisting: true }), isConflict)
  await assert.rejects(c.addResult({ ...input, result: 'ok ' }, { verifyExisting: true }), isConflict)
})

test('retry verification compares submitted bounds, predictions and nested fields on the wire', async () => {
  const submitted = {
    ...evidence, maxBound: 55, duration: 12, minBound: undefined,
    errorDetails: { code: 'missing', message: 'details' },
    testResultValue: [
      { name: 'distance', value: '42', predictedValue: '40' },
      { name: 'distance', value: '42', predictedValue: '39' },
    ],
  }
  const saved = {
    ...submitted, id: randomUUID(), testCaseFQN: submitted.fqn,
    errorDetails: { message: 'details', code: 'missing' },
    testResultValue: submitted.testResultValue.toReversed().map(({ name, value, predictedValue }) =>
      ({ name, predictedValue, value })),
  }
  const publish = row => client(async (_url, init) => {
    if (init.method === 'POST') {
      assert.deepEqual(JSON.parse(init.body), JSON.parse(JSON.stringify(submitted)))
      return conflict()
    }
    return Response.json({ data: [row] })
  }).addResult(submitted, { verifyExisting: true })
  await publish(saved)
  for (const changed of [
    { maxBound: 44 }, { duration: undefined }, { errorDetails: { code: 'different', message: 'details' } },
    { testResultValue: [{ ...saved.testResultValue[0], predictedValue: '40' }, saved.testResultValue[1]] },
    { testResultValue: [{ name: 'distance', value: '42' }, saved.testResultValue[1]] },
  ]) {
    await assert.rejects(publish({ ...saved, ...changed }), isConflict)
  }
})
