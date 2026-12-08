-- Keep one opaque reset marker per account so an old browser cannot re-upload erased progress.
create table if not exists public.progress_resets (
  user_id uuid primary key references auth.users(id) on delete cascade,
  generation uuid not null
);
alter table public.progress_resets enable row level security;
revoke all on public.progress_resets from public, anon, authenticated;
grant select on public.progress_resets to authenticated;
drop policy if exists "read own progress reset" on public.progress_resets;
create policy "read own progress reset" on public.progress_resets for select to authenticated
  using (user_id = (select auth.uid()));

-- An empty result under RLS is ambiguous if another tab switched accounts during the request.
create or replace function public.progress_generation(expected_user_id uuid)
returns uuid language plpgsql stable security invoker set search_path = '' as $$
begin
  if auth.uid() is null or auth.uid() is distinct from expected_user_id then
    raise exception 'account_changed' using errcode = '42501';
  end if;
  return (select generation from public.progress_resets where user_id = expected_user_id);
end;
$$;
revoke all on function public.progress_generation(uuid) from public, anon, authenticated;
grant execute on function public.progress_generation(uuid) to authenticated;

create or replace function public.guard_progress_write()
returns trigger language plpgsql set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  current_generation uuid;
  supplied text := (nullif(current_setting('request.headers', true), '')::jsonb)->>'x-retentide-generation';
begin
  if owner_id is not null then
    -- Statement locks also cover the first reset, before a marker row exists.
    perform pg_advisory_xact_lock_shared(hashtextextended(owner_id::text, 8143));
    select generation into current_generation from public.progress_resets where user_id = owner_id;
    if current_generation::text is distinct from nullif(supplied, '') then
      raise exception 'progress_generation_changed' using errcode = 'P0001';
    end if;
  end if;
  return null;
end;
$$;
drop trigger if exists guard_progress_write on public.documents;
create trigger guard_progress_write before insert or update or delete on public.documents
  for each statement execute function public.guard_progress_write();
drop trigger if exists guard_progress_write on public.reviews;
create trigger guard_progress_write before insert or update or delete on public.reviews
  for each statement execute function public.guard_progress_write();

-- The page supplies the identity it displayed. The authenticated identity determines the rows.
create or replace function public.erase_progress(expected_user_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  next_generation uuid := gen_random_uuid();
begin
  if owner_id is null or owner_id is distinct from expected_user_id then
    raise exception 'account_changed' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(owner_id::text, 8143));
  -- The write triggers check the requesting page's generation before the marker changes.
  delete from public.reviews where user_id = owner_id;
  delete from public.documents where user_id = owner_id;
  insert into public.progress_resets(user_id, generation) values (owner_id, next_generation)
    on conflict (user_id) do update set generation = excluded.generation;
  return next_generation;
end;
$$;
revoke all on function public.erase_progress(uuid) from public, anon, authenticated;
grant execute on function public.erase_progress(uuid) to authenticated;
