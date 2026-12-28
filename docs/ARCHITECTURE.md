# Architecture

Only the demo shop exists so far. This page grows with each phase.

```
Browser -> web (nginx + React, port 8080)
             |- /api/users               -> user    --.
             |- /api/orders, /products   -> order   --+-> PostgreSQL
             '- /api/payments (GET only) -> payment --'   (one database per service)
```

| Service | Owns | Calls |
|---|---|---|
| user | Users | - |
| order | Products, orders, prices | user, payment |
| payment | Payments | - |
| web | The page, and routing `/api` to the services | all three |

## Checkout

1. Order checks the request and asks User whether the shopper exists.
2. Order works out the total from its own prices and saves the order as `pending`.
3. Order asks Payment to charge, and waits up to `PAYMENT_TIMEOUT_MS`.
4. Order saves the result:

| Payment result | Order status | Response |
|---|---|---|
| Approved | `paid` | 201 |
| Declined | `payment_declined` | 402 |
| No answer in time | `payment_unknown` | 504 |
| Error or not reachable | `payment_unknown` | 502 |

`payment_unknown` is honest: Payment may finish the charge after Order stops waiting. Nothing resolves these orders automatically. If Order crashes or loses its database after step 2, the order stays `pending`.

Payment allows one payment per order, enforced by the database, so a repeated request cannot charge twice.

## Startup and health

Each service applies its own database migrations and then starts listening. Two health routes answer different questions:

- `/health/live`: is the process running?
- `/health/ready`: can it reach its database? Docker Compose uses this one.

Health routes are not reachable through port 8080.

## Planted changes

`demo-shop/scenarios/` holds changes as patch files. `run.js` copies the shop to a temporary folder, applies the chosen patches, starts it as a separate Compose project on free ports, tries one checkout, and removes everything. It reports `PASS`, `FAIL` (exactly the planted payment timeout) or `INCONCLUSIVE` (anything else).
