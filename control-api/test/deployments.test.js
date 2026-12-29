const { startBlackBox } = require('./helpers');

let bb;
let first;
let second;
beforeEach(async () => {
  bb = await startBlackBox();
  first = bb.commit('first', { 'demo-shop/order/src/app.js': '1\n' });
  second = bb.commit('second', { 'demo-shop/payment/src/processor.js': '2\n' });
  await bb.tracker.sync();
});
afterEach(() => bb.stop());

const start = (commit, more) => bb.api.post('/deployments').send({ commit, ...more });
const finish = (id, status, error) => bb.api.post(`/deployments/${id}/finish`).send({ status, error });
const effects = (d) => d.changes.map((c) => `${c.effect} ${c.message}`);

async function deploy(commit, status = 'succeeded', more) {
  const { body } = await start(commit, more);
  return (await finish(body.id, status)).body;
}

test('records the commit, the result and only the newly live changes', async () => {
  const one = await deploy(first);
  expect(one).toMatchObject({ commit: first, status: 'succeeded', finishedAt: expect.any(String) });
  expect(effects(one)).toEqual(['added first']);
  expect(effects(await deploy(second))).toEqual(['added second']);
  expect(effects(await deploy(second))).toEqual([]);
  expect((await bb.api.get('/deployments')).body).toHaveLength(3);
});

test('a failed deployment does not count as live', async () => {
  await deploy(first);
  const { body } = await start(second);
  const failed = await finish(body.id, 'failed', 'payment is unhealthy');
  expect(failed.body).toMatchObject({ status: 'failed', error: 'payment is unhealthy' });
  expect(effects(await deploy(second))).toEqual(['added second']);
});

test('going back to an older version must be asked for, and lists what was removed', async () => {
  await deploy(second);
  expect((await start(first)).body.error.code).toBe('would_remove_changes');
  expect(effects(await deploy(first, 'succeeded', { allowOlder: true }))).toEqual(['removed second']);
  expect(effects(await deploy(second))).toEqual(['added second']);
});

test('allows one deployment at a time and recovers from an abandoned one', async () => {
  const { body } = await start(first);
  expect((await start(second)).body.error.code).toBe('deployment_running');
  await bb.db.query("UPDATE deployments SET started_at = now() - interval '1 hour' WHERE id = $1", [body.id]);
  expect((await start(second)).status).toBe(201);
  expect((await bb.api.get(`/deployments/${body.id}`)).body).toMatchObject({
    status: 'failed', error: 'abandoned',
  });
  expect((await finish(body.id, 'succeeded')).status).toBe(409);
});

test('refuses commits it has not read and bad input', async () => {
  const unread = bb.commit('unread', { 'demo-shop/order/src/app.js': '3\n' });
  expect((await start(unread)).body.error.code).toBe('commit_not_recorded');
  expect((await start('HEAD')).status).toBe(400);
  expect((await finish(2147483647, 'failed')).status).toBe(404);
});
