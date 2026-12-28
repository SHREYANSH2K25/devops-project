const { Pool } = require('pg');

// Host, database, user and password come from the standard PG* environment variables.
function createDb(logger, options = {}) {
  const pool = new Pool({ max: 10, connectionTimeoutMillis: 3000, ...options });
  // Without this handler, losing an idle connection would crash the process.
  pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'));
  return pool;
}

module.exports = { createDb };
