const { inTransaction } = require('./db');
const { ApiError } = require('./errors');

const FAILURES_TO_OPEN = 2; // one failure alone may be a blip
const PASSES_TO_CLOSE = 3;
const REOPEN_WITHIN = '10 minutes';
const KEEP_RUNS_FOR = '7 days';

const INCIDENT = `id, fingerprint, summary, status, failure_count AS "failureCount",
  opened_at AS "openedAt", last_failed_at AS "lastFailedAt", resolved_at AS "resolvedAt"`;
const RUN = `id, result, reason, summary, fingerprint, started_at AS "startedAt",
  duration_ms AS "durationMs", deployment_id AS "deploymentId", incident_id AS "incidentId"`;

function createIncidents({ db, projectId, logger }) {
  // A test that overlaps a deployment may hit a half-started app, so it proves nothing.
  async function overlapsDeployment(client, startedAt) {
    const { rowCount } = await client.query(
      `SELECT 1 FROM deployments
       WHERE project_id = $1 AND (status = 'running' OR finished_at >= $2) LIMIT 1`,
      [projectId, startedAt],
    );
    return rowCount > 0;
  }

  async function insertRun(client, report) {
    let { result, reason, failure } = report;
    if (await overlapsDeployment(client, report.startedAt)) {
      result = 'INCONCLUSIVE';
      reason = 'a deployment was in progress';
      failure = null;
    }
    const { rows } = await client.query(
      `INSERT INTO test_runs (project_id, result, reason, fingerprint, summary, started_at,
                              duration_ms, trace, deployment_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               (SELECT max(id) FROM deployments WHERE project_id = $1 AND status <> 'running'))
       RETURNING ${RUN}`,
      [projectId, result, reason ?? null, failure?.fingerprint ?? null, failure?.summary ?? null,
        report.startedAt, report.durationMs, report.trace ? JSON.stringify(report.trace) : null],
    );
    return rows[0];
  }

  // Newest first. Inconclusive runs say nothing, so they neither add to a streak nor end it.
  async function latestConclusive(client, count) {
    const { rows } = await client.query(
      `SELECT id, result, fingerprint FROM test_runs
       WHERE project_id = $1 AND result <> 'INCONCLUSIVE' ORDER BY id DESC LIMIT $2`,
      [projectId, count],
    );
    return rows;
  }

  async function openIncident(client, run) {
    const streak = await latestConclusive(client, FAILURES_TO_OPEN);
    const confirmed =
      streak.length === FAILURES_TO_OPEN && streak.every((r) => r.fingerprint === run.fingerprint);
    if (!confirmed) return null;

    const first = streak.at(-1).id;
    const { rows } = await client.query(
      `INSERT INTO incidents (project_id, fingerprint, summary, failure_count, last_failed_at,
                              first_failed_run_id, last_good_run_id)
       VALUES ($1, $2, $3, $4, $5, $6,
               (SELECT max(id) FROM test_runs
                WHERE project_id = $1 AND result = 'PASS' AND id < $6))
       RETURNING id`,
      [projectId, run.fingerprint, run.summary, streak.length, run.startedAt, first],
    );
    await client.query('UPDATE test_runs SET incident_id = $1 WHERE id = ANY($2)', [
      rows[0].id, streak.map((r) => r.id),
    ]);
    logger.warn({ incident: rows[0].id, summary: run.summary }, 'incident opened');
    return rows[0].id;
  }

  async function handleFailure(client, run) {
    // Adds to the open incident, or reopens one that was closed moments ago.
    const { rows } = await client.query(
      `UPDATE incidents
       SET status = 'open', resolved_at = NULL, failure_count = failure_count + 1, last_failed_at = $3
       WHERE id = (SELECT id FROM incidents
                   WHERE project_id = $1 AND fingerprint = $2
                     AND (status = 'open' OR resolved_at > now() - $4::interval)
                   ORDER BY id DESC LIMIT 1)
       RETURNING id`,
      [projectId, run.fingerprint, run.startedAt, REOPEN_WITHIN],
    );
    if (rows.length === 0) return openIncident(client, run);
    await client.query('UPDATE test_runs SET incident_id = $1 WHERE id = $2', [rows[0].id, run.id]);
    return rows[0].id;
  }

  async function handlePass(client) {
    const streak = await latestConclusive(client, PASSES_TO_CLOSE);
    if (streak.length < PASSES_TO_CLOSE || streak.some((r) => r.result !== 'PASS')) return;
    const { rows } = await client.query(
      `UPDATE incidents SET status = 'resolved', resolved_at = now()
       WHERE project_id = $1 AND status = 'open' RETURNING id`,
      [projectId],
    );
    for (const { id } of rows) logger.info({ incident: id }, 'incident resolved');
  }

  const deleteOldRuns = (client) =>
    client.query(
      `DELETE FROM test_runs t
       WHERE project_id = $1 AND started_at < now() - $2::interval AND incident_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.last_good_run_id = t.id)`,
      [projectId, KEEP_RUNS_FOR],
    );

  function record(report) {
    return inTransaction(db, async (client) => {
      // One at a time, so two reports cannot both decide to open an incident.
      await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      const run = await insertRun(client, report);
      if (run.result === 'FAIL') run.incidentId = await handleFailure(client, run);
      if (run.result === 'PASS') await handlePass(client);
      await deleteOldRuns(client);
      return run;
    });
  }

  async function runWithTrace(id) {
    if (id === null) return null;
    const { rows } = await db.query(`SELECT ${RUN}, trace FROM test_runs WHERE id = $1`, [id]);
    return rows[0];
  }

  // What is different between the version that last passed and the one that first failed.
  // A change that was added and then removed again in between makes no difference.
  async function changesBetween(goodDeployment, badDeployment) {
    const { rows } = await db.query(
      `SELECT c.number, c.id, c.service, c.type, c.commit_message AS "message",
         c.commit_sha AS "commit", c.replayable, e.effects[1] AS effect
       FROM (SELECT dc.change_id, array_agg(dc.effect ORDER BY d.id) AS effects
             FROM deployment_changes dc JOIN deployments d ON d.id = dc.deployment_id
             WHERE d.project_id = $1 AND d.id > $2 AND d.id <= $3
             GROUP BY dc.change_id) e
       JOIN changes c ON c.id = e.change_id
       WHERE e.effects[1] = e.effects[array_length(e.effects, 1)]
       ORDER BY c.number`,
      [projectId, goodDeployment ?? 0, badDeployment ?? 0],
    );
    return rows;
  }

  async function find(id) {
    const { rows } = await db.query(
      `SELECT ${INCIDENT}, first_failed_run_id AS "firstFailedRunId", last_good_run_id AS "lastGoodRunId"
       FROM incidents WHERE id = $1 AND project_id = $2`,
      [id, projectId],
    );
    if (rows.length === 0) throw new ApiError(404, 'incident_not_found', 'No such incident.');
    const { firstFailedRunId, lastGoodRunId, ...incident } = rows[0];
    const firstFailedRun = await runWithTrace(firstFailedRunId);
    const lastGoodRun = await runWithTrace(lastGoodRunId);
    return {
      ...incident,
      changesSinceLastPass: await changesBetween(
        lastGoodRun?.deploymentId, firstFailedRun.deploymentId,
      ),
      lastGoodRun,
      firstFailedRun,
    };
  }

  async function list() {
    const { rows } = await db.query(
      `SELECT ${INCIDENT} FROM incidents WHERE project_id = $1 ORDER BY id DESC LIMIT 100`,
      [projectId],
    );
    return rows;
  }

  async function listRuns() {
    const { rows } = await db.query(
      `SELECT ${RUN} FROM test_runs WHERE project_id = $1 ORDER BY id DESC LIMIT 100`,
      [projectId],
    );
    return rows;
  }

  return { record, find, list, listRuns };
}

module.exports = { createIncidents };
