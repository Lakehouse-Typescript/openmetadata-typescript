import {
  fqn,
  qualified,
  segment,
  validateTable,
  type Column,
  type Dataset,
  type LineageField,
  type Edge,
  type Slice,
  type Table,
  type Quality,
} from './model.js'

export interface ContractProperty {
  name?: string
  physicalName?: string
  physicalType?: string
  logicalType?: string
  description?: string
  logicalTypeOptions?: { format?: string; timezone?: boolean }
  primaryKey?: boolean
  primaryKeyPosition?: number
  required?: boolean
  unique?: boolean
  properties?: readonly ContractProperty[]
  items?: ContractProperty
}
export interface Contract {
  schema?: readonly (ContractProperty & { name: string })[]
}

const typeNames: Record<string, string> = {
  LONG: 'BIGINT',
  INT64: 'BIGINT',
  INT8: 'BIGINT',
  INT4: 'INT',
  INT32: 'INT',
  INTEGER: 'INT',
  BOOL: 'BOOLEAN',
  BYTES: 'BYTES',
  UTF8: 'STRING',
  FLOAT64: 'DOUBLE',
  FLOAT32: 'FLOAT',
  FLOAT8: 'DOUBLE',
  TIMESTAMPTZ: 'TIMESTAMPZ',
  'TIMESTAMP WITH TIME ZONE': 'TIMESTAMPZ',
  'DOUBLE PRECISION': 'DOUBLE',
  'CHARACTER VARYING': 'VARCHAR',
  OBJECT: 'STRUCT',
  RECORD: 'STRUCT',
  LIST: 'ARRAY',
}
const simple = new Set([
  'TINYINT',
  'SMALLINT',
  'INT',
  'BIGINT',
  'BOOLEAN',
  'BINARY',
  'VARBINARY',
  'NUMBER',
  'FLOAT',
  'DOUBLE',
  'DECIMAL',
  'NUMERIC',
  'VARCHAR',
  'TEXT',
  'CHAR',
  'STRING',
  'TIMESTAMP',
  'TIMESTAMPZ',
  'DATETIME',
  'TIME',
  'DATE',
  'INTERVAL',
  'ARRAY',
  'MAP',
  'STRUCT',
  'JSON',
  'UUID',
  'GEOMETRY',
  'GEOGRAPHY',
  'BYTEA',
  'BLOB',
  'VARIANT',
])
export function sqlColumn(name: string, type: string, description?: string): Column {
  const display = type.trim()
  const raw = display.toUpperCase().replace(/\s+/g, ' ')
  const args = /^([A-Z ]+?)\s*\((\d+)(?:,\s*(\d+))?\)$/.exec(raw)
  const base = args?.[1] ?? raw
  let dataType = Object.hasOwn(typeNames, base) ? typeNames[base]! : simple.has(base) ? base : 'UNKNOWN'
  if (!args && ['VARCHAR', 'CHAR'].includes(dataType)) dataType = 'STRING'
  if (!args && ['BINARY', 'VARBINARY'].includes(dataType)) dataType = 'BYTES'
  return {
    name,
    dataType,
    ...(dataType === 'ARRAY' && { arrayDataType: 'UNKNOWN' }),
    ...(dataType === 'STRUCT' && { children: [] }),
    ...(display && { dataTypeDisplay: display }),
    ...(description && { description }),
    ...(args &&
      ['CHAR', 'VARCHAR', 'BINARY', 'VARBINARY'].includes(dataType) && { dataLength: Number(args[2]) }),
    ...(args &&
      ['NUMERIC', 'DECIMAL'].includes(dataType) && {
        precision: Number(args[2]),
        scale: Number(args[3] ?? 0),
      }),
  }
}
function contractColumn(p: ContractProperty): Column {
  const name = p.physicalName ?? p.name
  if (!name) throw new Error('Expected a named contract field')
  const type = p.logicalType
  const format = p.logicalTypeOptions?.format
  const dbType =
    p.physicalType ??
    (type === 'integer'
      ? ['i8', 'i16', 'i32', 'u8', 'u16'].includes(format ?? '')
        ? 'INT'
        : format === 'u64'
          ? 'DECIMAL(20,0)'
          : 'BIGINT'
      : type === 'timestamp' && p.logicalTypeOptions?.timezone
        ? 'TIMESTAMPZ'
        : type === 'number'
          ? 'DOUBLE'
          : (type ?? (p.properties ? 'STRUCT' : 'UNKNOWN')))
  const column = sqlColumn(name, dbType, p.description)
  if (p.required || p.primaryKey) column.constraint = p.unique ? 'NOT_NULL_UNIQUE' : 'NOT_NULL'
  else if (p.unique) column.constraint = 'UNIQUE'
  if (p.properties) column.children = p.properties.map(contractColumn)
  if (p.items) {
    const child = contractColumn({ ...p.items, name: 'item' })
    column.arrayDataType = child.dataType
    if (child.children) column.children = child.children
  }
  return column
}

export function fromContract(contract: Contract, databaseSchema: string): Slice {
  if (!contract.schema?.length) throw new Error('Expected a contract with schema objects')
  const tables = contract.schema.map((obj) => {
    const properties = obj.properties ?? []
    const keys = properties
      .filter((p) => p.primaryKey)
      .sort(
        (a, b) =>
          (a.primaryKeyPosition && a.primaryKeyPosition > 0 ? a.primaryKeyPosition : Infinity) -
          (b.primaryKeyPosition && b.primaryKeyPosition > 0 ? b.primaryKeyPosition : Infinity),
      )
      .map((p) => p.physicalName ?? p.name!)
    const table: Table = {
      databaseSchema,
      name: obj.physicalName ?? obj.name,
      columns: properties.map(contractColumn),
      ...(obj.description && { description: obj.description }),
    }
    if (keys.length) table.tableConstraints = [{ constraintType: 'PRIMARY_KEY', columns: keys }]
    validateTable(table)
    return table
  })
  return { tables, edges: [] }
}

export interface DbtNode {
  resource_type: string
  alias?: string
  identifier?: string
  name: string
  database?: string | null
  schema?: string
  description?: string
  columns?: Record<string, { name?: string; data_type?: string | null; description?: string }>
  config?: { materialized?: string; enabled?: boolean }
  depends_on?: { nodes?: readonly string[] }
  compiled_code?: string
}
export interface DbtManifest {
  nodes: Readonly<Record<string, DbtNode>>
  sources?: Readonly<Record<string, DbtNode>>
}
export interface DbtOptions {
  service: string
  database?: string
  schema?: string
}
export function fromDbt(
  manifest: DbtManifest,
  options: DbtOptions,
): Slice {
  const nodes = new Map<string, { table: Table; node: DbtNode }>()
  for (const [key, node] of Object.entries({ ...manifest.sources, ...manifest.nodes })) {
    if (
      !['model', 'source', 'seed', 'snapshot'].includes(node.resource_type) ||
      node.config?.enabled === false ||
      node.config?.materialized === 'ephemeral'
    )
      continue
    const materialization = node.config?.materialized
    const table: Table = {
      databaseSchema: qualified(
        options.service,
        node.database ?? options.database ?? '',
        node.schema ?? options.schema ?? '',
      ),
      name: node.alias || node.identifier || node.name,
      tableType:
        materialization === 'view'
          ? 'View'
          : materialization === 'materialized_view'
            ? 'MaterializedView'
            : 'Regular',
      columns: Object.entries(node.columns ?? {}).map(([name, c]) =>
        sqlColumn(c.name ?? name, c.data_type ?? '', c.description),
      ),
      ...(node.description && { description: node.description }),
    }
    validateTable(table)
    nodes.set(key, { table, node })
  }
  const edges: Edge[] = []
  for (const { table, node } of nodes.values()) {
    const seen = new Set<string>()
    const visit = (id: string) => {
      if (seen.has(id)) return
      seen.add(id)
      const parent = nodes.get(id)
      if (parent) {
        if (fqn(parent.table) !== fqn(table))
          edges.push({
            from: fqn(parent.table),
            to: fqn(table),
            source: 'DbtLineage',
            ...(node.compiled_code && { sqlQuery: node.compiled_code }),
          })
      } else if (
        Object.hasOwn(manifest.nodes, id) &&
        manifest.nodes[id]?.config?.materialized === 'ephemeral'
      )
        manifest.nodes[id]?.depends_on?.nodes?.forEach(visit)
    }
    node.depends_on?.nodes?.forEach(visit)
  }
  return { tables: Array.from(nodes.values(), (n) => n.table), edges }
}

export interface LineageEvent {
  run: { runId: string }
  eventTime: string
  eventType: string
  inputs?: readonly Dataset[]
  outputs?: readonly Dataset[]
}
export type ResolveDataset = (
  dataset: Pick<Dataset, 'namespace' | 'name'>,
) => Pick<Table, 'databaseSchema' | 'name'>
function lineageColumn(field: LineageField): Column {
  const col = sqlColumn(field.name, field.type ?? (field.fields ? 'STRUCT' : ''), field.description)
  if (field.fields) col.children = field.fields.map(lineageColumn)
  return col
}
export function fromOpenLineage(event: LineageEvent, resolve: ResolveDataset): Slice {
  const tables = new Map<string, Table>()
  const edges: Edge[] = []
  const inputs = event.inputs ?? [],
    outputs = event.outputs ?? []
  for (const dataset of [...inputs, ...outputs]) {
    const loc = resolve(dataset)
    const columns = dataset.facets?.schema?.fields?.map(lineageColumn) ?? []
    const table = { databaseSchema: loc.databaseSchema, name: loc.name, columns }
    validateTable(table)
    const name = fqn(table)
    if (!tables.has(name) || columns.length) tables.set(name, table)
  }
  for (const output of outputs) {
    const to = fqn(resolve(output))
    for (const input of inputs) {
      const from = fqn(resolve(input))
      if (from === to) continue
      const columns: NonNullable<Edge['columns']> = []
      for (const [key, details] of Object.entries(output.facets?.columnLineage?.fields ?? {})) {
        const selected = details.inputFields.filter(
          (f) => f.namespace === input.namespace && f.name === input.name,
        )
        if (selected.length)
          columns.push({
            fromColumns: [...new Set(selected.map((f) => from + '.' + segment(f.field)))],
            toColumn: to + '.' + segment(key),
          })
      }
      edges.push({ from, to, source: 'OpenLineage', ...(columns.length && { columns }) })
    }
  }
  return { tables: [...tables.values()], edges }
}

export interface Validation {
  success: boolean
  meta: { expectation_suite_name: string; row_count: number }
  statistics: {
    evaluated_expectations: number
    successful_expectations: number
    unsuccessful_expectations: number
  }
  results?: readonly { exception_info?: { raised_exception: boolean } }[]
}
export function fromExpectations(validation: Validation, testCaseFqn: string, timestamp: number): Quality {
  const { meta, statistics: s } = validation
  const counts = [
    meta.row_count,
    s.evaluated_expectations,
    s.successful_expectations,
    s.unsuccessful_expectations,
  ]
  if (
    !testCaseFqn.trim() ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0 ||
    !counts.every((x) => Number.isSafeInteger(x) && x >= 0) ||
    s.successful_expectations + s.unsuccessful_expectations !== s.evaluated_expectations ||
    validation.success !== (s.unsuccessful_expectations === 0)
  )
    throw new TypeError('Inconsistent validation result')
  const aborted = validation.results?.some((r) => r.exception_info?.raised_exception)
  return {
    fqn: testCaseFqn,
    timestamp,
    testCaseStatus: aborted ? 'Aborted' : validation.success ? 'Success' : 'Failed',
    result:
      meta.expectation_suite_name +
      ' passed ' +
      s.successful_expectations +
      ' of ' +
      s.evaluated_expectations +
      ' checks',
    testResultValue: [
      { name: 'rowCount', value: String(meta.row_count) },
      { name: 'passedChecks', value: String(s.successful_expectations) },
      { name: 'failedChecks', value: String(s.unsuccessful_expectations) },
    ],
  }
}
