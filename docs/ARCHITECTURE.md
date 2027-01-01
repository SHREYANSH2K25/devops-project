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

# BlackBox: detection

```
engine (Python) -- every 60 s: browse, buy something --> shop -- traces --> Jaeger
      |                                                                       |
      |-- read the trace of that purchase <-----------------------------------'
      v
control API -- save the run -- same failure twice in a row? -- open or update one incident
```

## Traces

A trace is the path of one request through the services, with timings. OpenTelemetry records it inside User, Order and Payment (`src/tracing.js`), and Jaeger stores and shows it at http://localhost:16686.

The engine chooses the trace ID itself and sends it with the request, so it knows which trace to read afterwards. If Jaeger is off, the shop and the checks work as usual, only without traces. Jaeger keeps traces in memory, so BlackBox saves a summary with each test run.

When Order gives up waiting, Payment's part of the trace ends at that moment too, although Payment is still working. A failed trace therefore shows how long the caller waited, not how long the slow service really needs.

## Checks

`engine/checks/demo-shop.json` lists requests and expected answers. The checks belong to BlackBox, not to the shop, so whoever repairs the shop cannot change them. The engine runs them in order and stops at the first failure.

| Result | Meaning |
|---|---|
| `PASS` | Every answer was as expected |
| `FAIL` | A wrong answer, a dropped connection, or no answer in time |
| `INCONCLUSIVE` | The shop could not be reached at all, or a deployment was in progress |

A shop that is completely stopped is therefore not reported as an incident.

## Fingerprints

A fingerprint is a short code for how a check failed, made from the app, check, step, kind of failure, HTTP status, error code and the names of wrong fields. IDs, times and messages are left out, because they differ every time. The trace is evidence only and never affects the fingerprint.

## Incidents

- **Open:** two failures in a row with the same fingerprint. After a first failure the engine looks again within 10 seconds.
- **Update:** each further failure adds to the count. The database allows only one open incident per fingerprint.
- **Close:** three passes in a row.
- **Reopen:** the same failure returns within 10 minutes.

`INCONCLUSIVE` runs count neither way.

An incident shows the last run that passed, the first that failed, both traces, and the changes deployed in between. That includes failed deployments, which can leave the shop half replaced. It lists suspects; it does not name the cause.

Runs that no incident needs are deleted after 7 days.

# BlackBox: sandbox

```
npm run experiment -- 18 19 -> control API -> saved result? -> return it
                                    |
                                    '-> queue (Redis) -> worker (Python, on this computer)
                                                             |- copy the good version, apply the changes
                                                             |- build and start it
                                                             |- run the checks
                                                             |- remove everything
                                    result <-----------------'
```

A sandbox is a temporary copy of the app: the last good version plus chosen changes, with a new, empty database. The good version is the commit that was live when the checks last passed before the incident.

## One experiment

1. The control API checks that the changes exist and can be applied. If the combination was tested before, it returns that result.
2. The worker downloads the good version and the patches from the control API, and applies them in number order. If one does not fit, the result is `INCONCLUSIVE`.
3. It rewrites the app's Compose file for isolation, then builds and starts it. Each service creates its tables from the migrations in the copy, so a migration that was not chosen never runs, and nothing is ever reversed.
4. It runs the same checks as on the live shop. After a failure it runs them again, and only the same failure twice counts.
5. It removes the containers, networks, volumes, images and files.

## Isolation

```
this computer -- random port --> relay --> web -> order -> payment, user -> PostgreSQL
                                          '---- sealed network: no way out ----'
```

The app's containers cannot reach the internet or this computer. The only door is the relay, a small nginx container that BlackBox controls. **Builds are different:** they need the internet to install packages, and the limits below do not cover their CPU and memory.

- **Limits:** 2 CPUs and 1 GB of memory, shared by all containers of a sandbox, and 5 minutes. The memory is split in the same proportions as in the app's own Compose file, so a change to a memory limit has only a relative effect.
- **Unknown settings:** if a change uses a Compose setting that sandboxes do not support, the experiment stops as `INCONCLUSIVE`. Ignoring it could give a wrong answer.
- **Traces** are off in sandboxes.

## Clean-up

Everything has the label `blackbox=true`, and only things with that label are removed. This happens after each experiment, when the worker stops, and when it starts, which covers a crash. Docker's build cache has no labels, so it stays; Docker limits its size itself.

## Small groups

`only=order` runs Order for real, plus the web page and the database. The other unchanged services become stand-ins (WireMock), which start with fixed answers. A changed service must always run for real.

BlackBox makes a stand-in by starting the good version of the service, sending it the requests in `engine/apps/demo-shop.json`, and copying its answers **and delays**. A Payment stand-in that answers at once would hide a timeout. If a stand-in gets a request it does not know, the result is `INCONCLUSIVE`. The worker keeps recordings until it stops, so the first small group takes longer.

## Results

A finished experiment cannot be changed or deleted; the database refuses. Results are kept per good version, set of changes, services and check files. A clash or broken build is final. A time limit or a Docker problem may be tried again.

# BlackBox: cause finder

```
npm run investigate -> control API -> queue (Redis) -> worker
                           ^                             |
                           '---- one experiment after ---'
                                 another, then the answer
```

An investigation finds the smallest set of changes that causes an incident. A plain program decides each step, and only test results count.

1. **Narrow.** The suspects are the changes deployed between the last good check and the first failure. First it looks only at changes to services that appear in the good or the failed trace, plus changes that affect the entire app.
2. **Reproduce.** In a small group of services, the good version must `PASS` and all suspects together must `FAIL` with the incident's failure.
3. **Widen, if that did not work.** Next come the same suspects in the entire app, then all suspects in the entire app.
4. **Search.** See below.
5. **Confirm.** The answer must also `FAIL` in the entire app. If not, step 3 continues.

## The search

- **Halving:** if every suspect comes from its own commit, it tests the first half of the commits, then half of what is left, until it reaches the commit that starts the failure. If that commit fails alone, it is the cause. This is what `git bisect` does.
- **Delta debugging:** if the commit needs others to do harm, or a commit holds several changes, it tests parts of the group and the group without each part, and keeps whatever still fails. It ends when leaving out any single change no longer gives a `FAIL`.

`INCONCLUSIVE` never counts as `FAIL`. If leaving out a change is `INCONCLUSIVE`, for example because another change builds on it, the change stays in the answer and the report says that it could not be tested without it.

The answer is a smallest set in this sense: apart from such changes, leaving out any one of them stops the failure. If a failure has two separate causes, one investigation finds one of them.

## Answers

| Outcome | Meaning |
|---|---|
| `found` | The cause, confirmed in the entire app |
| `not_proven` | The failure was reproduced, but a limit was reached or the entire app did not confirm the cause. It reports the smallest failing group so far |
| `not_reproduced` | The good version did not pass, or the suspects together did not fail the same way |

An investigation uses at most 40 experiments and 60 minutes. It cannot test a change that was undone, or one that only resolves a merge conflict; the report lists those.

After a crash, the search starts from the beginning, but finished experiments answer at once from their saved results. A finished investigation cannot be changed.

# BlackBox: repair

This part is being built. So far one AI suggests fixes, and the best one is stored but not released.

```
npm run repair -> control API -> queue (Redis) -> worker <-> Claude API
                      ^                             |
                      '--- fixes, results, costs ---'
```

1. **Suggest.** The AI gets the failure, the guilty changes, the shop's files and what went wrong with earlier fixes. It answers with edits. It has no tools: it cannot run commands, open files or use the internet.
2. **Check the edits.** Plain code applies them and refuses any that break a rule in `engine/repairs/demo-shop.json`. A fix may change service code and settings and add migrations. It may not change tests, old migrations, packages or Docker files, or be too large.
3. **Test.** The fix goes on top of the broken version and is tested in up to four stages. The first failure ends it.
4. **Choose.** Smaller fixes are tested first, and the first that passes wins. If none does, the next round starts, up to 5 rounds or 90 minutes.

| Stage | What runs |
|---|---|
| Own tests | The shop's own tests of each changed service. A test counts only if it passed before the fix |
| Alone | The changed services, with stand-ins for the others |
| With its neighbours | Also the services of the guilty changes |
| Entire app | Everything. This one must pass |

Stand-ins copy the **broken** version here. A stand-in without the slow fraud check would let a useless fix pass.

## What is sent to the Claude API

The failure, the patches and messages of the guilty changes, log endings of failed attempts, and the shop's service code, `config.env` settings, migrations and tests. Files whose name starts with a dot, such as `.env`, and the folder with the planted answers are never sent.

## Spending limits

Before each call, the worker asks the control API to set aside the highest price the call can have. If that could pass the limit per repair or in total, the answer is no. Afterwards the real price replaces it. If a call breaks off, the highest price stays counted, so BlackBox can count too much but not too little.

After a crash, saved fixes are used again and not paid for twice. Finished repairs, fixes and AI calls cannot be changed.
