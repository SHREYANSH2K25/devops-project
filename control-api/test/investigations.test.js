const { startBlackBox } = require('./helpers');

const HASH = 'c'.repeat(64);
const TIMEOUT = { fingerprint: 'fp_timeout', summary: '504 payment_timeout' };
let bb;
let incidentId;

beforeEach(async () => {
  bb = await startBlackBox();
  const bad = bb.commit('shorter timeout', { 'demo-shop/order/config.env': 'PAYMENT_TIMEOUT_MS=2000\n' });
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

const ask = (more) => bb.api.post('/investigations').send({ incidentId, checksHash: HASH, ...more });
const post = (id, action, body) => bb.api.post(`/investigations/${id}/${action}`).send(body);
const test1 = { changes: [1], services: [], purpose: 'all suspects' };
const result = (outcome, guilty = []) => ({
  outcome, summary: 'x', report: { guilty, unsure: [], ruledOut: [], services: [] },
});

test('an incident tells the worker what it needs to know about each suspect', async () => {
  const { body } = await bb.api.get(`/incidents/${incidentId}`);
  expect(body.changesSinceLastPass).toEqual([
    expect.objectContaining({
      number: 1, service: 'order', effect: 'added', replayable: true,
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
    }),
  ]);
});

test('only one investigation at a time, and a cause that was found is reused', async () => {
  const replies = await Promise.all([ask(), ask(), ask()]);
  const { id } = replies[0].body;
  expect(replies.map((r) => r.body.id)).toEqual([id, id, id]);
  await post(id, 'start');
  await post(id, 'finish', result('found', [1]));
  bb.investigationsQueued.length = 0;
  const again = await ask();
  expect(again.status).toBe(200);
  expect(again.body).toMatchObject({ id, outcome: 'found', report: { guilty: [1] } });
  expect(bb.investigationsQueued).toEqual([]);
});

test('without a cause, or with other checks, a new investigation may start', async () => {
  const { id } = (await ask()).body;
  await post(id, 'finish', result('not_proven'));
  const second = await ask();
  expect(second.status).toBe(201);
  expect(second.body.id).not.toBe(id);
  expect((await ask({ checksHash: 'd'.repeat(64) })).status).toBe(201);
});

test('keeps its experiments in order, once each, with their results', async () => {
  const { id } = (await ask()).body;
  await post(id, 'start');
  const good = (await post(id, 'experiments', { ...test1, changes: [], purpose: 'good version' })).body;
  const all = (await post(id, 'experiments', test1)).body;
  await post(id, 'experiments', test1); // the same again after a crash
  await bb.api.post(`/experiments/${all.id}/finish`).send({
    outcome: 'failed', fingerprint: 'fp_timeout', summary: '504', durationMs: 1, log: 'long text',
  });
  const { body } = await bb.api.get(`/investigations/${id}`);
  expect(body.steps.map((s) => [s.purpose, s.experiment.id, s.experiment.result])).toEqual([
    ['good version', good.id, null],
    ['all suspects', all.id, 'FAIL'],
  ]);
  expect(body.steps[1].experiment).not.toHaveProperty('log');
});

test('a finished investigation cannot be changed, not even directly in the database', async () => {
  const { id } = (await ask()).body;
  await post(id, 'finish', result('found', [1]));
  for (const [action, body] of [['start'], ['finish', result('not_proven')], ['experiments', test1]]) {
    expect((await post(id, action, body)).body.error.code).toBe('investigation_finished');
  }
  await expect(bb.db.query("UPDATE investigations SET outcome = 'not_proven' WHERE id = $1", [id]))
    .rejects.toThrow('read-only');
});

test('an investigation that keeps stopping the worker is given up', async () => {
  const { id } = (await ask()).body;
  for (let i = 0; i < 3; i += 1) expect((await post(id, 'start')).status).toBe(200);
  expect((await post(id, 'start')).status).toBe(409);
  expect((await bb.api.get(`/investigations/${id}`)).body.outcome).toBe('not_proven');
});

test('unfinished investigations are queued again after a restart', async () => {
  const { id } = (await ask()).body;
  bb.investigationsQueued.length = 0;
  await bb.investigations.requeueUnfinished();
  expect(bb.investigationsQueued).toEqual([id]);
});

test('refuses requests that make no sense', async () => {
  expect((await ask({ incidentId: 2147483647 })).body.error.code).toBe('incident_not_found');
  expect((await post(2147483647, 'start')).body.error.code).toBe('investigation_not_found');
  const { id } = (await ask()).body;
  expect((await post(id, 'finish', result('found'))).body.error.code).toBe('invalid_request');
  expect((await post(id, 'experiments', { ...test1, changes: [99] })).body.error.code).toBe('change_not_found');
});
