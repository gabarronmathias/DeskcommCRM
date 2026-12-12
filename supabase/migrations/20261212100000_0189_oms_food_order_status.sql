-- A central de pedidos já lê e atualiza estes estados; a tabela compartilhada
-- orders precisa persistir a etapa foodservice também em instalações limpas.
alter table public.orders
  add column if not exists food_status text not null default 'new',
  add column if not exists food_status_updated_at timestamptz not null default now();

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.orders'::regclass
       and conname = 'orders_food_status_check'
  ) then
    alter table public.orders
      add constraint orders_food_status_check
      check (food_status = any (array[
        'new', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'completed', 'cancelled'
      ]));
  end if;
end;
$$;

create index if not exists orders_org_food_status_ordered_idx
  on public.orders (organization_id, food_status, ordered_at)
  where external_provider = 'deskcomm_food';
