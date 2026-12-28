const { Router } = require('express');

function healthRouter(db) {
  const router = Router();

  // Is the process running?
  router.get('/live', (req, res) => res.json({ status: 'ok' }));

  // Can it do useful work, which needs the database?
  router.get('/ready', async (req, res) => {
    try {
      await db.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch (err) {
      req.log.warn({ err }, 'database is not reachable');
      res.status(503).json({ status: 'unavailable', reason: 'database' });
    }
  });

  return router;
}

module.exports = { healthRouter };
