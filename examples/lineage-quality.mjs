import assert from 'node:assert/strict'
import { createDatasetLineage, createRunEvent } from 'openlineage'
import { Catalog, qualified } from 'openmetadata-typescript'

const producer = 'https://example.org/bike-checks'
const namespace = 'city-bikes'
const resolve = ({ name }) => ({ databaseSchema: qualified('warehouse', 'bikes', 'raw'), name })
const testCase = ({ table, column, assertion }) => table + '.' + qualified(column, assertion)

function checked(runId, eventTime, version, success) {
  const datasets = createDatasetLineage({
    producer,
    inputs: {
      moves: {
        namespace,
        name: 'daily.moves',
        version,
        rowCount: 11707,
        fields: [{ name: 'move_id', type: 'BIGINT' }],
        quality: { assertions: [{ column: 'move_id', assertion: 'unique', success, severity: 'warn' }] },
      },
    },
    outputs: [{
      namespace,
      name: 'arrivals',
      fields: [{ name: 'move_id', type: 'BIGINT', inputFields: [{ input: 'moves', field: 'move_id' }] }],
    }],
  })
  return createRunEvent({
    producer, eventTime, eventType: 'COMPLETE', run: { runId },
    job: { namespace, name: 'publish-arrivals' }, ...datasets,
  })
}

const catalog = new Catalog()
const latest = checked('a9ca8a90-f91c-471f-a391-6305096dd301', '2026-03-01T07:15:00Z', '9007199254740993', false)
const earlier = checked('a9ca8a90-f91c-471f-a391-6305096dd302', '2026-03-01T07:00:00Z', '9007199254740992', true)
assert.equal(catalog.observe(latest, resolve, testCase), true)
const restored = Catalog.restore(JSON.parse(JSON.stringify(catalog.snapshot())))
assert.equal(restored.observe(earlier, resolve, testCase), true)
const [{ table, result }] = restored.snapshot().results
const version = result.testResultValue.find((item) => item.name === 'datasetVersion').value
assert.equal(version, '9007199254740993')
assert.equal(result.testCaseStatus, 'Failed')
const [edge] = restored.lineage(table, 'downstream')
console.log(result.testCaseStatus, result.fqn, 'at version', version)
console.log('Downstream', edge.to)
