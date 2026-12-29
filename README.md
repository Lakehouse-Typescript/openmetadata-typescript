# OpenMetadata TypeScript

When a quality check fails, which reports use that data? Import a contract and a dbt manifest, follow the tables a job read and wrote, and search for affected columns. Keep the catalog in memory, save it as JSON or publish it to OpenMetadata.

Node.js 22.18+ · ESM · [Guide](GUIDE.md) · [Example](examples/demo.mjs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Trace a checkout problem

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
