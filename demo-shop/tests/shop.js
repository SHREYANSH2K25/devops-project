// Small client for the running shop, shared by the end-to-end tests and the scenario runner.
const BASE_URL = process.env.SHOP_URL || 'http://localhost:8080';

const ORDER = {
  userId: 1,
  items: [
    { productId: 1, quantity: 2 },
    { productId: 2, quantity: 1 },
  ],
  cardToken: 'tok_ok',
};

async function call(path, body, baseUrl = BASE_URL) {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const checkout = (changes, baseUrl) => call('/orders', { ...ORDER, ...changes }, baseUrl);

module.exports = { BASE_URL, call, checkout };
