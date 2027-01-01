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
| 22 | The worker runs on the computer itself, not in a container. | It must start containers. Giving a container that power gives it control over the whole computer. |
| 23 | Only a relay owned by BlackBox publishes a port. | A test showed that a container with a published port can reach programs on this computer, including the API without a login. |
| 24 | An experiment stores what happened. `PASS`, `FAIL` and `INCONCLUSIVE` are worked out per incident. | One result can then serve several incidents. |
| 25 | A failure must happen twice in a sandbox to count. | A slow moment on this computer can look like a timeout. |
| 26 | Unsupported Compose settings stop the experiment. | Dropping them silently could give a wrong answer. |
| 27 | Stand-ins are recorded from the real service, including delays. | Hand-written answers go out of date, and fast ones hide timeouts. |
| 28 | Queue jobs hold only an experiment number. | PostgreSQL stays the one place with the truth, so losing Redis loses nothing. |
| 29 | Our own halving search instead of the `git bisect` command. | `git bisect` cannot use sandboxes or saved results directly, and it blames only the last change of a pair. |
| 30 | The search does not know Docker or the API. | It can be tested against thousands of made-up causes in seconds. |
| 31 | The worker controls an investigation and asks the control API for each experiment. | Every step uses saved results, so a crash loses at most the experiments that were running. |
| 32 | The small group stays the same during one search. | Results can only be compared if they come from the same setup. |
| 33 | Investigations start only by command. | A sandbox needs memory on this computer, so you choose when. |
| 34 | On Windows the worker looks for `docker.exe`, not `docker`. | A file named `docker` that is not a program can come first in the path. |
| 35 | Claude Opus 5.6 through the official `anthropic` package. | One small dependency. The model needs 30 days of data retention at Anthropic. |
| 36 | The AI gets all files it needs in one message and has no tools. | The shop is small, and an AI without tools cannot do harm by itself. |
| 37 | The repair rules are not part of the check files. | Changing a rule must not make saved experiment results invalid. |
| 38 | The highest possible price is set aside before each AI call. | Checking only afterwards could pass the limit, above all when calls run together. |
| 39 | A declined request is not sent to a second model. | A second model would double the price to set aside. The next round asks again. |
| 40 | If a fixed service's own tests give no clear answer, the fix cannot pass. | Otherwise a fix that makes the tests hang would win. |
