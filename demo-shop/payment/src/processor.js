const { isSuspicious } = require('./fraudCheck');

// Stands in for a real bank. No real card data is ever used.
// Only tok_ok works. Like a bank, it declines any card it does not know.
async function authorize(payment) {
  if (await isSuspicious(payment)) return 'declined';
  return payment.cardToken === 'tok_ok' ? 'approved' : 'declined';
}

module.exports = { authorize };
