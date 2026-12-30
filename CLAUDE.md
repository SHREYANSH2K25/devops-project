# BlackBox

BlackBox finds which recent changes broke an app, proves it by running experiments in temporary copies, then fixes the app automatically with AI agents.

Final-year BTech project, built by a student who knows React, Node.js, Express and Python and is still learning DevOps. Explain new concepts in simple language.

## Current status

Phase: 6 (AI agents), not started yet. Phases 1 (demo shop), 2 (change tracking), 3 (detection), 4 (sandbox) and 5 (cause finder) are finished and tested. Update this line when a phase is finished.

## Build order

Work on the current phase only. Don't start a later phase unless asked.

| Phase | Build | Done when |
|---|---|---|
| 1 Demo shop | User, Order, Payment services, PostgreSQL, simple React page, API tests | One command starts the shop and tests pass |
| 2 Change tracking | GitHub webhook, change types and IDs, deployment records | A push appears as separate changes on the right services |
| 3 Detection | OpenTelemetry, Jaeger, scheduled tests, fingerprints | Breaking checkout opens one incident, not fifty |
| 4 Sandbox | Build any combination, fresh database, stubs, cleanup | "Good version + changes 3 and 6" runs, then disappears |
| 5 Cause finder | Halving (like git bisect), delta debugging, narrowing, widening | It finds a planted pair of changes from the command line |
| 6 AI agents | Three-stage check, one fixer, then three plus a reviewer, release, rollback | It repairs a planted failure without help and rejects a bad fix |
| 7 Dashboard | Timeline, service graph, live experiments, report, login | A friend can follow an investigation unaided |
| 8 DevOps | GitHub Actions, Prometheus, Grafana, S3, kind | The same investigation works on Docker and kind |
| 9 Benchmark | 20 planted failures (7 code, 4 config, 4 database, 5 combined) | The results table has real numbers |

In phases 4 and 5, make it work on the entire app first, then add small-group testing.

## Repository layout

```
demo-shop/     user, order, payment, web, tests, scenarios (planted changes), its own compose.yaml
control-api/   Node.js + Express: projects, webhooks, incidents, login
engine/        Python: fingerprint, narrow, search, sandbox, agents, report
dashboard/     React
benchmark/     planted failures and their answers
deploy/        Compose files, Kubernetes files, Grafana dashboards
```

Create a folder when its phase starts, not before.

## Stack

- Control API: Node.js, Express, PostgreSQL, node-pg-migrate
- Engine: Python, FastAPI, GitPython, Docker SDK for Python
- Jobs: Redis + BullMQ (Node.js adds jobs, Python workers process them)
- Dashboard: React, Tailwind, Recharts, React Flow (`@xyflow/react`)
- Tests: Jest + Supertest for Node.js, pytest for Python, WireMock for stubs
- Tracing: OpenTelemetry + Jaeger
- Evidence files: local folder behind `save()` and `load()`, S3 later

Don't add these: Kafka, Neo4j, Terraform, MinIO, a GitHub App, confidence scores, deployment risk scoring. Ask before adding any other service or large dependency.

## How an investigation works

1. Record every code, config, database, dependency and Docker change with an ID and service.
2. A scheduled test fails and opens an incident with a fingerprint.
3. Compare the failed trace with an older good trace. Keep changes to services seen in either.
4. Reproduce it in a small sandbox: the good version passes and all suspects together fail with the same fingerprint. If not, add more services.
5. Search by halving, like git bisect (one plain line of commits) or delta debugging (everything else). Run independent combinations in parallel.
6. Confirm the guilty set once in the entire app.
7. Restore the last good version if safe. Three fixer agents then try different fixes, and a reviewer rejects risky ones.
8. Test each fix alone, with its neighbours, then in the entire app. The smallest passing fix wins. If all fail, start another round, up to 5.
9. Deploy, retest, and roll back if it fails. Write the report.

## Rules that must never be broken

- **Tests decide, AI doesn't.** Agents never name the cause or approve a fix.
- **BlackBox's agents must not edit tests** in the app they are repairing.
- **Three results:** `PASS`, `FAIL` (same fingerprint as the incident) or `INCONCLUSIVE` (build error, merge conflict, different failure). Never treat `INCONCLUSIVE` as `FAIL`.
- **Never reverse a migration in a sandbox.** Start a fresh database at the good version and apply only the chosen migrations. Real fixes add a new migration.
- **Finished experiments are read-only.** Never update their rows.
- **Cache results** by the set of change IDs, so the same combination never runs twice.
- **Always clean up** containers, networks and volumes, even after a crash. Label them `blackbox=true` and delete only resources with that label.
- **Limit everything:** CPU, memory and time per sandbox, plus rounds and spending for AI agents.
- **A plain program controls the steps**, not another AI.
- Use synthetic data only. Never log or commit secrets. Keep them in `.env` and keep `.env.example` up to date.
- Verify the `X-Hub-Signature-256` header on every GitHub webhook.

## Main example

Use this in tests and demos. Checkout breaks only when both changes are present:

- Change 3: Order's `PAYMENT_TIMEOUT_MS` goes from 10000 to 2000.
- Change 6: Payment gets a fraud check that takes about 3 seconds.

The stub for Payment must also take 3 seconds, otherwise a broken version would pass.

## Working style

- For a task that touches several files, give a short plan first.
- Make small changes, and run the tests for the part you changed before saying it works. Show the real output if something fails.
- Add a test with each feature or bug fix. Don't weaken or skip a test to make it pass.
- Prefer simple, readable code over clever abstractions.
- Never invent benchmark results. Report inconclusive cases.
- Don't describe BlackBox as the first of its kind. It applies a known method, delta debugging, to mixed code, config and database changes.

## Commands

Docker Desktop must be running.

Demo shop, from `demo-shop/`:

```
Copy-Item .env.example .env          first time only
docker compose up --build --wait     start the shop at http://localhost:8080
npm run setup                        install packages, first time only
npm run lint
npm test                             API tests, needs the shop's PostgreSQL running
npm run test:e2e                     needs the shop running
npm run test:scenarios               planted changes, in temporary copies
docker compose down                  stop, keep the data
```

BlackBox, from `deploy/`:

```
Copy-Item .env.example .env          first time only, then replace both secrets
docker compose up --build --wait     start BlackBox: API on 4000, webhook on 4001, Jaeger on 16686
docker compose down                  stop, keep the data
```

BlackBox, from `control-api/`:

```
npm ci                               install packages, first time only
npm run lint
npm test                             needs BlackBox's PostgreSQL running
npm run sync                         read pushes that were missed
npm run deploy                       start the newest commit of shop-live and record it
npm run deploy -- <commit>           a chosen commit; add allow-older to go back
npm run experiment -- 18 19          test the good version plus these changes; needs the worker
npm run experiment -- 18 only=order       unchanged services become stand-ins
npm run investigate -- 2             find the cause of incident 2; needs the worker
ngrok http 4001                      receive pushes from GitHub; never expose 4000
```

BlackBox, from `engine/`, with Python 3.12:

```
py -3.12 -m venv .venv                                         first time only
.venv\Scripts\python -m pip install -r requirements-dev.txt    first time only
.venv\Scripts\python -m pytest -m "not docker"                 fast tests
.venv\Scripts\python -m pytest                                 all tests, starts real sandboxes
.venv\Scripts\python -m blackbox_engine.worker                 run experiments and investigations, in its own terminal
.venv\Scripts\ruff check .
```

BlackBox watches the `shop-live` branch. Push planted failures there, never to `main`.

When a phase adds start, test or lint commands, list the exact ones here after running them successfully.
