const fs = require('node:fs');
const { z } = require('zod');

const branch = z.string().regex(/^[\w][\w./-]*$/);
const schema = z.object({
  name: z.string().min(1),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  cloneUrl: z.string().min(1),
  trackedBranch: branch,
  baseBranch: branch,
  root: z.string().min(1),
  services: z.array(z.string().min(1)).min(1),
  ignore: z.array(z.object({ path: z.string().min(1), reason: z.string().min(1) })),
});

// Describes the app BlackBox watches: where its code is and which folder is which service.
function loadProject(file) {
  return schema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

module.exports = { loadProject };
