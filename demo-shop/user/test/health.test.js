const request = require('supertest');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { createDb } = require('../src/db');
const { createLogger } = require('../src/logger');

const logger = createLogger();
const config = loadConfig(process.env);
const db = createDb(logger);
afterAll(() => db.end());

test('is live and ready when the database is up', async () => {
  const app = createApp({ db, config, logger });
  expect((await request(app).get('/health/live')).status).toBe(200);
  expect((await request(app).get('/health/ready')).status).toBe(200);
});

test('is live but not ready when the database is down', async () => {
  const lostDb = createDb(logger, { port: 1 }); // nothing listens on port 1
  const app = createApp({ db: lostDb, config, logger });
  expect((await request(app).get('/health/live')).status).toBe(200);
  expect((await request(app).get('/health/ready')).status).toBe(503);
  await lostDb.end();
});
