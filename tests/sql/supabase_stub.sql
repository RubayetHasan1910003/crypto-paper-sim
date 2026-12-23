-- Minimal stand-ins for Supabase Vault and pg_cron in tests.
create schema vault;
create table vault.secrets (name text primary key, secret text not null);
create view vault.decrypted_secrets as select name, secret as decrypted_secret from vault.secrets;
create function vault.create_secret(s text, n text) returns void language sql as 'insert into vault.secrets values (n, s)';
create schema cron;
create table cron.job (jobname text primary key, schedule text, command text);
create function cron.schedule(n text, s text, c text) returns void language sql as 'insert into cron.job values (n, s, c)';
create function cron.unschedule(n text) returns boolean language sql as 'delete from cron.job where jobname = n returning true';
select cron.schedule('paper-sim-prune-old-runs', '17 3 * * *', 'delete from public.sim_runs');
create schema net;
create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer) returns bigint language sql as 'select 1::bigint';
