# Development

# Demo shop

Run everything in this part from `demo-shop/`. The commands work in PowerShell.

| Command | What it does | Needs the shop running? |
|---|---|---|
| `docker compose up --build --wait` | Build and start the shop | - |
| `npm run setup` | Install packages for tests and linting | No |
| `npm run lint` | Check code style and common mistakes | No |
| `npm test` | API tests of each service, and page logic | Yes, PostgreSQL |
| `npm run test:e2e` | Checkout through the running shop | Yes |
| `npm run test:scenarios` | All four combinations of planted changes | No |
| `node scenarios/run.js 3 6` | One combination | No |
| `docker compose logs -f order` | Follow one service's logs | Yes |
| `docker compose down` | Stop, keep the data | - |
| `docker compose down --volumes` | Stop and **delete the shop's data** | - |

Service tests use separate `_test` databases, so they never touch shop data. End-to-end tests do add orders to the shop.

## Settings

- `demo-shop/.env`: the database password and ports. Git ignores it.
- `demo-shop/<service>/config.env`: normal settings, tracked by Git. Run `docker compose up --wait` after a change.

## Change the database

Add a numbered file such as `order/migrations/0003_add-discount.sql` with an `-- Up Migration` and a `-- Down Migration` part. It runs the next time the service starts. Never edit a migration that has already run.

## Problems

- **`docker` prints nothing in PowerShell:** run `Get-Command docker -All`. An empty `C:\Windows\System32\docker` file hides the real program. Delete it from an administrator PowerShell.
- **"Copy .env.example to .env first":** the `.env` file is missing.
- **A port is already in use:** change `WEB_PORT` or `POSTGRES_PORT` in `.env`. For the end-to-end tests, also set `$env:SHOP_URL`.
- **The password was changed in `.env` and login now fails:** PostgreSQL reads the password only when its volume is created. Restore the old password or delete the volume.
- **A scenario run was interrupted:** run the same scenario again. It removes the leftover containers first.

# BlackBox

## First time

```powershell
cd deploy
Copy-Item .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Run the last command twice and paste the results into `.env` as the two secrets. Then:

```powershell
docker compose up --build --wait
cd ..\control-api
npm ci
```

## Commands

Run these from `control-api/`. BlackBox must be running, except for `lint`.

| Command | What it does |
|---|---|
| `npm run lint` | Check code style and common mistakes |
| `npm test` | All tests, using temporary Git repositories and a separate test database |
| `npm run sync` | Read pushes that were missed. This also happens at every start |
| `npm run deploy` | Start the newest commit of `shop-live` and record it |
| `npm run deploy -- <commit>` | Start a chosen commit |
| `npm run deploy -- <commit> allow-older` | Also if it lacks changes that are live now |
| `npm run experiment -- 18 19` | Test the good version plus these changes. Without numbers, the good version alone |
| `npm run experiment -- 18 only=order` | Run only Order for real and replace the other unchanged services |
| `npm run experiment -- 18 incident=1` | Compare with this incident instead of the newest |
| `npm run experiment -- 18 log` | Also print the end of the app's logs |
| `npm run investigate` | Find the cause of the newest incident |
| `npm run investigate -- 1` | Find the cause of a chosen incident |
| `npm run repair` | Ask AI for fixes of the newest incident and test them. **Costs money** |
| `npm run repair -- 1` | The same for a chosen incident |

Options are plain words such as `only=order`, because PowerShell does not pass `--only` on to the script. Join several services with a plus: `only=order+payment`.

`npm run deploy` replaces the running shop and keeps its data. To go back to the version in your folder, run `docker compose up --build --wait` in `demo-shop/`. BlackBox does not record that.

An older version does not undo database migrations.

## Engine

The engine starts with BlackBox. Watch it work with `docker compose logs -f engine` from `deploy/`. `CHECK_INTERVAL_SECONDS` in `deploy/.env` sets how often it tests the shop. Each round places one small order.

To run its tests, from `engine/` with Python 3.12:

```powershell
py -3.12 -m venv .venv                                    # first time only
.venv\Scripts\python -m pip install -r requirements-dev.txt   # first time only
.venv\Scripts\python -m pytest -m "not docker"             # seconds
.venv\Scripts\python -m pytest                             # everything, a few minutes
.venv\Scripts\ruff check .
```

The complete run starts real sandboxes, so Docker Desktop must be running.

## Worker

The worker runs experiments, investigations and repairs. It is a normal program on your computer, in its own terminal, because it has to start containers. From `engine/`, with BlackBox running:

```powershell
.venv\Scripts\python -m blackbox_engine.worker
```

Stop it with Ctrl+C. If it is killed in the middle, start it again: it removes what was left behind and continues with the interrupted work, which can take about 90 seconds to begin. Restart it after changing anything in `engine/`.

One sandbox runs at a time. `SANDBOXES_AT_ONCE` in `deploy/.env` raises that; each one uses up to 1 GB of memory.

## AI access

Only `npm run repair` uses AI. It needs a [Claude Console](https://platform.claude.com) account with credit, and one of these:

- `ant auth login`, with the [ant CLI](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart)
- a key as `ANTHROPIC_API_KEY` in `deploy/.env`; restart the worker afterwards

`AI_LIMIT_PER_REPAIR_USD` and `AI_LIMIT_TOTAL_USD` in `deploy/.env` limit the costs. After changing them, run `docker compose up --wait` in `deploy/`. The tests use a pretend API and cost nothing.

## Look around

To see whether anything was left behind (it should list nothing while no experiment runs):

```powershell
docker ps -a --filter label=blackbox=true
```

| Address | Shows |
|---|---|
| http://localhost:4000/incidents | Incidents |
| http://localhost:4000/test-runs | Latest check results |
| http://localhost:16686 | Jaeger, with every trace |

## Watched branch

BlackBox watches `shop-live`, not `main`. Push broken changes there on purpose; `main` stays good.

## Receive pushes from GitHub

GitHub needs a public address that leads to port 4001. **Never point a tunnel at port 4000**, which has no login.

1. Start a tunnel to port 4001, for example `ngrok http 4001`.
2. On GitHub, open the repository's Settings, Webhooks, Add webhook.
3. Payload URL: the tunnel address followed by `/webhooks/github`.
4. Content type: `application/json`.
5. Secret: `GITHUB_WEBHOOK_SECRET` from `deploy/.env`.
6. Events: just the push event.

GitHub shows each message and BlackBox's reply under Recent Deliveries, where you can also send one again. Without a tunnel, use `npm run sync` after each push.
