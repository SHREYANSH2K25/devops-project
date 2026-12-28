const express = require('express');
const { errorHandler, notFound } = require('./errors');
const { healthRouter } = require('./health');
const { requestLogger } = require('./logger');
const { paymentsRouter } = require('./payments');

function createApp({ db, logger }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger(logger));
  app.use(express.json({ limit: '100kb' }));
  app.use('/health', healthRouter(db));
  app.use('/payments', paymentsRouter(db));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
