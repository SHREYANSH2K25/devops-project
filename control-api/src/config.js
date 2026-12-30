const path = require('node:path');
const { z } = require('zod');

const port = z.coerce.number().int().positive();
const schema = z.object({
  API_PORT: port.default(4000),
  WEBHOOK_PORT: port.default(4001),
  GITHUB_WEBHOOK_SECRET: z
    .string()
    .min(20)
    .refine((s) => !s.startsWith('replace-me'), 'Replace the example secret in deploy/.env'),
  REDIS_HOST: z.string().default('redis'),
  REDIS_PORT: port.default(6379),
  DATA_DIR: z.string().default('/data'),
  PROJECT_FILE: z.string().default(path.join(__dirname, '..', 'projects', 'demo-shop.json')),
});

// Stops BlackBox at startup if a setting is missing or wrong.
function loadConfig(env) {
  const v = schema.parse(env);
  return {
    apiPort: v.API_PORT,
    webhookPort: v.WEBHOOK_PORT,
    webhookSecret: v.GITHUB_WEBHOOK_SECRET,
    redis: { host: v.REDIS_HOST, port: v.REDIS_PORT },
    dataDir: v.DATA_DIR,
    projectFile: v.PROJECT_FILE,
  };
}

module.exports = { loadConfig };
