// Runs the shop with planted changes and reports what checkout does.
//
//   node scenarios/run.js        every combination in EXPECTED
//   node scenarios/run.js 3 6    only the shop with changes 3 and 6
//
// Each run uses a temporary copy of the shop, so your files and the running
// shop are never touched.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { checkout } = require('../tests/shop');

const run = promisify(execFile);
const SHOP = path.join(__dirname, '..');
const AT_ONCE = 2; // each shop is five containers, so do not start them all together
const TIME_LIMIT_MS = 5 * 60 * 1000;

const EXPECTED = [
  { changes: [], result: 'PASS' },
  { changes: ['3'], result: 'PASS' },
  { changes: ['6'], result: 'PASS' },
  { changes: ['3', '6'], result: 'FAIL' },
];

function patchFor(change) {
  const file = fs.readdirSync(__dirname).find((f) => f.startsWith(`${change}-`) && f.endsWith('.patch'));
  if (!file) throw new Error(`There is no planted change "${change}".`);
  return path.join(__dirname, file);
}

// FAIL means the one failure we planted. Anything else unexpected proves nothing.
function classify({ status, body }) {
  if (status === 201 && body?.status === 'paid') return 'PASS';
  if (status === 504 && body?.error?.code === 'payment_timeout') return 'FAIL';
  return 'INCONCLUSIVE';
}

async function runScenario(changes) {
  const patches = changes.map(patchFor);
  // Fixed names, so running a scenario again also removes what an interrupted run left.
  const project = ['demo-shop-scenario', ...changes].join('-');
  const copy = path.join(os.tmpdir(), project);
  const compose = (...args) =>
    run(
      'docker',
      ['compose', '--progress', 'quiet', '-p', project, '--env-file', path.join(SHOP, '.env'), ...args],
      {
        cwd: copy,
        timeout: TIME_LIMIT_MS,
        maxBuffer: 10 * 1024 * 1024,
        // Port 0 lets Docker choose free ports.
        env: { ...process.env, WEB_PORT: '0', POSTGRES_PORT: '0' },
      },
    );
  // Only touches containers, volumes and images of this one Compose project.
  const removeShop = () => compose('down', '--volumes', '--rmi', 'local', '--remove-orphans');

  try {
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(SHOP, copy, {
      recursive: true,
      filter: (src) => !['node_modules', 'dist', '.env'].includes(path.basename(src)),
    });
    for (const patch of patches) await run('git', ['apply', patch], { cwd: copy });

    await removeShop(); // leftovers, if an earlier run was interrupted
    await compose('up', '--build', '--detach', '--wait');
    const { stdout } = await compose('port', 'web', '80');

    const started = Date.now();
    const response = await checkout({}, `http://${stdout.trim()}`);
    return {
      result: classify(response),
      seconds: (Date.now() - started) / 1000,
      detail: `${response.status} ${response.body?.error?.code ?? response.body?.status ?? ''}`,
    };
  } catch (err) {
    return { result: 'INCONCLUSIVE', detail: (err.stderr || err.message).trim() };
  } finally {
    await removeShop().catch((err) => {
      console.error(`Could not clean up ${project}: ${err.message}`);
      process.exitCode = 1;
    });
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

async function main() {
  const asked = process.argv.slice(2).sort();
  asked.forEach(patchFor); // reject unknown changes before starting anything
  const same = (s) => s.changes.join() === asked.join();
  const scenarios = asked.length > 0 ? [EXPECTED.find(same) ?? { changes: asked }] : EXPECTED;

  for (let i = 0; i < scenarios.length; i += AT_ONCE) {
    const group = scenarios.slice(i, i + AT_ONCE);
    const outcomes = await Promise.all(group.map((s) => runScenario(s.changes)));
    outcomes.forEach(({ result, seconds, detail }, n) => {
      const { changes, result: expected } = group[n];
      const name = changes.length ? `changes ${changes.join(' + ')}` : 'no changes';
      const time = seconds === undefined ? '' : ` in ${seconds.toFixed(1)}s`;
      const verdict = !expected ? '' : result === expected ? 'as expected' : `EXPECTED ${expected}`;
      console.log(`${name.padEnd(14)} ${result.padEnd(12)} ${detail}${time}  ${verdict}`);
      if (expected && result !== expected) process.exitCode = 1;
    });
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
