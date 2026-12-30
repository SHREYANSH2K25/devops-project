// Starts one exact commit of the shop and records the result.
//
//   npm run deploy                              newest commit of the watched branch
//   npm run deploy -- <commit>                  a chosen commit
//   npm run deploy -- <commit> allow-older      also if it lacks changes that are live
//
// It runs from its own copy of the files in deploy/.live, so unsaved or
// uncommitted work in your folder never ends up in a deployment.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { loadProject } = require('../src/project');
const { ROOT, call, runScript } = require('./blackbox');

const run = promisify(execFile);
const TIME_LIMIT_MS = 10 * 60 * 1000;
const LIVE = path.join(ROOT, 'deploy', '.live');
const project = loadProject(path.join(__dirname, '..', 'projects', 'demo-shop.json'));

const git = async (dir, ...args) => (await run('git', ['-C', dir, ...args])).stdout.trim();

// A Git worktree is a second folder that shows another commit of the same repository.
async function checkOut(commit) {
  if (!fs.existsSync(path.join(LIVE, '.git'))) {
    await git(ROOT, 'worktree', 'prune');
    await git(ROOT, 'worktree', 'add', '--detach', LIVE, commit);
  }
  await git(LIVE, 'checkout', '--quiet', '--force', '--detach', commit);
  await git(LIVE, 'clean', '--quiet', '--force', '-d', '-x');
}

function startShop() {
  return run(
    'docker',
    ['compose', '--progress', 'quiet', '--env-file', path.join(ROOT, project.root, '.env'),
      'up', '--build', '--detach', '--wait', '--remove-orphans'],
    { cwd: path.join(LIVE, project.root), timeout: TIME_LIMIT_MS, maxBuffer: 10 * 1024 * 1024 },
  );
}

runScript(async () => {
  const args = process.argv.slice(2);
  const allowOlder = args.includes('allow-older') || args.includes('--allow-older');
  const wanted = args.find((a) => a !== 'allow-older' && !a.startsWith('--'));

  const { head } = await call('POST', '/sync');
  await git(ROOT, 'fetch', '--quiet', 'origin', project.trackedBranch);
  const commit = wanted ? await git(ROOT, 'rev-parse', '--verify', `${wanted}^{commit}`) : head;

  const deployment = await call('POST', '/deployments', { commit, allowOlder });
  console.log(`Deployment ${deployment.id}: starting ${commit.slice(0, 7)}…`);
  for (const c of deployment.changes) {
    console.log(`  ${c.effect.padEnd(8)} Change ${c.number}  ${c.service.padEnd(9)} ${c.type.padEnd(11)} ${c.message}`);
  }

  const finish = (result) => call('POST', `/deployments/${deployment.id}/finish`, result);
  try {
    await checkOut(commit);
    await startShop();
  } catch (err) {
    const reason = (err.stderr || err.message).trim().slice(-2000);
    await finish({ status: 'failed', error: reason });
    throw new Error(`Deployment ${deployment.id} failed: ${reason}`, { cause: err });
  }
  await finish({ status: 'succeeded' });
  console.log(`Deployment ${deployment.id} succeeded.`);
});
