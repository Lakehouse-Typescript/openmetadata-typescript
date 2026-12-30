import test from 'node:test'
import assert from 'node:assert/strict'
import {
  Catalog, fqn, fromOpenLineageQuality, lineageTestCase, qualified, segment,
} from 'openmetadata-typescript'

const resolve = ({ namespace, name }) => ({ databaseSchema: qualified('warehouse', namespace, 'raw'), name })
const resolveCase = ({ table, name, assertion, column }) =>
  table + '.' + (column ? segment(column) + '.' : '') + segment(name ?? assertion)
const time = '2026-02-03T10:11:12.345+01:00'
const observed = {
  assertion: 'unique',
  name: 'keys.unique',
  column: 'move.id',
  success: false,
  severity: 'warn',
  expected: '9007199254740992',
  actual: '9007199254740993',
}
function input(namespace, assertions) {
  return {
    namespace, name: 'daily.moves',
    facets: { version: { datasetVersion: '9223372036854775807' } },
    inputFacets: {
      inputStatistics: { rowCount: 11707 },
      dataQualityAssertions: { assertions },
    },
  }
}
const current = {
  run: { runId: 'new' },
  eventType: 'COMPLETE',
  eventTime: time,
  inputs: [
    input('São.Paulo', [observed, { assertion: 'count', success: true }]),
    input('東京', [{ ...observed, status: 'error' }, { assertion: 'count', status: 'skip', success: false }]),
  ],
}

test('input assertions keep dataset identity, exact values and event time across a late replay', () => {
  const catalog = new Catalog()
  catalog.observe(current, resolve)
  const records = fromOpenLineageQuality(current, resolve, resolveCase)
  assert.deepEqual(records.map((entry) => entry.result.testCaseStatus), ['Failed', 'Success', 'Aborted'])
  const [{ table, result }] = records
  assert.equal(result.fqn, 'warehouse."São.Paulo".raw."daily.moves"."move.id"."keys.unique"')
  assert.equal(result.timestamp, Date.parse('2026-02-03T09:11:12.345Z'))
  const metrics = Object.fromEntries(result.testResultValue.map(({ name, value }) => [name, value]))
  assert.deepEqual(metrics, {
    runId: 'new', openLineageEventTime: time, datasetVersion: '9223372036854775807', rowCount: '11707',
    assertion: 'unique', name: 'keys.unique', column: 'move.id', status: 'fail',
    severity: 'warn', expected: '9007199254740992', actual: '9007199254740993',
  })
  for (const entry of records) {
    assert.equal(catalog.record(entry.table, entry.result), true)
  }
  const restored = Catalog.restore(JSON.parse(JSON.stringify(catalog.snapshot())))
  const earlier = {
    ...current,
    run: { runId: 'earlier' },
    eventTime: '2026-02-03T09:11:12.344Z',
    inputs: [input('São.Paulo', [{ ...observed, success: true, status: 'pass' }])],
  }
  const [late] = fromOpenLineageQuality(earlier, resolve, resolveCase)
  assert.equal(restored.record(late.table, late.result), false)
  assert.deepEqual(restored.search('', { status: 'Failed' }).map(fqn), [table])
  assert.deepEqual(restored.snapshot(), catalog.snapshot())
})

test('quality metrics prefer checked rows, preserve zero and support case selection', () => {
  const event = structuredClone(current)
  event.inputs[0].inputFacets.dataQualityMetrics = { rowCount: 0 }
  const results = fromOpenLineageQuality(event, resolve, (check) =>
    check.assertion === 'count' ? resolveCase(check) : undefined,
  )
  assert.equal(results.length, 1)
  assert.equal(results[0].result.testResultValue.find((v) => v.name === 'rowCount').value, '0')
  assert.deepEqual(fromOpenLineageQuality({ ...event, inputs: [] }, resolve, resolveCase), [])
})

test('ambiguous case mappings and malformed quality data fail before returning records', () => {
  assert.throws(() => fromOpenLineageQuality(current, resolve, () => 'one.case'), /Duplicate/)
  assert.throws(() => fromOpenLineageQuality({ ...current, eventTime: 'bad' }, resolve, resolveCase))
  for (const change of [{ status: 'other' }, { success: 0 }, { assertion: '' }, { actual: 12 }]) {
    const event = { ...current, inputs: [input('east', [{ ...observed, ...change }])] }
    assert.throws(() => fromOpenLineageQuality(event, resolve, resolveCase))
  }
  const event = structuredClone(current)
  event.inputs[0].inputFacets.inputStatistics.rowCount = Number.MAX_SAFE_INTEGER + 1
  assert.throws(() => fromOpenLineageQuality(event, resolve, resolveCase))
})

test('nested ODCS checks retain distinct contract paths and publish only textual rule identifiers', () => {
  const checks = [0, 1].map((index) => {
    const path = '/schema/0/properties/0/properties/' + index + '/quality/0'
    return {
      name: path, assertion: 'nullValues', column: 'network~/id', success: index === 0,
      params: { odcsPath: path, odcsRuleId: 'present', query: 'internal expression', extra: { count: 9 } },
    }
  })
  const event = { ...current, inputs: [input('east', checks)] }
  const catalog = new Catalog()
  catalog.observe(event, resolve)
  const records = fromOpenLineageQuality(event, resolve, (check) => {
    assert.equal(check.params.odcsRuleId, 'present')
    return resolveCase(check)
  })
  for (const { table, result } of records) {
    assert.ok(catalog.record(table, result))
  }
  const saved = Catalog.restore(JSON.parse(JSON.stringify(catalog.snapshot()))).snapshot()
  assert.equal(saved.results.length, 2)
  for (const [i, { result }] of saved.results.entries()) {
    const values = Object.fromEntries(result.testResultValue.map(({ name, value }) => [name, value]))
    assert.equal(values.odcsRuleId, 'present')
    assert.equal(values.odcsPath, checks[i].name)
    assert.equal(values.query, undefined)
    assert.equal(values.extra, undefined)
  }
  const other = { ...observed, params: { odcsPath: ['one'], odcsRuleId: 123 } }
  const [{ result }] = fromOpenLineageQuality({ ...event, inputs: [input('east', [other])] }, resolve, resolveCase)
  assert.deepEqual(result.testResultValue.filter((v) => v.name.startsWith('odcs')), [])
})

function timedResult(eventTime, success) {
  const event = {
    ...current,
    eventTime,
    inputs: [input('east', [{ ...observed, success }])],
  }
  return fromOpenLineageQuality(event, resolve, resolveCase)[0]
}

test('OpenLineage quality follows exact time across offsets, restarts and late replays', () => {
  const ordered = [
    '2026-12-30T04:01:00.003Z',
    '2026-12-29T23:01:00.003000000000001-05:00',
    '2026-12-30T04:01:00.003000001Z',
    '2026-12-30T05:01:00.00301+01:00',
    '2026-12-30T09:31:00.0031+05:30',
    '2026-12-30T04:01:00.003999999Z',
  ]
  const entries = ordered.map((s, i) => timedResult(s, i !== ordered.length - 1))
  const [{ table }] = entries
  const db = new Catalog()
  db.observe({ ...current, inputs: [input('east', [])] }, resolve)
  const saved = db.snapshot()
  const epoch = Date.parse(ordered[0])
  for (const sequence of [entries, entries.toReversed()]) {
    let catalog = Catalog.restore(saved)
    for (const [i, { result }] of sequence.entries()) {
      assert.equal(result.timestamp, epoch)
      assert.equal(catalog.record(table, result), sequence === entries || i === 0)
      catalog = Catalog.restore(JSON.parse(JSON.stringify(catalog.snapshot())))
    }
    assert.deepEqual(catalog.snapshot().results, [entries.at(-1)])
    assert.equal(catalog.record(table, timedResult('2026-12-30T05:01:00.0039999990+01:00', true).result), false)
    assert.equal(catalog.record(table, timedResult('2026-12-30T04:01:00.004Z', true).result), true)
  }
})

test('equal millisecond values keep the first result for other sources and legacy snapshots', () => {
  const { table, result } = timedResult('2026-12-30T04:01:00.123456Z', true)
  const latest = timedResult('2026-12-30T04:01:00.123999Z', false).result
  const db = new Catalog()
  db.observe({ ...current, inputs: [input('east', [])] }, resolve)
  for (const testResultValue of [
    [{ name: 'rowCount', value: '4' }],
    result.testResultValue.filter((v) => v.name !== 'openLineageEventTime'),
    result.testResultValue.filter((v) => v.name !== 'runId'),
    [{ name: 'runId', value: 'x' }, { name: 'openLineageEventTime', value: '2026-12-30T04:01:00Z' }],
  ]) {
    const prior = { ...result, testResultValue }
    const catalog = Catalog.restore(db.snapshot())
    assert.equal(catalog.record(table, prior), true)
    assert.equal(catalog.record(table, { ...latest, testResultValue }), false)
    assert.equal(catalog.record(table, latest), false)
    assert.deepEqual(catalog.snapshot().results, [{ table, result: prior }])
  }
})

test('one observation applies quality only for accepted events, including across a restore', () => {
  const catalog = new Catalog()
  const start = { ...current, eventType: 'START' }
  const lookups = []
  assert.equal(catalog.observe(start, (dataset) => {
    lookups.push(dataset.namespace)
    return resolve(dataset)
  }, resolveCase), true)
  assert.deepEqual(lookups, ['São.Paulo', '東京'])
  assert.deepEqual(catalog.snapshot().results, fromOpenLineageQuality(current, resolve, resolveCase))
  const restored = Catalog.restore(JSON.parse(JSON.stringify(catalog.snapshot())))
  const finish = {
    ...current, inputs: [], outputs: [{ namespace: '東京', name: 'report' }],
    eventTime: '2026-02-03T09:11:13Z',
  }
  assert.equal(restored.observe(finish, resolve, resolveCase), true)
  const saved = restored.snapshot()
  assert.equal(saved.edges.length, 2)
  assert.deepEqual(saved.results, catalog.snapshot().results)
  const late = {
    ...current, eventType: 'ABORT', eventTime: '2026-02-03T09:11:14Z',
    inputs: [input('São.Paulo', [{ ...observed, success: true }])],
  }
  assert.equal(restored.observe(late, resolve, () => assert.fail('Ignored event')), false)
  assert.deepEqual(restored.snapshot(), saved)
})

test('invalid assertion mappings leave tables, edges, runs and checks ready for a corrected retry', () => {
  const catalog = new Catalog()
  const event = { ...current, outputs: [{ namespace: '東京', name: 'report' }] }
  const initial = catalog.snapshot()
  assert.throws(() => catalog.observe(event, resolve, () => 'same'), /Duplicate/)
  assert.deepEqual(catalog.snapshot(), initial)
  assert.throws(() => catalog.observe(event, resolve, ({ assertion }) => {
    if (assertion === 'count') {
      throw new Error('Missing mapping')
    }
    return 'defined'
  }), /Missing mapping/)
  assert.deepEqual(catalog.snapshot(), initial)
  assert.ok(catalog.observe(event, resolve, (check) =>
    check.assertion === 'count' ? resolveCase(check) : undefined,
  ))
  assert.equal(catalog.snapshot().results.length, 1)
  assert.equal(catalog.snapshot().edges.length, 2)
})

test('a schema conflict preserves prior checks and pending run state', () => {
  const catalog = new Catalog()
  const source = (type, success) => ({
    ...input('east', [{ ...observed, success }]), facets: { schema: { fields: [{ name: 'id', type }] } },
  })
  assert.ok(catalog.observe({ ...current, eventType: 'START', inputs: [source('INT', false)] }, resolve, resolveCase))
  const saved = catalog.snapshot()
  assert.throws(() => catalog.observe({
    ...current, inputs: [source('VARCHAR', true)], eventTime: '2026-02-03T09:11:15Z',
  }, resolve, resolveCase), /Conflicting types/)
  assert.deepEqual(catalog.snapshot(), saved)
})

test('invalid test case paths leave a pending run available for a corrected retry', () => {
  const catalog = new Catalog()
  assert.ok(catalog.observe({ ...current, eventType: 'START', inputs: [] }, resolve))
  const before = catalog.snapshot()
  for (const invalid of ['.', '..', 'case.\ud800']) {
    assert.throws(() => catalog.observe(current, resolve, (check) =>
      check.assertion === 'count' ? invalid : resolveCase(check),
    ), /Invalid test result/)
    assert.deepEqual(catalog.snapshot(), before)
  }
  const restored = Catalog.restore(JSON.parse(JSON.stringify(before)))
  const name = qualified('lake', 'orders', '🛞 / ..')
  assert.ok(restored.observe(current, resolve, (check) =>
    check.assertion === 'count' ? name : resolveCase(check),
  ))
  assert.ok(restored.snapshot().results.some(({ result }) => result.fqn === name))
})


test('the conventional resolver quotes physical names and carries exact evidence and error details', () => {
  const cases = [
    { ...observed, name: 'checks.complete' },
    { ...observed, name: 'checks.unique', status: 'error', description: 'Rule unavailable' },
    { assertion: 'row.count', success: true, actual: '0' },
    { assertion: 'sample', status: 'skip', success: false },
  ]
  const event = { ...current, inputs: [input('São.Paulo', cases)] }
  const records = fromOpenLineageQuality(event, resolve)
  const table = 'warehouse."São.Paulo".raw."daily.moves"'
  assert.deepEqual(records.map(({ result }) => result.fqn), [
    table + '."move.id"."checks.complete"',
    table + '."move.id"."checks.unique"',
    table + '."row.count"',
  ])
  assert.deepEqual(records.map(({ result }) => result.testCaseStatus), ['Failed', 'Aborted', 'Success'])
  const evidence = Object.fromEntries(records[1].result.testResultValue.map(({ name, value }) => [name, value]))
  assert.equal(evidence.actual, '9007199254740993')
  assert.equal(evidence.description, 'Rule unavailable')
  const catalog = new Catalog()
  assert.equal(catalog.observe(event, resolve, lineageTestCase), true)
  const replay = Catalog.restore(JSON.parse(JSON.stringify(catalog.snapshot())))
  const skipped = {
    ...event, eventTime: '2026-02-04T00:00:00Z', run: { runId: 'empty-sample' },
    inputs: [input('São.Paulo', [{ ...cases[0], status: 'skip' }])],
  }
  assert.equal(replay.observe(skipped, resolve, lineageTestCase), true)
  assert.deepEqual(replay.snapshot().results, catalog.snapshot().results)
})

test('the standard resolver keeps schema-only observation opt-in and rejects ambiguous case names', () => {
  const catalog = new Catalog()
  assert.equal(catalog.observe(current, resolve), true)
  assert.deepEqual(catalog.snapshot().results, [])
  const event = { ...current, inputs: [input('east', [observed, observed])] }
  assert.throws(() => fromOpenLineageQuality(event, resolve), /Duplicate OpenMetadata test case/)
  assert.throws(() => lineageTestCase({ ...observed, table: 'db.orders', column: '' }), /Invalid entity name/)
})
