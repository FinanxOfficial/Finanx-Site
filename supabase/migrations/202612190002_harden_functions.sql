-- Pin the search path of the updated_at trigger and stop the signup trigger
-- from being callable through the REST API. Triggers run regardless of EXECUTE.
alter function public.finanx_touch_updated_at() set search_path = public, pg_temp;
alter function public.finanx_handle_new_user() set search_path = public, pg_temp;
revoke execute on function public.finanx_handle_new_user() from public, anon, authenticated;
revoke execute on function public.finanx_touch_updated_at() from public, anon, authenticated;
create policy broker_secrets_no_client_access on public.broker_secrets for all to anon, authenticated using (false) with check (false);
