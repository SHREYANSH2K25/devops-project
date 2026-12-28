const request = require('supertest');
const { createApp } = require('../src/app');
const { createDb } = require('../src/db');
const { createLogger } = require('../src/logger');

const logger = createLogger();
const db = createDb(logger);
const app = createApp({ db, logger });

const removeTestUsers = () => db.query("DELETE FROM users WHERE email LIKE '%@test.example.com'");
beforeEach(removeTestUsers);
afterAll(async () => {
  await removeTestUsers();
  await db.end();
});

test('lists the sample users', async () => {
  const res = await request(app).get('/users');
  expect(res.status).toBe(200);
  expect(res.body.map((u) => u.email)).toContain('asha@example.com');
});

test('creates a user and reads it back', async () => {
  const created = await request(app)
    .post('/users')
    .send({ name: ' Kiran ', email: 'Kiran@Test.example.com' });
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ name: 'Kiran', email: 'kiran@test.example.com' });

  const found = await request(app).get(`/users/${created.body.id}`);
  expect(found.status).toBe(200);
  expect(found.body).toEqual(created.body);
});

test('rejects a duplicate email', async () => {
  const user = { name: 'Kiran', email: 'kiran@test.example.com' };
  await request(app).post('/users').send(user).expect(201);
  const res = await request(app).post('/users').send(user);
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('email_taken');
});

test.each([
  ['a missing name', { email: 'a@test.example.com' }],
  ['a blank name', { name: '  ', email: 'a@test.example.com' }],
  ['a bad email', { name: 'A', email: 'nope' }],
  ['no body', undefined],
])('rejects %s', async (_, body) => {
  const res = await request(app).post('/users').send(body);
  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe('invalid_request');
});

test('rejects broken JSON without leaking details', async () => {
  const res = await request(app)
    .post('/users')
    .set('Content-Type', 'application/json')
    .send('{"name":');
  expect(res.status).toBe(400);
  expect(res.body).toEqual({
    error: { code: 'invalid_request', message: 'The request could not be read.' },
  });
});

test('returns 404 for an unknown user and 400 for a bad ID', async () => {
  expect((await request(app).get('/users/2147483647')).status).toBe(404);
  expect((await request(app).get('/users/abc')).status).toBe(400);
  expect((await request(app).get('/users/99999999999')).status).toBe(400);
});
