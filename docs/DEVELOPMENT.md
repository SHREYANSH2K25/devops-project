# Development

Run everything from `demo-shop/`. The commands work in PowerShell.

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
