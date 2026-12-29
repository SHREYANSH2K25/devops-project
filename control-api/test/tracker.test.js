const { startBlackBox } = require('./helpers');

let bb;
beforeEach(async () => { bb = await startBlackBox(); });
afterEach(() => bb.stop());

const app = (content) => ({ 'demo-shop/order/src/app.js': `${content}\n` });
const pushes = async () => (await bb.api.get('/pushes')).body.reverse();

test('sync recovers missed pushes and is safe to repeat', async () => {
  bb.commit('one', app('one'));
  bb.commit('two', app('two'));
  const first = await bb.api.post('/sync');
  expect(first.body).toMatchObject({ changes: 2 });
  expect((await bb.api.post('/sync')).body).toMatchObject({ pushId: null, changes: 0 });
  expect(await pushes()).toMatchObject([
    { source: 'baseline', head: bb.base, changeCount: 0 },
    { source: 'sync', base: bb.base, changeCount: 2, rewritten: false },
  ]);
});

test('keeps two waiting pushes apart, and includes a push that was missed', async () => {
  await bb.tracker.sync();
  bb.commit('missed', app('missed'));
  const a = bb.commit('a', app('a'));
  const b = bb.commit('b', app('b'));
  await bb.deliver(bb.pushPayload(a));
  await bb.deliver(bb.pushPayload(b));
  await bb.tracker.idle();
  expect((await pushes()).map((p) => [p.source, p.head, p.changeCount])).toEqual([
    ['baseline', bb.base, 0], ['webhook', a, 2], ['webhook', b, 1],
  ]);
});

test('marks a force-push and keeps the changes it replaced', async () => {
  const kept = bb.commit('kept', app('kept'));
  bb.commit('replaced', app('replaced'));
  await bb.tracker.sync();
  bb.git('reset', '--quiet', '--hard', kept);
  bb.commit('new', app('new'));
  await bb.tracker.sync();
  expect((await pushes()).at(-1)).toMatchObject({ rewritten: true, base: kept, changeCount: 1 });
  expect((await bb.changes()).map((c) => `${c.number} ${c.message}`)).toEqual([
    '1 kept', '2 replaced', '3 new',
  ]);
});

test('explains when the watched branch does not exist', async () => {
  bb.git('branch', '-m', 'shop-live', 'elsewhere');
  const res = await bb.api.post('/sync');
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('branch_not_found');
});

test('the API filters changes and returns the exact patch', async () => {
  bb.commit('mixed', { ...app('mixed'), 'demo-shop/order/config.env': 'PORT=1\n', 'README.md': 'x\n' });
  const { body: sync } = await bb.api.post('/sync');
  const push = (await bb.api.get(`/pushes/${sync.pushId}`)).body;
  expect(push.changes).toHaveLength(2);
  expect(push.ignoredFiles).toMatchObject([{ path: 'README.md', reason: 'outside the app' }]);

  const [config] = (await bb.api.get('/changes?service=order&type=config')).body;
  const patch = await bb.api.get(`/changes/${config.number}/patch`);
  expect(patch.text).toContain('+PORT=1');
  expect(patch.text).not.toContain('app.js');

  expect((await bb.api.get('/changes?type=wrong')).status).toBe(400);
  expect((await bb.api.get('/pushes/2147483647')).status).toBe(404);
  expect((await bb.api.get('/changes/999/patch')).status).toBe(404);
});
