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
