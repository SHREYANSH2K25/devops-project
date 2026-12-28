const express = require('express');
const { createClients } = require('./clients');
const { errorHandler, notFound } = require('./errors');
const { healthRouter } = require('./health');
const { requestLogger } = require('./logger');
const { ordersRouter } = require('./orders');
const { productsRouter } = require('./products');

function createApp({ db, config, logger }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger(logger));
  app.use(express.json({ limit: '100kb' }));
  app.use('/health', healthRouter(db));
  app.use('/products', productsRouter(db));
  app.use('/orders', ordersRouter(db, createClients(config)));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
