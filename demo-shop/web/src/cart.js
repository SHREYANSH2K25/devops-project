// The cart maps a product ID to a quantity, for example { 1: 2 }.
export function toItems(cart) {
  return Object.entries(cart)
    .filter(([, quantity]) => quantity > 0)
    .map(([productId, quantity]) => ({ productId: Number(productId), quantity }));
}

// Only for display. The Order service calculates the real total.
export function totalPaise(cart, products) {
  return products.reduce((sum, p) => sum + p.pricePaise * (cart[p.id] ?? 0), 0);
}

export function formatPaise(paise) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(paise / 100);
}
