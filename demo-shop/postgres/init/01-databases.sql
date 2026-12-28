-- Runs once, when the database volume is empty.
-- Each service owns one database. The _test copies keep tests away from shop data.
CREATE DATABASE users;
CREATE DATABASE orders;
CREATE DATABASE payments;
CREATE DATABASE users_test;
CREATE DATABASE orders_test;
CREATE DATABASE payments_test;
