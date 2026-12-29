const path = require('node:path');
const { Client } = require('pg');

// Applies every migration that has not run yet. A database lock stops two
// copies of the service from migrating at the same time.
async function migrate(logger) {
  const { runner } = await import('node-pg-migrate');
  const client = new Client();
  await client.connect();
  try {
    return await runner({
      dbClient: client,
      dir: path.join(__dirname, '..', 'migrations'),
      direction: 'up',
      migrationsTable: 'pgmigrations',
      logger,
    });
  } finally {
    await client.end();
  }
}

module.exports = { migrate };
