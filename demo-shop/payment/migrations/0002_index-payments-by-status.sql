-- Up Migration
CREATE INDEX payments_by_status ON payments (status);

-- Down Migration
DROP INDEX payments_by_status;
