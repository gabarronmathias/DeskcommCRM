import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { requirePlatformAdmin } from "@/lib/auth/requirePlatformAdmin";
import { createAdminClient } from "@/lib/supabase/admin";
import { fail, ok } from "@/lib/api/wrappers";
export const dynamic = "force-dynamic";
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
 const requestId=randomUUID(); try { await requirePlatformAdmin(); } catch { return fail("forbidden","Platform Admin required",403,{requestId}); }
 const {id}=await params; const db=createAdminClient();
 const {data:org}=await db.from("organizations").select("id").eq("id",id).maybeSingle(); if(!org)return fail("not_found","Tenant not found",404,{requestId});
 const {data,error}=await db.from("user_organizations").select("id,user_id,role,accepted_at,revoked_at").eq("organization_id",id).order("created_at");
 if(error)return fail("internal_error","Membership list failed",500,{requestId});
 const members=await Promise.all((data??[]).map(async m=>{const {data:u}=await db.auth.admin.getUserById(m.user_id);return {...m,email:u.user?.email??null};}));
 return ok({members},{requestId});
}

