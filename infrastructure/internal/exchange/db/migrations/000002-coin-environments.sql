-- +migrate Up
ALTER TABLE accounts ADD COLUMN coin_type INTEGER NOT NULL DEFAULT 1;
ALTER TABLE accounts ADD COLUMN coin_environment INTEGER NOT NULL DEFAULT 4;
ALTER TABLE accounts DROP CONSTRAINT accounts_principal_key;
ALTER TABLE accounts ADD CONSTRAINT accounts_principal_coin_environment_key UNIQUE (principal, coin_type, coin_environment);
ALTER TABLE withdrawals ADD COLUMN coin_type INTEGER NOT NULL DEFAULT 1;
ALTER TABLE withdrawals ADD COLUMN coin_environment INTEGER NOT NULL DEFAULT 4;
ALTER TABLE processing_withdrawals ADD COLUMN coin_environment INTEGER NOT NULL DEFAULT 4;

-- +migrate Down
ALTER TABLE processing_withdrawals DROP COLUMN coin_environment;
ALTER TABLE withdrawals DROP COLUMN coin_environment;
ALTER TABLE withdrawals DROP COLUMN coin_type;
ALTER TABLE accounts DROP CONSTRAINT accounts_principal_coin_environment_key;
ALTER TABLE accounts ADD CONSTRAINT accounts_principal_key UNIQUE (principal);
ALTER TABLE accounts DROP COLUMN coin_environment;
ALTER TABLE accounts DROP COLUMN coin_type;
