const { Router } = require('express');
const { z } = require('zod');
const { ApiError, validate } = require('./errors');
const { authorize } = require('./processor');

const MAX_INT = 2147483647; // the largest value a PostgreSQL integer can hold
const COLUMNS = 'id, order_id AS "orderId", amount_paise AS "amountPaise", status';

const orderParams = z.object({ orderId: z.coerce.number().int().positive().max(MAX_INT) });
const newPayment = z.object({
  orderId: z.number().int().positive().max(MAX_INT),
  amountPaise: z.number().int().positive().max(MAX_INT),
  cardToken: z.string().min(1).max(100),
});

function paymentsRouter(db) {
  const router = Router();

  async function findByOrder(orderId) {
    const { rows } = await db.query(`SELECT ${COLUMNS} FROM payments WHERE order_id = $1`, [
      orderId,
    ]);
    return rows[0];
  }

  // Paying for the same order again returns the first result instead of charging twice.
  function repeatOf(existing, payment) {
    if (existing.amountPaise !== payment.amountPaise) {
      throw new ApiError(
        409,
        'payment_conflict',
        'This order already has a payment for a different amount.',
      );
    }
    return existing;
  }

  router.post('/', async (req, res) => {
    const payment = validate(newPayment, req.body);

    const existing = await findByOrder(payment.orderId);
    if (existing) return res.json(repeatOf(existing, payment));

    const status = await authorize(payment);
    const { rows } = await db.query(
      `INSERT INTO payments (order_id, amount_paise, status) VALUES ($1, $2, $3)
       ON CONFLICT (order_id) DO NOTHING RETURNING ${COLUMNS}`,
      [payment.orderId, payment.amountPaise, status],
    );
    if (rows.length === 1) return res.status(201).json(rows[0]);

    // Two requests raced and the other one saved first.
    return res.json(repeatOf(await findByOrder(payment.orderId), payment));
  });

  router.get('/by-order/:orderId', async (req, res) => {
    const { orderId } = validate(orderParams, req.params);
    const payment = await findByOrder(orderId);
    if (!payment) throw new ApiError(404, 'payment_not_found', 'No payment for this order.');
    res.json(payment);
  });

  return router;
}

module.exports = { paymentsRouter };
