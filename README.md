# BlackBox

BlackBox finds which recent changes broke an app. It rebuilds the app with different combinations of those changes, lets automated tests decide which combination causes the failure, and then tests possible fixes. The search uses a known method, delta debugging, on mixed code, config and database changes.

**Status:** Phases 1 to 5 of 9 are built.

- **Demo shop:** a small shop that can be broken on purpose.
- **Change tracking:** a push to GitHub appears as separate changes on the right services, and each deployment records what went live.
- **Detection:** the shop is tested every minute, and repeated failures become one incident that lists what changed since the last pass.
- **Sandbox:** the last good version plus any chosen changes runs in a temporary, sealed-off copy, gets tested, and disappears.
- **Cause finder:** one command searches the changes since the last pass and names the smallest set that causes the failure.

BlackBox cannot repair the app yet.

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

## Test a combination of changes

Start the worker in its own terminal ([first-time setup](docs/DEVELOPMENT.md#engine)):

```powershell
cd engine
.venv\Scripts\python -m blackbox_engine.worker
```

Then, from `control-api/`:

```powershell
npm run experiment -- 18 19
```

Results for the incident above, each in a fresh copy with an empty database:

| Good version plus | Result |
|---|---|
| nothing | `PASS` |
| 18 | `PASS` |
| 19 | `PASS` |
| 18 and 19 | `FAIL`, 504 payment_timeout |

Each took about 40 seconds. Asking for the same combination again returns the saved result at once.

## Find the cause

With the worker running, BlackBox picks the combinations itself. From `control-api/`:

```powershell
npm run investigate
```

In this test, the two planted changes were hidden among six harmless ones:

```
  1. PASS         changes none (the good version; only order and payment; 65 s)
  2. FAIL         changes 23 + 24 + 25 + 27 + 28 + 29 (all suspects; only order and payment; 37 s)
  3. PASS         changes 23 + 24 + 25 (search; only order and payment; 31 s)
     ...
 12. FAIL         changes 24 + 27 (search; only order and payment; 30 s)
 13. FAIL         changes 24 + 27 (confirm in the entire app; entire app; 41 s)

CAUSE FOUND: changes 24 + 27 cause the failure together
  24  order/config  Shorten payment timeout
  27  payment/code  Add fraud check
```

It took 13 experiments and 9 minutes, one sandbox at a time, including a deliberate crash of the worker. [How the search works](docs/ARCHITECTURE.md#blackbox-cause-finder).

## More

- [Architecture](docs/ARCHITECTURE.md)
- [API](docs/API.md)
- [Development and testing](docs/DEVELOPMENT.md)
- [Decisions](docs/DECISIONS.md)
