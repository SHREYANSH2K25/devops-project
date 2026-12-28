const { BASE_URL, call, checkout } = require('./shop');

// Checkout may legitimately take a few seconds, so allow more than Jest's default of 5.
jest.setTimeout(30000);

test('serves the web page', async () => {
  const res = await fetch(BASE_URL);
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('<div id="root">');
});

test('a shopper can check out, and both services save the result', async () => {
  const placed = await checkout();
  expect(placed.status).toBe(201);
  expect(placed.body).toMatchObject({ status: 'paid', totalPaise: 69700 });

  const order = await call(`/orders/${placed.body.id}`);
  expect(order.body).toEqual(placed.body);

  const payment = await call(`/payments/by-order/${placed.body.id}`);
  expect(payment.body).toMatchObject({ status: 'approved', amountPaise: 69700 });
});

test.each(['tok_declined', 'tok_unknown'])('%s does not produce a paid order', async (cardToken) => {
  const res = await checkout({ cardToken });
  expect(res.status).toBe(402);
  const { orderId } = res.body.error.details;
  expect((await call(`/orders/${orderId}`)).body.status).toBe('payment_declined');
});

test('an unknown user cannot check out', async () => {
  const res = await checkout({ userId: 2147483647 });
  expect(res.status).toBe(422);
  expect(res.body.error.code).toBe('user_not_found');
});

test('the public address cannot create payments directly', async () => {
  const res = await call('/payments', { orderId: 1, amountPaise: 100, cardToken: 'tok_ok' });
  expect(res.status).toBe(403);
});
