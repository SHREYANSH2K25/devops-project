const { z } = require('zod');

const milliseconds = z.coerce.number().int().positive();
const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  USER_URL: z.url(),
  USER_TIMEOUT_MS: milliseconds,
  PAYMENT_URL: z.url(),
  PAYMENT_TIMEOUT_MS: milliseconds,
});

// Stops the service at startup if a setting is missing or wrong.
function loadConfig(env) {
  const values = schema.parse(env);
  return {
    port: values.PORT,
    userUrl: values.USER_URL,
    userTimeoutMs: values.USER_TIMEOUT_MS,
    paymentUrl: values.PAYMENT_URL,
    paymentTimeoutMs: values.PAYMENT_TIMEOUT_MS,
  };
}

module.exports = { loadConfig };
