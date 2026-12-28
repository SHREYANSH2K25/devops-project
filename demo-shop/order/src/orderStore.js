const { ApiError } = require('./errors');

// Saves an order and its items together: either everything is saved or nothing.
async function createPending(db, userId, items) {
  const productIds = items.map((i) => i.productId);
  const client = await db.connect();
  let failure;
  try {
    await client.query('BEGIN');

    const { rows: products } = await client.query(
      'SELECT id, price_paise AS "pricePaise" FROM products WHERE id = ANY($1)',
      [productIds],
    );
    const prices = new Map(products.map((p) => [p.id, p.pricePaise]));
    if (prices.size !== items.length) {
      throw new ApiError(422, 'product_not_found', 'One of the products does not exist.');
    }

    // Prices come from our database, never from the browser.
    const lines = items.map((i) => ({ ...i, unitPricePaise: prices.get(i.productId) }));
    const totalPaise = lines.reduce((sum, l) => sum + l.quantity * l.unitPricePaise, 0);

    const { rows } = await client.query(
      'INSERT INTO orders (user_id, total_paise) VALUES ($1, $2) RETURNING id, status',
      [userId, totalPaise],
    );
    const order = rows[0];
    await client.query(
      `INSERT INTO order_items (order_id, product_id, quantity, unit_price_paise)
       SELECT $1, * FROM unnest($2::int[], $3::int[], $4::int[])`,
      [
        order.id,
        productIds,
        lines.map((l) => l.quantity),
        lines.map((l) => l.unitPricePaise),
      ],
    );

    await client.query('COMMIT');
    return { id: order.id, userId, totalPaise, status: order.status, items: lines };
  } catch (err) {
    failure = err;
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    // A connection that hit an unexpected error is thrown away, not reused.
    client.release(Boolean(failure) && !(failure instanceof ApiError));
  }
}

async function setStatus(db, orderId, status) {
  await db.query('UPDATE orders SET status = $2 WHERE id = $1', [orderId, status]);
}

async function find(db, orderId) {
  const { rows } = await db.query(
    `SELECT id, user_id AS "userId", total_paise AS "totalPaise", status
     FROM orders WHERE id = $1`,
    [orderId],
  );
  if (rows.length === 0) return undefined;
  const { rows: items } = await db.query(
    `SELECT product_id AS "productId", quantity, unit_price_paise AS "unitPricePaise"
     FROM order_items WHERE order_id = $1 ORDER BY product_id`,
    [orderId],
  );
  return { ...rows[0], items };
}

module.exports = { createPending, setStatus, find };
