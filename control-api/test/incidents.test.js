const { startBlackBox } = require('./helpers');

let bb;
beforeEach(async () => { bb = await startBlackBox(); });
afterEach(() => bb.stop());

const TIMEOUT = { fingerprint: 'fp_timeout', summary: 'checkout / place order: 504 payment_timeout' };
const OUTAGE = { fingerprint: 'fp_outage', summary: 'checkout / place order: 502 payment_unavailable' };

const send = (result, failure, more) =>
  bb.api.post('/test-runs').send({
    result, failure, startedAt: new Date().toISOString(), durationMs: 5, ...more,
  });
const pass = () => send('PASS');
const fail = (failure = TIMEOUT) => send('FAIL', failure);
const incidents = async () => (await bb.api.get('/incidents')).body;
async function repeat(times, action) {
  let last;
  for (let i = 0; i < times; i += 1) last = await action();
  return last;
}

test('fifty failures open one incident, not fifty', async () => {
  await pass();
  await repeat(50, fail);
  const all = await incidents();
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ status: 'open', failureCount: 50, summary: TIMEOUT.summary });
});

test('reports that arrive together still open one incident', async () => {
  await Promise.all(Array.from({ length: 10 }, () => fail()));
  expect(await incidents()).toMatchObject([{ failureCount: 10 }]);
});

test('a single blip opens nothing', async () => {
  for (const step of [pass, fail, pass, fail, pass]) expect((await step()).status).toBe(201);
  expect(await incidents()).toEqual([]);
});

test('different failures get their own incidents, but alternating ones are not confirmed', async () => {
  await fail(TIMEOUT);
  await fail(OUTAGE);
  await fail(TIMEOUT);
  expect(await incidents()).toEqual([]);
  await fail(TIMEOUT);
  await repeat(2, () => fail(OUTAGE));
  expect((await incidents()).map((i) => i.fingerprint)).toEqual(['fp_outage', 'fp_timeout']);
});

test('three passes in a row close it; a failure in between starts the count again', async () => {
  await repeat(2, fail);
  await repeat(2, pass);
  await fail();
  await repeat(2, pass);
  expect((await incidents())[0].status).toBe('open');
  await pass();
  expect((await incidents())[0]).toMatchObject({ status: 'resolved', resolvedAt: expect.any(String) });
});

test('reopens if the failure returns soon, and opens a new one if it returns later', async () => {
  await repeat(2, fail);
  await repeat(3, pass);
  const { body } = await fail();
  expect(await incidents()).toMatchObject([{ id: body.incidentId, status: 'open', resolvedAt: null }]);

  await repeat(3, pass);
  await bb.db.query("UPDATE incidents SET resolved_at = now() - interval '1 hour' WHERE id = $1", [
    body.incidentId,
  ]);
  await repeat(2, fail);
  expect((await incidents()).map((i) => i.status)).toEqual(['open', 'resolved']);
});

test('inconclusive runs neither open, continue nor close an incident', async () => {
  const unclear = () => send('INCONCLUSIVE', null, { reason: 'the app could not be reached' });
  await repeat(5, unclear);
  expect(await incidents()).toEqual([]);
  await fail();
  await unclear();
  await fail(); // still two failures in a row
  await repeat(5, unclear);
  expect(await incidents()).toMatchObject([{ status: 'open', failureCount: 2 }]);
});

describe('with deployments', () => {
  let good;
  let bad;
  beforeEach(async () => {
    good = bb.base;
    bb.commit('shorter timeout', { 'demo-shop/order/config.env': 'PAYMENT_TIMEOUT_MS=2000\n' });
    bad = bb.commit('fraud check', { 'demo-shop/payment/src/processor.js': 'slow\n' });
    await bb.tracker.sync();
  });
  async function deploy(commit, status = 'succeeded') {
    const { body } = await bb.api.post('/deployments').send({ commit, allowOlder: true });
    await bb.api.post(`/deployments/${body.id}/finish`).send({ status });
  }
  const suspects = async () =>
    (await bb.api.get(`/incidents/${(await incidents())[0].id}`)).body.changesSinceLastPass
      .map((c) => `${c.effect} ${c.service}/${c.type}`);

  test('an incident lists the changes since the last pass, and both traces', async () => {
    const trace = (services) => ({ id: 'a'.repeat(32), services, spans: [] });
    await deploy(good);
    await send('PASS', null, { trace: trace(['order', 'payment', 'user']) });
    await deploy(bad);
    await repeat(2, () => send('FAIL', TIMEOUT, { trace: trace(['order', 'payment']) }));

    expect(await suspects()).toEqual(['added order/config', 'added payment/code']);
    const { body } = await bb.api.get(`/incidents/${(await incidents())[0].id}`);
    expect(body.lastGoodRun).toMatchObject({ result: 'PASS', trace: { services: ['order', 'payment', 'user'] } });
    expect(body.firstFailedRun).toMatchObject({ result: 'FAIL', trace: { services: ['order', 'payment'] } });
  });

  test('includes changes from a failed deployment, and skips ones that were undone', async () => {
    await deploy(good);
    await pass();
    await deploy(bad);
    await deploy(good);
    await repeat(2, () => fail(OUTAGE));
    expect(await suspects()).toEqual([]);

    await repeat(3, pass);
    await deploy(bad, 'failed');
    await repeat(2, () => fail(TIMEOUT));
    expect(await suspects()).toEqual(['added order/config', 'added payment/code']);
  });

  test('a run that overlaps a deployment is inconclusive', async () => {
    const startedAt = new Date().toISOString();
    const { body } = await bb.api.post('/deployments').send({ commit: bad });
    expect((await fail()).body.result).toBe('INCONCLUSIVE');
    await bb.api.post(`/deployments/${body.id}/finish`).send({ status: 'succeeded' });
    const overlapping = await send('FAIL', TIMEOUT, { startedAt });
    expect(overlapping.body).toMatchObject({
      result: 'INCONCLUSIVE', reason: 'a deployment was in progress', incidentId: null,
    });
  });
});

test('old passing runs are deleted, but not the ones an incident needs', async () => {
  const old = () => bb.db.query(
    "UPDATE test_runs SET started_at = now() - interval '8 days' WHERE project_id = $1", [bb.projectId]);
  await repeat(3, pass);
  await repeat(2, fail);
  await old();
  await pass();
  const results = (await bb.api.get('/test-runs')).body.map((r) => r.result);
  expect(results).toEqual(['PASS', 'FAIL', 'FAIL', 'PASS']); // newest, incident, last good
});

test('refuses contradictory or malformed reports', async () => {
  expect((await send('PASS', TIMEOUT)).status).toBe(400);
  expect((await send('FAIL')).status).toBe(400);
  expect((await send('MAYBE')).status).toBe(400);
  expect((await send('PASS', null, { startedAt: 'yesterday' })).status).toBe(400);
  expect((await bb.api.get('/incidents/2147483647')).status).toBe(404);
});
