// Every failure becomes an Error with a message that can be shown to the shopper.
async function call(path, options) {
  let res;
  try {
    res = await fetch(`/api${path}`, options);
  } catch {
    throw new Error('The shop could not be reached.');
  }
  // nginx answers with HTML, not JSON, when a service is down.
  const body = await res.json().catch(() => null);
  if (!res.ok || body === null) {
    const error = new Error(body?.error?.message ?? 'The shop is not available right now.');
    error.code = body?.error?.code;
    error.orderId = body?.error?.details?.orderId;
    throw error;
  }
  return body;
}

export const getUsers = () => call('/users');
export const getProducts = () => call('/products');
export const placeOrder = (order) =>
  call('/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(order),
  });
