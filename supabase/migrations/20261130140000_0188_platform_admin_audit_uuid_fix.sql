-- The role RPCs already update exactly one tenant-scoped membership and then
-- audit the change. api_audit_log.resource_id is UUID, so passing user_id as
-- text made the audit INSERT fail and rolled the membership update back.
create or replace function public.fn_platform_promote_tenant_admin(
  p_organization_id uuid,
  p_user_id uuid,
  p_confirm boolean
) returns table (organization_id uuid, user_id uuid, previous_role text, new_role text)
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_previous text;
begin
  if auth.uid() is null or not public.fn_is_platform_admin() then
    raise exception 'platform_admin_required' using errcode = '42501';
  end if;
  if p_confirm is distinct from true then
    raise exception 'explicit_confirmation_required' using errcode = '22023';
  end if;
  if not exists (select 1 from public.organizations o where o.id = p_organization_id) then
    raise exception 'tenant_not_found' using errcode = 'P0002';
  end if;
  select uo.role into v_previous
    from public.user_organizations uo
   where uo.organization_id = p_organization_id and uo.user_id = p_user_id
     and uo.accepted_at is not null and uo.revoked_at is null
   for update;
  if not found then
    raise exception 'active_accepted_membership_required' using errcode = 'P0002';
  end if;
  update public.user_organizations uo set role = 'admin', updated_at = now()
   where uo.organization_id = p_organization_id and uo.user_id = p_user_id
   returning uo.organization_id, uo.user_id, v_previous, uo.role
        into organization_id, user_id, previous_role, new_role;
  insert into public.api_audit_log (
    action, actor_user_id, organization_id, resource_type, resource_id,
    acting_as_platform_admin, bypassed_rls, metadata
  ) values (
    'platform_admin.tenant_member_role_changed', auth.uid(), p_organization_id,
    'user_organization', p_user_id, true, true,
    jsonb_build_object('role_before', v_previous, 'role_after', 'admin', 'explicit_confirmation', true)
  );
  return next;
end;
$$;
revoke all on function public.fn_platform_promote_tenant_admin(uuid, uuid, boolean) from public, anon;
grant execute on function public.fn_platform_promote_tenant_admin(uuid, uuid, boolean) to authenticated;

create or replace function public.fn_platform_invite_first_tenant_admin(
  p_organization_id uuid, p_user_id uuid, p_confirm boolean
) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or not public.fn_is_platform_admin() then
    raise exception 'platform_admin_required' using errcode = '42501';
  end if;
  if p_confirm is distinct from true then
    raise exception 'explicit_confirmation_required' using errcode = '22023';
  end if;
  if not exists (select 1 from public.organizations o where o.id = p_organization_id) then
    raise exception 'tenant_not_found' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.user_organizations uo where uo.organization_id = p_organization_id and uo.role = 'admin' and uo.accepted_at is not null and uo.revoked_at is null) then
    raise exception 'tenant_already_has_active_admin' using errcode = '23505';
  end if;
  if exists (select 1 from public.user_organizations uo where uo.organization_id = p_organization_id and uo.user_id = p_user_id) then
    raise exception 'membership_already_exists_use_promotion' using errcode = '23505';
  end if;
  insert into public.user_organizations(user_id, organization_id, role, invited_by, invited_at)
  values (p_user_id, p_organization_id, 'admin', auth.uid(), now());
  insert into public.api_audit_log (
    action, actor_user_id, organization_id, resource_type, resource_id,
    acting_as_platform_admin, bypassed_rls, metadata
  ) values (
    'platform_admin.tenant_member_role_changed', auth.uid(), p_organization_id,
    'user_organization', p_user_id, true, true,
    jsonb_build_object('role_before', null, 'role_after', 'admin', 'membership_state', 'invited', 'explicit_confirmation', true)
  );
end;
$$;
revoke all on function public.fn_platform_invite_first_tenant_admin(uuid, uuid, boolean) from public, anon;
grant execute on function public.fn_platform_invite_first_tenant_admin(uuid, uuid, boolean) to authenticated;

notify pgrst, 'reload schema';

