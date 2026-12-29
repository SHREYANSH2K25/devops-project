const pino = require('pino');
const pinoHttp = require('pino-http');

function createLogger() {
  return pino({ base: { service: 'control-api' }, level: process.env.LOG_LEVEL || 'info' });
}

// One short line per request. Bodies and headers are left out because they can
// hold personal or payment data. Health checks are too noisy to log.
function requestLogger(logger) {
  return pinoHttp({
    logger,
    autoLogging: { ignore: (req) => req.url.startsWith('/health') },
    serializers: {
      req: (req) => ({ id: req.id, method: req.method, url: req.url }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  });
}

module.exports = { createLogger, requestLogger };
