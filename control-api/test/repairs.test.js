const { startBlackBox } = require('./helpers');

const TIMEOUT = { fingerprint: 'fp_timeout', summary: '504 payment_timeout' };
let bb;
let bad;
let incidentId;

async function investigate(checksHash, outcome) {
  const { id } = (await bb.api.post('/investigations').send({ incidentId, checksHash })).body;
  await bb.api.post(`/investigations/${id}/finish`).send({
    outcome, summary: 'x', report: { guilty: [1], unsure: [], ruledOut: [], services: [] },
  });
}

beforeEach(async () => {
  bb = await startBlackBox();
  bad = bb.commit('shorter timeout', { 'demo-shop/order/config.env': 'PAYMENT_TIMEOUT_MS=2000\n' });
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
  await investigate('a'.repeat(64), 'found');
});
afterEach(() => bb.stop());

const ask = (more) => bb.api.post('/repairs').send({ incidentId, ...more });
const post = (id, action, body) => bb.api.post(`/repairs/${id}/${action}`).send(body);
const code = (res) => res.body.error?.code;
const fix = (more) => ({
  round: 1, author: 'a', explanation: 'why', patch: Buffer.from('diff').toString('base64'),
  files: ['order/config.env'], lines: 2, ...more,
});
const finishFix = (id, result) =>
  bb.api.post(`/fixes/${id}/finish`).send({ result, summary: 'x', stages: [] });
const call = (maxCostMicroUsd) => ({ purpose: 'fixer', model: 'm', maxCostMicroUsd });

test('a repair needs a cause, and starts from the version that failed', async () => {
  const replies = await Promise.all([ask(), ask()]);
  const { id } = replies[0].body;
  expect(replies[1].body.id).toBe(id);
  expect(replies[0].body).toMatchObject({ incidentId, broken: bad, guilty: [1], costMicroUsd: 0, fixes: [] });
  expect(bb.repairsQueued).toEqual([id, id]);
  expect((await bb.api.get(`/commits/${bad}/source`)).status).toBe(200);
  expect(code(await ask({ incidentId: 2147483647 }))).toBe('cause_unknown');
});

test('keeps each fix with its patch and result', async () => {
  const { id } = (await ask()).body;
  const saved = await post(id, 'fixes', fix());
  expect(saved.status).toBe(201);
  expect(code(await post(id, 'fixes', fix()))).toBe('fix_exists');
  expect((await bb.api.get(`/fixes/${saved.body.id}/patch`)).text).toBe('diff');
  await post(id, 'fixes', fix({ author: 'b', patch: null, refused: 'changes a test' }));
  await finishFix(saved.body.id, 'FAIL');
  expect((await bb.api.get(`/repairs/${id}`)).body.fixes.map((f) => [f.author, f.result, f.summary]))
    .toEqual([['a', 'FAIL', 'x'], ['b', 'REFUSED', 'changes a test']]);
  expect(code(await finishFix(saved.body.id, 'PASS'))).toBe('fix_finished');
  expect(code(await post(id, 'fixes', fix({ author: 'c', refused: 'both' })))).toBe('invalid_request');
});

test('only a fix that passed can be chosen, and then everything is read-only', async () => {
  const { id } = (await ask()).body;
  const { id: fixId } = (await post(id, 'fixes', fix())).body;
  const done = { outcome: 'fix_found', summary: 'x', fixId };
  expect(code(await post(id, 'finish', done))).toBe('fix_not_passed');
  await finishFix(fixId, 'PASS');
  expect((await post(id, 'finish', done)).body).toMatchObject({ outcome: 'fix_found', chosenFixId: fixId });
  expect((await ask()).body.id).toBe(id);
  for (const [action, body] of [['finish', done], ['start'], ['fixes', fix({ round: 2 })], ['ai-calls', call(1)]]) {
    expect(code(await post(id, action, body))).toBe('repair_finished');
  }
  for (const table of ['repairs', 'fixes']) {
    await expect(bb.db.query(`UPDATE ${table} SET summary = 'y' WHERE id = $1`, [table === 'fixes' ? fixId : id]))
      .rejects.toThrow('read-only');
  }
});

test('stops before a call that could pass the limit per repair, even for calls made together', async () => {
  const { id } = (await ask()).body;
  const replies = await Promise.all([1, 2, 3, 4].map(() => post(id, 'ai-calls', call(700_000))));
  expect(replies.map((r) => r.status).sort()).toEqual([201, 201, 402, 402]);
  expect((await bb.api.get(`/repairs/${id}`)).body.costMicroUsd).toBe(1_400_000);

  // The real price replaces the highest possible one and frees the rest.
  const open = replies.find((r) => r.status === 201).body.id;
  const real = { costMicroUsd: 50_000, usage: { inputTokens: 10 } };
  expect((await bb.api.post(`/ai-calls/${open}/finish`).send(real)).status).toBe(204);
  expect(code(await bb.api.post(`/ai-calls/${open}/finish`).send(real))).toBe('call_not_open');
  expect((await post(id, 'ai-calls', call(1_250_000))).status).toBe(201);
  expect((await post(id, 'ai-calls', call(1))).status).toBe(402);
});

test('the total limit covers all repairs', async () => {
  const first = (await ask()).body.id;
  await post(first, 'ai-calls', call(2_000_000));
  await post(first, 'finish', { outcome: 'no_fix', summary: 'x' });
  const second = (await ask()).body.id;
  expect(second).not.toBe(first);
  expect((await post(second, 'ai-calls', call(1_000_001))).body.error.message).toContain('$3.00 in total');
  expect((await post(second, 'ai-calls', call(1_000_000))).status).toBe(201);
  expect((await bb.api.get('/spending')).body).toEqual({
    spentMicroUsd: 3_000_000, limitMicroUsd: 3_000_000, limitPerRepairMicroUsd: 2_000_000,
  });
});

test('a repair that keeps stopping the worker is given up; others are queued again', async () => {
  const { id } = (await ask()).body;
  bb.repairsQueued.length = 0;
  await bb.repairs.requeueUnfinished();
  expect(bb.repairsQueued).toEqual([id]);
  for (let i = 0; i < 3; i += 1) expect((await post(id, 'start')).status).toBe(200);
  expect(code(await post(id, 'start'))).toBe('repair_finished');
  expect((await bb.api.get(`/repairs/${id}`)).body.outcome).toBe('stopped');
});
