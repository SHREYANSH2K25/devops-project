const { inTransaction } = require('./db');
const { ApiError } = require('./errors');
const { splitCommits } = require('./splitter');

async function ensureProject(db, project) {
  const { rows } = await db.query(
    `INSERT INTO projects (name) VALUES ($1)
     ON CONFLICT (name) DO UPDATE SET name = excluded.name RETURNING id`,
    [project.name],
  );
  return rows[0].id;
}

// Turns new commits on the tracked branch into recorded changes.
function createTracker({ db, repo, project, projectId, logger }) {
  // One at a time, so two pushes that arrive together are read in order.
  let queue = Promise.resolve();
  function inOrder(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  async function insertPush(client, push) {
    const { rows } = await client.query(
      `INSERT INTO pushes (project_id, source, base_sha, head_sha, rewritten, ignored_files)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [projectId, push.source, push.base, push.head, push.rewritten ?? false,
        JSON.stringify(push.ignored ?? [])],
    );
    return rows[0].id;
  }

  async function insertChanges(client, pushId, changes) {
    const { rows } = await client.query(
      'SELECT coalesce(max(number), 0) AS last FROM changes WHERE project_id = $1',
      [projectId],
    );
    let number = rows[0].last;
    let added = 0;
    for (const c of changes) {
      // After a force-push, a commit we already know can appear again.
      const known = await client.query('SELECT 1 FROM changes WHERE id = $1', [c.id]);
      if (known.rowCount > 0) continue;
      number += 1;
      added += 1;
      await client.query(
        `INSERT INTO changes (id, project_id, number, push_id, commit_sha, commit_message,
                              committed_at, service, type, files, patch, replayable)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [c.id, projectId, number, pushId, c.commit, c.message, c.committedAt, c.service, c.type,
          JSON.stringify(c.files), c.patch, c.replayable],
      );
    }
    return added;
  }

  async function lastPush(client) {
    const { rows } = await client.query(
      `SELECT id, base_sha AS base, head_sha AS head FROM pushes
       WHERE project_id = $1 ORDER BY id DESC LIMIT 1`,
      [projectId],
    );
    return rows[0];
  }

  // The first time, the version shared with the base branch is the starting point.
  async function baseline(client, tip) {
    const baseHead = await repo.branchHead(project.baseBranch);
    const base = (baseHead && (await repo.mergeBase(baseHead, tip))) || tip;
    const id = await insertPush(client, { source: 'baseline', base, head: base });
    return { id, base, head: base };
  }

  // Normally the newest commit. If several pushes are waiting, stop at the one this
  // message is about, so each push keeps its own record.
  async function chooseHead(last, tip, wanted) {
    const inBetween =
      wanted &&
      wanted !== last &&
      (await repo.has(wanted)) &&
      (await repo.has(last)) &&
      (await repo.isAncestor(last, wanted)) &&
      (await repo.isAncestor(wanted, tip));
    return inBetween ? wanted : tip;
  }

  // Always continues from the last recorded commit, never from what a message claims,
  // so pushes missed while BlackBox was off are included.
  async function readCommits(source, wanted) {
    await repo.fetch();
    const tip = await repo.branchHead(project.trackedBranch);
    if (!tip) {
      throw new ApiError(409, 'branch_not_found',
        `The branch "${project.trackedBranch}" does not exist in the repository yet.`);
    }
    return inTransaction(db, async (client) => {
      await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      const last = (await lastPush(client)) ?? (await baseline(client, tip));
      const head = await chooseHead(last.head, tip, wanted);
      if (head === last.head) return { pushId: null, head, changes: 0 };

      const known = await repo.has(last.head);
      const rewritten = !known || !(await repo.isAncestor(last.head, head));
      let base = last.head;
      if (rewritten) {
        const start = known ? last.head : await repo.branchHead(project.baseBranch);
        base = (start && (await repo.mergeBase(start, head))) || null;
        if (!base) {
          throw new ApiError(409, 'unrelated_history',
            'The branch was replaced by one that shares no history with it.');
        }
      }
      const { changes, ignored } = await splitCommits(repo, project, base, head);
      const pushId = await insertPush(client, { source, base, head, rewritten, ignored });
      const added = await insertChanges(client, pushId, changes);
      logger.info({ pushId, head, rewritten, changes: added }, 'push recorded');
      return { pushId, head, changes: added };
    });
  }

  function processDelivery(id, headSha) {
    return inOrder(async () => {
      try {
        const { pushId } = await readCommits('webhook', headSha);
        await db.query("UPDATE deliveries SET status = 'done', push_id = $2, error = NULL WHERE id = $1",
          [id, pushId]);
      } catch (err) {
        logger.error({ err, delivery: id }, 'delivery failed');
        await db
          .query("UPDATE deliveries SET status = 'failed', error = $2 WHERE id = $1", [id, err.message])
          .catch((dbErr) => logger.error({ err: dbErr }, 'could not record the failure'));
      }
    });
  }

  return {
    processDelivery,
    sync: () => inOrder(() => readCommits('sync')),
    // Finishes messages that were saved but not processed before a crash or restart.
    async resume() {
      const { rows } = await db.query(
        `SELECT id, head_sha FROM deliveries
         WHERE project_id = $1 AND status = 'received' ORDER BY received_at`,
        [projectId],
      );
      await Promise.all(rows.map((r) => processDelivery(r.id, r.head_sha)));
    },
    idle: () => queue,
  };
}

module.exports = { createTracker, ensureProject };
