import { requirePlatformAdmin } from "@/lib/auth/requirePlatformAdmin";
import { createAdminClient } from "@/lib/supabase/admin";
import { notFound } from "next/navigation";
import { TenantMembers } from "./_client";
export const dynamic="force-dynamic";
export default async function MembersPage({params}:{params:Promise<{id:string}>}) { await requirePlatformAdmin(); const {id}=await params; const db=createAdminClient(); const {data:org}=await db.from("organizations").select("id,display_name").eq("id",id).maybeSingle(); if(!org)notFound(); const {data}=await db.from("user_organizations").select("id,user_id,role,accepted_at,revoked_at").eq("organization_id",id).order("created_at"); const members=await Promise.all((data??[]).map(async m=>{const {data:u}=await db.auth.admin.getUserById(m.user_id);return {...m,email:u.user?.email??"(sem email)"};})); const canInviteFirstAdmin=!members.some(m=>m.role==="admin"&&!!m.accepted_at&&!m.revoked_at); return <TenantMembers tenantId={id} tenantName={org.display_name} members={members} canInviteFirstAdmin={canInviteFirstAdmin}/>; }

