# BlackBox

BlackBox finds which recent changes broke an app. It rebuilds the app with different combinations of those changes, lets automated tests decide which combination causes the failure, and then tests possible fixes. The search uses a known method, delta debugging, on mixed code, config and database changes.

**Status:** Phase 1 of 9 is built: the demo shop that BlackBox will investigate. BlackBox itself does not exist yet.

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

## More

- [Architecture](docs/ARCHITECTURE.md)
- [API](docs/API.md)
- [Development and testing](docs/DEVELOPMENT.md)
- [Decisions](docs/DECISIONS.md)
