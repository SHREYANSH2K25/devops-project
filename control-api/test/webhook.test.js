const { startBlackBox } = require('./helpers');

let bb;
beforeEach(async () => { bb = await startBlackBox(); });
afterEach(() => bb.stop());

const brief = (changes) => changes.map((c) => `${c.number} ${c.service}/${c.type}`);
const countDeliveries = async () =>
  (await bb.db.query('SELECT count(*)::int AS n FROM deliveries WHERE project_id = $1', [bb.projectId]))
    .rows[0].n;

test('a push becomes separate, numbered changes, and a repeat adds nothing', async () => {
  bb.commit('shorter timeout', { 'demo-shop/order/config.env': 'PAYMENT_TIMEOUT_MS=2000\n' });
  const head = bb.commit('fraud check', { 'demo-shop/payment/src/processor.js': 'slow\n' });

  const res = await bb.deliver(bb.pushPayload(head), { id: 'delivery-1-' + head });
  expect(res.status).toBe(202);
  await bb.tracker.idle();
  expect(brief(await bb.changes())).toEqual(['1 order/config', '2 payment/code']);

  const repeat = await bb.deliver(bb.pushPayload(head), { id: 'delivery-1-' + head });
  expect(repeat.body.status).toBe('duplicate');
  await bb.deliver(bb.pushPayload(head)); // same push, new delivery ID
  await bb.tracker.idle();
  expect(await bb.changes()).toHaveLength(2);
});

test.each([
  ['a missing signature', { signature: null }],
  ['a wrong secret', { secret: 'someone else' }],
  ['a signature of the wrong length', { signature: 'sha256=abc' }],
])('rejects %s and saves nothing', async (_, options) => {
  const res = await bb.deliver(bb.pushPayload(bb.base), options);
  expect(res.status).toBe(401);
  expect(res.body.error.code).toBe('bad_signature');
  expect(await countDeliveries()).toBe(0);
});

test('rejects a body that was changed after signing', async () => {
  const crypto = require('node:crypto');
  const original = JSON.stringify(bb.pushPayload(bb.base));
  const signature = `sha256=${crypto
    .createHmac('sha256', 'a-secret-that-is-only-used-in-tests').update(original).digest('hex')}`;
  const res = await bb.deliver(original.replace('shop-live', 'shop-evil'), { signature });
  expect(res.status).toBe(401);
});

test('answers a ping and ignores what it does not watch', async () => {
  expect((await bb.deliver({ zen: 'x' }, { event: 'ping' })).body.status).toBe('pong');
  expect((await bb.deliver({}, { event: 'issues' })).body.status).toBe('ignored');
  const otherBranch = bb.pushPayload(bb.base, { ref: 'refs/heads/main' });
  expect((await bb.deliver(otherBranch)).body.status).toBe('ignored');
  const deleted = bb.pushPayload('0'.repeat(40), { deleted: true });
  expect((await bb.deliver(deleted)).body.status).toBe('ignored');
  expect(await countDeliveries()).toBe(0);
});

test('refuses another repository and malformed messages', async () => {
  const other = bb.pushPayload(bb.base, { repository: { full_name: 'someone/else' } });
  expect((await bb.deliver(other)).status).toBe(422);
  expect((await bb.deliver('payload=form')).status).toBe(400);
  expect((await bb.deliver('null')).status).toBe(422);
  expect((await bb.deliver(bb.pushPayload('--upload-pack=evil'))).status).toBe(400);
  expect(await countDeliveries()).toBe(0);
});

test('finishes a delivery that was saved just before a crash', async () => {
  const head = bb.commit('x', { 'demo-shop/order/src/app.js': 'x\n' });
  await bb.db.query('INSERT INTO deliveries (id, project_id, head_sha) VALUES ($1, $2, $3)', [
    `crashed-${head}`, bb.projectId, head,
  ]);
  await bb.tracker.resume();
  expect(brief(await bb.changes())).toEqual(['1 order/code']);
});

test('a failed delivery is recorded and works when GitHub sends it again', async () => {
  const head = bb.commit('x', { 'demo-shop/order/src/app.js': 'x\n' });
  const id = `retry-${head}`;
  bb.git('branch', '-m', 'shop-live', 'elsewhere');
  await bb.deliver(bb.pushPayload(head), { id });
  await bb.tracker.idle();
  const { rows } = await bb.db.query('SELECT status, error FROM deliveries WHERE id = $1', [id]);
  expect(rows[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('shop-live') });

  bb.git('branch', '-m', 'elsewhere', 'shop-live');
  expect((await bb.deliver(bb.pushPayload(head), { id })).status).toBe(202);
  await bb.tracker.idle();
  expect(brief(await bb.changes())).toEqual(['1 order/code']);
});
