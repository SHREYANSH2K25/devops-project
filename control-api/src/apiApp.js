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

const span = z.object({
  service: z.string(),
  operation: z.string(),
  startMs: z.number(),
  durationMs: z.number(),
  error: z.boolean(),
});
const testRun = z
  .object({
    result: z.enum(['PASS', 'FAIL', 'INCONCLUSIVE']),
    startedAt: z.iso.datetime({ offset: true }),
    durationMs: z.number().int().nonnegative(),
    reason: z.string().max(500).nullish(),
    failure: z
      .object({ fingerprint: z.string().min(1).max(100), summary: z.string().min(1).max(500) })
      .nullish(),
    trace: z
      .object({
        id: z.string().regex(/^[0-9a-f]{32}$/),
        services: z.array(z.string()),
        spans: z.array(span).max(100),
      })
      .nullish(),
  })
  .refine((r) => (r.result === 'FAIL') === Boolean(r.failure), {
    message: 'Only a FAIL has a failure, and it always has one',
  });

const number = z.number().int().positive().max(2147483647);
const commitParams = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) });
const forIncident = z.object({ incident: z.coerce.number().pipe(number).optional() });
const experimentOutcome = z
  .object({
    outcome: z.enum(['passed', 'failed', 'unclear']),
    fingerprint: z.string().min(1).max(100).nullish(),
    summary: z.string().min(1).max(2000),
    retryable: z.boolean().default(false),
    durationMs: z.number().int().nonnegative(),
    log: z.string().max(20000).nullish(),
  })
  .refine((r) => (r.outcome === 'failed') === Boolean(r.fingerprint), {
    message: 'Only a failed outcome has a fingerprint, and it always has one',
  })
  .refine((r) => !r.retryable || r.outcome === 'unclear', {
    message: 'Only an unclear outcome can be retried',
  });

const newInvestigation = z.object({
  incidentId: number,
  checksHash: z.string().regex(/^[0-9a-f]{64}$/),
});
const investigationResult = z
  .object({
    outcome: z.enum(['found', 'not_proven', 'not_reproduced']),
    summary: z.string().min(1).max(2000),
    report: z.object({
      guilty: z.array(number),
      unsure: z.array(number),
      ruledOut: z.array(z.object({ number, reason: z.string().max(200) })),
      services: z.array(z.string()),
    }),
  })
  .refine((r) => r.outcome !== 'found' || r.report.guilty.length > 0, {
    message: 'A cause that was found names at least one change',
  });

const CHANGE = `id, number, push_id AS "pushId", commit_sha AS "commit", commit_message AS "message",
  committed_at AS "committedAt", service, type, files, replayable`;
const PUSH = `id, source, base_sha AS "base", head_sha AS "head", rewritten,
  created_at AS "createdAt"`;

// Has no login yet, so it must only be reachable from this computer.
function createApiApp({
  db, project, projectId, tracker, deployments, incidents, experiments, investigations, logger,
}) {
  const changeFilter = z.object({
    service: z.enum([...project.services, SHARED]).optional(),
    type: z.enum(['code', 'config', 'database', 'dependency', 'docker']).optional(),
  });
  const combination = z.object({
    changes: z.array(number).max(1000),
    services: z.array(z.enum(project.services)).default([]),
  });
  const newStep = combination.extend({ purpose: z.string().min(1).max(100) });
  const newExperiment = combination.extend({
    incidentId: number,
    checksHash: z.string().regex(/^[0-9a-f]{64}$/),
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

  app.post('/test-runs', async (req, res) =>
    res.status(201).json(await incidents.record(validate(testRun, req.body))));
  app.get('/test-runs', async (req, res) => res.json(await incidents.listRuns()));
  app.get('/incidents', async (req, res) => res.json(await incidents.list()));
  app.get('/incidents/:id', async (req, res) =>
    res.json(await incidents.find(validate(idParams, req.params).id)));

  app.post('/experiments', async (req, res) => {
    const { created, experiment } = await experiments.request(validate(newExperiment, req.body));
    res.status(created ? 201 : 200).json(experiment);
  });
  app.get('/experiments', async (req, res) => res.json(await experiments.list()));
  app.get('/experiments/:id', async (req, res) => {
    const { incident } = validate(forIncident, req.query);
    res.json(await experiments.view(validate(idParams, req.params).id, incident));
  });
  app.post('/experiments/:id/start', async (req, res) =>
    res.json(await experiments.start(validate(idParams, req.params).id)));
  app.post('/experiments/:id/finish', async (req, res) => {
    const { id } = validate(idParams, req.params);
    await experiments.finish(id, validate(experimentOutcome, req.body));
    res.json(await experiments.view(id));
  });

  app.post('/investigations', async (req, res) => {
    const { created, investigation } = await investigations.request(validate(newInvestigation, req.body));
    res.status(created ? 201 : 200).json(investigation);
  });
  app.get('/investigations', async (req, res) => res.json(await investigations.list()));
  app.get('/investigations/:id', async (req, res) =>
    res.json(await investigations.find(validate(idParams, req.params).id)));
  app.post('/investigations/:id/start', async (req, res) =>
    res.json(await investigations.start(validate(idParams, req.params).id)));
  app.post('/investigations/:id/experiments', async (req, res) => {
    const { id } = validate(idParams, req.params);
    res.json(await investigations.addExperiment(id, validate(newStep, req.body)));
  });
  app.post('/investigations/:id/finish', async (req, res) => {
    const { id } = validate(idParams, req.params);
    await investigations.finish(id, validate(investigationResult, req.body));
    res.json(await investigations.find(id));
  });

  app.get('/commits/:sha/source', async (req, res) =>
    res.type('application/x-tar').send(await experiments.source(validate(commitParams, req.params).sha)));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApiApp };
