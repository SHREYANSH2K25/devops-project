const { inTransaction } = require('./db');
const { ApiError } = require('./errors');

const MAX_ATTEMPTS = 3;
const COLUMNS = `v.id, v.incident_id AS "incidentId", v.checks_hash AS "checksHash", v.status,
  v.attempts, v.outcome, v.summary, v.report, v.created_at AS "createdAt",
  v.started_at AS "startedAt", v.finished_at AS "finishedAt"`;
const OF_PROJECT = 'FROM investigations v JOIN incidents i ON i.id = v.incident_id WHERE i.project_id = $1';

// Stores investigations. The Python worker decides which experiments one needs.
function createInvestigations({ db, projectId, experiments, queue, logger }) {
  async function row(id) {
    const { rows } = await db.query(`SELECT ${COLUMNS} ${OF_PROJECT} AND v.id = $2`, [projectId, id]);
    if (rows.length === 0) throw new ApiError(404, 'investigation_not_found', 'No such investigation.');
    return rows[0];
  }

  async function find(id) {
    const investigation = await row(id);
    const { rows } = await db.query(
      `SELECT experiment_id AS "experimentId", purpose FROM investigation_steps
       WHERE investigation_id = $1 ORDER BY id`,
      [id],
    );
    const steps = [];
    for (const step of rows) {
      const experiment = await experiments.view(step.experimentId, investigation.incidentId);
      delete experiment.log; // long, and available per experiment
      steps.push({ purpose: step.purpose, experiment });
    }
    return { ...investigation, steps };
  }

  async function list() {
    const { rows } = await db.query(
      `SELECT ${COLUMNS} ${OF_PROJECT} ORDER BY v.id DESC LIMIT 100`,
      [projectId],
    );
    return rows;
  }

  // Returns the existing investigation if one is busy or already found the cause.
  async function request({ incidentId, checksHash }) {
    const incident = await db.query('SELECT 1 FROM incidents WHERE id = $1 AND project_id = $2', [
      incidentId, projectId,
    ]);
    if (incident.rowCount === 0) throw new ApiError(404, 'incident_not_found', 'No such incident.');

    const inserted = await db.query(
      `INSERT INTO investigations (incident_id, checks_hash) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING id`,
      [incidentId, checksHash],
    );
    let id = inserted.rows[0]?.id;
    if (!id) {
      const existing = await db.query(
        `SELECT id FROM investigations
         WHERE incident_id = $1 AND checks_hash = $2 AND (outcome IS NULL OR outcome = 'found')`,
        [incidentId, checksHash],
      );
      id = existing.rows[0]?.id;
      if (!id) throw new ApiError(409, 'try_again', 'An investigation just finished. Try again.');
    }
    const investigation = await find(id);
    if (investigation.status !== 'finished') {
      try {
        await queue.enqueue(id);
      } catch (err) {
        logger.error({ err, investigation: id }, 'could not queue the investigation');
        throw new ApiError(503, 'queue_unavailable', 'The queue is not available. Try again.');
      }
    }
    return { created: inserted.rowCount === 1, investigation };
  }

  const refuseFinished = () => {
    throw new ApiError(409, 'investigation_finished', 'This investigation has already finished.');
  };

  // Locks the row, so nothing is added to an investigation while it finishes.
  async function lockUnfinished(client, id) {
    const { rows } = await client.query(
      `SELECT v.status ${OF_PROJECT} AND v.id = $2 FOR UPDATE OF v`,
      [projectId, id],
    );
    if (rows.length === 0) throw new ApiError(404, 'investigation_not_found', 'No such investigation.');
    if (rows[0].status === 'finished') refuseFinished();
  }

  function finish(id, { outcome, summary, report }) {
    return inTransaction(db, async (client) => {
      await lockUnfinished(client, id);
      await client.query(
        `UPDATE investigations SET status = 'finished', outcome = $2, summary = $3, report = $4,
           finished_at = now() WHERE id = $1`,
        [id, outcome, summary, JSON.stringify(report)],
      );
    });
  }

  // Called by the worker. After a crash the search starts again, but every finished
  // experiment answers at once from its saved result.
  async function start(id) {
    const attempts = await inTransaction(db, async (client) => {
      await lockUnfinished(client, id);
      const { rows } = await client.query(
        `UPDATE investigations SET status = 'running', attempts = attempts + 1,
           started_at = coalesce(started_at, now()) WHERE id = $1 RETURNING attempts`,
        [id],
      );
      return rows[0].attempts;
    });
    if (attempts > MAX_ATTEMPTS) {
      await finish(id, {
        outcome: 'not_proven',
        summary: 'the worker stopped several times during this investigation',
        report: { guilty: [], unsure: [], ruledOut: [], services: [] },
      });
      throw new ApiError(409, 'investigation_finished', 'This investigation stopped the worker too often.');
    }
    return row(id);
  }

  async function addExperiment(id, { changes, services, purpose }) {
    const { incidentId, checksHash, status } = await row(id);
    if (status === 'finished') refuseFinished(); // before anything is queued
    const { experiment } = await experiments.request({ incidentId, checksHash, changes, services });
    await inTransaction(db, async (client) => {
      await lockUnfinished(client, id);
      await client.query(
        `INSERT INTO investigation_steps (investigation_id, experiment_id, purpose)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [id, experiment.id, purpose],
      );
    });
    return experiment;
  }

  async function requeueUnfinished() {
    const { rows } = await db.query(
      `SELECT v.id ${OF_PROJECT} AND v.status <> 'finished' ORDER BY v.id`,
      [projectId],
    );
    for (const { id } of rows) await queue.enqueue(id);
  }

  return { request, find, list, start, finish, addExperiment, requeueUnfinished };
}

module.exports = { createInvestigations };
