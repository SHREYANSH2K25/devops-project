# APIs

- [Demo shop](#demo-shop-api)
- [BlackBox](#blackbox-api)

# Demo shop API

Base address: `http://localhost:8080/api`. All money is in whole paise (100 paise = 1 rupee).

| Method and path | Purpose | Success |
|---|---|---|
| `GET /users` | List users (first 100) | 200 |
| `GET /users/:id` | One user | 200 |
| `POST /users` | Create a user: `{ name, email }` | 201 |
| `GET /products` | List products | 200 |
| `POST /orders` | Check out | 201 |
| `GET /orders/:id` | One order with its items | 200 |
| `GET /payments/by-order/:orderId` | The payment for an order | 200 |

`POST /payments` exists, but only inside the Docker network, for the Order service. From outside it returns 403.

## Check out

```json
{
  "userId": 1,
  "items": [{ "productId": 1, "quantity": 2 }],
  "cardToken": "tok_ok"
}
```

`tok_ok` is approved. Any other token, such as `tok_declined`, is declined. Quantities go from 1 to 10, and each product may appear once.

```json
{
  "id": 1,
  "userId": 1,
  "totalPaise": 19800,
  "status": "paid",
  "items": [{ "productId": 1, "quantity": 2, "unitPricePaise": 9900 }]
}
```

## Errors

```json
{ "error": { "code": "payment_timeout", "message": "The payment took too long.", "details": { "orderId": 7 } } }
```

Rely on `code`, not `message`. `details` is not always present.

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_request` | Missing or wrong fields, listed in `details` |
| 402 | `payment_declined` | The card was declined |
| 404 | `user_not_found`, `order_not_found`, `payment_not_found`, `route_not_found` | It does not exist |
| 409 | `email_taken` | Another user has this email |
| 409 | `payment_conflict` | The order already has a payment for a different amount |
| 413 | `invalid_request` | The request body is larger than 100 KB |
| 422 | `user_not_found`, `product_not_found` | The order refers to something that does not exist |
| 500 | `internal_error` | Unexpected failure, for example a lost database |
| 502 | `payment_unavailable` | Payment failed or could not be reached |
| 503 | `user_unavailable` | The user could not be checked |
| 504 | `payment_timeout` | Payment did not answer in time |

nginx answers with its own HTML page, not this format, when a service is down, when an `/api` path does not exist (404) and when `POST /payments` is refused (403).

# BlackBox API

Base address: `http://localhost:4000`, only from this computer. Errors use the same format as the shop. Lists return the newest 100 items.

| Method and path | Purpose |
|---|---|
| `GET /health/live`, `GET /health/ready` | Health checks |
| `POST /sync` | Read pushes that were missed |
| `GET /pushes` | Pushes, with the number of changes in each |
| `GET /pushes/:id` | One push with its changes and ignored files |
| `GET /changes?service=order&type=config` | Changes; both filters are optional |
| `GET /changes/:number/patch` | The exact patch, as text |
| `GET /deployments`, `GET /deployments/:id` | Deployments; a single one lists its changes |
| `POST /deployments` | Start recording: `{ commit, allowOlder }` |
| `POST /deployments/:id/finish` | Report the result: `{ status, error }` |
| `GET /incidents` | Incidents |
| `GET /incidents/:id` | One incident with its suspect changes, last good run and first failed run |
| `GET /test-runs` | Results of the checks |
| `POST /test-runs` | Used by the engine to report a result |
| `POST /experiments` | Test a combination, or get its saved result: `{ incidentId, changes, services, checksHash }` |
| `GET /experiments` | Experiments |
| `GET /experiments/:id?incident=1` | One experiment. With `incident`, it includes `result` |
| `POST /experiments/:id/start`, `POST /experiments/:id/finish` | Used by the worker |
| `POST /investigations` | Find the cause of an incident, or get the one already found: `{ incidentId, checksHash }` |
| `GET /investigations` | Investigations |
| `GET /investigations/:id` | One investigation with its experiments and answer |
| `POST /investigations/:id/start`, `.../experiments`, `.../finish` | Used by the worker |
| `POST /repairs` | Repair an incident whose cause is known, or get the repair that already found a fix: `{ incidentId }`. **This can spend money on AI** |
| `GET /repairs` | Repairs |
| `GET /repairs/:id` | One repair with its fixes, test stages and cost |
| `GET /fixes/:id/patch` | A fix as a patch |
| `GET /spending` | AI costs so far and the limits, in millionths of a dollar |
| `POST /repairs/:id/start`, `.../fixes`, `.../ai-calls`, `.../finish` | Used by the worker |
| `POST /fixes/:id/finish`, `POST /ai-calls/:id/finish` | Used by the worker |
| `GET /commits/:sha/source` | The app's files at a good version, or at one being repaired, as a tar file. Used by the worker |

`npm run deploy`, `npm run experiment`, `npm run investigate`, `npm run repair`, the engine and the worker use the `POST` addresses. You rarely need to call them yourself.

| Status | Code | Meaning |
|---|---|---|
| 409 | `branch_not_found` | The watched branch does not exist on GitHub |
| 409 | `unrelated_history` | The branch was replaced by one with no shared history |
| 409 | `commit_not_recorded` | BlackBox has not read this commit |
| 409 | `would_remove_changes` | The version lacks changes that are live now |
| 409 | `deployment_running`, `deployment_finished` | Another one is running, or this one is already over |
| 402 | `spending_limit` | The next AI call could pass a spending limit |
| 409 | `experiment_finished`, `investigation_finished`, `repair_finished`, `fix_finished` | It is finished and read-only |
| 409 | `cause_unknown` | The cause of the incident has not been found yet |
| 409 | `fix_exists`, `fix_not_passed`, `call_not_open` | The worker reported something that does not fit what is stored |
| 409 | `try_again` | An investigation or repair finished at that very moment |
| 422 | `no_good_version` | The incident has no earlier pass to start from |
| 422 | `change_not_found`, `already_in_base` | The change does not exist, or the good version already has it |
| 422 | `not_replayable` | The change resolves a merge conflict and cannot be applied alone |
| 422 | `service_missing` | A changed service was left out of `services` |
| 503 | `queue_unavailable` | Redis cannot be reached |

## Experiments

`changes` holds change numbers in any order. An empty list tests the good version alone. `services` lists the services that run for real; an empty list means the entire app. `checksHash` identifies the check files, so results are not reused after the checks change.

An experiment stores what happened (`outcome`: `passed`, `failed` or `unclear`). `result` compares that with one incident:

| `result` | When |
|---|---|
| `PASS` | All checks passed |
| `FAIL` | It failed with the incident's fingerprint |
| `INCONCLUSIVE` | A different failure, a clash, a broken build, a time limit or a BlackBox problem |

`retryable: true` means asking again starts a new experiment.

## Investigations

`outcome` is `found`, `not_proven` or `not_reproduced`, and `summary` says why. `report` holds change numbers:

| Field | Meaning |
|---|---|
| `guilty` | The cause. If the outcome is `not_proven`, the smallest group seen to fail so far |
| `unsure` | Guilty changes that could not be left out, because that was `INCONCLUSIVE` |
| `ruledOut` | Changes that were not tested, with the reason |
| `services` | The services that ran for real during the search; empty means the entire app |

There is one investigation per incident at a time. A cause that was found is final; after any other outcome, asking again starts a new investigation.

## Repairs

`outcome` is `fix_found`, `no_fix` or `stopped`, and `summary` says why. Each fix has a `result`:

| `result` | When |
|---|---|
| `PASS` | It passed every stage |
| `FAIL` | A test failed |
| `INCONCLUSIVE` | The tests gave no clear answer. This never counts as a pass |
| `REFUSED` | It broke a rule, or the AI gave no usable answer. It was not tested |
| `NOT_NEEDED` | A smaller fix had already passed |

## Webhook

`POST http://localhost:4001/webhooks/github` receives GitHub's messages.

| Reply | When |
|---|---|
| 202 `accepted` | A push to the watched branch; it is processed after the reply |
| 200 `duplicate` | This delivery was already received |
| 200 `ignored` or `pong` | Another branch or event, or GitHub's test message |
| 401 `bad_signature` | The signature is missing or wrong |
| 422 `unknown_repository` | A different repository |
