const { setTimeout: wait } = require('node:timers/promises');

// Stands in for a call to an outside fraud service, which takes about 3 seconds.
async function isSuspicious() {
  await wait(3000);
  return false;
}

module.exports = { isSuspicious };
