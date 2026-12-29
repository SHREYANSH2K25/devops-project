// An error that is safe to show to the caller. `code` is stable, so tests and
// tools can rely on it even if the message is reworded.
class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function validate(schema, value) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const details = result.error.issues.map((i) => ({
    field: i.path.join('.'),
    message: i.message,
  }));
  throw new ApiError(400, 'invalid_request', 'The request is not valid.', details);
}

function notFound(req, res, next) {
  next(new ApiError(404, 'route_not_found', 'No such route.'));
}

// Express recognises error handlers by their four arguments.
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  let known = err;
  if (!(err instanceof ApiError)) {
    if (err.status >= 400 && err.status < 500) {
      // For example, a request body that is not valid JSON.
      known = new ApiError(err.status, 'invalid_request', 'The request could not be read.');
    } else {
      req.log.error({ err }, 'unexpected error');
      known = new ApiError(500, 'internal_error', 'Something went wrong.');
    }
  }
  const { status, code, message, details } = known;
  return res.status(status).json({ error: { code, message, details } });
}

module.exports = { ApiError, validate, notFound, errorHandler };
