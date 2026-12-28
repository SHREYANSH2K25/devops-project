-- Up Migration
-- Made-up people. example.com is reserved for examples.
INSERT INTO users (name, email) VALUES
  ('Asha Example', 'asha@example.com'),
  ('Ravi Example', 'ravi@example.com'),
  ('Meera Example', 'meera@example.com');

-- Down Migration
DELETE FROM users WHERE email IN ('asha@example.com', 'ravi@example.com', 'meera@example.com');
