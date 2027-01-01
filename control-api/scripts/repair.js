// Asks AI for fixes of an incident and tests them in temporary copies. This costs money.
//   npm run repair            the newest incident
//   npm run repair -- 2       a chosen incident
const { call, runScript, wait } = require('./blackbox');

const OUTCOMES = { fix_found: 'FIX FOUND', no_fix: 'NO FIX FOUND', stopped: 'STOPPED' };
const dollars = (micros) => `$${(micros / 1e6).toFixed(2)}`;

function showFix(fix) {
  const files = fix.files.length ? ` ${fix.files.join(', ')} (${fix.lines} lines)` : '';
  console.log(`\nRound ${fix.round}, ${fix.author}:${files}`);
  if (fix.explanation) console.log(`  ${fix.explanation}`);
  for (const s of fix.stages) {
    console.log(`  ${s.outcome.padEnd(8)} ${s.name} (${Math.round(s.seconds)} s)`);
  }
  console.log(`  ${fix.result}: ${fix.summary}`);
}

async function main() {
  const [wanted] = process.argv.slice(2);
  if (wanted && !/^[1-9]\d*$/.test(wanted)) throw new Error(`"${wanted}" is not an incident number.`);
  const incidentId = wanted ? Number(wanted) : (await call('GET', '/incidents'))[0]?.id;
  if (!incidentId) throw new Error('There is no incident yet, so there is nothing to repair.');

  const incident = await call('GET', `/incidents/${incidentId}`);
  console.log(`Incident ${incidentId}: ${incident.summary}`);
  const spending = await call('GET', '/spending');
  console.log(`AI costs so far: ${dollars(spending.spentMicroUsd)} of ${dollars(spending.limitMicroUsd)}.`
    + ` This repair may use ${dollars(spending.limitPerRepairMicroUsd)}.`);

  let r = await call('POST', '/repairs', { incidentId });
  console.log(`Cause: changes ${r.guilty.join(' + ')}`);
  console.log(r.status === 'finished'
    ? `\nRepair ${r.id} already found a fix, so nothing was started.`
    : `\nRepair ${r.id}. Waiting for the worker. Testing one fix takes a few minutes...`);
  const shown = new Set();
  for (;;) {
    for (const fix of r.fixes.filter((f) => f.result && !shown.has(f.id))) {
      showFix(fix);
      shown.add(fix.id);
    }
    if (r.status === 'finished') break;
    await wait();
    r = await call('GET', `/repairs/${r.id}`);
  }

  console.log(`\n${OUTCOMES[r.outcome]}: ${r.summary}`);
  console.log(`This repair cost ${dollars(r.costMicroUsd)}.`);
  if (r.chosenFixId) {
    const port = process.env.API_PORT || 4000;
    console.log(`The fix is not released. See it at http://127.0.0.1:${port}/fixes/${r.chosenFixId}/patch`);
  }
}

runScript(main);
