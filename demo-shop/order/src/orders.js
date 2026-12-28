const { Router } = require('express');
const { z } = require('zod');
const { ApiError, validate } = require('./errors');
const store = require('./orderStore');

const MAX_INT = 2147483647; // the largest value a PostgreSQL integer can hold
const id = z.number().int().positive().max(MAX_INT);

const idParams = z.object({ id: z.coerce.number().pipe(id) });
const newOrder = z.object({
  userId: id,
  items: z
    .array(z.object({ productId: id, quantity: z.number().int().min(1).max(10) }))
    .min(1)
    .max(20)
    .refine((items) => new Set(items.map((i) => i.productId)).size === items.length, {
      message: 'Each product may appear only once',
    }),
  cardToken: z.string().min(1).max(100),
});

function ordersRouter(db, clients) {
  const router = Router();

  router.post('/', async (req, res) => {
    const { userId, items, cardToken } = validate(newOrder, req.body);

    if (!(await clients.userExists(userId))) {
      throw new ApiError(422, 'user_not_found', 'No such user.');
    }

    // Saved before charging, so there is always a record of what was attempted.
    const order = await store.createPending(db, userId, items);

    let payment;
    try {
      payment = await clients.charge({
        orderId: order.id,
        amountPaise: order.totalPaise,
        cardToken,
      });
    } catch (err) {
      req.log.warn({ err, orderId: order.id }, 'payment did not finish');
      await store.setStatus(db, order.id, 'payment_unknown');
      err.details = { orderId: order.id };
      throw err;
    }

    if (payment === 'declined') {
      await store.setStatus(db, order.id, 'payment_declined');
      throw new ApiError(402, 'payment_declined', 'The card was declined.', { orderId: order.id });
    }

    await store.setStatus(db, order.id, 'paid');
    res.status(201).json({ ...order, status: 'paid' });
  });

  router.get('/:id', async (req, res) => {
    const order = await store.find(db, validate(idParams, req.params).id);
    if (!order) throw new ApiError(404, 'order_not_found', 'No such order.');
    res.json(order);
  });

  return router;
}

module.exports = { ordersRouter };
