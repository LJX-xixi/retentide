-- Isolated CI PostgreSQL fixture. Run only in a fresh database.
create role anon;
create role authenticated;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to authenticated;
insert into auth.users values ('00000000-0000-4000-8000-000000000001'), ('00000000-0000-4000-8000-000000000002');
\ir ../supabase/migrations/0001_init.sql
\ir ../supabase/migrations/0002_erase_progress.sql
grant select, insert, update, delete on public.documents, public.reviews to authenticated;

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000002';
insert into public.documents(path, collection, data) values ('me/prefs','me','{}');
insert into public.reviews(event_id, word_id, kind, correct, answered_at) values ('answer','word','learn',true,now());
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000001';
insert into public.documents(path, collection, data) values ('me/prefs','me','{}'), ('me/notes/w/test','me/notes/w','{}');
insert into public.reviews(event_id, word_id, kind, correct, answered_at) values ('answer','word','learn',true,now());

do $$
declare marker uuid;
begin
  begin
    perform public.erase_progress('00000000-0000-4000-8000-000000000002');
    raise exception 'account mismatch was accepted';
  exception when insufficient_privilege then null;
  end;
  if (select count(*) from public.documents) <> 2 then raise exception 'unexpected initial state'; end if;
  begin
    perform public.progress_generation('00000000-0000-4000-8000-000000000002');
    raise exception 'generation query accepted mismatched identity';
  exception when insufficient_privilege then null;
  end;
  marker := public.erase_progress(auth.uid());
  if exists(select from public.documents) or exists(select from public.reviews) then raise exception 'incomplete erase'; end if;
  if public.progress_generation(auth.uid()) is distinct from marker then raise exception 'missing marker'; end if;
  begin
    insert into public.documents(path,collection,data) values ('me/prefs','me','{}');
    raise exception 'stale writer succeeded';
  exception when raise_exception then
    if sqlerrm <> 'progress_generation_changed' then raise; end if;
  end;
  perform set_config('request.headers',jsonb_build_object('x-retentide-generation',marker)::text,true);
  insert into public.documents(path,collection,data) values ('me/prefs','me','{}');
end;
$$;
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000002';
do $$ begin
  if (select count(*) from public.documents) <> 1 or (select count(*) from public.reviews) <> 1
  then raise exception 'the second account lost data'; end if;
end; $$;
reset role;
do $$ begin
  if has_function_privilege('anon','public.erase_progress(uuid)','execute') then raise exception 'anonymous erase permitted'; end if;
end; $$;
