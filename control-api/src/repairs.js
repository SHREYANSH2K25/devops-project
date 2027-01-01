const { inTransaction } = require('./db');
const { ApiError } = require('./errors');

const MAX_ATTEMPTS = 3;
const REPAIR = `r.id, v.incident_id AS "incidentId", r.investigation_id AS "investigationId",
  r.broken_sha AS "broken", v.report->'guilty' AS guilty, r.status, r.attempts, r.outcome,
  r.summary, r.chosen_fix_id AS "chosenFixId", r.created_at AS "createdAt",
  r.finished_at AS "finishedAt",
  (SELECT coalesce(sum(cost_micro_usd), 0)::int FROM ai_calls WHERE repair_id = r.id) AS "costMicroUsd"`;
const OF_PROJECT = `FROM repairs r JOIN investigations v ON v.id = r.investigation_id
  JOIN incidents i ON i.id = v.incident_id WHERE i.project_id = $1`;
const FIX = 'id, round, author, explanation, files, lines, result, summary, stages';

// Stores repairs, their fixes and what the AI costs. The Python worker does the work.
function createRepairs({ db, projectId, queue, limits, logger }) {
  const missing = (code, what) => new ApiError(404, code, `No such ${what}.`);
  const finished = () => new ApiError(409, 'repair_finished', 'This repair has already finished.');

  async function row(id) {
    const { rows } = await db.query(`SELECT ${REPAIR} ${OF_PROJECT} AND r.id = $2`, [projectId, id]);
    if (rows.length === 0) throw missing('repair_not_found', 'repair');
    return rows[0];
  }

  async function find(id) {
    const repair = await row(id);
    const { rows } = await db.query(
      `SELECT ${FIX} FROM fixes WHERE repair_id = $1 ORDER BY round, id`,
      [id],
    );
    return { ...repair, fixes: rows };
  }

  async function list() {
    const { rows } = await db.query(`SELECT ${REPAIR} ${OF_PROJECT} ORDER BY r.id DESC LIMIT 100`, [
      projectId,
    ]);
    return rows;
  }

  // Returns the existing repair if one is busy or already has a fix.
  async function request({ incidentId }) {
    const { rows } = await db.query(
      `SELECT v.id, d.commit_sha AS broken FROM investigations v
       JOIN incidents i ON i.id = v.incident_id
       LEFT JOIN test_runs t ON t.id = i.first_failed_run_id
       LEFT JOIN deployments d ON d.id = t.deployment_id
       WHERE i.id = $1 AND i.project_id = $2 AND v.outcome = 'found' ORDER BY v.id DESC LIMIT 1`,
      [incidentId, projectId],
    );
    if (rows.length === 0) {
      throw new ApiError(409, 'cause_unknown', 'Find the cause first, with: npm run investigate');
    }
    const [{ id: investigationId, broken }] = rows;
    const inserted = await db.query(
      `INSERT INTO repairs (investigation_id, broken_sha) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING id`,
      [investigationId, broken],
    );
    let id = inserted.rows[0]?.id;
    if (!id) {
      const existing = await db.query(
        `SELECT id FROM repairs
         WHERE investigation_id = $1 AND (outcome IS NULL OR outcome = 'fix_found')`,
        [investigationId],
      );
      id = existing.rows[0]?.id;
      if (!id) throw new ApiError(409, 'try_again', 'A repair just finished. Try again.');
    }
    const repair = await find(id);
    if (repair.status !== 'finished') {
      try {
        await queue.enqueue(id);
      } catch (err) {
        logger.error({ err, repair: id }, 'could not queue the repair');
        throw new ApiError(503, 'queue_unavailable', 'The queue is not available. Try again.');
      }
    }
    return { created: inserted.rowCount === 1, repair };
  }

  // Locks the row, so nothing is added to a repair while it finishes.
  async function lockUnfinished(client, id) {
    const { rows } = await client.query(`SELECT r.status ${OF_PROJECT} AND r.id = $2 FOR UPDATE OF r`, [
      projectId, id,
    ]);
    if (rows.length === 0) throw missing('repair_not_found', 'repair');
    if (rows[0].status === 'finished') throw finished();
  }

  function finish(id, { outcome, summary, fixId }) {
    return inTransaction(db, async (client) => {
      await lockUnfinished(client, id);
      if (fixId) {
        // The worker chooses, but only a fix that passed its tests can be chosen.
        const { rowCount } = await client.query(
          "SELECT 1 FROM fixes WHERE id = $1 AND repair_id = $2 AND result = 'PASS'",
          [fixId, id],
        );
        if (rowCount === 0) throw new ApiError(409, 'fix_not_passed', 'This fix did not pass its tests.');
      }
      await client.query(
        `UPDATE repairs SET status = 'finished', outcome = $2, summary = $3, chosen_fix_id = $4,
           finished_at = now() WHERE id = $1`,
        [id, outcome, summary, fixId ?? null],
      );
    });
  }

  async function start(id) {
    const attempts = await inTransaction(db, async (client) => {
      await lockUnfinished(client, id);
      const { rows } = await client.query(
        `UPDATE repairs SET status = 'running', attempts = attempts + 1 WHERE id = $1
         RETURNING attempts`,
        [id],
      );
      return rows[0].attempts;
    });
    if (attempts > MAX_ATTEMPTS) {
      await finish(id, { outcome: 'stopped', summary: 'the worker stopped several times during this repair' });
      throw finished();
    }
    return find(id);
  }

  function addFix(id, fix) {
    return inTransaction(db, async (client) => {
      await lockUnfinished(client, id);
      const { rows } = await client.query(
        `INSERT INTO fixes (repair_id, round, author, explanation, patch, files, lines, result, summary)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT DO NOTHING RETURNING ${FIX}`,
        [id, fix.round, fix.author, fix.explanation,
          fix.refused ? null : Buffer.from(fix.patch, 'base64'), fix.files, fix.lines,
          fix.refused ? 'REFUSED' : null, fix.refused ?? null],
      );
      if (rows.length === 0) {
        throw new ApiError(409, 'fix_exists', 'This author already has a fix in this round.');
      }
      return rows[0];
    });
  }

  function finishFix(id, { result, summary, stages }) {
    return inTransaction(db, async (client) => {
      const found = await client.query('SELECT repair_id, result FROM fixes WHERE id = $1', [id]);
      if (found.rowCount === 0) throw missing('fix_not_found', 'fix');
      await lockUnfinished(client, found.rows[0].repair_id);
      const { rows } = await client.query(
        `UPDATE fixes SET result = $2, summary = $3, stages = $4 WHERE id = $1 AND result IS NULL
         RETURNING ${FIX}`,
        [id, result, summary, JSON.stringify(stages)],
      );
      if (rows.length === 0) throw new ApiError(409, 'fix_finished', 'This fix already has a result.');
      return rows[0];
    });
  }

  async function patch(id) {
    const { rows } = await db.query(
      `SELECT f.patch FROM fixes f JOIN repairs r ON r.id = f.repair_id
       JOIN investigations v ON v.id = r.investigation_id JOIN incidents i ON i.id = v.incident_id
       WHERE i.project_id = $1 AND f.id = $2 AND f.patch IS NOT NULL`,
      [projectId, id],
    );
    if (rows.length === 0) throw missing('fix_not_found', 'fix with a patch');
    return rows[0].patch;
  }

  async function spentInTotal(client = db) {
    const { rows } = await client.query(
      `SELECT coalesce(sum(a.cost_micro_usd), 0)::int AS spent FROM ai_calls a
       JOIN repairs r ON r.id = a.repair_id JOIN investigations v ON v.id = r.investigation_id
       JOIN incidents i ON i.id = v.incident_id WHERE i.project_id = $1`,
      [projectId],
    );
    return rows[0].spent;
  }

  // Must be asked before every paid call. Says no if the call could pass a limit.
  function reserveCall(id, { purpose, model, maxCostMicroUsd }) {
    return inTransaction(db, async (client) => {
      // One at a time, so calls that start together cannot pass a limit together.
      await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      await lockUnfinished(client, id);
      const { rows: [repair] } = await client.query(
        'SELECT coalesce(sum(cost_micro_usd), 0)::int AS spent FROM ai_calls WHERE repair_id = $1',
        [id],
      );
      const dollars = (micros) => `$${(micros / 1e6).toFixed(2)}`;
      for (const [spent, limit, name] of [
        [repair.spent, limits.perRepairMicroUsd, 'per repair'],
        [await spentInTotal(client), limits.totalMicroUsd, 'in total'],
      ]) {
        if (spent + maxCostMicroUsd > limit) {
          throw new ApiError(402, 'spending_limit',
            `The next AI call could pass the limit of ${dollars(limit)} ${name}; ${dollars(spent)} is used.`);
        }
      }
      const { rows } = await client.query(
        `INSERT INTO ai_calls (repair_id, purpose, model, cost_micro_usd) VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [id, purpose, model, maxCostMicroUsd],
      );
      return { id: rows[0].id };
    });
  }

  async function finishCall(id, { costMicroUsd, usage }) {
    const { rowCount } = await db.query(
      'UPDATE ai_calls SET cost_micro_usd = $2, usage = $3 WHERE id = $1 AND usage IS NULL',
      [id, costMicroUsd, JSON.stringify(usage)],
    );
    if (rowCount === 0) throw new ApiError(409, 'call_not_open', 'This AI call is unknown or already over.');
  }

  async function spending() {
    return {
      spentMicroUsd: await spentInTotal(),
      limitMicroUsd: limits.totalMicroUsd,
      limitPerRepairMicroUsd: limits.perRepairMicroUsd,
    };
  }

  async function requeueUnfinished() {
    const { rows } = await db.query(
      `SELECT r.id ${OF_PROJECT} AND r.status <> 'finished' ORDER BY r.id`,
      [projectId],
    );
    for (const { id } of rows) await queue.enqueue(id);
  }

  return {
    request, find, list, start, finish, addFix, finishFix, patch,
    reserveCall, finishCall, spending, requeueUnfinished,
  };
}

module.exports = { createRepairs };
