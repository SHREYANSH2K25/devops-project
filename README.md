# BlackBox

BlackBox finds which recent changes broke an app. It rebuilds the app with different combinations of those changes, lets automated tests decide which combination causes the failure, and then tests possible fixes. The search uses a known method, delta debugging, on mixed code, config and database changes.

**Status:** Phases 1 to 3 of 9 are built.

- **Demo shop:** a small shop that can be broken on purpose.
- **Change tracking:** a push to GitHub appears as separate changes on the right services, and each deployment records what went live.
- **Detection:** the shop is tested every minute, and repeated failures become one incident that lists what changed since the last pass.

BlackBox cannot find the guilty change yet. An incident lists suspects only.

## Start the demo shop

You need Docker Desktop (running), Git and Node.js 22 or newer.

```powershell
cd demo-shop
Copy-Item .env.example .env        # first time only
docker compose up --build --wait
```

Open http://localhost:8080, choose some products and pay.

## See it break

The shop comes with two planted changes. Each is harmless alone. Together they break checkout:

| Planted change | Effect |
|---|---|
| 3 | Order waits 2 seconds for Payment instead of 10 |
| 6 | Payment gets a fraud check that takes about 3 seconds |

```powershell
npm run setup              # first time only
npm run test:scenarios
```

```
no changes     PASS         201 paid in 0.4s  as expected
changes 3      PASS         201 paid in 0.3s  as expected
changes 6      PASS         201 paid in 3.2s  as expected
changes 3 + 6  FAIL         504 payment_timeout in 2.1s  as expected
```

## Track changes

BlackBox watches the `shop-live` branch. [Set it up once](docs/DEVELOPMENT.md#blackbox), then:

```powershell
cd deploy
docker compose up --build --wait
cd ..\control-api
npm run sync
npm run deploy
```

After a push with both planted changes, http://localhost:4000/changes lists two changes:

| Change | Service | Type | Commit |
|---|---|---|---|
| 1 | order | config | Shorten payment timeout |
| 2 | payment | code | Add fraud check |

## Detect a failure

While BlackBox runs, it tests the shop every minute. Deploying both planted changes opened this incident within a minute (http://localhost:4000/incidents), and it stayed one incident after ten failures:

```
checkout / place order: 504 payment_timeout
changes since the last pass:
  added  Change 18  order/config   Shorten payment timeout
  added  Change 19  payment/code   Add fraud check
```

It closes after three passes in a row. Each request's path through the services is in Jaeger at http://localhost:16686.

## More

- [Architecture](docs/ARCHITECTURE.md)
- [API](docs/API.md)
- [Development and testing](docs/DEVELOPMENT.md)
- [Decisions](docs/DECISIONS.md)
