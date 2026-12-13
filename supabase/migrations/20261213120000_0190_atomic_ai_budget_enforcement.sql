-- 0190 — atomic, activation-scoped AI budget enforcement.
-- No historical backfill: the configured allowance starts at budget_started_at.
-- Only rows explicitly enabled by an organization administrator are enforced.

alter table public.ai_budgets
  add column if not exists enforcement_enabled boolean not null default false,
  add column if not exists budget_started_at timestamptz,
  add column if not exists budget_expires_at timestamptz,
  add column if not exists reserved_cents numeric(12,4) not null default 0,
  add column if not exists alerted_thresholds_pct integer[] not null default '{}';

comment on column public.ai_budgets.monthly_limit_cents is
  'Integer USD cents: 50 means USD 0.50. Consumption/reservations are fractional USD cents.';
comment on column public.ai_budgets.current_month_consumed_cents is
  'Fractional USD cents, accumulated from budget_started_at for explicitly enforced rows.';
comment on column public.ai_budgets.reserved_cents is
  'Fractional USD cents atomically reserved for in-flight provider steps.';

create table if not exists public.ai_budget_reservations (
  organization_id uuid not null references public.ai_budgets(organization_id) on delete cascade,
  run_id uuid not null,
  step_number integer not null check (step_number > 0),
  purpose text not null,
  model text not null,
  reserved_cents numeric(12,4) not null check (reserved_cents > 0),
  status text not null default 'reserved'
    check (status in ('reserved', 'settled', 'retained')),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  primary key (organization_id, run_id, step_number)
);
create index if not exists ai_budget_reservations_expiry_idx
  on public.ai_budget_reservations (created_at) where status = 'reserved';

alter table public.ai_budget_reservations enable row level security;
revoke all on public.ai_budget_reservations from public, anon, authenticated;
grant all on public.ai_budget_reservations to service_role;

create or replace function public.activate_ai_budget(
  p_organization_id uuid,
  p_monthly_limit_cents integer,
  p_duration_days integer default 30
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_budget public.ai_budgets%rowtype;
begin
  if p_organization_id is null or p_monthly_limit_cents <= 0
     or p_duration_days < 1 or p_duration_days > 90 then
    raise exception 'invalid ai budget activation';
  end if;

  insert into public.ai_budgets (
    organization_id, monthly_limit_cents, alarm_threshold_pct, action_at_100pct,
    current_month_consumed_cents, current_period_start, last_alarm_sent_at,
    is_throttled, is_disabled, enforcement_enabled, budget_started_at,
    budget_expires_at, reserved_cents, alerted_thresholds_pct
  ) values (
    p_organization_id, p_monthly_limit_cents, 50, 'disable', 0,
    (now() at time zone 'utc')::date, null, false, false, true, now(),
    now() + make_interval(days => p_duration_days), 0, '{}'
  )
  on conflict (organization_id) do update set
    monthly_limit_cents = excluded.monthly_limit_cents,
    alarm_threshold_pct = 50,
    action_at_100pct = 'disable',
    current_month_consumed_cents = 0,
    current_period_start = excluded.current_period_start,
    last_alarm_sent_at = null,
    is_throttled = false,
    is_disabled = false,
    enforcement_enabled = true,
    budget_started_at = now(),
    budget_expires_at = now() + make_interval(days => p_duration_days),
    reserved_cents = 0,
    alerted_thresholds_pct = '{}',
    updated_at = now()
  where public.ai_budgets.enforcement_enabled = false;

  select * into v_budget from public.ai_budgets
   where organization_id = p_organization_id for update;
  return jsonb_build_object(
    'organization_id', v_budget.organization_id,
    'monthly_limit_cents', v_budget.monthly_limit_cents,
    'current_month_consumed_cents', v_budget.current_month_consumed_cents,
    'reserved_cents', v_budget.reserved_cents,
    'enforcement_enabled', v_budget.enforcement_enabled,
    'budget_started_at', v_budget.budget_started_at,
    'budget_expires_at', v_budget.budget_expires_at,
    'already_active', v_budget.enforcement_enabled and v_budget.budget_started_at < now() - interval '1 second'
  );
end;
$$;

create or replace function public.reserve_ai_budget_step(
  p_organization_id uuid,
  p_run_id uuid,
  p_step_number integer,
  p_estimated_cents numeric,
  p_purpose text,
  p_model text
) returns text
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_budget public.ai_budgets%rowtype;
  v_existing_status text;
begin
  if p_organization_id is null or p_run_id is null or p_step_number < 1 then
    return 'denied';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    p_organization_id::text || ':' || p_run_id::text || ':' || p_step_number::text, 0
  ));

  select * into v_budget from public.ai_budgets
   where organization_id = p_organization_id for update;
  if not found or not v_budget.enforcement_enabled then return 'unconfigured'; end if;

  select status into v_existing_status from public.ai_budget_reservations
   where organization_id = p_organization_id and run_id = p_run_id and step_number = p_step_number;
  if found then return case when v_existing_status = 'reserved' then 'reserved' else 'denied' end; end if;

  if v_budget.budget_started_at is null or v_budget.budget_started_at > now()
     or (v_budget.budget_expires_at is not null and v_budget.budget_expires_at <= now())
     or v_budget.is_disabled or v_budget.is_throttled
     or p_estimated_cents is null or p_estimated_cents <= 0
     or v_budget.monthly_limit_cents <= 0 then
    return 'denied';
  end if;

  if v_budget.current_month_consumed_cents + v_budget.reserved_cents + p_estimated_cents
       > v_budget.monthly_limit_cents then
    insert into public.agent_inbox_items (organization_id, kind, severity, title, body)
    select p_organization_id, 'budget_exceeded', 'critical',
           'Orçamento de LLM insuficiente para nova chamada — atendimento encaminhado',
           'A chamada paga foi bloqueada antes do provider porque o saldo disponível não cobria a reserva estimada.'
    where not exists (
      select 1 from public.agent_inbox_items
       where organization_id = p_organization_id and kind = 'budget_exceeded' and status = 'open'
    );
    return 'denied';
  end if;

  update public.ai_budgets set reserved_cents = reserved_cents + p_estimated_cents,
         updated_at = now()
   where organization_id = p_organization_id;
  insert into public.ai_budget_reservations (
    organization_id, run_id, step_number, purpose, model, reserved_cents
  ) values (
    p_organization_id, p_run_id, p_step_number, left(coalesce(p_purpose, 'agent_turn'), 80),
    left(coalesce(p_model, 'unknown'), 160), p_estimated_cents
  );
  return 'reserved';
end;
$$;

create or replace function public.finish_ai_budget_call(
  p_organization_id uuid,
  p_run_id uuid
) returns numeric
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_total numeric(12,4);
begin
  select coalesce(sum(reserved_cents), 0) into v_total
    from public.ai_budget_reservations
   where organization_id = p_organization_id and run_id = p_run_id and status = 'reserved';
  update public.ai_budgets set reserved_cents = greatest(0, reserved_cents - v_total), updated_at = now()
   where organization_id = p_organization_id;
  update public.ai_budget_reservations set status = 'settled', settled_at = now()
   where organization_id = p_organization_id and run_id = p_run_id and status = 'reserved';
  return v_total;
end;
$$;

create or replace function public.retain_ai_budget_call(
  p_organization_id uuid,
  p_run_id uuid
) returns numeric
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_total numeric(12,4);
begin
  select coalesce(sum(reserved_cents), 0) into v_total
    from public.ai_budget_reservations
   where organization_id = p_organization_id and run_id = p_run_id and status = 'reserved';
  update public.ai_budgets set
    reserved_cents = greatest(0, reserved_cents - v_total),
    current_month_consumed_cents = current_month_consumed_cents + v_total,
    is_disabled = is_disabled or (action_at_100pct = 'disable'
      and current_month_consumed_cents + v_total >= monthly_limit_cents),
    is_throttled = is_throttled or (action_at_100pct = 'throttle'
      and current_month_consumed_cents + v_total >= monthly_limit_cents),
    updated_at = now()
   where organization_id = p_organization_id and enforcement_enabled;
  update public.ai_budget_reservations set status = 'retained', settled_at = now()
   where organization_id = p_organization_id and run_id = p_run_id and status = 'reserved';
  return v_total;
end;
$$;

create or replace function public.expire_ai_budget_reservations()
returns integer language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_res record; v_count integer := 0;
begin
  for v_res in
    select organization_id, run_id, step_number, reserved_cents
      from public.ai_budget_reservations
     where status = 'reserved' and created_at < now() - interval '30 minutes'
     for update skip locked
  loop
    update public.ai_budgets set
      reserved_cents = greatest(0, reserved_cents - v_res.reserved_cents),
      current_month_consumed_cents = current_month_consumed_cents + v_res.reserved_cents,
      is_disabled = is_disabled or (action_at_100pct = 'disable'
        and current_month_consumed_cents + v_res.reserved_cents >= monthly_limit_cents),
      is_throttled = is_throttled or (action_at_100pct = 'throttle'
        and current_month_consumed_cents + v_res.reserved_cents >= monthly_limit_cents),
      updated_at = now()
     where organization_id = v_res.organization_id and enforcement_enabled;
    update public.ai_budget_reservations set status = 'retained', settled_at = now()
     where organization_id = v_res.organization_id and run_id = v_res.run_id
       and step_number = v_res.step_number and status = 'reserved';
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

create or replace function public.claim_ai_budget_alert_threshold(
  p_organization_id uuid,
  p_threshold_pct integer
) returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_claimed integer;
begin
  if p_threshold_pct not in (50, 75, 90, 100) then return false; end if;
  update public.ai_budgets set
    alerted_thresholds_pct = array_append(alerted_thresholds_pct, p_threshold_pct),
    last_alarm_sent_at = now(), updated_at = now()
   where organization_id = p_organization_id and enforcement_enabled
     and not (p_threshold_pct = any(alerted_thresholds_pct));
  get diagnostics v_claimed = row_count;
  return v_claimed = 1;
end;
$$;

create or replace function public.release_ai_budget_alert_threshold(
  p_organization_id uuid,
  p_threshold_pct integer
) returns void
language sql security definer set search_path = public, pg_temp
as $$
  update public.ai_budgets set
    alerted_thresholds_pct = array_remove(alerted_thresholds_pct, p_threshold_pct),
    updated_at = now()
   where organization_id = p_organization_id and enforcement_enabled;
$$;

-- Preserve the legacy ai_invocations counter for non-enforced tenants. The
-- activation-scoped tenant ignores pre-activation rows and counts only new use.
create or replace function public.fn_update_budget_consumption()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  -- Keep the legacy counter live until a tenant explicitly opts into the
  -- activation-scoped guard. Non-enforced llm_calls must continue to count.
  if tg_table_name = 'llm_calls' and not exists (
    select 1 from public.ai_budgets
     where organization_id = new.organization_id and enforcement_enabled
  ) then
    insert into public.ai_budgets (organization_id, current_month_consumed_cents)
    values (new.organization_id, coalesce(new.cost_cents, 0))
    on conflict (organization_id) do update
      set current_month_consumed_cents = public.ai_budgets.current_month_consumed_cents
            + coalesce(new.cost_cents, 0),
          updated_at = now();
    return new;
  end if;

  if tg_table_name = 'llm_calls' then
    update public.ai_budgets set
      current_month_consumed_cents = current_month_consumed_cents + coalesce(new.cost_cents, 0),
      is_disabled = is_disabled or (action_at_100pct = 'disable'
        and current_month_consumed_cents + coalesce(new.cost_cents, 0) >= monthly_limit_cents),
      is_throttled = is_throttled or (action_at_100pct = 'throttle'
        and current_month_consumed_cents + coalesce(new.cost_cents, 0) >= monthly_limit_cents),
      updated_at = now()
     where organization_id = new.organization_id and enforcement_enabled
       and budget_started_at is not null and new.created_at >= budget_started_at
       and (budget_expires_at is null or new.created_at <= budget_expires_at)
       and new.cost_cents is not null;
  elsif exists (
    select 1 from public.ai_budgets
     where organization_id = new.organization_id and enforcement_enabled
  ) then
    update public.ai_budgets set
      current_month_consumed_cents = current_month_consumed_cents + coalesce(new.cost_cents, 0),
      is_disabled = is_disabled or (action_at_100pct = 'disable'
        and current_month_consumed_cents + coalesce(new.cost_cents, 0) >= monthly_limit_cents),
      is_throttled = is_throttled or (action_at_100pct = 'throttle'
        and current_month_consumed_cents + coalesce(new.cost_cents, 0) >= monthly_limit_cents),
      updated_at = now()
     where organization_id = new.organization_id and enforcement_enabled
       and budget_started_at is not null and new.created_at >= budget_started_at
       and (budget_expires_at is null or new.created_at <= budget_expires_at)
       and new.cost_cents is not null;
  else
    insert into public.ai_budgets (organization_id, current_month_consumed_cents)
    values (new.organization_id, coalesce(new.cost_cents, 0))
    on conflict (organization_id) do update
      set current_month_consumed_cents = public.ai_budgets.current_month_consumed_cents
            + coalesce(new.cost_cents, 0),
          updated_at = now();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_llm_calls_budget on public.llm_calls;
create trigger trg_llm_calls_budget after insert on public.llm_calls
for each row execute function public.fn_update_budget_consumption();

revoke all on function public.activate_ai_budget(uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.reserve_ai_budget_step(uuid, uuid, integer, numeric, text, text) from public, anon, authenticated;
revoke all on function public.finish_ai_budget_call(uuid, uuid) from public, anon, authenticated;
revoke all on function public.retain_ai_budget_call(uuid, uuid) from public, anon, authenticated;
revoke all on function public.expire_ai_budget_reservations() from public, anon, authenticated;
revoke all on function public.claim_ai_budget_alert_threshold(uuid, integer) from public, anon, authenticated;
revoke all on function public.release_ai_budget_alert_threshold(uuid, integer) from public, anon, authenticated;
grant execute on function public.activate_ai_budget(uuid, integer, integer) to service_role;
grant execute on function public.reserve_ai_budget_step(uuid, uuid, integer, numeric, text, text) to service_role;
grant execute on function public.finish_ai_budget_call(uuid, uuid) to service_role;
grant execute on function public.retain_ai_budget_call(uuid, uuid) to service_role;
grant execute on function public.expire_ai_budget_reservations() to service_role;
grant execute on function public.claim_ai_budget_alert_threshold(uuid, integer) to service_role;
grant execute on function public.release_ai_budget_alert_threshold(uuid, integer) to service_role;
grant execute on function public.fn_update_budget_consumption() to service_role;
