const { Router } = require('express');
const { z } = require('zod');
const { ApiError, validate } = require('./errors');

const MAX_INT = 2147483647; // the largest value a PostgreSQL integer can hold
const UNIQUE_VIOLATION = '23505';

const idParams = z.object({ id: z.coerce.number().int().positive().max(MAX_INT) });
const newUser = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
});

function usersRouter(db) {
  const router = Router();

  router.get('/', async (req, res) => {
    const { rows } = await db.query('SELECT id, name, email FROM users ORDER BY id LIMIT 100');
    res.json(rows);
  });

  router.get('/:id', async (req, res) => {
    const { id } = validate(idParams, req.params);
    const { rows } = await db.query('SELECT id, name, email FROM users WHERE id = $1', [id]);
    if (rows.length === 0) throw new ApiError(404, 'user_not_found', 'No such user.');
    res.json(rows[0]);
  });

  router.post('/', async (req, res) => {
    const { name, email } = validate(newUser, req.body);
    try {
      const { rows } = await db.query(
        'INSERT INTO users (name, email) VALUES ($1, $2) RETURNING id, name, email',
        [name, email],
      );
      res.status(201).json(rows[0]);
    } catch (err) {
      if (err.code === UNIQUE_VIOLATION) {
        throw new ApiError(409, 'email_taken', 'A user with this email already exists.');
      }
      throw err;
    }
  });

  return router;
}

module.exports = { usersRouter };
