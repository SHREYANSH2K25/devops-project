// Finds the changes that caused an incident, by testing combinations in temporary copies.
//   npm run investigate            the newest incident
//   npm run investigate -- 1       a chosen incident
const { call, checksHash, runScript, wait } = require('./blackbox');

const OUTCOMES = {
  found: 'CAUSE FOUND',
  not_proven: 'NOT PROVEN',
  not_reproduced: 'NOT REPRODUCED',
};

function stepLine({ purpose, experiment }, index) {
  const changes = experiment.changes.map((c) => c.number).join(' + ') || 'none';
  const services = experiment.services.length ? `only ${experiment.services.join(' and ')}` : 'entire app';
  const seconds = Math.round(experiment.durationMs / 1000);
  return `${String(index + 1).padStart(3)}. ${experiment.result.padEnd(12)} changes ${changes}`
    + ` (${purpose}; ${services}; ${seconds} s)`;
}

async function main() {
  const [wanted] = process.argv.slice(2);
  if (wanted && !/^[1-9]\d*$/.test(wanted)) throw new Error(`"${wanted}" is not an incident number.`);
  const incidentId = wanted ? Number(wanted) : (await call('GET', '/incidents'))[0]?.id;
  if (!incidentId) throw new Error('There is no incident yet, so there is nothing to investigate.');

  const incident = await call('GET', `/incidents/${incidentId}`);
  console.log(`Incident ${incidentId}: ${incident.summary}`);
  console.log('Changes since the last good check:');
  for (const c of incident.changesSinceLastPass) {
    const effect = c.effect === 'removed' ? ' (undone)' : '';
    console.log(`  ${c.number}  ${c.service}/${c.type}  ${c.message}${effect}`);
  }

  let v = await call('POST', '/investigations', { incidentId, checksHash: checksHash() });
  console.log(v.status === 'finished'
    ? `\nInvestigation ${v.id} already found the cause, so nothing was started.`
    : `\nInvestigation ${v.id}. Waiting for the worker...`);
  let shown = 0;
  for (;;) {
    // Stops at the first one that is still busy, so the list stays in order.
    while (v.steps[shown]?.experiment.status === 'finished') {
      console.log(stepLine(v.steps[shown], shown));
      shown += 1;
    }
    if (v.status === 'finished') break;
    await wait();
    v = await call('GET', `/investigations/${v.id}`);
  }

  console.log(`\n${OUTCOMES[v.outcome]}: ${v.summary}`);
  const { guilty, ruledOut } = v.report;
  for (const c of incident.changesSinceLastPass.filter((x) => guilty.includes(x.number))) {
    console.log(`  ${c.number}  ${c.service}/${c.type}  ${c.message}`);
  }
  if (ruledOut.length) console.log('Not tested:');
  for (const { number, reason } of ruledOut) console.log(`  ${number}  ${reason}`);
}

runScript(main);
