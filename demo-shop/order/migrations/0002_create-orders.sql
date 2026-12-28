-- Up Migration
CREATE TABLE orders (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Users live in another service's database, so this cannot be a foreign key.
  user_id     integer NOT NULL,
  total_paise integer NOT NULL CHECK (total_paise > 0),
  status      text NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'paid', 'payment_declined', 'payment_unknown')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_items (
  order_id         integer NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  product_id       integer NOT NULL REFERENCES products (id),
  quantity         integer NOT NULL CHECK (quantity > 0),
  -- The price when the order was placed. Later price changes must not alter it.
  unit_price_paise integer NOT NULL CHECK (unit_price_paise > 0),
  PRIMARY KEY (order_id, product_id)
);

-- Down Migration
DROP TABLE order_items;
DROP TABLE orders;
