-- Runs once, when the Postgres container's volume is first created.
-- Integration tests use this separate database and refuse to run against any other.
CREATE DATABASE ledgerline_test;
