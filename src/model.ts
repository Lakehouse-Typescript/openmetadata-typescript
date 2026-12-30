/** OpenMetadata table creation fields used by the connectors. */
export interface Column {
  name: string
  dataType: string
  description?: string
  dataTypeDisplay?: string
  dataLength?: number
  scale?: number
  precision?: number
  constraint?: 'NULL' | 'NOT_NULL' | 'PRIMARY_KEY' | 'UNIQUE' | 'NOT_NULL_UNIQUE'
  children?: Column[]
  arrayDataType?: string
}
export interface Table {
  name: string
  databaseSchema: string
  columns: Column[]
  description?: string
  displayName?: string
  tableType?: 'Regular' | 'View' | 'MaterializedView' | 'Iceberg' | 'DeltaLake' | 'External'
  tableConstraints?: { constraintType: 'PRIMARY_KEY' | 'UNIQUE'; columns: string[] }[]
}
export interface TableEntity {
  id: string
  name: string
  fullyQualifiedName: string
  columns: Column[]
  description?: string
}
export interface Edge {
  from: string
  to: string
  source: 'OpenLineage' | 'DbtLineage' | 'Manual'
  columns?: { fromColumns: string[]; toColumn: string }[]
  sqlQuery?: string
}
export interface Quality {
  fqn: string
  timestamp: number
  testCaseStatus: 'Success' | 'Failed' | 'Aborted'
  result: string
  testResultValue: { name: string; value: string }[]
  passedRows?: number
  failedRows?: number
}
export interface Slice {
  tables: Table[]
  edges: Edge[]
}
export interface LineageField {
  name: string
  type?: string
  description?: string
  fields?: readonly LineageField[]
}
export interface LineageAssertion {
  assertion: string
  success: boolean
  name?: string
  column?: string
  status?: string
  severity?: string
  description?: string
  expected?: string
  actual?: string
  params?: Readonly<Record<string, unknown>>
}
export interface Dataset {
  namespace: string
  name: string
  facets?: {
    version?: { datasetVersion: string }
    schema?: { fields?: readonly LineageField[] }
    columnLineage?: {
      fields?: Readonly<
        Record<string, { inputFields: readonly { namespace: string; name: string; field: string }[] }>
      >
    }
  }
  inputFacets?: {
    dataQualityAssertions?: { assertions: readonly LineageAssertion[] }
    dataQualityMetrics?: { rowCount?: number }
    inputStatistics?: { rowCount?: number }
  }
}
export interface Snapshot extends Slice {
  results: { table: string; result: Quality }[]
  runs: {
    runId: string
    eventTime: string
    eventType: string
    outputs: string[]
    pending?: { inputs: Dataset[]; outputs: Dataset[] }
  }[]
}

export function segment(value: string): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    !value.isWellFormed() ||
    [...value].length > 256 ||
    /[">\u0000-\u001f]|::/.test(value)
  )
    throw new TypeError('Invalid entity name: ' + JSON.stringify(value))
  return value.includes('.') ? '"' + value + '"' : value
}
export function qualified(...names: string[]): string {
  return names.map(segment).join('.')
}
export function fqn(table: Pick<Table, 'databaseSchema' | 'name'>): string {
  if (!table.databaseSchema?.trim()) throw new TypeError('Expected a database schema')
  const value = table.databaseSchema + '.' + segment(table.name)
  if (!value.isWellFormed() || [...value].length > 3072) throw new RangeError('Invalid qualified name')
  return value
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export function validateEdge(edge: Edge) {
  if (
    !['OpenLineage', 'DbtLineage', 'Manual'].includes(edge.source) ||
    !edge.from ||
    !edge.to ||
    edge.from === edge.to
  )
    throw new Error('Expected distinct lineage endpoints and a valid source')
  for (const c of edge.columns ?? []) {
    if (
      !c.fromColumns.length ||
      !c.fromColumns.every((name) => name.startsWith(edge.from + '.')) ||
      !c.toColumn.startsWith(edge.to + '.')
    )
      throw new Error('Column lineage must belong to its endpoints')
  }
}
export function validateQuality(result: Quality) {
  if (
    typeof result.fqn !== 'string' ||
    !result.fqn.trim() ||
    result.fqn === '.' ||
    result.fqn === '..' ||
    !result.fqn.isWellFormed() ||
    !Number.isSafeInteger(result.timestamp) ||
    result.timestamp < 0 ||
    !['Success', 'Failed', 'Aborted'].includes(result.testCaseStatus) ||
    !Array.isArray(result.testResultValue) ||
    result.testResultValue.some((m) => !m.name?.trim() || typeof m.value !== 'string') ||
    [result.passedRows, result.failedRows].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
  )
    throw new Error('Invalid test result')
}
export function lineageBody(edge: Edge, from: string, to: string) {
  validateEdge(edge)
  if (!uuid.test(from) || !uuid.test(to) || from.toLowerCase() === to.toLowerCase())
    throw new Error('Expected two distinct table IDs')
  return {
    edge: {
      fromEntity: { id: from, type: 'table' },
      toEntity: { id: to, type: 'table' },
      lineageDetails: {
        source: edge.source,
        ...(edge.sqlQuery && { sqlQuery: edge.sqlQuery }),
        ...(edge.columns?.length && { columnsLineage: edge.columns }),
      },
    },
  }
}
export function validateTable(table: Table) {
  fqn(table)
  function columns(fields: Column[]) {
    if (!Array.isArray(fields)) throw new TypeError('Expected a column list')
    const seen = new Set<string>()
    for (const col of fields) {
      segment(col.name)
      if (!col.dataType?.trim()) throw new TypeError('Expected a data type for ' + col.name)
      if (
        ['CHAR', 'VARCHAR', 'BINARY', 'VARBINARY'].includes(col.dataType) &&
        (!Number.isSafeInteger(col.dataLength) || col.dataLength! < 1)
      )
        throw new Error('Expected a positive length for ' + col.name)
      if (col.dataType === 'ARRAY' && !col.arrayDataType)
        throw new Error('Expected an array element type for ' + col.name)
      if (col.dataType === 'STRUCT' && !col.children)
        throw new Error('Expected struct children for ' + col.name)
      if (
        (col.precision !== undefined && (!Number.isSafeInteger(col.precision) || col.precision < 1)) ||
        (col.scale !== undefined &&
          (!Number.isSafeInteger(col.scale) || col.precision === undefined || col.scale > col.precision))
      )
        throw new Error('Invalid precision or scale for ' + col.name)
      if (seen.has(col.name)) throw new Error('Duplicate column ' + col.name)
      seen.add(col.name)
      if (col.children) columns(col.children)
    }
    return seen
  }
  const fields = columns(table.columns)
  const primaryKeys =
    table.columns.filter((c) => c.constraint === 'PRIMARY_KEY').length +
    (table.tableConstraints ?? []).filter((c) => c.constraintType === 'PRIMARY_KEY').length
  if (primaryKeys > 1) throw new Error('Choose one primary key definition')
  for (const c of table.tableConstraints ?? []) {
    if (
      !c.columns.length ||
      new Set(c.columns).size !== c.columns.length ||
      c.columns.some((k) => !fields.has(k))
    )
      throw new Error('Invalid constraint columns on ' + table.name)
  }
}
