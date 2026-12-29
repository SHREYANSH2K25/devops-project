const { inTransaction } = require('./db');
const { ApiError } = require('./errors');

const ABANDONED_AFTER = '15 minutes';
const COLUMNS = `id, commit_sha AS "commit", status, error,
  started_at AS "startedAt", finished_at AS "finishedAt"`;

function createDeployments({ db, repo, projectId }) {
  // The changes in the running app, worked out from every successful deployment.
  async function liveChanges(client) {
    const { rows } = await client.query(
      `SELECT change_id FROM (
         SELECT DISTINCT ON (dc.change_id) dc.change_id, dc.effect
         FROM deployment_changes dc JOIN deployments d ON d.id = dc.deployment_id
         WHERE d.project_id = $1 AND d.status = 'succeeded'
         ORDER BY dc.change_id, d.id DESC
       ) latest WHERE effect = 'added'`,
      [projectId],
    );
    return rows.map((r) => r.change_id);
  }

  async function changesIn(client, commit) {
    const { rows } = await client.query(
      'SELECT id FROM changes WHERE project_id = $1 AND commit_sha = ANY($2)',
      [projectId, await repo.history(commit)],
    );
    return rows.map((r) => r.id);
  }

  async function assertRecorded(client, commit) {
    const { rows } = await client.query(
      'SELECT head_sha FROM pushes WHERE project_id = $1 ORDER BY id DESC LIMIT 1',
      [projectId],
    );
    const recorded =
      rows.length > 0 && (await repo.has(commit)) && (await repo.isAncestor(commit, rows[0].head_sha));
    if (!recorded) {
      throw new ApiError(409, 'commit_not_recorded', 'BlackBox has not read this commit. Sync first.');
    }
  }

  async function find(id, client = db) {
    const { rows } = await client.query(
      `SELECT ${COLUMNS} FROM deployments WHERE id = $1 AND project_id = $2`,
      [id, projectId],
    );
    if (rows.length === 0) throw new ApiError(404, 'deployment_not_found', 'No such deployment.');
    const { rows: changes } = await client.query(
      `SELECT dc.effect, c.id, c.number, c.service, c.type, c.commit_message AS "message"
       FROM deployment_changes dc JOIN changes c ON c.id = dc.change_id
       WHERE dc.deployment_id = $1 ORDER BY c.number`,
      [id],
    );
    return { ...rows[0], changes };
  }

  function start({ commit, allowOlder }) {
    return inTransaction(db, async (client) => {
      await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      await assertRecorded(client, commit);

      // A deploy command that was killed never reports back.
      await client.query(
        `UPDATE deployments SET status = 'failed', error = 'abandoned', finished_at = now()
         WHERE project_id = $1 AND status = 'running' AND started_at < now() - $2::interval`,
        [projectId, ABANDONED_AFTER],
      );
      const running = await client.query(
        "SELECT 1 FROM deployments WHERE project_id = $1 AND status = 'running'",
        [projectId],
      );
      if (running.rowCount > 0) {
        throw new ApiError(409, 'deployment_running', 'Another deployment is still running.');
      }

      const before = new Set(await liveChanges(client));
      const after = new Set(await changesIn(client, commit));
      const added = [...after].filter((id) => !before.has(id));
      const removed = [...before].filter((id) => !after.has(id));
      if (removed.length > 0 && !allowOlder) {
        throw new ApiError(409, 'would_remove_changes',
          'This version is missing changes that are live now. Allow an older version to continue.');
      }

      const { rows } = await client.query(
        'INSERT INTO deployments (project_id, commit_sha) VALUES ($1, $2) RETURNING id',
        [projectId, commit],
      );
      const id = rows[0].id;
      await client.query(
        `INSERT INTO deployment_changes (deployment_id, change_id, effect)
         SELECT $1::int, unnest($2::text[]), 'added'
         UNION ALL SELECT $1::int, unnest($3::text[]), 'removed'`,
        [id, added, removed],
      );
      return find(id, client);
    });
  }

  async function finish(id, { status, error }) {
    const { rowCount } = await db.query(
      `UPDATE deployments SET status = $3, error = $4, finished_at = now()
       WHERE id = $1 AND project_id = $2 AND status = 'running'`,
      [id, projectId, status, error ?? null],
    );
    const deployment = await find(id);
    if (rowCount === 0) {
      throw new ApiError(409, 'deployment_finished', 'This deployment has already finished.');
    }
    return deployment;
  }

  async function list() {
    const { rows } = await db.query(
      `SELECT ${COLUMNS} FROM deployments WHERE project_id = $1 ORDER BY id DESC LIMIT 100`,
      [projectId],
    );
    return rows;
  }

  return { start, finish, find, list };
}

module.exports = { createDeployments };
