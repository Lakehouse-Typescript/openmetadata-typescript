# OpenMetadata TypeScript

Which reports depend on the tables you just checked? Import a contract and a dbt manifest, follow the tables a job read and wrote, and search for affected columns. Keep the catalog in memory, save it as JSON or publish it to OpenMetadata.

Node.js 22.18+ · ESM · [Quick start](#trace-order-quality-through-reports) · [Install from source](#install-from-source) · [Trace a single column](#trace-a-single-column) · [Guide](https://github.com/Lakehouse-Typescript/openmetadata-typescript/blob/main/GUIDE.md) · [Example](examples/demo.mjs) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

<a id="trace-a-checkout-problem"></a>

## Trace order quality through reports

From a checkout, run the [orders example](examples/demo.mjs) locally.

```sh
npm ci
npm run demo
```

The contract and dbt agree on the same orders table. A dbt view feeds a reporting job, which sends its inputs and outputs in separate OpenLineage events. The example saves the catalog between events, records a Great Expectations validation and follows the two downstream dependencies.

```text
checkout passed 2 of 3 checks across 1240 rows
DbtLineage warehouse.shop.raw.orders -> warehouse.shop.reporting.paid_orders
OpenLineage warehouse.shop.reporting.paid_orders -> warehouse.shop.reporting.revenue
Report column warehouse.shop.reporting.revenue.gross
```

## Find a table by its business description

Run this example in the package directory after `npm run build`.

```ts
import { Catalog, fqn, fromContract, qualified } from 'openmetadata-typescript'

const schema = qualified('warehouse', 'shop', 'raw')
const catalog = new Catalog().add(fromContract({
  schema: [{
    name: 'orders',
    description: 'Orders accepted at checkout',
    properties: [
      { name: 'orderId', physicalName: 'order_id', logicalType: 'integer', primaryKey: true },
      { name: 'total', physicalType: 'DECIMAL(19,2)', required: true },
    ],
  }],
}, schema))

const matches = catalog.search('checkout', { column: 'order_id' })
console.log(matches.map(fqn)) // ['warehouse.shop.raw.orders']
```

The catalog accepts parsed objects. The [guide](GUIDE.md) covers dbt dependencies, run recovery, quality filters and the REST client. Run `npm test` for the local suite. The optional [reference check](GUIDE.md#check-compatibility) compares outgoing requests to a pinned OpenMetadata revision.

## Trace a single column

Start with a physical column name in the [orders contract](https://github.com/Lakehouse-Typescript/data-contracts-typescript) and follow its lineage through the reporting job. Compare the affected reports with a search by business description to see how the two lookups differ.

## Install from source

Run these commands from the repository root to test the package in a temporary project. The final command prints `Catalog`, confirming that the installed package exports it.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
(cd "$app" && node --input-type=module -e "import { Catalog } from 'openmetadata-typescript'; console.log(Catalog.name)")
```
