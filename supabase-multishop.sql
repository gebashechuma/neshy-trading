-- =====================================================================
-- Multi-shop database (one database, many businesses).
-- Paste into Supabase → SQL Editor → New query → Run.
-- SAFE: creates NEW tables only. The existing "records" table that the
-- current Neshy app uses is not read, changed or deleted by this script.
-- =====================================================================

-- 1. Businesses that use the system
create table if not exists public.shops (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  plan        text not null default 'starter',     -- starter / business (for your billing)
  active      boolean not null default true,       -- set false to suspend a shop (e.g. unpaid)
  created_at  timestamptz not null default now()
);

-- 2. Which login belongs to which shop (one login can belong to several shops)
create table if not exists public.shop_members (
  shop_id     uuid not null references public.shops(id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  role        text not null default 'staff' check (role in ('owner', 'staff')),
  created_at  timestamptz not null default now(),
  primary key (shop_id, user_id)
);
create index if not exists shop_members_user_idx on public.shop_members (user_id);

-- 3. Every shop's records (same shape as "records", plus shop_id)
create table if not exists public.shop_records (
  shop_id     uuid not null references public.shops(id) on delete cascade,
  id          text not null,                        -- "<kind>:<record id>"
  kind        text not null,
  data        jsonb,
  deleted     boolean not null default false,
  updated_at  timestamptz not null default now(),
  primary key (shop_id, id)
);
create index if not exists shop_records_sync_idx on public.shop_records (shop_id, updated_at);

-- Server stamps every change so devices with wrong clocks still sync correctly
create or replace function public.shop_records_touch() returns trigger
language plpgsql as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;
drop trigger if exists shop_records_touch on public.shop_records;
create trigger shop_records_touch before insert or update on public.shop_records
  for each row execute function public.shop_records_touch();

-- 4. "Is the signed-in user a member of this (active) shop?"
create or replace function public.is_shop_member(p_shop uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.shop_members m join public.shops s on s.id = m.shop_id
    where m.shop_id = p_shop and m.user_id = auth.uid() and s.active
  );
$$;
revoke all on function public.is_shop_member(uuid) from public, anon;
grant execute on function public.is_shop_member(uuid) to authenticated;

-- 5. Permissions: signed-in users only; anonymous visitors get nothing
grant usage on schema public to authenticated;
grant select on public.shops, public.shop_members to authenticated;
grant select, insert, update on public.shop_records to authenticated;
revoke all on public.shops, public.shop_members, public.shop_records from anon;

-- 6. Row-level security: each shop only ever sees its own rows
alter table public.shops        enable row level security;
alter table public.shop_members enable row level security;
alter table public.shop_records enable row level security;

drop policy if exists "members see their shops"        on public.shops;
drop policy if exists "users see their memberships"    on public.shop_members;
drop policy if exists "members read shop records"      on public.shop_records;
drop policy if exists "members add shop records"       on public.shop_records;
drop policy if exists "members change shop records"    on public.shop_records;

create policy "members see their shops"     on public.shops        for select to authenticated using (public.is_shop_member(id));
create policy "users see their memberships" on public.shop_members for select to authenticated using (user_id = auth.uid());
create policy "members read shop records"   on public.shop_records for select to authenticated using (public.is_shop_member(shop_id));
create policy "members add shop records"    on public.shop_records for insert to authenticated with check (public.is_shop_member(shop_id));
create policy "members change shop records" on public.shop_records for update to authenticated
  using (public.is_shop_member(shop_id)) with check (public.is_shop_member(shop_id));
-- No delete policy: deletions are stored as deleted = true so every device learns about them.
-- Shops and memberships can only be created by you, in the SQL editor (see admin helpers below).

-- 7. Lock the OLD single-shop "records" table to Neshy Trading only.
--    Before this, any signed-in login could read it, which would include new customers.
--    After this, only logins that are not linked to any shop yet (today's Neshy login),
--    or logins that belong to the "Neshy Trading" shop, can use it. Data is not changed.
create or replace function public.can_use_old_records() returns boolean
language sql stable security definer set search_path = public as $$
  select not exists (select 1 from public.shop_members m where m.user_id = auth.uid())
      or exists (select 1 from public.shop_members m join public.shops s on s.id = m.shop_id
                 where m.user_id = auth.uid() and s.name = 'Neshy Trading');
$$;
revoke all on function public.can_use_old_records() from public, anon;
grant execute on function public.can_use_old_records() to authenticated;
do $$ begin
  if to_regclass('public.records') is not null then
    drop policy if exists "shop accounts can read"   on public.records;
    drop policy if exists "shop accounts can insert" on public.records;
    drop policy if exists "shop accounts can update" on public.records;
    create policy "shop accounts can read"   on public.records for select to authenticated using (public.can_use_old_records());
    create policy "shop accounts can insert" on public.records for insert to authenticated with check (public.can_use_old_records());
    create policy "shop accounts can update" on public.records for update to authenticated using (public.can_use_old_records()) with check (public.can_use_old_records());
  end if;
end $$;

-- 8. Admin helpers — run these from the SQL editor only (not callable from the app)
create or replace function public.admin_add_shop(p_name text, p_owner_email text, p_plan text default 'starter')
returns uuid language plpgsql security definer set search_path = public as $$
declare v_shop uuid; v_user uuid;
begin
  select id into v_user from auth.users where lower(email) = lower(p_owner_email);
  if v_user is null then raise exception 'No login with email %. Create it first under Authentication → Users.', p_owner_email; end if;
  insert into public.shops (name, plan) values (p_name, p_plan) returning id into v_shop;
  insert into public.shop_members (shop_id, user_id, role) values (v_shop, v_user, 'owner');
  return v_shop;
end $$;

create or replace function public.admin_add_member(p_shop uuid, p_email text, p_role text default 'staff')
returns void language plpgsql security definer set search_path = public as $$
declare v_user uuid;
begin
  select id into v_user from auth.users where lower(email) = lower(p_email);
  if v_user is null then raise exception 'No login with email %. Create it first under Authentication → Users.', p_email; end if;
  insert into public.shop_members (shop_id, user_id, role) values (p_shop, v_user, p_role)
  on conflict (shop_id, user_id) do update set role = excluded.role;
end $$;

revoke all on function public.admin_add_shop(text, text, text)    from public, anon, authenticated;
revoke all on function public.admin_add_member(uuid, text, text)  from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Everyday admin, examples (run one line at a time):
--   select public.admin_add_shop('Mpho Gas', 'mpho@example.com');          -- new customer
--   select public.admin_add_member('<shop id>', 'staff@example.com');      -- extra login
--   update public.shops set active = false where name = 'Mpho Gas';        -- suspend (unpaid)
--   select id, name, plan, active, created_at from public.shops;           -- list customers
-- ---------------------------------------------------------------------
