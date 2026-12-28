# Decisions

| # | Decision | Why |
|---|---|---|
| 1 | Normal settings live in `<service>/config.env`, tracked by Git. Only secrets and ports go in `.env`. | BlackBox must see config changes. A value in an ignored file would be invisible. |
| 2 | Planted failures are patch files, not on/off switches. | A switch would turn a code change into a config change, and would sit in the code as a clue. |
| 3 | The shop's `compose.yaml` is in `demo-shop/`. | The shop is a separate app that BlackBox investigates. `deploy/` is for BlackBox. |
| 4 | The services share no code, so a few small files repeat. | Each service can be built, changed and tested alone. |
| 5 | One PostgreSQL server with one database per service and one shared login. | Keeps data separate without three servers. A real shop would also use one login per service. |
| 6 | Each service migrates its own database at startup, using plain SQL files. | One command starts everything, and a database change is easy to spot in a diff. |
| 7 | A payment timeout gives `payment_unknown`, not "failed". | The charge may still succeed after Order stops waiting. |
| 8 | The shop has no login. | It is only a test subject with made-up users. Do not put it on the internet. |
