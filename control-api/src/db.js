const { Pool } = require('pg');

// Host, database, user and password come from the standard PG* environment variables.
function createDb(logger, options = {}) {
  const pool = new Pool({ max: 10, connectionTimeoutMillis: 3000, ...options });
  // Without this handler, losing an idle connection would crash the process.
  pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'));
  return pool;
}

// Runs `work` so that either everything it writes is saved or nothing is.
async function inTransaction(db, work) {
  const client = await db.connect();
  let failure;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    failure = err;
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release(Boolean(failure));
  }
}

module.exports = { createDb, inTransaction };
