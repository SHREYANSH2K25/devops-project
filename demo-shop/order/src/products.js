const { Router } = require('express');

function productsRouter(db) {
  const router = Router();

  router.get('/', async (req, res) => {
    const { rows } = await db.query(
      'SELECT id, name, price_paise AS "pricePaise" FROM products ORDER BY name, id LIMIT 100',
    );
    res.json(rows);
  });

  return router;
}

module.exports = { productsRouter };
