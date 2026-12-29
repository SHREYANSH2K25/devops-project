const { execFileSync } = require('node:child_process');
const { splitCommits } = require('../src/splitter');
const { createTestRepo } = require('./testRepo');

let t;
beforeEach(() => { t = createTestRepo(); });
afterEach(() => t.remove());

async function split(base = t.base) {
  await t.repo.fetch();
  return splitCommits(t.repo, t.project, base, await t.repo.branchHead('shop-live'));
}
const summary = ({ changes }) => changes.map((c) => `${c.service}/${c.type}`);

// The property later phases depend on: good version + all patches = pushed version.
function expectPatchesToRebuild(changes) {
  const head = t.git('rev-parse', 'shop-live');
  t.git('switch', '--quiet', '--detach', t.base);
  for (const { patch } of changes) {
    execFileSync('git', ['apply', '--index', '-'], { cwd: t.work, input: patch, stdio: 'pipe' });
  }
  expect(t.git('write-tree')).toBe(t.git('rev-parse', `${head}^{tree}`));
}

test('splits the main example into two changes on the right services', async () => {
  t.commit('shorter timeout', { 'demo-shop/order/config.env': 'PORT=3000\nPAYMENT_TIMEOUT_MS=2000\n' });
  t.commit('fraud check', {
    'demo-shop/payment/src/processor.js': 'check\napprove\n',
    'demo-shop/payment/src/fraudCheck.js': 'wait 3s\n',
  });
  const result = await split();
  expect(result.changes).toMatchObject([
    { service: 'order', type: 'config', message: 'shorter timeout', replayable: true,
      files: [{ path: 'demo-shop/order/config.env', status: 'modified' }] },
    { service: 'payment', type: 'code', message: 'fraud check', replayable: true,
      files: [
        { path: 'demo-shop/payment/src/fraudCheck.js', status: 'added' },
        { path: 'demo-shop/payment/src/processor.js', status: 'modified' },
      ] },
  ]);
  expectPatchesToRebuild(result.changes);
});

test('splits one commit by service and type, keeping the shared commit', async () => {
  const sha = t.commit('many things', {
    'demo-shop/order/src/app.js': 'changed\n',
    'demo-shop/order/config.env': 'PORT=1\n',
    'demo-shop/order/package.json': '{"a":1}\n',
    'demo-shop/order/migrations/0001_x.sql': 'SELECT 1;\n',
    'demo-shop/order/Dockerfile': 'FROM x\n',
    'demo-shop/compose.yaml': 'services: {a: 1}\n',
  });
  const result = await split();
  expect(summary(result).sort()).toEqual([
    'order/code', 'order/config', 'order/database', 'order/dependency', 'order/docker', 'shared/docker',
  ]);
  expect(new Set(result.changes.map((c) => c.commit))).toEqual(new Set([sha]));
  expect(new Set(result.changes.map((c) => c.id)).size).toBe(6);
  expectPatchesToRebuild(result.changes);
});

test('lists ignored files with a reason', async () => {
  const sha = t.commit('docs only', { 'README.md': 'new\n', 'demo-shop/order/test/a.test.js': 'x\n' });
  const result = await split();
  expect(result.changes).toEqual([]);
  expect(result.ignored).toEqual([
    { commit: sha, path: 'README.md', reason: 'outside the app' },
    { commit: sha, path: 'demo-shop/order/test/a.test.js', reason: 'test' },
  ]);
});

test('handles deletions, moves between services, binary files and odd names', async () => {
  t.commit('add', {
    'demo-shop/web/src/logo.png': Buffer.from([0, 1, 2, 255, 0, 10]),
    'demo-shop/web/src/a [1].js': 'odd name\n',
    'demo-shop/web/src/café.js': Buffer.from([0x63, 0xe9, 0x0a]), // Latin-1, not UTF-8
    'demo-shop/web/src/windows.js': 'a\r\nb\r\n',
    'demo-shop/web/src/no-newline.js': 'end',
  });
  t.commit('move a file to another service', {
    'demo-shop/order/src/app.js': null,
    'demo-shop/payment/src/app.js': 'one\ntwo\nthree\n',
  });
  const result = await split();
  expect(summary(result)).toEqual(['web/code', 'order/code', 'payment/code']);
  expect(result.changes[1].files[0].status).toBe('deleted');
  expect(result.changes[2].files[0].status).toBe('added');
  expectPatchesToRebuild(result.changes);
});

test('a clean merge adds nothing beyond its commits', async () => {
  t.git('switch', '--quiet', '-c', 'side');
  t.commit('side work', { 'demo-shop/payment/src/processor.js': 'side\n' });
  t.git('switch', '--quiet', 'shop-live');
  t.commit('live work', { 'demo-shop/order/src/app.js': 'live\n' });
  t.git('merge', '--quiet', '--no-edit', 'side');
  const result = await split();
  expect(summary(result).sort()).toEqual(['order/code', 'payment/code']);
  expectPatchesToRebuild(result.changes);
});

test('a merge conflict resolution is recorded and marked as not replayable', async () => {
  t.git('switch', '--quiet', '-c', 'side');
  t.commit('side', { 'demo-shop/order/src/app.js': 'side\n' });
  t.git('switch', '--quiet', 'shop-live');
  t.commit('live', { 'demo-shop/order/src/app.js': 'live\n' });
  expect(() => t.git('merge', '--quiet', 'side')).toThrow();
  const merge = t.commit('resolve', { 'demo-shop/order/src/app.js': 'both\n' });
  const { changes } = await split();
  expect(changes).toHaveLength(3);
  expect(changes.find((c) => c.commit === merge).replayable).toBe(false);
  expect(changes.filter((c) => c.replayable)).toHaveLength(2);
});

test('gives the same IDs every time', async () => {
  t.commit('x', { 'demo-shop/order/src/app.js': 'x\n' });
  const ids = async () => (await split()).changes.map((c) => c.id);
  expect(await ids()).toEqual(await ids());
});
