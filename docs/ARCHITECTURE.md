# Architecture

There are two separate apps: the **demo shop**, which gets broken, and **BlackBox**, which investigates it. This page grows with each phase.

# Demo shop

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

# BlackBox: change tracking

```
git push -> GitHub -> tunnel -> webhook (port 4001)
                                   | check signature, save, reply
                                   v
                       fetch commits -> split into changes -> BlackBox's PostgreSQL
                                                                     ^
npm run deploy -> start one exact commit -> report the result -> API (port 4000)
```

`control-api/` runs both ports. The webhook port is the only one that may be public. The API has no login yet, so it is reachable only from this computer.

## What a change is

One change is the part of **one commit** that touches **one service** and has **one type**. A commit that edits Order's code and config becomes two changes that share a commit ID.

| Type | Files |
|---|---|
| `docker` | `Dockerfile`, `.dockerignore`, Compose files |
| `dependency` | `package.json`, `package-lock.json` |
| `database` | Anything in `migrations/`, and `.sql` files |
| `config` | `.env` and `.conf` files |
| `code` | Everything else in the app |

Files that affect the whole app, such as `compose.yaml`, belong to the service `shared`. Tests, documentation and files outside the app are ignored, and the push lists each one with a reason. `control-api/projects/demo-shop.json` holds the service folders and ignore rules.

Each change stores its exact patch. Applying every patch in order to the starting version rebuilds the pushed version, which the tests check.

A change has a number for people (`Change 3`) and an ID built from the repository, commit, service and type, so reading the same commit twice gives the same ID.

## Reading a push

1. The message is saved before any work starts, so a crash loses nothing.
2. BlackBox fetches the repository into its own copy. The address comes from the project file, never from the message.
3. It reads every commit after the last one it recorded. This also covers pushes missed while it was off.

The first time, the starting version (the baseline) is the last commit shared with `main`.

- **Force-push:** the push is marked `rewritten`. Changes it replaced are kept.
- **Clean merge:** adds nothing beyond its commits.
- **Merge with a conflict:** the resolution is stored with `replayable: false`, because it cannot be applied on its own.

## Deployments

A deployment records a commit, its result, and which changes it added to or removed from the running shop. Failed deployments do not count as live. BlackBox starts the commit from its own folder, `deploy/.live`, so uncommitted work is never deployed.
