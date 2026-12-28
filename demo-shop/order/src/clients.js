const { ApiError } = require('./errors');

const isTimeout = (err) => err.name === 'TimeoutError';

// Calls to the other services. Every call has a time limit, so one slow
// service cannot make this one hang forever.
function createClients(config) {
  async function userExists(userId) {
    let res;
    try {
      res = await fetch(`${config.userUrl}/users/${userId}`, {
        signal: AbortSignal.timeout(config.userTimeoutMs),
      });
    } catch (err) {
      throw userUnavailable(err);
    }
    if (res.status === 404) return false;
    if (!res.ok) throw userUnavailable(new Error(`User service returned ${res.status}`));
    return true;
  }

  // Returns 'approved' or 'declined'. If it throws, we do not know whether the
  // customer was charged.
  async function charge(payment) {
    try {
      const res = await fetch(`${config.paymentUrl}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payment),
        signal: AbortSignal.timeout(config.paymentTimeoutMs),
      });
      if (!res.ok) throw new Error(`Payment service returned ${res.status}`);
      const { status } = await res.json();
      if (status !== 'approved' && status !== 'declined') {
        throw new Error('Payment service returned an unknown status');
      }
      return status;
    } catch (err) {
      const error = isTimeout(err)
        ? new ApiError(504, 'payment_timeout', 'The payment took too long.')
        : new ApiError(502, 'payment_unavailable', 'The payment could not be completed.');
      error.cause = err;
      throw error;
    }
  }

  return { userExists, charge };
}

function userUnavailable(cause) {
  const error = new ApiError(503, 'user_unavailable', 'The user could not be checked.');
  error.cause = cause;
  return error;
}

module.exports = { createClients };
