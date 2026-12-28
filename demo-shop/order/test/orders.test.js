const http = require('node:http');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createDb } = require('../src/db');
const { createLogger } = require('../src/logger');

const logger = createLogger();
const db = createDb(logger);

// Small stand-ins for the User and Payment services. Each test chooses how they reply.
let userReply;
let paymentReply;
let charges;
let app;
let config;
const servers = [];

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function sendJson(res, { status, body = {}, delayMs = 0 }) {
  setTimeout(() => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }, delayMs);
}

beforeAll(async () => {
  config = {
    userUrl: await startServer((req, res) => sendJson(res, userReply)),
    userTimeoutMs: 1000,
    paymentUrl: await startServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      charges.push(JSON.parse(Buffer.concat(chunks)));
      sendJson(res, paymentReply);
    }),
    paymentTimeoutMs: 1000,
  };
  app = createApp({ db, logger, config });
});

beforeEach(async () => {
  userReply = { status: 200 };
  paymentReply = { status: 201, body: { status: 'approved' } };
  charges = [];
  await db.query('TRUNCATE orders CASCADE');
});

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await db.end();
});

const order = {
  userId: 1,
  items: [
    { productId: 1, quantity: 2 },
    { productId: 2, quantity: 1 },
  ],
  cardToken: 'tok_ok',
};
const checkout = (changes, target = app) =>
  request(target).post('/orders').send({ ...order, ...changes });
const countOrders = async () => (await db.query('SELECT count(*)::int AS n FROM orders')).rows[0].n;

async function expectStoredStatus(orderId, status) {
  const saved = await request(app).get(`/orders/${orderId}`);
  expect(saved.body.status).toBe(status);
}

test('lists the products', async () => {
  const res = await request(app).get('/products');
  expect(res.status).toBe(200);
  expect(res.body[0]).toEqual({ id: 1, name: 'Notebook', pricePaise: 9900 });
});

test('places a paid order and charges the total from its own prices', async () => {
  const res = await checkout({ totalPaise: 1 }); // a made-up total must be ignored
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ status: 'paid', totalPaise: 69700 });
  expect(charges).toEqual([{ orderId: res.body.id, amountPaise: 69700, cardToken: 'tok_ok' }]);

  const saved = await request(app).get(`/orders/${res.body.id}`);
  expect(saved.body).toEqual(res.body);
});

test('reports a declined card', async () => {
  paymentReply = { status: 201, body: { status: 'declined' } };
  const res = await checkout();
  expect(res.status).toBe(402);
  expect(res.body.error.code).toBe('payment_declined');
  await expectStoredStatus(res.body.error.details.orderId, 'payment_declined');
});

test('reports a payment that takes too long', async () => {
  paymentReply = { status: 201, body: { status: 'approved' }, delayMs: 500 };
  const impatient = createApp({ db, logger, config: { ...config, paymentTimeoutMs: 100 } });
  const res = await checkout({}, impatient);
  expect(res.status).toBe(504);
  expect(res.body.error.code).toBe('payment_timeout');
  await expectStoredStatus(res.body.error.details.orderId, 'payment_unknown');
});

test('reports a payment service that fails', async () => {
  paymentReply = { status: 500 };
  const res = await checkout();
  expect(res.status).toBe(502);
  expect(res.body.error.code).toBe('payment_unavailable');
  await expectStoredStatus(res.body.error.details.orderId, 'payment_unknown');
});

test('refuses an unknown user without charging', async () => {
  userReply = { status: 404 };
  const res = await checkout();
  expect(res.status).toBe(422);
  expect(res.body.error.code).toBe('user_not_found');
  expect(charges).toEqual([]);
});

test('refuses to continue when the user service fails', async () => {
  userReply = { status: 500 };
  const res = await checkout();
  expect(res.status).toBe(503);
  expect(await countOrders()).toBe(0);
});

test('refuses an unknown product and saves nothing', async () => {
  const res = await checkout({ items: [{ productId: 9999, quantity: 1 }] });
  expect(res.status).toBe(422);
  expect(res.body.error.code).toBe('product_not_found');
  expect(await countOrders()).toBe(0);
  expect(charges).toEqual([]);
});

test.each([
  ['an empty cart', { items: [] }],
  ['a zero quantity', { items: [{ productId: 1, quantity: 0 }] }],
  [
    'the same product twice',
    { items: [{ productId: 1, quantity: 1 }, { productId: 1, quantity: 2 }] },
  ],
  ['a missing user', { userId: undefined }],
  ['a missing card', { cardToken: undefined }],
])('rejects %s', async (_, changes) => {
  const res = await checkout(changes);
  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe('invalid_request');
  expect(charges).toEqual([]);
});

test('returns 404 for an unknown order', async () => {
  expect((await request(app).get('/orders/2147483647')).status).toBe(404);
});
