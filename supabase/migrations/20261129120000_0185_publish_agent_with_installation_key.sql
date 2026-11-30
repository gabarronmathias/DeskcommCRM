-- 0185: a provider key may belong to the installation rather than the tenant.
-- The normal RPC still requires validated BYOK; only the explicit server RPC
-- below allows credential_id NULL after the server resolves the provider key.
create or replace function public.fn_publish_ai_agent_version_core(
  p_org_id uuid, p_agent_id uuid, p_version_id uuid, p_allow_installation_key boolean
)
returns table (agent_id uuid, version_id uuid, previous_version_id uuid, published_at timestamptz)
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_agent record;
  v_version record;
  v_credential record;
  v_session record;
  v_model_count integer;
  v_previous_version_id uuid;
  v_published_at timestamptz := now();
begin
  select a.id, a.organization_id, a.published_version_id, a.archived_at into v_agent
  from public.ai_agents a where a.id = p_agent_id for update;
  if not found then
    raise exception 'agent_not_found' using errcode = 'P0001';
  end if;
  if v_agent.organization_id <> p_org_id then
    raise exception 'agent_not_found' using errcode = 'P0001';
  end if;
  if v_agent.archived_at is not null then
    raise exception 'agent_archived' using errcode = 'P0001';
  end if;

  select v.id, v.organization_id, v.agent_id, v.status, v.provider, v.model,
         v.credential_id, v.channel_session_id into v_version
  from public.ai_agent_versions v where v.id = p_version_id for update;
  if not found then
    raise exception 'version_not_found' using errcode = 'P0001';
  end if;
  if v_version.agent_id <> p_agent_id or v_version.organization_id <> p_org_id then
    raise exception 'version_not_found' using errcode = 'P0001';
  end if;
  if v_version.status not in ('draft', 'superseded') then
    raise exception 'version_invalid_state' using errcode = 'P0001';
  end if;

  if v_version.credential_id is null then
    if not p_allow_installation_key then
      raise exception 'credential_missing' using errcode = 'P0001';
    end if;
  else
    select c.id, c.organization_id, c.provider, c.is_active, c.validated_at into v_credential
    from public.ai_provider_credentials c where c.id = v_version.credential_id;
    if not found or v_credential.organization_id <> p_org_id then
      raise exception 'credential_not_found' using errcode = 'P0001';
    end if;
    if not v_credential.is_active then
      raise exception 'credential_inactive' using errcode = 'P0001';
    end if;
    if v_credential.validated_at is null then
      raise exception 'credential_not_validated' using errcode = 'P0001';
    end if;
    if v_credential.provider <> v_version.provider then
      raise exception 'credential_provider_mismatch' using errcode = 'P0001';
    end if;
  end if;

  select s.id, s.organization_id, s.status into v_session
  from public.channel_sessions s where s.id = v_version.channel_session_id;
  if not found or v_session.organization_id <> p_org_id then
    raise exception 'channel_session_not_found' using errcode = 'P0001';
  end if;
  if v_session.status <> 'WORKING' then
    raise exception 'channel_session_offline' using errcode = 'P0001';
  end if;

  select count(*) into v_model_count from public.ai_models m
  where m.provider = v_version.provider and m.model_id = v_version.model and m.deprecated_at is null;
  if v_model_count = 0 then
    raise exception 'model_not_found' using errcode = 'P0001';
  end if;

  v_previous_version_id := v_agent.published_version_id;
  if v_previous_version_id is not null and v_previous_version_id <> p_version_id then
    update public.ai_agent_versions set status = 'superseded', superseded_at = v_published_at
    where id = v_previous_version_id;
  end if;
  update public.ai_agent_versions set status = 'published', published_at = v_published_at, superseded_at = null
  where id = p_version_id;
  update public.ai_agents set published_version_id = p_version_id, updated_at = v_published_at
  where id = p_agent_id;
  return query select p_agent_id, p_version_id, v_previous_version_id, v_published_at;
end;
$$;

revoke all on function public.fn_publish_ai_agent_version_core(uuid, uuid, uuid, boolean)
  from public, anon, authenticated, service_role;

create or replace function public.fn_publish_ai_agent_version(
  p_org_id uuid, p_agent_id uuid, p_version_id uuid
)
returns table (agent_id uuid, version_id uuid, previous_version_id uuid, published_at timestamptz)
language plpgsql security definer set search_path to 'public'
as $$
begin
  return query select * from public.fn_publish_ai_agent_version_core(p_org_id, p_agent_id, p_version_id, false);
end;
$$;

create or replace function public.fn_publish_ai_agent_version_installation_key(
  p_org_id uuid, p_agent_id uuid, p_version_id uuid
)
returns table (agent_id uuid, version_id uuid, previous_version_id uuid, published_at timestamptz)
language plpgsql security definer set search_path to 'public'
as $$
begin
  return query select * from public.fn_publish_ai_agent_version_core(p_org_id, p_agent_id, p_version_id, true);
end;
$$;

revoke execute on function public.fn_publish_ai_agent_version_installation_key(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_publish_ai_agent_version_installation_key(uuid, uuid, uuid)
  to service_role;
comment on function public.fn_publish_ai_agent_version_installation_key(uuid, uuid, uuid) is
  'Server-only publication for installation-scoped provider keys; server validates key availability before invoking.';

