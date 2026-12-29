const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadProject } = require('../src/project');
const { createRepository } = require('../src/repository');

const ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
};

// A real, temporary Git repository that plays the part of GitHub.
function createTestRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blackbox-test-'));
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const git = (...args) => execFileSync('git', args, { cwd: work, env: ENV, stdio: 'pipe' }).toString().trim();

  function write(files) {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(work, name);
      if (content === null) {
        fs.rmSync(file);
      } else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
    }
  }
  function commit(message, files) {
    write(files);
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  }

  git('init', '--quiet', '-b', 'main');
  const base = commit('good version', {
    'README.md': 'docs\n',
    'demo-shop/compose.yaml': 'services: {}\n',
    'demo-shop/order/config.env': 'PORT=3000\nPAYMENT_TIMEOUT_MS=10000\n',
    'demo-shop/order/src/app.js': 'one\ntwo\nthree\n',
    'demo-shop/order/package.json': '{}\n',
    'demo-shop/payment/src/processor.js': 'approve\n',
  });
  git('switch', '--quiet', '-c', 'shop-live');

  const project = {
    ...loadProject(path.join(__dirname, '..', 'projects', 'demo-shop.json')),
    cloneUrl: work,
    // Unique, so test files can share the database and run at the same time.
    name: path.basename(dir),
    repository: `test/${path.basename(dir)}`,
  };
  return {
    dir, work, git, write, commit, base, project,
    repo: createRepository(path.join(dir, 'copy.git'), work),
    remove: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }),
  };
}

module.exports = { createTestRepo };
