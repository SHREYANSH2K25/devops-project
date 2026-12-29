// Decides which service a file belongs to and what type of change it is.
const SHARED = 'shared'; // affects the whole app, not one service

function typeOf(name, folders) {
  if (/^(Dockerfile.*|.*\.dockerignore|(docker-)?compose.*\.ya?ml)$/.test(name)) return 'docker';
  if (name === 'package.json' || name === 'package-lock.json') return 'dependency';
  if (folders.includes('migrations') || name.endsWith('.sql')) return 'database';
  if (/\.(env|conf)$/.test(name)) return 'config';
  return 'code';
}

function ignoreReason(path, name, folders, project) {
  const rule = project.ignore.find((r) => (r.path.endsWith('/') ? path.startsWith(r.path) : path === r.path));
  if (rule) return rule.reason;
  if (folders.includes('test') || /\.test\.jsx?$/.test(name)) return 'test';
  if (name.endsWith('.md')) return 'documentation';
  return undefined;
}

// Returns { ignored: reason } or { service, type }. A file that no rule knows still
// becomes a change, because a lost change could be the guilty one.
function classify(fullPath, project) {
  const prefix = `${project.root}/`;
  if (!fullPath.startsWith(prefix)) return { ignored: 'outside the app' };

  const path = fullPath.slice(prefix.length);
  const folders = path.split('/');
  const name = folders.pop();
  const ignored = ignoreReason(path, name, folders, project);
  if (ignored) return { ignored };

  const service = project.services.includes(folders[0]) ? folders[0] : SHARED;
  return { service, type: typeOf(name, folders) };
}

module.exports = { classify, SHARED };
