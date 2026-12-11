import type { SupabaseClient } from "@supabase/supabase-js";
import type pg from "pg";

import type { Logger } from "@/lib/agent-engine/obs/logger";

const CARD_BUCKET = "whatsapp-media";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SarahOrderCardRetentionPolicy {
  acceptedTtlMs: number;
  abandonedTtlMs: number;
  cancelledTtlMs: number;
  batchSize: number;
}

export interface SarahOrderCardRetentionResult {
  deleted: number;
  abandoned: number;
  accepted: number;
  cancelled: number;
}

interface RetentionCandidate {
  message_id: string;
  organization_id: string;
  conversation_id: string;
  media_storage_path: string;
  metadata: unknown;
  retention_reason: "abandoned" | "accepted" | "cancelled";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Strict allowlist: a card filename under its own org/conversation prefix only. */
export function isSarahOrderCardStoragePath(
  path: string,
  organizationId: string,
  conversationId: string,
  stage: unknown,
): boolean {
  if (!UUID.test(organizationId) || !UUID.test(conversationId)) return false;
  if (stage !== "awaiting_confirmation" && stage !== "registered") return false;
  const segments = path.split("/");
  if (segments.length !== 4) return false;
  if (segments[0] !== organizationId || segments[1] !== conversationId || segments[2] !== "sarah-orders") return false;
  return new RegExp(`^[0-9a-f-]{36}-${stage}\\.png$`, "i").test(segments[3] ?? "");
}

const SELECT_EXPIRED_CARD_SQL = `
  select
    m.id::text as message_id,
    m.organization_id::text as organization_id,
    m.conversation_id::text as conversation_id,
    m.media_storage_path,
    m.metadata,
    case
      when lower(coalesce(to_jsonb(o)->>'food_status', o.status, '')) = 'cancelled' then 'cancelled'
      when lower(coalesce(to_jsonb(o)->>'food_status', '')) in ('accepted', 'preparing', 'ready', 'out_for_delivery', 'completed') then 'accepted'
      else 'abandoned'
    end as retention_reason
  from public.messages m
  join public.conversations c
    on c.id = m.conversation_id
   and c.organization_id = m.organization_id
  left join public.orders o
    on o.id::text = nullif(m.metadata #>> '{sarah_order_card,order_id}', '')
   and o.organization_id = m.organization_id
   and o.contact_id = m.contact_id
   and o.external_provider = 'deskcomm_food'
   and o.payload->>'conversation_id' = m.conversation_id::text
  where m.direction = 'outbound'
    and m.type = 'image'
    and m.metadata #>> '{sarah_order_card,version}' = '1'
    and m.metadata #>> '{sarah_order_card,text_fallback_body}' is not null
    and length(trim(m.metadata #>> '{sarah_order_card,text_fallback_body}')) > 0
    and m.media_mime = 'image/png'
    and m.media_storage_path like m.organization_id::text || '/' || m.conversation_id::text || '/sarah-orders/%'
    and array_length(string_to_array(m.media_storage_path, '/'), 1) = 4
    and split_part(m.media_storage_path, '/', 3) = 'sarah-orders'
    and split_part(m.media_storage_path, '/', 4) ~
      ('^[0-9a-fA-F-]{36}-' || (m.metadata #>> '{sarah_order_card,stage}') || '[.]png$')
    and (
      (
        nullif(m.metadata #>> '{sarah_order_card,order_id}', '') is not null
        and o.id is not null
        and case
          when lower(coalesce(to_jsonb(o)->>'food_status', o.status, '')) = 'cancelled'
            then coalesce(
              nullif(to_jsonb(o)->>'food_status_updated_at', '')::timestamptz,
              o.updated_at,
              o.created_at
            ) <= $1::timestamptz
          when lower(coalesce(to_jsonb(o)->>'food_status', '')) in ('accepted', 'preparing', 'ready', 'out_for_delivery', 'completed')
            then coalesce(
              nullif(to_jsonb(o)->>'food_status_updated_at', '')::timestamptz,
              o.updated_at,
              o.created_at
            ) <= $2::timestamptz
          else false
        end
      )
      or (
        m.metadata #>> '{sarah_order_card,stage}' = 'awaiting_confirmation'
        and nullif(m.metadata #>> '{sarah_order_card,order_id}', '') is null
        and greatest(coalesce(c.last_message_at, m.created_at), m.created_at) <= $3::timestamptz
      )
    )
  order by m.created_at asc, m.id asc
  limit 1
  for update of m skip locked
`;

async function removeCardIdempotently(admin: SupabaseClient, path: string): Promise<void> {
  const { error } = await admin.storage.from(CARD_BUCKET).remove([path]);
  if (!error) return;

  // Um crash pode ocorrer depois do DELETE no Storage e antes do UPDATE da
  // mensagem. Só tratamos o retry como sucesso se a listagem exata comprovar
  // que o objeto já não existe; qualquer erro de leitura mantém o registro.
  const segments = path.split("/");
  const filename = segments.pop();
  const folder = segments.join("/");
  if (!filename || !folder) throw new Error("caminho de card inválido");
  const { data, error: listError } = await admin.storage.from(CARD_BUCKET).list(folder, {
    limit: 100,
    search: filename,
  });
  if (listError || data?.some((file) => file.name === filename)) {
    throw new Error(`remoção do card falhou: ${error.message}`);
  }
}

/**
 * Remove exclusivamente PNGs marcados pelo renderizador e substitui a mídia por
 * seu fallback textual no mesmo registro, preservando send ledger e auditoria.
 * A linha fica bloqueada até Storage e histórico serem atualizados em sequência;
 * retry após falha no meio é seguro e idempotente.
 */
export async function expireSarahOrderCards(
  pool: pg.Pool,
  admin: SupabaseClient,
  policy: SarahOrderCardRetentionPolicy,
  log: Logger,
  now = new Date(),
): Promise<SarahOrderCardRetentionResult> {
  const result: SarahOrderCardRetentionResult = { deleted: 0, abandoned: 0, accepted: 0, cancelled: 0 };
  const cutoffs = [
    new Date(now.getTime() - policy.cancelledTtlMs),
    new Date(now.getTime() - policy.acceptedTtlMs),
    new Date(now.getTime() - policy.abandonedTtlMs),
  ];

  for (let index = 0; index < policy.batchSize; index += 1) {
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query("begin");
      transactionOpen = true;
      const selected = await client.query<RetentionCandidate>(SELECT_EXPIRED_CARD_SQL, cutoffs);
      const candidate = selected.rows[0];
      if (!candidate) {
        await client.query("commit");
        transactionOpen = false;
        break;
      }

      const card = asRecord(asRecord(candidate.metadata)?.sarah_order_card);
      const stage = card?.stage;
      const fallback = card?.text_fallback_body;
      if (
        !isSarahOrderCardStoragePath(candidate.media_storage_path, candidate.organization_id, candidate.conversation_id, stage) ||
        typeof fallback !== "string" || fallback.trim() === "" ||
        !["abandoned", "accepted", "cancelled"].includes(candidate.retention_reason)
      ) {
        // Fail closed; a row that does not prove renderer provenance is retained.
        await client.query("commit");
        transactionOpen = false;
        log.warn("Sarah card retention: candidato sem provenance válida, mantido", {});
        break;
      }

      await removeCardIdempotently(admin, candidate.media_storage_path);
      const updated = await client.query(
        `update public.messages
            set type = 'text',
                body = $5,
                media_url = null,
                media_mime = null,
                media_size_bytes = null,
                media_storage_path = null,
                metadata = jsonb_set(
                  coalesce(metadata, '{}'::jsonb),
                  '{sarah_order_card}',
                  coalesce(metadata->'sarah_order_card', '{}'::jsonb) ||
                    jsonb_build_object(
                      'expired_at', $6::timestamptz,
                      'retention_reason', $7::text,
                      'expired_storage_path', $4::text
                    ),
                  true
                ),
                updated_at = $6::timestamptz
          where organization_id = $1
            and conversation_id = $2
            and id = $3
            and direction = 'outbound'
            and type = 'image'
            and media_storage_path = $4
            and metadata #>> '{sarah_order_card,version}' = '1'
          returning id`,
        [
          candidate.organization_id,
          candidate.conversation_id,
          candidate.message_id,
          candidate.media_storage_path,
          fallback,
          now,
          candidate.retention_reason,
        ],
      );
      if (updated.rowCount !== 1) throw new Error("histórico do card mudou durante a retenção");
      await client.query("commit");
      transactionOpen = false;
      result.deleted += 1;
      result[candidate.retention_reason] += 1;
    } catch (error) {
      if (transactionOpen) {
        try { await client.query("rollback"); } catch { /* conexão será liberada ao pool */ }
      }
      const message = error instanceof Error ? error.message : String(error);
      log.error("Sarah card retention falhou; retry no próximo ciclo", { error: message.slice(0, 180) });
      break;
    } finally {
      client.release();
    }
  }

  if (result.deleted > 0) log.info("Sarah card retention: arquivos expirados", { ...result });
  return result;
}
