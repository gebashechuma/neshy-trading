-- Neshy Trading: online database setup.
-- Paste all of this into Supabase → SQL Editor → New query → Run.

create table if not exists public.records (
  id          text primary key,          -- "<kind>:<record id>", e.g. "sales:lk3j2abc"
  kind        text not null,             -- sales, deliveries, adjustments, itemMoves, expenses, cashups, products, settings
  data        jsonb,                     -- the record itself (null when deleted)
  deleted     boolean not null default false,
  updated_at  timestamptz not null default now()
);
create index if not exists records_updated_at_idx on public.records (updated_at);

-- The server stamps every change, so devices with wrong clocks still sync correctly.
create or replace function public.records_touch() returns trigger
language plpgsql as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;
drop trigger if exists records_touch on public.records;
create trigger records_touch before insert or update on public.records
  for each row execute function public.records_touch();

-- Let the app's signed-in role use the table (needed if "Grant API access" was left unticked).
grant usage on schema public to authenticated;
grant select, insert, update on public.records to authenticated;
revoke all on public.records from anon;

-- Only signed-in shop accounts may read or write. Anonymous visitors get nothing.
alter table public.records enable row level security;
drop policy if exists "shop accounts can read"   on public.records;
drop policy if exists "shop accounts can insert" on public.records;
drop policy if exists "shop accounts can update" on public.records;
create policy "shop accounts can read"   on public.records for select to authenticated using (true);
create policy "shop accounts can insert" on public.records for insert to authenticated with check (true);
create policy "shop accounts can update" on public.records for update to authenticated using (true) with check (true);
-- (No delete policy: deletions are recorded as deleted = true so every device learns about them.)
