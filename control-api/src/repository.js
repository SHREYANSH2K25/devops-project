const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);
const MAX_OUTPUT = 64 * 1024 * 1024;
const TIME_LIMIT_MS = 60 * 1000;

// Ignore personal Git settings, which could change the format of patches, and
// fail instead of asking for a password.
const ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

// BlackBox's own copy of the watched repository. It has no working files, only history.
function createRepository(dir, cloneUrl) {
  async function git(args, encoding = 'utf8') {
    const { stdout } = await run('git', ['-C', dir, '--literal-pathspecs', ...args], {
      env: ENV,
      encoding,
      maxBuffer: MAX_OUTPUT,
      timeout: TIME_LIMIT_MS,
    });
    return stdout;
  }

  // Some Git commands answer "no" with exit code 1. Any other code is a real error.
  async function ask(args) {
    try {
      return (await git(args)).trim() || true;
    } catch (err) {
      if (err.code === 1) return false;
      throw err;
    }
  }

  async function fetch() {
    await fs.mkdir(dir, { recursive: true });
    await git(['init', '--quiet', '--bare']);
    // No clean-up of old commits: a force-push must not erase history we recorded.
    await git(['-c', 'gc.auto=0', 'fetch', '--quiet', '--prune', '--no-tags', cloneUrl,
      '+refs/heads/*:refs/heads/*']);
  }

  const lines = (text) => text.split('\n').filter(Boolean);
  const show = (sha) => ['show', '--format=', '--diff-merges=remerge', '--no-renames',
    '--no-color', '--no-ext-diff', '--no-textconv', sha];

  return {
    fetch,
    branchHead: (name) => ask(['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`]),
    async has(sha) {
      try {
        await git(['cat-file', '-e', `${sha}^{commit}`]);
        return true;
      } catch {
        return false;
      }
    },
    isAncestor: async (older, newer) => Boolean(await ask(['merge-base', '--is-ancestor', older, newer])),
    mergeBase: (a, b) => ask(['merge-base', a, b]),

    // Oldest first, so applying them in this order rebuilds the newest version.
    commitsBetween: async (base, head) =>
      lines(await git(['rev-list', '--reverse', '--topo-order', `${base}..${head}`])),

    // The commit itself and everything before it.
    history: async (sha) => lines(await git(['rev-list', sha])),

    async commitInfo(sha) {
      const [committedAt, message] = (await git(['show', '-s', '--format=%cI%n%s', sha])).split('\n');
      return { committedAt, message };
    },

    // For a merge this lists only the edits made in the merge itself.
    async changedFiles(sha) {
      const parts = (await git([...show(sha), '--name-status', '-z'])).split('\0').filter(Boolean);
      const files = [];
      for (let i = 0; i + 1 < parts.length; i += 2) {
        files.push({ status: parts[i].trim(), path: parts[i + 1] });
      }
      return files;
    },

    archive: (sha, folder) => git(['archive', '--format=tar', sha, '--', folder], 'buffer'),

    patch: (sha, paths) => git([...show(sha), '--binary', '--full-index', '--', ...paths], 'buffer'),
  };
}

module.exports = { createRepository };
