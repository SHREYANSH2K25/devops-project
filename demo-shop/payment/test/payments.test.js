const request = require('supertest');
const { createApp } = require('../src/app');
const { createDb } = require('../src/db');
const { createLogger } = require('../src/logger');

const logger = createLogger();
const db = createDb(logger);
const app = createApp({ db, logger });

beforeEach(() => db.query('DELETE FROM payments'));
afterAll(() => db.end());

const payment = { orderId: 501, amountPaise: 49900, cardToken: 'tok_ok' };
const pay = (body) => request(app).post('/payments').send(body);
const countPayments = async () =>
  (await db.query('SELECT count(*)::int AS n FROM payments')).rows[0].n;

test('approves a good card and saves the payment', async () => {
  const res = await pay(payment);
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ orderId: 501, amountPaise: 49900, status: 'approved' });

  const saved = await request(app).get('/payments/by-order/501');
  expect(saved.status).toBe(200);
  expect(saved.body).toEqual(res.body);
});

test.each(['tok_declined', 'tok_unknown'])('records %s as declined', async (cardToken) => {
  const res = await pay({ ...payment, cardToken });
  expect(res.status).toBe(201);
  expect(res.body.status).toBe('declined');
});

test('charges an order only once when the request is repeated', async () => {
  const first = await pay(payment);
  const second = await pay(payment);
  expect(second.status).toBe(200);
  expect(second.body).toEqual(first.body);
  expect(await countPayments()).toBe(1);
});

test('charges an order only once when requests arrive together', async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => pay(payment)));
  expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
  expect(await countPayments()).toBe(1);
});

test('refuses a second payment for a different amount', async () => {
  await pay(payment);
  const res = await pay({ ...payment, amountPaise: 100 });
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('payment_conflict');
});

test.each([
  ['a zero amount', { amountPaise: 0 }],
  ['a fractional amount', { amountPaise: 10.5 }],
  ['a missing card token', { cardToken: undefined }],
  ['a missing order', { orderId: undefined }],
])('rejects %s', async (_, change) => {
  const res = await pay({ ...payment, ...change });
  expect(res.status).toBe(400);
  expect(await countPayments()).toBe(0);
});

test('returns 404 when an order has no payment', async () => {
  const res = await request(app).get('/payments/by-order/999');
  expect(res.status).toBe(404);
});
