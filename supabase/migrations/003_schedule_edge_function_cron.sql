-- Phase 3: Native 3-Minute Cloud Execution via Supabase Edge Function + pg_cron + pg_net + Vault

create extension if not exists pg_cron;
create extension if not exists pg_net;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'paper_sim_project_url') then
    perform vault.create_secret('https://szoturcwgiosyfxnsutr.supabase.co', 'paper_sim_project_url');
  end if;

  if not exists (select 1 from vault.secrets where name = 'paper_sim_cron_token') then
    perform vault.create_secret(
      gen_random_uuid()::text || '-' || gen_random_uuid()::text,
      'paper_sim_cron_token'
    );
  end if;
end $$;

create or replace function public.verify_cron_token(candidate text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  expected text;
begin
  if candidate is null or length(candidate) < 32 then
    return false;
  end if;
  select decrypted_secret into expected
  from vault.decrypted_secrets
  where name = 'paper_sim_cron_token'
  limit 1;
  return expected is not null and candidate = expected;
end;
$$;

revoke all on function public.verify_cron_token(text) from public, anon, authenticated;
grant execute on function public.verify_cron_token(text) to service_role;

create or replace function private.trigger_paper_sim_edge()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text;
  token text;
  req_id bigint;
begin
  select decrypted_secret into base_url
  from vault.decrypted_secrets
  where name = 'paper_sim_project_url'
  limit 1;

  select decrypted_secret into token
  from vault.decrypted_secrets
  where name = 'paper_sim_cron_token'
  limit 1;

  if base_url is null or token is null then
    raise exception 'Missing paper_sim Vault secrets';
  end if;

  select net.http_post(
    url := base_url || '/functions/v1/paper-sim',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-token', token
    ),
    body := jsonb_build_object('source', 'pg_cron', 'triggered_at', now()),
    timeout_milliseconds := 55000
  ) into req_id;

  return req_id;
end;
$$;

revoke all on function private.trigger_paper_sim_edge() from public, anon, authenticated, service_role;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'paper-sim-every-3m') then
    perform cron.unschedule('paper-sim-every-3m');
  end if;
  if exists (select 1 from cron.job where jobname = 'paper-sim-prune-old-runs') then
    perform cron.unschedule('paper-sim-prune-old-runs');
  end if;
end $$;

select cron.schedule(
  'paper-sim-every-3m',
  '*/3 * * * *',
  $$select private.trigger_paper_sim_edge();$$
);

select cron.schedule(
  'paper-sim-prune-old-runs',
  '17 3 * * *',
  $$delete from public.sim_runs where ran_at < now() - interval '14 days';$$
);
