const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const { ApiError, errorHandler, notFound, validate } = require('./errors');
const { requestLogger } = require('./logger');

const pushEvent = z.object({
  ref: z.string(),
  after: z.string().regex(/^[0-9a-f]{40}$/),
  deleted: z.boolean().default(false),
  repository: z.object({ full_name: z.string() }),
});
const deliveryId = z.string().regex(/^[\w-]{1,100}$/);

// GitHub signs the exact bytes it sends, using a secret only we and GitHub know.
function signatureMatches(secret, body, header) {
  const expected = Buffer.from(
    `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`,
  );
  const received = Buffer.from(header ?? '');
  // Compared in constant time, so response times reveal nothing about the signature.
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

function parseJson(body) {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new ApiError(400, 'invalid_request',
      'The body is not JSON. Set the webhook content type to application/json.');
  }
}

// The only part of BlackBox that may be reachable from the internet.
function createWebhookApp({ db, project, projectId, secret, tracker, logger }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger(logger));

  app.post('/webhooks/github', express.raw({ type: () => true, limit: '5mb' }), async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!signatureMatches(secret, body, req.get('X-Hub-Signature-256'))) {
      throw new ApiError(401, 'bad_signature', 'The signature is missing or wrong.');
    }

    const ignored = (reason) => res.json({ status: 'ignored', reason });
    const event = req.get('X-GitHub-Event');
    if (event === 'ping') return res.json({ status: 'pong' });
    if (event !== 'push') return ignored('not a push');

    const payload = parseJson(body);
    if (payload?.repository?.full_name?.toLowerCase?.() !== project.repository.toLowerCase()) {
      throw new ApiError(422, 'unknown_repository', 'BlackBox does not watch this repository.');
    }
    const push = validate(pushEvent, payload);
    if (push.ref !== `refs/heads/${project.trackedBranch}`) return ignored('not the watched branch');
    if (push.deleted) return ignored('the branch was deleted');

    // Saved first. A repeat of a delivery does nothing, unless the first try failed.
    const id = validate(deliveryId, req.get('X-GitHub-Delivery'));
    const saved = await db.query(
      `INSERT INTO deliveries (id, project_id, head_sha) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET status = 'received', error = NULL
       WHERE deliveries.status = 'failed' AND deliveries.project_id = excluded.project_id
       RETURNING id`,
      [id, projectId, push.after],
    );
    if (saved.rowCount === 0) return res.json({ status: 'duplicate' });

    // GitHub waits only 10 seconds, so reply now and do the Git work afterwards.
    res.status(202).json({ status: 'accepted' });
    tracker.processDelivery(id, push.after);
  });

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createWebhookApp };
