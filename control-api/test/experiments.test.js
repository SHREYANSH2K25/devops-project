const { startBlackBox } = require('./helpers');

const HASH = 'a'.repeat(64);
const TIMEOUT = { fingerprint: 'fp_timeout', summary: '504 payment_timeout' };
let bb;
let incidentId;

// Change 1: order/config. Change 2: payment/code. An incident after deploying both.
beforeEach(async () => {
  bb = await startBlackBox();
  bb.commit('shorter timeout', { 'demo-shop/order/config.env': 'PAYMENT_TIMEOUT_MS=2000\n' });
  const bad = bb.commit('fraud check', { 'demo-shop/payment/src/processor.js': 'slow\n' });
  await bb.tracker.sync();
  const deploy = async (commit) => {
    const { body } = await bb.api.post('/deployments').send({ commit });
    await bb.api.post(`/deployments/${body.id}/finish`).send({ status: 'succeeded' });
  };
  const report = (result, failure) =>
    bb.api.post('/test-runs').send({ result, failure, startedAt: new Date().toISOString(), durationMs: 1 });
  await deploy(bb.base);
  await report('PASS');
  await deploy(bad);
  await report('FAIL', TIMEOUT);
  incidentId = (await report('FAIL', TIMEOUT)).body.incidentId;
});
afterEach(() => bb.stop());

const ask = (changes, more) =>
  bb.api.post('/experiments').send({ incidentId, changes, checksHash: HASH, ...more });
const start = (id) => bb.api.post(`/experiments/${id}/start`);
const finish = (id, outcome) =>
  bb.api.post(`/experiments/${id}/finish`).send({ summary: 'x', durationMs: 5, ...outcome });
const result = async (id) => (await bb.api.get(`/experiments/${id}?incident=${incidentId}`)).body.result;
const PASSED = { outcome: 'passed' };
const FAILED = { outcome: 'failed', fingerprint: 'fp_timeout' };

test('starts from the version that last passed and queues one job', async () => {
  const res = await ask([2, 1]);
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ status: 'queued', base: bb.base, result: null });
  expect(res.body.changes.map((c) => c.number)).toEqual([1, 2]); // the order to apply them
  expect(bb.queued).toEqual([res.body.id]);
});

test('the same combination runs once, in any order, even when asked for together', async () => {
  const replies = await Promise.all([ask([1, 2]), ask([2, 1]), ask([1, 2, 2])]);
  expect(new Set(replies.map((r) => r.body.id)).size).toBe(1);
  const { id } = replies[0].body;
  await start(id);
  await finish(id, FAILED);
  bb.queued.length = 0;
  const again = await ask([1, 2]);
  expect(again.status).toBe(200);
  expect(again.body).toMatchObject({ id, status: 'finished', result: 'FAIL' });
  expect(bb.queued).toEqual([]);
});

test('other changes, services or checks are a different combination', async () => {
  const ids = [];
  for (const [changes, more] of [
    [[]], [[1]], [[1, 2]], [[1], { services: ['order'] }], [[1], { checksHash: 'b'.repeat(64) }],
  ]) ids.push((await ask(changes, more)).body.id);
  expect(new Set(ids).size).toBe(5);
});

test('only the same failure is a FAIL', async () => {
  const outcomes = [
    [PASSED, 'PASS'],
    [FAILED, 'FAIL'],
    [{ outcome: 'failed', fingerprint: 'fp_other' }, 'INCONCLUSIVE'],
    [{ outcome: 'unclear' }, 'INCONCLUSIVE'],
  ];
  const combinations = [[], [1], [2], [1, 2]];
  for (const [i, [outcome, expected]] of outcomes.entries()) {
    const { id } = (await ask(combinations[i])).body;
    await start(id);
    await finish(id, outcome);
    expect(await result(id)).toBe(expected);
  }
});

test('an unclear result is final unless trying again could help', async () => {
  const clash = (await ask([1])).body.id;
  await finish(clash, { outcome: 'unclear' });
  expect((await ask([1])).body.id).toBe(clash);

  const tooSlow = (await ask([2])).body.id;
  await finish(tooSlow, { outcome: 'unclear', retryable: true });
  const retry = await ask([2]);
  expect(retry.status).toBe(201);
  expect(retry.body.id).not.toBe(tooSlow);
});

test('a finished experiment cannot be changed, not even directly in the database', async () => {
  const { id } = (await ask([1])).body;
  await finish(id, PASSED);
  expect((await finish(id, FAILED)).body.error.code).toBe('experiment_finished');
  expect((await start(id)).status).toBe(409);
  await expect(bb.db.query("UPDATE experiments SET outcome = 'unclear' WHERE id = $1", [id]))
    .rejects.toThrow('read-only');
  await expect(bb.db.query('DELETE FROM experiments WHERE id = $1', [id])).rejects.toThrow('read-only');
  expect(await result(id)).toBe('PASS');
});

test('an experiment that keeps stopping the worker is given up', async () => {
  const { id } = (await ask([1])).body;
  for (let i = 0; i < 3; i += 1) expect((await start(id)).status).toBe(200);
  expect((await start(id)).status).toBe(409);
  expect((await bb.api.get(`/experiments/${id}`)).body).toMatchObject({
    status: 'finished', outcome: 'unclear', retryable: true,
  });
});

test('experiments left over from a restart are queued again', async () => {
  const waiting = (await ask([1])).body.id;
  const running = (await ask([2])).body.id;
  await start(running);
  await finish((await ask([])).body.id, PASSED);
  bb.queued.length = 0;
  await bb.experiments.requeueUnfinished();
  expect(bb.queued).toEqual([waiting, running]);
});

test('says so when the queue is down, and recovers when asked again', async () => {
  const { enqueue } = bb.queue;
  bb.queue.enqueue = async () => { throw new Error('Redis is off'); };
  expect((await ask([1])).body.error.code).toBe('queue_unavailable');
  bb.queue.enqueue = enqueue;
  expect((await ask([1])).status).toBe(200);
  expect(bb.queued).toHaveLength(1);
});

test('refuses combinations that cannot be tested', async () => {
  const code = async (changes, more) => (await ask(changes, more)).body.error?.code;
  expect(await code([99])).toBe('change_not_found');
  expect(await code([2], { services: ['order'] })).toBe('service_missing');
  expect(await code([1], { incidentId: 2147483647 })).toBe('incident_not_found');
  expect(await code([1], { checksHash: 'x' })).toBe('invalid_request');
  await bb.db.query('UPDATE changes SET replayable = false WHERE project_id = $1 AND number = 1', [bb.projectId]);
  expect(await code([1])).toBe('not_replayable');
  await bb.db.query('UPDATE changes SET commit_sha = $2 WHERE project_id = $1 AND number = 2', [
    bb.projectId, bb.base,
  ]);
  expect(await code([2])).toBe('already_in_base');
});

test('hands out the good version as a tar file, but only for known commits', async () => {
  await ask([1]);
  const res = await bb.api.get(`/commits/${bb.base}/source`).buffer().parse((r, done) => {
    const parts = [];
    r.on('data', (d) => parts.push(d));
    r.on('end', () => done(null, Buffer.concat(parts)));
  });
  expect(res.status).toBe(200);
  expect(res.body.toString('latin1')).toContain('demo-shop/order/config.env');
  expect(res.body.toString('latin1')).not.toContain('README.md');
  expect((await bb.api.get(`/commits/${'0'.repeat(40)}/source`)).status).toBe(404);
});
