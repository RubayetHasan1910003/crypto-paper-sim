-- Minimal stand-in for Supabase Vault in tests.
create schema vault;
create table vault.secrets (name text primary key, secret text not null);
create view vault.decrypted_secrets as select name, secret as decrypted_secret from vault.secrets;
create function vault.create_secret(s text, n text) returns void language sql as 'insert into vault.secrets values (n, s)';
