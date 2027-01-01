const crypto = require('node:crypto');
const request = require('supertest');
const { createApiApp } = require('../src/apiApp');
const { createDb } = require('../src/db');
const { createDeployments } = require('../src/deployments');
const { createExperiments } = require('../src/experiments');
const { createIncidents } = require('../src/incidents');
const { createInvestigations } = require('../src/investigations');
const { createLogger } = require('../src/logger');
const { createRepairs } = require('../src/repairs');
const { createTracker, ensureProject } = require('../src/tracker');
const { createWebhookApp } = require('../src/webhookApp');
const { createTestRepo } = require('./testRepo');

const SECRET = 'a-secret-that-is-only-used-in-tests';

// BlackBox watching a temporary repository, with a real database.
async function startBlackBox() {
  const t = createTestRepo();
  const logger = createLogger();
  const db = createDb(logger);
  const { repo, project } = t;
  const projectId = await ensureProject(db, project);
  const tracker = createTracker({ db, repo, project, projectId, logger });
  const deployments = createDeployments({ db, repo, projectId });
  const incidents = createIncidents({ db, projectId, logger });
  const queued = [];
  const queue = { enqueue: async (id) => { queued.push(id); } };
  const experiments = createExperiments({ db, repo, project, projectId, queue, logger });
  const investigationsQueued = [];
  const investigations = createInvestigations({
    db, projectId, experiments, logger,
    queue: { enqueue: async (id) => { investigationsQueued.push(id); } },
  });
  const repairsQueued = [];
  const repairs = createRepairs({
    db, projectId, logger,
    queue: { enqueue: async (id) => { repairsQueued.push(id); } },
    limits: { perRepairMicroUsd: 2_000_000, totalMicroUsd: 3_000_000 },
  });
  const shared = { db, project, projectId, tracker, logger };
  const api = createApiApp({ ...shared, deployments, incidents, experiments, investigations, repairs });
  const webhook = createWebhookApp({ ...shared, secret: SECRET });

  const pushPayload = (after, changes = {}) => ({
    ref: 'refs/heads/shop-live',
    after,
    deleted: false,
    repository: { full_name: project.repository },
    ...changes,
  });
  // Sends a message the way GitHub does.
  function deliver(payload, { id = crypto.randomUUID(), event = 'push', signature, secret = SECRET } = {}) {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const signed = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    const req = request(webhook)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', event)
      .set('X-GitHub-Delivery', id);
    if (signature !== null) req.set('X-Hub-Signature-256', signature ?? signed);
    return req.send(body);
  }

  return {
    ...t, db, queue, queued, experiments, investigations, investigationsQueued, repairs, repairsQueued, projectId, tracker, api: request(api), pushPayload, deliver,
    async changes() {
      return (await request(api).get('/changes')).body.reverse();
    },
    async stop() {
      await tracker.idle();
      await db.end();
      t.remove();
    },
  };
}

module.exports = { startBlackBox };
