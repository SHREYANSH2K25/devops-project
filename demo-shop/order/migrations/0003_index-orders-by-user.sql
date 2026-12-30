-- Up Migration
CREATE INDEX orders_by_user ON orders (user_id);

-- Down Migration
DROP INDEX orders_by_user;
