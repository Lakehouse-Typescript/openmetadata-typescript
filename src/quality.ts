import { lineageTime } from './lineage-time.js'
import type { LineageEvent, ResolveDataset } from './connectors.js'
import { fqn, qualified, validateQuality, type LineageAssertion, type Quality, type Snapshot } from './model.js'

/** Map an assertion to an existing test case. Return undefined to leave it out. */
export type ResolveTestCase = (check: Readonly<LineageAssertion & { table: string }>) => string | undefined

/** Use the physical table, optional column and assertion name as the test case FQN. */
export function lineageTestCase(
  { table, name, assertion, column }: Readonly<LineageAssertion & { table: string }>,
): string {
  const test = name || assertion
  return table + '.' + (column === undefined ? qualified(test) : qualified(column, test))
}

function outcome(check: LineageAssertion) {
  if (!check.assertion?.trim() || typeof check.success !== 'boolean') {
    throw new TypeError('Invalid OpenLineage assertion')
  }
  const status = check.status ?? (check.success ? 'pass' : 'fail')
  switch (status) {
    case 'pass':
      return { status, testCaseStatus: 'Success' } as const
    case 'fail':
      return { status, testCaseStatus: 'Failed' } as const
    case 'error':
      return { status, testCaseStatus: 'Aborted' } as const
    case 'skip':
      return undefined
    default:
      throw new TypeError('Unknown OpenLineage assertion status ' + status)
  }
}

function odcsIdentifiers(params: LineageAssertion['params']) {
  return {
    odcsRuleId: typeof params?.odcsRuleId === 'string' ? params.odcsRuleId : undefined,
    odcsPath: typeof params?.odcsPath === 'string' ? params.odcsPath : undefined,
  }
}

/** Map executed input assertions to catalog records at their original event time. */
export function fromOpenLineageQuality(
  event: LineageEvent,
  resolve: ResolveDataset,
  resolveCase: ResolveTestCase = lineageTestCase,
): Snapshot['results'] {
  const { timestamp } = lineageTime(event.eventTime)
  const { runId } = event.run
  if (!runId?.trim() || !Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new TypeError('Invalid OpenLineage run or event time')
  }
  const records: Snapshot['results'] = []
  const seen = new Set<string>()
  for (const dataset of event.inputs ?? []) {
    const input = dataset.inputFacets
    const facet = input?.dataQualityAssertions
    if (!facet) {
      continue
    }
    const table = fqn(resolve(dataset))
    const datasetVersion = dataset.facets?.version?.datasetVersion
    const rows = input.dataQualityMetrics?.rowCount ?? input.inputStatistics?.rowCount
    if (rows !== undefined && (!Number.isSafeInteger(rows) || rows < 0)) {
      throw new TypeError('Invalid OpenLineage row count for ' + table)
    }
    for (const check of facet.assertions) {
      const state = outcome(check)
      if (!state) {
        continue
      }
      const id = resolveCase({ ...check, table })
      if (id === undefined) {
        continue
      }
      if (seen.has(id)) {
        throw new Error('Duplicate OpenMetadata test case ' + id)
      }
      seen.add(id)
      const { assertion, name, column, severity, description, expected, actual, params } = check
      const metrics = {
        runId, openLineageEventTime: event.eventTime, datasetVersion,
        rowCount: rows?.toString(), assertion, name, column,
        status: state.status, severity, description, expected, actual,
        ...odcsIdentifiers(params),
      }
      const result: Quality = {
        fqn: id,
        timestamp,
        testCaseStatus: state.testCaseStatus,
        result: (name || assertion) + ' (' + state.status + ')',
        testResultValue: Object.entries(metrics).flatMap(([name, value]) =>
          value === undefined ? [] : [{ name, value }],
        ),
      }
      validateQuality(result)
      records.push({ table, result })
    }
  }
  return records
}
