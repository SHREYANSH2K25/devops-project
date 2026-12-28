const { z } = require('zod');

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
});

// Stops the service at startup if a setting is missing or wrong.
function loadConfig(env) {
  const values = schema.parse(env);
  return { port: values.PORT };
}

module.exports = { loadConfig };
