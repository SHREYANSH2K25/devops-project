const express = require('express');
const { z } = require('zod');
const { SHARED } = require('./classify');
const { ApiError, errorHandler, notFound, validate } = require('./errors');
const { healthRouter } = require('./health');
const { requestLogger } = require('./logger');

const idParams = z.object({ id: z.coerce.number().int().positive().max(2147483647) });
const newDeployment = z.object({
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  allowOlder: z.boolean().default(false),
});
const deploymentResult = z.object({
  status: z.enum(['succeeded', 'failed']),
  error: z.string().max(5000).optional(),
});

const CHANGE = `id, number, push_id AS "pushId", commit_sha AS "commit", commit_message AS "message",
  committed_at AS "committedAt", service, type, files, replayable`;
const PUSH = `id, source, base_sha AS "base", head_sha AS "head", rewritten,
  created_at AS "createdAt"`;

// Has no login yet, so it must only be reachable from this computer.
function createApiApp({ db, project, projectId, tracker, deployments, logger }) {
  const changeFilter = z.object({
    service: z.enum([...project.services, SHARED]).optional(),
    type: z.enum(['code', 'config', 'database', 'dependency', 'docker']).optional(),
  });
  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger(logger));
  app.use(express.json({ limit: '100kb' }));
  app.use('/health', healthRouter(db));

  app.post('/sync', async (req, res) => res.json(await tracker.sync()));

  app.get('/pushes', async (req, res) => {
    const { rows } = await db.query(
      `SELECT ${PUSH}, (SELECT count(*)::int FROM changes WHERE push_id = pushes.id) AS "changeCount"
       FROM pushes WHERE project_id = $1 ORDER BY id DESC LIMIT 100`,
      [projectId],
    );
    res.json(rows);
  });

  app.get('/pushes/:id', async (req, res) => {
    const { id } = validate(idParams, req.params);
    const { rows } = await db.query(
      `SELECT ${PUSH}, ignored_files AS "ignoredFiles" FROM pushes WHERE id = $1 AND project_id = $2`,
      [id, projectId],
    );
    if (rows.length === 0) throw new ApiError(404, 'push_not_found', 'No such push.');
    const changes = await db.query(
      `SELECT ${CHANGE} FROM changes WHERE push_id = $1 ORDER BY number`,
      [id],
    );
    res.json({ ...rows[0], changes: changes.rows });
  });

  app.get('/changes', async (req, res) => {
    const { service, type } = validate(changeFilter, req.query);
    const { rows } = await db.query(
      `SELECT ${CHANGE} FROM changes
       WHERE project_id = $1 AND ($2::text IS NULL OR service = $2) AND ($3::text IS NULL OR type = $3)
       ORDER BY number DESC LIMIT 100`,
      [projectId, service ?? null, type ?? null],
    );
    res.json(rows);
  });

  app.get('/changes/:number/patch', async (req, res) => {
    const { id } = validate(idParams, { id: req.params.number });
    const { rows } = await db.query('SELECT patch FROM changes WHERE number = $1 AND project_id = $2', [
      id, projectId,
    ]);
    if (rows.length === 0) throw new ApiError(404, 'change_not_found', 'No such change.');
    res.set('X-Content-Type-Options', 'nosniff').type('text/plain').send(rows[0].patch);
  });

  app.get('/deployments', async (req, res) => res.json(await deployments.list()));
  app.get('/deployments/:id', async (req, res) =>
    res.json(await deployments.find(validate(idParams, req.params).id)));
  app.post('/deployments', async (req, res) =>
    res.status(201).json(await deployments.start(validate(newDeployment, req.body))));
  app.post('/deployments/:id/finish', async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.json(await deployments.finish(id, validate(deploymentResult, req.body)));
  });

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApiApp };
