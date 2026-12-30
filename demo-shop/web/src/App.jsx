import { useEffect, useState } from 'react';
import { getProducts, getUsers, placeOrder } from './api.js';
import { formatPaise, toItems, totalPaise } from './cart.js';

const MAX_QUANTITY = 10;

export default function App() {
  const [shop, setShop] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [userId, setUserId] = useState('');
  const [cardToken, setCardToken] = useState('tok_ok');
  const [cart, setCart] = useState({});
  const [paying, setPaying] = useState(false);
  const [result, setResult] = useState(null);

  useEffect(() => {
    Promise.all([getUsers(), getProducts()])
      .then(([users, products]) => {
        setShop({ users, products });
        setUserId(String(users[0]?.id ?? ''));
      })
      .catch(setLoadError);
  }, []);

  async function checkout(event) {
    event.preventDefault();
    setPaying(true);
    setResult(null);
    try {
      const order = await placeOrder({ userId: Number(userId), items: toItems(cart), cardToken });
      setResult({
        ok: true,
        text: `Order ${order.id} is paid. Total: ${formatPaise(order.totalPaise)}.`,
      });
      setCart({});
    } catch (err) {
      setResult({ ok: false, text: err.orderId ? `Order ${err.orderId}: ${err.message}` : err.message });
    } finally {
      setPaying(false);
    }
  }

  if (loadError) {
    return (
      <main>
        <h1>Demo Shop</h1>
        <p className="result error" role="alert">{loadError.message}</p>
      </main>
    );
  }
  if (!shop) return <main><p>Opening the shop…</p></main>;

  const empty = toItems(cart).length === 0;

  return (
    <main>
      <h1>Demo Shop</h1>
      <form onSubmit={checkout}>
        <fieldset disabled={paying}>
          <ul className="products">
            {shop.products.map((p) => (
              <li key={p.id}>
                <label htmlFor={`product-${p.id}`}>{p.name}</label>
                <span>{formatPaise(p.pricePaise)}</span>
                <select
                  id={`product-${p.id}`}
                  value={cart[p.id] ?? 0}
                  onChange={(e) => setCart({ ...cart, [p.id]: Number(e.target.value) })}
                >
                  {Array.from({ length: MAX_QUANTITY + 1 }, (_, n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </li>
            ))}
          </ul>

          <div className="row">
            <label htmlFor="user">Customer</label>
            <select id="user" value={userId} onChange={(e) => setUserId(e.target.value)}>
              {shop.users.map((u) => (
                <option key={u.id} value={u.id}>{u.name}</option>
              ))}
            </select>
          </div>

          <div className="row">
            <label htmlFor="card">Test card</label>
            <select id="card" value={cardToken} onChange={(e) => setCardToken(e.target.value)}>
              <option value="tok_ok">Card that works</option>
              <option value="tok_declined">Card that is declined</option>
            </select>
          </div>

          <button type="submit" disabled={empty}>
            {paying ? 'Paying…' : `Pay ${formatPaise(totalPaise(cart, shop.products))}`}
          </button>
        </fieldset>
      </form>
      {result && (
        <p className={`result ${result.ok ? 'ok' : 'error'}`} role={result.ok ? 'status' : 'alert'}>
          {result.text}
        </p>
      )}
    </main>
  );
}
