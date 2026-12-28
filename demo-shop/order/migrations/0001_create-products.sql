-- Up Migration
-- Prices are whole paise, because decimals such as 0.1 are not exact in code.
CREATE TABLE products (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  price_paise integer NOT NULL CHECK (price_paise > 0)
);

INSERT INTO products (name, price_paise) VALUES
  ('Notebook', 9900),
  ('Water bottle', 49900),
  ('Desk lamp', 129900);

-- Down Migration
DROP TABLE products;
