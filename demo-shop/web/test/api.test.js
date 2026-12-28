import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { getUsers, placeOrder } from '../src/api.js';

afterEach(() => mock.restoreAll());
const reply = (body, status) => mock.method(globalThis, 'fetch', async () => new Response(body, { status }));

test('passes on the error message and order ID from the API', async () => {
  reply(
    JSON.stringify({
      error: { code: 'payment_timeout', message: 'The payment took too long.', details: { orderId: 7 } },
    }),
    504,
  );
  await assert.rejects(placeOrder({}), {
    code: 'payment_timeout',
    message: 'The payment took too long.',
    orderId: 7,
  });
});

test('gives a readable message when nginx answers with HTML', async () => {
  reply('<html>502 Bad Gateway</html>', 502);
  await assert.rejects(getUsers(), { message: 'The shop is not available right now.' });
});
