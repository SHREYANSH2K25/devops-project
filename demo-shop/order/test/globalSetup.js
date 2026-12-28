const path = require('node:path');

// Points the tests at this service's own _test database and migrates it.
module.exports = async () => {
  process.loadEnvFile(path.join(__dirname, '..', '..', '.env'));
  Object.assign(process.env, {
    PGHOST: '127.0.0.1',
    PGPORT: process.env.POSTGRES_PORT,
    PGUSER: process.env.POSTGRES_USER,
    PGPASSWORD: process.env.POSTGRES_PASSWORD,
    PGDATABASE: 'orders_test',
    LOG_LEVEL: 'silent',
    USER_URL: 'http://127.0.0.1:1',
    USER_TIMEOUT_MS: '1000',
    PAYMENT_URL: 'http://127.0.0.1:1',
    PAYMENT_TIMEOUT_MS: '1000',
  });
  const { migrate } = require('../src/migrate');
  await migrate({ debug() {}, info() {}, warn: console.warn, error: console.error });
};
