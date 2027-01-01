# Catalog guide

[Project overview](README.md) · [Quick start](README.md#trace-order-quality-through-reports)

[Bring the sources together](#bring-the-sources-together) · [Trace one run across workers](#trace-one-run-across-workers) · [Find downstream consumers](#find-downstream-consumers) · [Record checks from OpenLineage](#record-checks-from-openlineage) · [Publish to OpenMetadata](#publish-to-openmetadata) · [Check compatibility](#check-compatibility)

## Bring the sources together

Use the same service, database, schema and physical table name across sources. `qualified('warehouse', 'shop', 'sales.eu')` produces `warehouse.shop."sales.eu"`. Pass that schema name to `fromContract`. Use `fqn(table)` for the complete table name.

| Input | How to import it |
| --- | --- |
| [ODCS contract](https://bitol-io.github.io/open-data-contract-standard/latest/) | Pass a parsed document to `fromContract(contract, databaseSchema)`. It reads schema objects, physical names, descriptions, nested properties, array items, required and unique flags, and primary key order. An explicit physical type takes priority. |
| [dbt manifest](https://docs.getdbt.com/reference/artifacts/manifest-json) | Pass parsed `manifest.json` to `fromDbt(manifest, { service, database, schema })`. Node database and schema values override the defaults. Models, seeds, snapshots and sources become tables. Dependencies follow ephemeral models to their physical inputs. Compiled SQL stays on the edge. |
| [OpenLineage events](https://openlineage.io/docs/spec/facets/dataset-facets/column_lineage_facet/) | Map each dataset's namespace and name to `{ databaseSchema, name }`. Pass the resolver to `catalog.observe(event, resolve)` for a sequence of events or `fromOpenLineage(event, resolve)` for a complete input and output set. |
| Great Expectations (GX) | Pass the suite's validation summary, an OpenMetadata test case name and an epoch timestamp in milliseconds to `fromExpectations`. The [example](examples/demo.mjs) shows the fields for the summary. |

Each import slice has `tables` and `edges`. Add slices with `catalog.add(slice)`. A slice is staged and checked as a unit. Repeated imports merge top-level columns by physical name. An unknown type can acquire a known type. Conflicting known types raise an error and preserve the previous catalog. Edges merge by ordered endpoint pair, so an observed column mapping can enrich a dependency that already carries compiled SQL.

## Trace one run across workers

Use the same run ID and dataset resolver throughout the job. A pending run collects inputs, outputs, schema and column lineage facets. A `COMPLETE` event adds the dependencies, matching source fields by both namespace and name. `FAIL` and `ABORT` retain the run outcome and discovered tables. Terminal runs keep their recorded outcome. `observe` returns a boolean indicating whether it accepted an event.

```ts
import { readFile, writeFile } from 'node:fs/promises'
import { Catalog } from 'openmetadata-typescript'

async function save(catalog: Catalog) {
  await writeFile('catalog.json', JSON.stringify(catalog.snapshot()))
}

async function load() {
  return Catalog.restore(JSON.parse(await readFile('catalog.json', 'utf8')))
}
```

A snapshot includes tables, edges, runs, pending facets and current check results. Use `catalog.run(runId)` to inspect the event time, status and outputs. The [example](examples/demo.mjs) restores the state between `START` and `COMPLETE`.

## Find downstream consumers

This example accepts the catalog from the quick start and a validation made with `great-expectations-typescript`.

```ts
import { ExpectationSuite, validate } from 'great-expectations-typescript'
import { type Catalog, fromExpectations, qualified } from 'openmetadata-typescript'

function trace(catalog: Catalog) {
  const orders = qualified('warehouse', 'shop', 'raw', 'orders')
  const suite = new ExpectationSuite('checkout')
    .add('expect_column_values_to_be_unique', { column: 'order_id' })
  const run = validate([{ order_id: 21 }, { order_id: 21 }], suite)
  catalog.record(orders, fromExpectations(run, orders + '.checkout', Date.now()))
  return catalog.lineage(orders, 'downstream', 2)
}
```

Each table keeps the newest timestamp per test case. A raised expectation exception maps to `Aborted`. Otherwise the suite outcome maps to `Success` or `Failed`. The result reports rows and check counts separately.

- `catalog.search('checkout total', { status: 'Failed', limit: 10 })` matches every search term across the qualified name, description and top-level column metadata. Terms are case insensitive. The optional `column` filter matches a physical column name exactly.
- `catalog.lineage(name)` follows one hop upstream. Supply a direction and depth to walk more edges. Traversal visits each table once, including graphs with cycles.

## Record checks from OpenLineage

The [bike example](examples/lineage-quality.mjs) uses the `openlineage` package to send a quality check with the input dataset. Run it after `npm run build` with `openlineage` installed. It restores a saved catalog before an earlier check arrives and shows the report affected by the latest result.

```ts
import {
  Catalog, lineageTestCase, type LineageEvent, type ResolveDataset,
} from 'openmetadata-typescript'

function observeChecks(catalog: Catalog, event: LineageEvent, resolve: ResolveDataset) {
  return catalog.observe(event, resolve, lineageTestCase)
}
```

The optional third argument records quality together with the run and its lineage. All mappings and schema changes are checked before the update. An ignored event leaves existing results intact. The return value describes acceptance of the event. Each test case keeps its latest observation across runs. For separate processing, `fromOpenLineageQuality(event, resolve)` uses the same convention. The `lineageTestCase` resolver joins the physical table, optional column and check name, quoting each dotted segment. A check with just an assertion uses that assertion as its name.

Supply a custom third argument to map each assertion to a distinct existing test case. The resolver can return `undefined` to select only the cases you publish. Pass the original event to the converter. Its timestamp determines which result is current after late delivery or replay. OpenMetadata receives epoch milliseconds. The catalog keeps the original timestamp in `openLineageEventTime` and compares fractional seconds when two OpenLineage checks share a millisecond. Equal instants and ties involving other sources keep the first result.

The converter reads `inputFacets.dataQualityAssertions`. An explicit status takes priority over `success`. A pass becomes `Success`, a failure becomes `Failed`, and an evaluation error becomes `Aborted`. A skipped check leaves the last executed result in place. A warning retains its outcome and severity. Each result carries the run ID and available evidence, including the dataset version, checked row count, column, description, expected value and actual value. Versions and assertion values stay in text form. For ODCS checks, the converter carries the textual `odcsRuleId` and `odcsPath` from assertion parameters into the result. Other parameters stay with the source event.

## Publish to OpenMetadata

Use an API base URL that includes the version path. Prepare the destination database schemas and, for quality results, the corresponding test cases. Here the caller supplies a bearer token.

```ts
import { type Catalog, OpenMetadataClient } from 'openmetadata-typescript'

async function publish(catalog: Catalog, baseUrl: string, token: string) {
  const client = new OpenMetadataClient({ baseUrl, token })
  const counts = await client.sync(catalog, { includeResults: true })
  for await (const table of client.tables({ databaseSchema: 'warehouse.shop.raw', limit: 50 })) {
    console.log(table.fullyQualifiedName)
  }
  return counts
}
```

For example, use `https://metadata.example.org/api/v1`. By default `sync` upserts tables, uses their returned IDs to write lineage, and returns counts. Set `includeResults` to send the latest results as a final step. Gather the events into a catalog before syncing a batch. This resolves late checks within a millisecond before publishing one result per case. The service uses epoch milliseconds with at least 12 digits. The client checks these timestamps before starting a sync that includes results. Each HTTP request commits separately. A failed response stops the sequence and raises `MetadataError` with the status and path.

For a larger catalog, `client.sync(catalog, { includeResults: true, concurrency: 4 })` allows up to four active requests. Tables finish before edges, and edges finish before results. The default is one request at a time. A batch that maps multiple results to one remote case keeps the results in sequence. On the first error, the client pauses new work, waits for active requests and reports that error.

### Resume a partial publication

Save the catalog snapshot before publishing. If the connection closes partway through the batch, retry that snapshot with `client.sync(snapshot, { includeResults: true, verifyExisting: true })`. For one result, use `client.addResult(result, { verifyExisting: true })`. The caller needs test case history access.

By default a duplicate returns the server’s HTTP 409 conflict. With verification enabled, the client reads history for that case and millisecond. It accepts exactly one matching record with the same case, status, message, row counts and metric pairs. The comparison preserves duplicate metrics and accepts any order. It also checks submitted predictions, bounds and other result fields against history. A different result at the same time keeps the conflict visible. The returned result count includes both newly added and verified records.

For individual operations use `table(fqn)`, `putTable`, `putLineage` and `addResult`. The `tables` iterator follows the server's cursor and takes `limit` as its page size. Pass `signal` to the client or iterator for cancellation, or supply `fetch` to use a custom transport.

## Check compatibility

`npm test` exercises the catalog and a loopback HTTP service. The optional `npm run test:reference` uses Python 3 with `jsonschema>=4.18`. Set `PYTHON` to select an interpreter.

```sh
python3 -m venv /tmp/metadata-check
/tmp/metadata-check/bin/python -m pip install 'jsonschema>=4.18'
PYTHON=/tmp/metadata-check/bin/python npm run test:reference
```

The offline check compares serialized requests for five operations with [OpenMetadata at 828c6b5](https://github.com/open-metadata/OpenMetadata/tree/828c6b5d313be95ef7ba1a494fed55a33ee7a539). The fixture includes selected JSON Schemas, route definitions and column validation rules. A live deployment also applies its own permissions, entity state and service configuration.
