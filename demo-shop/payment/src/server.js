const { createApp } = require('./app');
const { loadConfig } = require('./config');
const { createDb } = require('./db');
const { createLogger } = require('./logger');
const { migrate } = require('./migrate');

async function main() {
  const logger = createLogger();
  const config = loadConfig(process.env);
  await migrate(logger);

  const db = createDb(logger);
  const server = createApp({ db, config, logger }).listen(config.port, (err) => {
    if (err) throw err;
    logger.info({ port: config.port }, 'listening');
  });

  // Docker sends SIGTERM to stop a container. Finish current requests first.
  const stop = () => {
    logger.info('shutting down');
    server.close(async () => {
      await db.end();
      process.exit(0);
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
