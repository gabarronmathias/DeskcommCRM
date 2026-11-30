import { notFound } from "next/navigation";
import { requirePlatformAdmin } from "@/lib/auth/requirePlatformAdmin";
import { createAdminClient } from "@/lib/supabase/admin";
import { SarahModelManager } from "./_client";
export const dynamic="force-dynamic";
export default async function SarahPage({params}:{params:Promise<{id:string}>}) { await requirePlatformAdmin(); const {id}=await params; const db=createAdminClient(); const {data:org}=await db.from("organizations").select("id,display_name").eq("id",id).maybeSingle(); if(!org)notFound(); const {data:agent}=await db.from("ai_agents").select("id,name,published_version_id").eq("organization_id",id).eq("name","Sarah").is("archived_at",null).maybeSingle(); const {data:versions}=agent?await db.from("ai_agent_versions").select("id,version_number,status,provider,model,published_at").eq("organization_id",id).eq("agent_id",agent.id).order("version_number",{ascending:false}).limit(30):{data:[]}; const current=versions?.find(v=>v.id===agent?.published_version_id)??null; return <SarahModelManager tenantId={id} tenantName={org.display_name} agentId={agent?.id??null} current={current?{id:current.id,version_number:current.version_number,provider:current.provider,model:current.model}:null} versions={versions??[]}/>; }

