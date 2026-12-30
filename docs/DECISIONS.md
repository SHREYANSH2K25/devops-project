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
| 9 | BlackBox has its own PostgreSQL. | Breaking or resetting the shop must not harm BlackBox's records. |
| 10 | No Redis or BullMQ yet. Deliveries are saved in PostgreSQL and processed inside the control API. | The queue is for passing work to Python workers, which do not exist yet. |
| 11 | BlackBox watches `shop-live`, not `main`. | Planted failures must never reach the good version. |
| 12 | The webhook and the API use separate ports. | Only the webhook may be public. The API has no login until Phase 7. |
| 13 | Each push is read from the last recorded commit, not from the range in GitHub's message. | Missed, repeated or late messages then cannot lose or duplicate a change. |
| 14 | Patches are stored in the database as raw bytes. | A force-push can erase commits, and source files are not always UTF-8. |
| 15 | A file that matches no rule still becomes a `code` change. | A lost change could be the guilty one. |
| 16 | Checks are data files owned by BlackBox and run by the engine. | They run the same way on the live shop and in a sandbox, and repair agents cannot edit them. |
| 17 | Fingerprints use only the response, never the trace. | Traces can arrive late or not at all, which would make one failure look like two. |
| 18 | A check round stops at the first failure. | One broken service can fail many checks, and that must not open many incidents. |
| 19 | Two failures open an incident and three passes close it. | Ignores single blips and avoids incidents that open and close repeatedly. |
| 20 | The engine reports to the control API and has no database access. | One place decides about incidents. |
| 21 | Redis and BullMQ wait until Phase 4. Replaces the expectation in decision 10. | One timer needs no queue. Experiments will. |
