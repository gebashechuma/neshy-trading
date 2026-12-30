-- =====================================================================
-- SWITCH-OVER DAY ONLY: copy Neshy Trading's records into the multi-shop tables.
-- Run AFTER supabase-multishop.sql, after closing, once every device shows ☁️ with a recent time.
-- SAFE: this COPIES. The original "records" table is left exactly as it is.
-- Replace the email below with the Neshy shop login (Authentication → Users).
-- =====================================================================

-- Step 1: create the Neshy shop (owner = the existing shop login) and copy its records
do $$
declare v_shop uuid;
begin
  select id into v_shop from public.shops where name = 'Neshy Trading';
  if v_shop is null then
    v_shop := public.admin_add_shop('Neshy Trading', 'SHOP-EMAIL@example.com', 'business');
  end if;
  insert into public.shop_records (shop_id, id, kind, data, deleted)
  select v_shop, r.id, r.kind, r.data, r.deleted from public.records r
  on conflict (shop_id, id) do update set kind = excluded.kind, data = excluded.data, deleted = excluded.deleted;
end $$;

-- Step 2: check — every line must say  match = true
select o.kind, o.live as old_records, n.live as new_records, coalesce(o.live = n.live, false) as match
from (select kind, count(*) filter (where not deleted) as live from public.records group by kind) o
full join (select kind, count(*) filter (where not deleted) as live from public.shop_records
           where shop_id = (select id from public.shops where name = 'Neshy Trading') group by kind) n
using (kind)
order by 1;

-- Step 3: check the money — both totals must be the same
select
  (select coalesce(sum((data->>'total')::numeric), 0) from public.records
     where kind = 'sales' and not deleted and coalesce((data->>'voided')::boolean, false) = false) as old_sales_total,
  (select coalesce(sum((data->>'total')::numeric), 0) from public.shop_records
     where shop_id = (select id from public.shops where name = 'Neshy Trading')
       and kind = 'sales' and not deleted and coalesce((data->>'voided')::boolean, false) = false) as new_sales_total;
