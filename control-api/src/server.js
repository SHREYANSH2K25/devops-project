const path = require('node:path');
const { createApiApp } = require('./apiApp');
const { loadConfig } = require('./config');
const { createDb } = require('./db');
const { createDeployments } = require('./deployments');
const { createExperiments } = require('./experiments');
const { createIncidents } = require('./incidents');
const { createInvestigations } = require('./investigations');
const { createLogger } = require('./logger');
const { migrate } = require('./migrate');
const { loadProject } = require('./project');
const { createQueue } = require('./queue');
const { createRepairs } = require('./repairs');
const { createRepository } = require('./repository');
const { createTracker, ensureProject } = require('./tracker');
const { createWebhookApp } = require('./webhookApp');

async function main() {
  const logger = createLogger();
  const config = loadConfig(process.env);
  const project = loadProject(config.projectFile);
  await migrate(logger);

  const db = createDb(logger);
  const projectId = await ensureProject(db, project);
  const repo = createRepository(path.join(config.dataDir, `${project.name}.git`), project.cloneUrl);
  const tracker = createTracker({ db, repo, project, projectId, logger });
  const deployments = createDeployments({ db, repo, projectId });
  const incidents = createIncidents({ db, projectId, logger });
  const experimentQueue = createQueue('experiments', config.redis, logger);
  const experiments = createExperiments({
    db, repo, project, projectId, queue: experimentQueue, logger,
  });
  const investigationQueue = createQueue('investigations', config.redis, logger);
  const investigations = createInvestigations({
    db, projectId, experiments, queue: investigationQueue, logger,
  });
  const repairQueue = createQueue('repairs', config.redis, logger);
  const repairs = createRepairs({
    db, projectId, queue: repairQueue, limits: config.aiLimits, logger,
  });
  const shared = { db, project, projectId, tracker, logger };

  const listen = (app, port, name) =>
    app.listen(port, (err) => {
      if (err) throw err;
      logger.info({ port }, `${name} listening`);
    });
  const servers = [
    listen(
      createApiApp({ ...shared, deployments, incidents, experiments, investigations, repairs }),
      config.apiPort, 'api',
    ),
    listen(createWebhookApp({ ...shared, secret: config.webhookSecret }), config.webhookPort, 'webhook'),
  ];

  // Catch up on anything that arrived or was pushed while BlackBox was off.
  tracker
    .resume()
    .then(() => tracker.sync())
    .catch((err) => logger.warn({ reason: err.message }, 'could not catch up at startup'));

  const queues = [
    [experimentQueue, experiments], [investigationQueue, investigations], [repairQueue, repairs],
  ];
  for (const [queue, jobs] of queues) {
    queue
      .ready()
      .then(() => jobs.requeueUnfinished())
      .catch((err) => logger.warn({ reason: err.message }, 'could not requeue jobs at startup'));
  }

  const stop = async () => {
    logger.info('shutting down');
    await Promise.all(servers.map((s) => new Promise((done) => { s.close(done); })));
    await tracker.idle();
    for (const [queue] of queues) await queue.close().catch(() => {});
    await db.end();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
