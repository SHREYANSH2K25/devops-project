// Stands in for a real bank. No real card data is ever used.
// Only tok_ok works. Like a bank, it declines any card it does not know.
async function authorize({ cardToken }) {
  return cardToken === 'tok_ok' ? 'approved' : 'declined';
}

module.exports = { authorize };
