// Reads pushes that BlackBox missed, for example while this computer was off.
const { call, runScript } = require('./blackbox');

runScript(async () => {
  const { pushId, head, changes } = await call('POST', '/sync');
  if (!pushId) return console.log(`Up to date at ${head.slice(0, 7)}.`);
  console.log(`Recorded push ${pushId} with ${changes} change(s), up to ${head.slice(0, 7)}.`);
  const push = await call('GET', `/pushes/${pushId}`);
  for (const c of push.changes) {
    console.log(`  Change ${c.number}  ${c.service.padEnd(9)} ${c.type.padEnd(11)} ${c.message}`);
  }
});
