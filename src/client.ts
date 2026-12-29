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
  async addResult(result: Quality): Promise<void> {
    validateQuality(result)
    await this.#request('POST', '/dataQuality/testCases/testCaseResults/' + pathPart(result.fqn), result)
  }
  /** Parent schemas and test cases are managed by the caller. */
  async sync(catalog: Catalog | Snapshot, options: { includeResults?: boolean } = {}) {
    const snapshot = (catalog instanceof Catalog ? catalog : Catalog.restore(catalog)).snapshot()
    const ids = new Map<string, string>()
    for (const table of snapshot.tables) ids.set(fqn(table), (await this.putTable(table)).id)
    for (const edge of snapshot.edges) await this.putLineage(edge, ids.get(edge.from)!, ids.get(edge.to)!)
    if (options.includeResults) for (const { result } of snapshot.results) await this.addResult(result)
    return {
      tables: ids.size,
      edges: snapshot.edges.length,
      results: options.includeResults ? snapshot.results.length : 0,
    }
  }
}
