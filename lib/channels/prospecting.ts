/** Operações de transporte usadas pela prospecção. O contrato legado permanece aqui. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getWahaClient } from "@/lib/waha/client";
import { CHANNEL_PROVIDER_WAHA } from "./capabilities";

export const PROSPECTING_SESSION_COLUMNS = "status, provider, waha_session_name";
export const PHONE_IDENTITY_METADATA_KEY = "waha_lid";
export const LEGACY_CHANNEL_KEY = CHANNEL_PROVIDER_WAHA;
export const PROSPECTING_CHANNEL_CODES = {
  notConfigured: "waha_not_configured",
  timelock: "waha_reachout_timelock",
  phoneCheckFailed: "waha_phone_check_failed",
  discoveryUnavailable: "waha_unavailable",
  notWorking: "waha_not_working",
  checkFailed: "waha_check_failed",
};
export const PHONE_CHECK_UNAVAILABLE_MESSAGE = "WAHA_API_BASE_URL/KEY ausentes em producao";

type StoredSession = { provider: string; waha_session_name?: string | null };
export function prospectingTransport(session: StoredSession) {
  if (session.provider !== CHANNEL_PROVIDER_WAHA) return null;
  return { sessionRef: session.waha_session_name ?? null, client: getWahaClient() };
}
export function defaultPhoneVerifier() { return getWahaClient(); }
export function isReachoutTimelock(detail: string | null | undefined): boolean {
  return /(?:\b463\b|reachout\s+timelock)/i.test(detail ?? "");
}
export async function workingProspectingTransport(db: SupabaseClient, organizationId: string) {
  const { data } = await db.from("channel_sessions").select("provider, waha_session_name")
    .eq("organization_id", organizationId).eq("provider", CHANNEL_PROVIDER_WAHA)
    .eq("status", "WORKING").order("updated_at", { ascending: false }).limit(1).maybeSingle();
  const name = typeof data?.waha_session_name === "string" ? data.waha_session_name.trim() : "";
  const client = getWahaClient();
  if (!name || !client) return null;
  return { sessionRef: name, client };
}
export async function commandCenterChannel(db: SupabaseClient, organizationId: string) {
  const { data: cs } = await db.from("channel_sessions")
    .select("id, provider, waha_session_name, status, phone_number, last_health_check_at, last_status_payload")
    .eq("organization_id", organizationId).eq("provider", CHANNEL_PROVIDER_WAHA)
    .order("updated_at", { ascending: false }).limit(1).maybeSingle();
  const payload = cs?.last_status_payload as { me_id?: string; me_pushname?: string } | null;
  const session = cs ? { name: String(cs.waha_session_name ?? ""), status: String(cs.status ?? "unknown"),
    me_id: payload?.me_id ?? null, me_pushname: payload?.me_pushname ?? null } : null;
  return { session, configured: !!getWahaClient() && session?.status === "WORKING" };
}
export function channelNotWorkingMessage(name: string, status: string) {
  return "Sessao WAHA '" + name + "' com status " + status + ".";
}

export function contactIdentityFromPhoneCheck(
  result: { numberExists: boolean; chatId: string | null; pn: string | null },
  fallbackPhone: string,
): { phoneNumber: string; waLid: string | null } | null {
  if (!result.numberExists) return null;
  const fallbackDigits = fallbackPhone.replace(/\D/g, "");
  const pnDigits = (result.pn ?? "").split("@")[0]?.replace(/\D/g, "") ?? "";
  const chatPhoneDigits = result.chatId?.endsWith("@c.us")
    ? result.chatId.slice(0, -5).replace(/\D/g, "")
    : "";
  const phoneDigits =
    pnDigits.length >= 8
      ? pnDigits
      : chatPhoneDigits.length >= 8
        ? chatPhoneDigits
        : fallbackDigits;
  if (phoneDigits.length < 8) return null;
  const waLid = result.chatId?.endsWith("@lid")
    ? result.chatId.slice(0, -4).replace(/\D/g, "") || null
    : null;
  return { phoneNumber: `+${phoneDigits}`, waLid };
}

export function contactSourceMetadataWithChannelLid(
  current: unknown,
  waLid: string | null,
): Record<string, unknown> {
  const next = { ...((current ?? {}) as Record<string, unknown>) };
  if (waLid) next[PHONE_IDENTITY_METADATA_KEY] = `${waLid}@lid`;
  else delete next[PHONE_IDENTITY_METADATA_KEY];
  return next;
}

