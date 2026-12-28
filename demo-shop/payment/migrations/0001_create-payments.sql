-- Up Migration
CREATE TABLE payments (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- UNIQUE is what stops one order from being charged twice.
  order_id     integer NOT NULL UNIQUE,
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  status       text NOT NULL CHECK (status IN ('approved', 'declined')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE payments;
