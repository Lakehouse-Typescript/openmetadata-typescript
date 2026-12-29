# Catalog guide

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

For example, use `https://metadata.example.org/api/v1`. By default `sync` upserts tables, uses their returned IDs to write lineage, and returns counts. Set `includeResults` to send the latest results as a final step. Each HTTP request commits separately. A failed response stops the sequence and raises `MetadataError` with the status and path. Review completed writes before resuming, especially when appending test results.

For individual operations use `table(fqn)`, `putTable`, `putLineage` and `addResult`. The `tables` iterator follows the server's cursor and takes `limit` as its page size. Pass `signal` to the client or iterator for cancellation, or supply `fetch` to use a custom transport.

## Check compatibility

`npm test` exercises the catalog and a loopback HTTP service. The optional `npm run test:reference` uses Python 3 with `jsonschema>=4.18`. Set `PYTHON` to select an interpreter.

```sh
python3 -m venv /tmp/metadata-check
/tmp/metadata-check/bin/python -m pip install 'jsonschema>=4.18'
PYTHON=/tmp/metadata-check/bin/python npm run test:reference
```

The offline check compares serialized requests for five operations with [OpenMetadata at 828c6b5](https://github.com/open-metadata/OpenMetadata/tree/828c6b5d313be95ef7ba1a494fed55a33ee7a539). The fixture includes selected JSON Schemas, route definitions and column validation rules. A live deployment also applies its own permissions, entity state and service configuration.
