import {
  fqn,
  lineageBody,
  validateQuality,
  validateTable,
  type Edge,
  type Quality,
  type Snapshot,
  type Table,
  type TableEntity,
} from './model.js'
import { Catalog } from './catalog.js'

export interface ClientOptions {
  baseUrl: string
  token?: string
  fetch?: typeof fetch
  signal?: AbortSignal
}
export interface PageOptions {
  databaseSchema?: string
  fields?: readonly string[]
  limit?: number
  after?: string
  signal?: AbortSignal
}
export class MetadataError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    detail: string,
  ) {
    super('OpenMetadata ' + status + ' on ' + path + (detail ? ' (' + detail + ')' : ''))
    this.name = 'MetadataError'
  }
}

function pathPart(text: string) {
  if (!text.trim() || text === '.' || text === '..') throw new Error('Expected an entity name')
  return encodeURIComponent(text)
}

function validateResultTimestamp(result: Quality) {
  // OpenMetadata's RestUtil.validateTimestampMilliseconds checks the digit count.
  if (result.timestamp < 100_000_000_000) {
    throw new RangeError('Expected at least 12 digits of epoch milliseconds for ' + result.fqn)
  }
}

export interface ResultOptions {
  /** On a result conflict, confirm an exact match in history before continuing. */
  verifyExisting?: boolean
}

export interface SyncOptions extends ResultOptions {
  includeResults?: boolean
  /** Maximum active requests per phase. Defaults to one. */
  concurrency?: number
}

async function publish<T>(items: T[], limit: number, send: (item: T) => Promise<void>) {
  let next = 0
  let failure: { reason: unknown } | undefined
  async function worker() {
    while (!failure && next < items.length) {
      const item = items[next++]!
      try {
        await send(item)
      } catch (reason) {
        failure ??= { reason }
      }
    }
  }
  // Finish requests already sent before reporting the first error to a caller that may retry.
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker))
  if (failure) {
    throw failure.reason
  }
}

type StoredResult = Omit<Quality, 'fqn'> & { testCaseFQN: string }

// Compare JSON values independently of object field order. Arrays retain their order.
function canonical(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return item
    }
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, Reflect.get(item, key)]))
  })
}

function matchesResult(expected: Quality, history: { data: StoredResult[] } | undefined): boolean {
  if (!Array.isArray(history?.data)) {
    return false
  }
  const atTime = history.data.filter((row) => row?.timestamp === expected.timestamp)
  const [saved] = atTime
  if (
    atTime.length !== 1 ||
    saved?.testCaseFQN !== expected.fqn ||
    saved.passedRows !== expected.passedRows ||
    saved.failedRows !== expected.failedRows ||
    !Array.isArray(saved.testResultValue) ||
    saved.testResultValue.length !== expected.testResultValue.length
  ) {
    return false
  }
  // Consumers may submit fields beyond Quality, such as bounds or error details.
  // Ignore server-generated fields and verify every value sent in the request.
  for (const [field, value] of Object.entries(expected)) {
    if (field === 'fqn' || field === 'testResultValue') {
      continue
    }
    if (!Object.hasOwn(saved, field) || canonical(Reflect.get(saved, field)) !== canonical(value)) {
      return false
    }
  }
  // The API can reorder duplicate metrics and their properties, including predictedValue.
  const actual = saved.testResultValue.map(canonical).sort()
  return expected.testResultValue.map(canonical).sort().every((key, index) => key === actual[index])
}

export class OpenMetadataClient {
  readonly #root: string
  readonly #fetch: typeof fetch
  readonly #headers: Headers
  readonly #signal: AbortSignal | undefined
  constructor({ baseUrl, token, fetch: transport = globalThis.fetch, signal }: ClientOptions) {
    const url = new URL(baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash || url.username || url.password)
      throw new Error('Use an HTTP or HTTPS API base URL')
    this.#root = url.href.replace(/\/+$/, '')
    this.#fetch = transport
    this.#signal = signal
    this.#headers = new Headers({ accept: 'application/json' })
    if (token) this.#headers.set('authorization', 'Bearer ' + token)
  }
  async #request<T>(method: string, path: string, data?: unknown, signal?: AbortSignal): Promise<T> {
    const headers = new Headers(this.#headers)
    const cancellation =
      signal && this.#signal ? AbortSignal.any([signal, this.#signal]) : (signal ?? this.#signal)
    cancellation?.throwIfAborted()
    if (data !== undefined) headers.set('content-type', 'application/json')
    const res = await this.#fetch(this.#root + path, {
      method,
      headers,
      ...(cancellation && { signal: cancellation }),
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    })
    const text = await res.text()
    if (!res.ok) {
      let detail = res.statusText
      try {
        const parsed = JSON.parse(text)
        if (typeof parsed.message === 'string') detail = parsed.message
      } catch {}
      throw new MetadataError(res.status, path, detail)
    }
    return (text ? JSON.parse(text) : undefined) as T
  }
  async *tables(options: PageOptions = {}): AsyncGenerator<TableEntity> {
    const { limit = 100, fields, databaseSchema, signal } = options
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000000)
      throw new RangeError('Expected a page size from 1 to 1000000')
    const params = new URLSearchParams({ limit: String(limit) })
    if (fields?.length) params.set('fields', fields.join(','))
    if (databaseSchema) params.set('databaseSchema', databaseSchema)
    const seen = new Set<string>()
    let after = options.after
    while (true) {
      if (after) {
        if (seen.has(after)) throw new Error('Repeated OpenMetadata pagination cursor')
        seen.add(after)
        params.set('after', after)
      }
      const page = await this.#request<{ data: TableEntity[]; paging?: { after?: string } }>(
        'GET',
        '/tables?' + params,
        undefined,
        signal,
      )
      if (!Array.isArray(page?.data)) throw new Error('Expected a page of tables')
      for (const item of page.data) {
        signal?.throwIfAborted()
        this.#signal?.throwIfAborted()
        yield item
      }
      after = page.paging?.after
      if (!after) break
    }
  }
  table(name: string, fields: readonly string[] = []): Promise<TableEntity> {
    const suffix = fields.length ? '?' + new URLSearchParams({ fields: fields.join(',') }) : ''
    return this.#request('GET', '/tables/name/' + pathPart(name) + suffix)
  }
  async putTable(table: Table): Promise<TableEntity> {
    validateTable(table)
    const saved = await this.#request<TableEntity>('PUT', '/tables', table)
    if (
      !saved?.id ||
      !saved.fullyQualifiedName ||
      !saved.name ||
      saved.name !== table.name ||
      (saved.fullyQualifiedName && saved.fullyQualifiedName !== fqn(table))
    )
      throw new Error('Unexpected table in upsert response')
    return saved
  }
  async putLineage(edge: Edge, fromId: string, toId: string): Promise<void> {
    await this.#request('PUT', '/lineage', lineageBody(edge, fromId, toId))
  }
  async addResult(result: Quality, { verifyExisting }: ResultOptions = {}): Promise<void> {
    const sent: Quality = verifyExisting === true ? JSON.parse(JSON.stringify(result)) : result
    validateQuality(sent)
    validateResultTimestamp(sent)
    const path = '/dataQuality/testCases/testCaseResults/' + pathPart(sent.fqn)
    try {
      await this.#request('POST', path, sent)
    } catch (error) {
      if (verifyExisting !== true || !(error instanceof MetadataError) || error.status !== 409) {
        throw error
      }
      // Include the exact millisecond with either inclusive or exclusive history bounds.
      const time = BigInt(sent.timestamp)
      const range = '?startTs=' + (time - 1n) + '&endTs=' + (time + 1n)
      const history = await this.#request<{ data: StoredResult[] }>('GET', path + range)
      if (!matchesResult(sent, history)) {
        throw error
      }
    }
  }
  /** Parent schemas and test cases are managed by the caller. */
  async sync(catalog: Catalog | Snapshot, options: SyncOptions = {}) {
    const { concurrency = 1 } = options
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new RangeError('Expected a positive integer concurrency')
    }
    const snapshot = (catalog instanceof Catalog ? catalog : Catalog.restore(catalog)).snapshot()
    const results = options.includeResults ? snapshot.results : []
    const verifyExisting = options.verifyExisting === true
    for (const { result } of results) {
      validateResultTimestamp(result)
    }
    const ids = new Map<string, string>()
    await publish(snapshot.tables, concurrency, async (table) => {
      ids.set(fqn(table), (await this.putTable(table)).id)
    })
    await publish(snapshot.edges, concurrency, (edge) =>
      this.putLineage(edge, ids.get(edge.from)!, ids.get(edge.to)!),
    )
    // Different tables may map to one remote case. Preserve submission order for that case.
    const serial = concurrency > 1 && new Set(results.map(({ result }) => result.fqn)).size < results.length
    await publish(results, serial ? 1 : concurrency, ({ result }) =>
      this.addResult(result, { verifyExisting }),
    )
    return {
      tables: ids.size,
      edges: snapshot.edges.length,
      results: results.length,
    }
  }
}
