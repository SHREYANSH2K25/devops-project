const crypto = require('node:crypto');
const { classify } = require('./classify');

const STATUS = { A: 'added', M: 'modified', D: 'deleted', T: 'modified' };

// The same commit, service and type always give the same ID, on any computer.
function changeId(project, sha, service, type) {
  const key = [project.repository, sha, service, type].join('\0');
  return `chg_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}

async function splitCommit(repo, project, sha) {
  const groups = new Map();
  const ignored = [];
  for (const { status, path } of await repo.changedFiles(sha)) {
    const result = classify(path, project);
    if (result.ignored) {
      ignored.push({ commit: sha, path, reason: result.ignored });
      continue;
    }
    const key = `${result.service}/${result.type}`;
    if (!groups.has(key)) groups.set(key, { ...result, files: [] });
    groups.get(key).files.push({ path, status: STATUS[status] ?? 'modified' });
  }

  const { message, committedAt } = await repo.commitInfo(sha);
  const changes = [];
  for (const { service, type, files } of groups.values()) {
    const patch = await repo.patch(sha, files.map((f) => f.path));
    changes.push({
      id: changeId(project, sha, service, type),
      commit: sha,
      message,
      committedAt,
      service,
      type,
      files,
      patch,
      // Git marks conflict resolutions this way. They need both sides of the merge first.
      replayable: !/^remerge CONFLICT/m.test(patch.toString('latin1')),
    });
  }
  return { changes, ignored };
}

async function splitCommits(repo, project, base, head) {
  const changes = [];
  const ignored = [];
  for (const sha of await repo.commitsBetween(base, head)) {
    const result = await splitCommit(repo, project, sha);
    changes.push(...result.changes);
    ignored.push(...result.ignored);
  }
  return { changes, ignored };
}

module.exports = { splitCommits };
