const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');

// Calls BlackBox's API on this computer.
async function call(method, route, body) {
  const port = process.env.API_PORT || 4000;
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('BlackBox is not running. Start it from deploy/ with: docker compose up --build --wait');
  }
  const result = await res.json();
  if (!res.ok) throw new Error(result.error.message);
  return result;
}

function loadSettings() {
  try {
    process.loadEnvFile(path.join(ROOT, 'deploy', '.env'));
  } catch {
    throw new Error('deploy/.env is missing. Copy deploy/.env.example first.');
  }
}

// Runs a command-line script and prints errors without a stack trace.
function runScript(main) {
  Promise.resolve()
    .then(loadSettings)
    .then(main)
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}

module.exports = { ROOT, call, runScript };
