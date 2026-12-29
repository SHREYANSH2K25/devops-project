const path = require('node:path');
const { Client } = require('pg');

// Points the tests at BlackBox's own test database and migrates it.
module.exports = async () => {
  process.loadEnvFile(path.join(__dirname, '..', '..', 'deploy', '.env'));
  Object.assign(process.env, {
    PGHOST: '127.0.0.1',
    PGPORT: process.env.BLACKBOX_DB_PORT,
    PGUSER: 'blackbox',
    PGPASSWORD: process.env.BLACKBOX_DB_PASSWORD,
    PGDATABASE: 'blackbox_test',
    LOG_LEVEL: 'silent',
  });
  const { migrate } = require('../src/migrate');
  await migrate({ debug() {}, info() {}, warn: console.warn, error: console.error });

  const client = new Client();
  await client.connect();
  await client.query('TRUNCATE projects CASCADE'); // rows left by earlier test runs
  await client.end();
};
