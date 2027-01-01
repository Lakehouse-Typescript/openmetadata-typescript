import {
  type Dataset,
  type Edge,
  type Quality,
  type Slice,
  type Snapshot,
  type Table,
  fqn,
  validateEdge,
  validateQuality,
  validateTable,
} from './model.js'
import { type LineageEvent, type ResolveDataset, fromOpenLineage } from './connectors.js'
import { fromOpenLineageQuality, type ResolveTestCase } from './quality.js'
import { compareTime, lineageTime, newerResult } from './lineage-time.js'

const stages = new Set(['START', 'RUNNING', 'OTHER', 'COMPLETE', 'FAIL', 'ABORT'])
const terminal = new Set(['COMPLETE', 'FAIL', 'ABORT'])
export type Run = Snapshot['runs'][number]

function merge(previous: Table, incoming: Table): Table {
  const fields = new Map(previous.columns.map((column) => [column.name, column]))
  for (const col of incoming.columns) {
    const prior = fields.get(col.name)
    if (!prior) {
      fields.set(col.name, col)
      continue
    }
    if (prior.dataType !== 'UNKNOWN' && col.dataType !== 'UNKNOWN' && prior.dataType !== col.dataType)
      throw new Error(
        'Conflicting types for ' +
          fqn(incoming) +
          '.' +
          col.name +
          ' (' +
          prior.dataType +
          ' and ' +
          col.dataType +
          ')',
      )
    const merged = col.dataType === 'UNKNOWN' ? { ...col, ...prior } : { ...prior, ...col }
    if (prior.children?.length && !col.children?.length) merged.children = prior.children
    if (prior.arrayDataType && col.arrayDataType === 'UNKNOWN') merged.arrayDataType = prior.arrayDataType
    fields.set(col.name, merged)
  }
  return { ...previous, ...incoming, columns: [...fields.values()] }
}

function datasets(saved: Dataset[] = [], current: readonly Dataset[] = []): Dataset[] {
  const entries = new Map<string, Dataset>()
  for (const { namespace, name, facets } of [...saved, ...current]) {
    const key = JSON.stringify([namespace, name])
    const prev = entries.get(key)
    const dataset: Dataset = { namespace, name }
    // Retain just the facets that establish schema and column dependencies.
    const schema = facets?.schema ?? prev?.facets?.schema
    const columnLineage = facets?.columnLineage ?? prev?.facets?.columnLineage
    if (schema || columnLineage)
      dataset.facets = { ...(schema && { schema }), ...(columnLineage && { columnLineage }) }
    entries.set(key, dataset)
  }
  return [...entries.values()]
}
function link(index: Map<string, string[]>, table: string, key: string) {
  const keys = index.get(table)
  if (keys) {
    keys.push(key)
  } else {
    index.set(table, [key])
  }
}

// Reuse one physical destination for the schema, lineage and quality of each dataset.
function perEvent(resolve: ResolveDataset): ResolveDataset {
  const tables = new Map<string, ReturnType<ResolveDataset>>()
  return (dataset) => {
    const key = JSON.stringify([dataset.namespace, dataset.name])
    let table = tables.get(key)
    if (!table) {
      const { databaseSchema, name } = resolve(dataset)
      table = { databaseSchema, name }
      tables.set(key, table)
    }
    return table
  }
}

export interface SearchOptions {
  status?: Quality['testCaseStatus']
  column?: string
  limit?: number
}

/** In-memory catalog. Snapshot methods use JSON-compatible values for persistence. */
export class Catalog {
  readonly #tables = new Map<string, Table>()
  readonly #edges = new Map<string, Edge>()
  readonly #indexes = new Map<'from' | 'to', Map<string, string[]>>()
  readonly #runs = new Map<string, Run>()
  readonly #checks = new Map<string, Map<string, Quality>>()
  readonly #terms = new Map<string, string>()

  static restore(snapshot: Snapshot) {
    const catalog = new Catalog().add(snapshot)
    for (const { table, result } of snapshot.results) catalog.record(table, result)
    for (const run of snapshot.runs) {
      if (
        !run.runId ||
        catalog.#runs.has(run.runId) ||
        !stages.has(run.eventType) ||
        !Number.isFinite(lineageTime(run.eventTime).timestamp) ||
        run.outputs.some((name) => !catalog.#tables.has(name))
      )
        throw new Error('Invalid saved run')
      catalog.#runs.set(run.runId, structuredClone(run))
    }
    return catalog
  }
  snapshot(): Snapshot {
    return structuredClone({
      tables: Array.from(this.#tables.values()),
      edges: Array.from(this.#edges.values()),
      results: Array.from(this.#checks, ([table, map]) =>
        [...map.values()].map((result) => ({ table, result })),
      ).flat(),
      runs: Array.from(this.#runs.values()),
    })
  }
  get size() {
    return this.#tables.size
  }
  get(name: string): Table | undefined {
    return structuredClone(this.#tables.get(name))
  }
  run(id: string): Run | undefined {
    return structuredClone(this.#runs.get(id))
  }

  /** Stage the entire import before applying it, including dependency checks. */
  add(slice: Slice): this {
    const pending = new Map<string, Table>()
    const links = new Map<string, Edge>()
    for (const entry of slice.tables) {
      const incoming = structuredClone(entry)
      validateTable(incoming)
      const name = fqn(incoming)
      const prev = pending.get(name) ?? this.#tables.get(name)
      const table = prev ? merge(prev, incoming) : incoming
      validateTable(table)
      pending.set(name, table)
    }
    for (const input of slice.edges) {
      const edge = structuredClone(input)
      for (const name of [edge.from, edge.to])
        if (!pending.has(name) && !this.#tables.has(name)) throw new Error('Unknown lineage endpoint ' + name)
      validateEdge(edge)
      const key = JSON.stringify([edge.from, edge.to])
      const prev = links.get(key) ?? this.#edges.get(key)
      links.set(key, { ...prev, ...edge })
    }
    for (const [name, table] of pending) {
      this.#tables.set(name, table)
      this.#terms.set(
        name,
        [name, table.description, ...table.columns.flatMap((c) => [c.name, c.description, c.dataType])]
          .join(' ')
          .toLowerCase(),
      )
    }
    // Keep one edge per pair. Both indexes see merged SQL and column details in insertion order.
    for (const [key, edge] of links) {
      if (this.#indexes.size && !this.#edges.has(key)) {
        for (const [endpoint, index] of this.#indexes) {
          link(index, edge[endpoint], key)
        }
      }
      this.#edges.set(key, edge)
    }
    return this
  }

  /** Accept a run event and optionally record its input quality checks in the same update. */
  observe(event: LineageEvent, resolve: ResolveDataset, resolveCase?: ResolveTestCase): boolean {
    const {
      run: { runId },
      eventType,
      eventTime,
    } = event
    const instant = lineageTime(eventTime)
    if (!runId || !Number.isFinite(instant.timestamp) || !stages.has(eventType)) {
      throw new Error('Invalid lineage event')
    }
    const prev = this.#runs.get(runId)
    if (prev) {
      const order = compareTime(instant, lineageTime(prev.eventTime))
      if (
        terminal.has(prev.eventType) ||
        (prev.eventType === 'RUNNING' && eventType === 'START') ||
        order < 0 ||
        (order === 0 && prev.eventType === eventType)
      ) {
        return false
      }
    }
    const pending = {
      inputs: datasets(prev?.pending?.inputs, event.inputs),
      outputs: datasets(prev?.pending?.outputs, event.outputs),
    }
    const locate = resolveCase ? perEvent(resolve) : resolve
    const outputs = pending.outputs.map((d) => fqn(locate(d)))
    const slice = fromOpenLineage({ ...event, ...pending }, locate)
    // Only this event carries the original assertion timestamps. Validate before committing the slice.
    const checks = resolveCase ? fromOpenLineageQuality(event, locate, resolveCase) : []
    const run = {
      runId,
      eventType,
      eventTime,
      outputs,
      ...(!terminal.has(eventType) && { pending: structuredClone(pending) }),
    }
    // Only successful runs establish new dependencies.
    this.add(eventType === 'COMPLETE' ? slice : { tables: slice.tables, edges: [] })
    for (const { table, result } of checks) {
      this.record(table, result)
    }
    this.#runs.set(runId, run)
    return true
  }

  record(table: string, result: Quality): boolean {
    if (!this.#tables.has(table)) throw new Error('Unknown table ' + table)
    validateQuality(result)
    const checks = this.#checks.get(table) ?? new Map<string, Quality>()
    const prior = checks.get(result.fqn)
    if (prior && !newerResult(result, prior)) {
      return false
    }
    checks.set(result.fqn, structuredClone(result))
    this.#checks.set(table, checks)
    return true
  }

  search(query: string, options: SearchOptions = {}): Table[] {
    const { limit = 100, status, column } = options
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid search limit')
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    const results: Table[] = []
    for (const [name, table] of this.#tables) {
      if (results.length >= limit) break
      if (!terms.every((term) => this.#terms.get(name)!.includes(term))) continue
      if (column && !table.columns.some((c) => c.name === column)) continue
      if (
        status &&
        ![...(this.#checks.get(name)?.values() ?? [])].some((check) => check.testCaseStatus === status)
      )
        continue
      results.push(structuredClone(table))
    }
    return results
  }

  lineage(name: string, direction: 'upstream' | 'downstream' = 'upstream', depth = 1): Edge[] {
    if (!this.#tables.has(name)) throw new Error('Unknown table ' + name)
    if (!Number.isSafeInteger(depth) || depth < 0) throw new RangeError('Invalid lineage depth')
    if (!depth) {
      return []
    }
    const upstream = direction === 'upstream'
    const endpoint = upstream ? 'to' : 'from'
    let adjacency = this.#indexes.get(endpoint)
    if (!adjacency) {
      adjacency = new Map<string, string[]>()
      for (const [key, edge] of this.#edges) {
        link(adjacency, edge[endpoint], key)
      }
      this.#indexes.set(endpoint, adjacency)
    }
    let frontier = [name]
    const visited = new Set(frontier)
    const result: Edge[] = []
    for (let i = 0; i < depth && frontier.length; i++) {
      const next: string[] = []
      for (const entry of frontier) {
        for (const key of adjacency.get(entry) ?? []) {
          const edge = this.#edges.get(key)!
          result.push(edge)
          const other = upstream ? edge.from : edge.to
          if (!visited.has(other)) {
            visited.add(other)
            next.push(other)
          }
        }
      }
      frontier = next
    }
    return structuredClone(result)
  }
}
