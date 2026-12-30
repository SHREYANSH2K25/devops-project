const { Queue } = require('bullmq');

// Tells the Python worker which experiments to run. Only the number goes into the
// queue; everything else stays in PostgreSQL.
function createQueue({ host, port }, logger) {
  const queue = new Queue('experiments', {
    // Fail quickly if Redis is down, instead of leaving the caller waiting.
    connection: { host, port, maxRetriesPerRequest: 1, enableOfflineQueue: false },
  });
  queue.on('error', (err) => logger.warn({ reason: err.message }, 'queue connection problem'));

  return {
    // The fixed job ID makes it safe to add the same experiment twice.
    enqueue: (id) =>
      queue.add('run', { experimentId: id }, {
        jobId: `experiment-${id}`,
        attempts: 5,
        backoff: { type: 'fixed', delay: 10_000 },
        removeOnComplete: true,
        removeOnFail: true,
      }),
    ready: () => queue.waitUntilReady(),
    close: () => queue.close(),
  };
}

module.exports = { createQueue };
