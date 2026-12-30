// Tests the good version plus some changes in a temporary copy of the app.
//   npm run experiment -- 18 19               both changes, entire app
//   npm run experiment                        the good version alone
//   npm run experiment -- 18 only=order      unchanged services are replaced by stand-ins
//   npm run experiment -- 18 19 only=order+payment
//   npm run experiment -- 18 incident=1      default: the newest incident
//   npm run experiment -- 18 log             also print the end of the app's logs
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { ROOT, call, runScript } = require('./blackbox');

const WAIT_MS = 2000;

// Must match checks_hash() in engine/blackbox_engine/worker.py.
function checksHash() {
  const hash = createHash('sha256');
  for (const folder of ['checks', 'apps']) {
    hash.update(readFileSync(path.join(ROOT, 'engine', folder, 'demo-shop.json')));
  }
  return hash.digest('hex');
}

function toNumber(text) {
  if (!/^[1-9]\d*$/.test(text)) throw new Error(`"${text}" is not a change number or a known option.`);
  return Number(text);
}

// Plain words and "+", because PowerShell and npm change "--only" and commas on the way here.
function readArguments(args) {
  const options = { changes: [], services: [], incident: null, log: false };
  for (const arg of args) {
    const [name, value] = arg.split('=');
    if (name === 'only' && value) options.services = value.split('+');
    else if (name === 'incident' && value) options.incident = toNumber(value);
    else if (arg === 'log') options.log = true;
    else options.changes.push(toNumber(arg));
  }
  return options;
}

async function main() {
  const { changes, services, incident, log } = readArguments(process.argv.slice(2));
  const incidentId = incident ?? (await call('GET', '/incidents'))[0]?.id;
  if (!incidentId) throw new Error('There is no incident yet, so there is nothing to compare with.');

  let experiment = await call('POST', '/experiments', {
    incidentId,
    changes,
    services,
    checksHash: checksHash(),
  });
  const added = changes.length ? ` + changes ${changes.join(', ')}` : '';
  console.log(`Experiment ${experiment.id} for incident ${incidentId}: `
    + `good version ${experiment.base.slice(0, 7)}${added}`
    + (services.length ? `, only ${services.join(' and ')} for real` : ', entire app'));
  console.log(experiment.status === 'finished'
    ? 'Already tested, so nothing was started.'
    : 'Waiting for the worker...');

  while (experiment.status !== 'finished') {
    await new Promise((resolve) => { setTimeout(resolve, WAIT_MS); });
    experiment = await call('GET', `/experiments/${experiment.id}?incident=${incidentId}`);
  }
  const seconds = Math.round(experiment.durationMs / 1000);
  console.log(`${experiment.result}: ${experiment.summary} (${seconds} s)`);
  if (log && experiment.log) console.log(experiment.log);
}

if (require.main === module) runScript(main);

module.exports = { readArguments };
