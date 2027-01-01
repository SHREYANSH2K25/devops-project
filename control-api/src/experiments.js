const { SHARED } = require('./classify');
const { inTransaction } = require('./db');
const { ApiError } = require('./errors');

const MAX_ATTEMPTS = 3;
const COLUMNS = `id, base_sha AS "base", services, status, attempts, outcome, fingerprint, summary,
  retryable, duration_ms AS "durationMs", log, created_at AS "createdAt", finished_at AS "finishedAt",
  (SELECT coalesce(json_agg(json_build_object('number', c.number, 'service', c.service,
     'type', c.type, 'message', c.commit_message) ORDER BY c.number), '[]')
   FROM changes c WHERE c.id = ANY(change_ids)) AS changes`;

// FAIL means the incident's own failure. Any other failure proves nothing about it.
function resultFor(experiment, fingerprint) {
  if (experiment.status !== 'finished') return null;
  if (experiment.outcome === 'passed') return 'PASS';
  if (experiment.outcome === 'failed' && experiment.fingerprint === fingerprint) return 'FAIL';
  return 'INCONCLUSIVE';
}

function createExperiments({ db, repo, project, projectId, queue, logger }) {
  async function incidentContext(id) {
    const { rows } = await db.query(
      `SELECT i.fingerprint, d.commit_sha AS base
       FROM incidents i
       LEFT JOIN test_runs t ON t.id = i.last_good_run_id
       LEFT JOIN deployments d ON d.id = t.deployment_id
       WHERE i.id = $1 AND i.project_id = $2`,
      [id, projectId],
    );
    if (rows.length === 0) throw new ApiError(404, 'incident_not_found', 'No such incident.');
    return rows[0];
  }

  async function pickChanges(numbers, base) {
    const { rows } = await db.query(
      `SELECT id, number, service, commit_sha AS commit, replayable FROM changes
       WHERE project_id = $1 AND number = ANY($2)`,
      [projectId, numbers],
    );
    if (rows.length !== new Set(numbers).size) {
      throw new ApiError(422, 'change_not_found', 'One of the changes does not exist.');
    }
    const fixed = rows.find((c) => !c.replayable);
    if (fixed) {
      throw new ApiError(422, 'not_replayable',
        `Change ${fixed.number} resolves a merge conflict and cannot be applied alone.`);
    }
    for (const c of rows) {
      if (await repo.isAncestor(c.commit, base)) {
        throw new ApiError(422, 'already_in_base', `Change ${c.number} is already in the good version.`);
      }
    }
    return rows;
  }

  // Changed services must run for real, or the test would not test them.
  function checkServices(services, changes) {
    if (services.length === 0) return;
    const missing = changes.find((c) => c.service === SHARED || !services.includes(c.service));
    if (missing) {
      throw new ApiError(422, 'service_missing',
        missing.service === SHARED
          ? `Change ${missing.number} affects the entire app, so test the entire app.`
          : `Change ${missing.number} is in ${missing.service}, so include that service.`);
    }
  }

  async function find(id) {
    const { rows } = await db.query(
      `SELECT ${COLUMNS} FROM experiments WHERE id = $1 AND project_id = $2`,
      [id, projectId],
    );
    if (rows.length === 0) throw new ApiError(404, 'experiment_not_found', 'No such experiment.');
    return rows[0];
  }

  async function view(id, incidentId) {
    const experiment = await find(id);
    if (!incidentId) return experiment;
    const { fingerprint } = await incidentContext(incidentId);
    return { ...experiment, result: resultFor(experiment, fingerprint) };
  }

  async function enqueue(id) {
    try {
      await queue.enqueue(id);
    } catch (err) {
      logger.error({ err, experiment: id }, 'could not queue the experiment');
      throw new ApiError(503, 'queue_unavailable', 'The queue is not available. Try again.');
    }
  }

  // Returns the existing experiment if this combination was already asked for.
  async function request({ incidentId, changes: numbers, services, checksHash }) {
    const { base } = await incidentContext(incidentId);
    if (!base) {
      throw new ApiError(422, 'no_good_version',
        'This incident has no earlier passing check on a recorded deployment.');
    }
    const changes = await pickChanges(numbers, base);
    checkServices(services, changes);
    const key = [projectId, base, changes.map((c) => c.id).sort(), [...new Set(services)].sort(), checksHash];

    const inserted = await db.query(
      `INSERT INTO experiments (project_id, base_sha, change_ids, services, checks_hash)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
      key,
    );
    let id = inserted.rows[0]?.id;
    if (!id) {
      const existing = await db.query(
        `SELECT id FROM experiments
         WHERE project_id = $1 AND base_sha = $2 AND change_ids = $3 AND services = $4
           AND checks_hash = $5 AND NOT retryable`,
        key,
      );
      id = existing.rows[0].id;
    }
    const experiment = await view(id, incidentId);
    // Also when it already existed, in case it was lost from the queue.
    if (experiment.status !== 'finished') await enqueue(id);
    return { created: inserted.rowCount === 1, experiment };
  }

  function finish(id, r) {
    return inTransaction(db, async (client) => {
      const { rows } = await client.query(
        'SELECT status FROM experiments WHERE id = $1 AND project_id = $2 FOR UPDATE',
        [id, projectId],
      );
      if (rows.length === 0) throw new ApiError(404, 'experiment_not_found', 'No such experiment.');
      if (rows[0].status === 'finished') {
        throw new ApiError(409, 'experiment_finished', 'This experiment has already finished.');
      }
      await client.query(
        `UPDATE experiments SET status = 'finished', outcome = $2, fingerprint = $3, summary = $4,
           retryable = $5, duration_ms = $6, log = $7, finished_at = now() WHERE id = $1`,
        [id, r.outcome, r.fingerprint ?? null, r.summary, r.retryable, r.durationMs, r.log ?? null],
      );
    });
  }

  // Called by the worker. A worker that dies is given the same experiment again, but
  // not forever.
  async function start(id) {
    const { rows } = await db.query(
      `UPDATE experiments SET status = 'running', attempts = attempts + 1
       WHERE id = $1 AND project_id = $2 AND status <> 'finished' RETURNING attempts`,
      [id, projectId],
    );
    const experiment = await find(id);
    if (rows.length === 0) {
      throw new ApiError(409, 'experiment_finished', 'This experiment has already finished.');
    }
    if (rows[0].attempts > MAX_ATTEMPTS) {
      await finish(id, {
        outcome: 'unclear', summary: 'the worker stopped several times during this experiment',
        retryable: true, durationMs: 0,
      });
      throw new ApiError(409, 'experiment_finished', 'This experiment stopped the worker too often.');
    }
    return { ...experiment, checksHash: await checksHashOf(id) };
  }

  async function checksHashOf(id) {
    const { rows } = await db.query('SELECT checks_hash FROM experiments WHERE id = $1', [id]);
    return rows[0].checks_hash;
  }

  async function list() {
    const { rows } = await db.query(
      `SELECT ${COLUMNS} FROM experiments WHERE project_id = $1 ORDER BY id DESC LIMIT 100`,
      [projectId],
    );
    return rows;
  }

  // The app's files at one commit, so the worker needs no access to GitHub.
  async function source(commit) {
    const { rowCount } = await db.query(
      `SELECT 1 FROM experiments WHERE project_id = $1 AND base_sha = $2
       UNION ALL
       SELECT 1 FROM repairs r JOIN investigations v ON v.id = r.investigation_id
       JOIN incidents i ON i.id = v.incident_id
       WHERE i.project_id = $1 AND r.broken_sha = $2 LIMIT 1`,
      [projectId, commit],
    );
    if (rowCount === 0) throw new ApiError(404, 'commit_not_found', 'No experiment or repair uses this commit.');
    return repo.archive(commit, project.root);
  }

  async function requeueUnfinished() {
    const { rows } = await db.query(
      "SELECT id FROM experiments WHERE project_id = $1 AND status <> 'finished' ORDER BY id",
      [projectId],
    );
    for (const { id } of rows) await queue.enqueue(id);
  }

  return { request, view, start, finish, list, source, requeueUnfinished };
}

module.exports = { createExperiments };
