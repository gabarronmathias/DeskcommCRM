/**
 * AI budget checker cron (EPIC-06 wave 11, S-06.11).
 *
 * Scans `ai_budgets`, computes consumed%, and:
 *   - emits `ai.budget_warning` event + sends email to org admins when pct
 *     crosses `alarm_threshold_pct` (rate-limited: once per 24h via
 *     `last_alarm_sent_at`).
 *   - flips `is_throttled` (or `is_disabled` per `action_at_100pct`) and
 *     emits `ai.budget_throttled` once consumption hits 100%.
 *
 * Driver: scheduled cron route (Vercel Cron / external scheduler) calling
 * `runBudgetChecker()`. Idempotent: rerunning within the 24h window does NOT
 * re-emit warnings.
 *
 * Anti-pattern guard: NEVER calls Postgres triggers for HTTP — alarms are
 * emitted from this TS worker, never from `fn_update_budget_consumption`.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail } from "@/lib/email/resend";
import { buildBudgetAlarmEmail } from "@/lib/email/templates/ai-budget-alarm";

interface BudgetRow {
  organization_id: string;
  enforcement_enabled: boolean;
  monthly_limit_cents: number;
  current_month_consumed_cents: number;
  reserved_cents: number;
  action_at_100pct: string;
  is_throttled: boolean;
  is_disabled: boolean;
}

export interface BudgetCheckerStats {
  scanned: number;
  warnings_emitted: number;
  throttled: number;
}

const ALERT_THRESHOLDS = [50, 75, 90, 100] as const;

function pctOf(consumed: number, limit: number): number {
  if (!limit || limit <= 0) return 0;
  return Math.round((consumed * 10000) / limit) / 100;
}

function appUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
}

async function fetchOrgName(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
): Promise<string | null> {
  const { data } = await admin
    .from("organizations")
    .select("display_name")
    .eq("id", orgId)
    .maybeSingle();
  return (data?.display_name as string | undefined) ?? null;
}

async function fetchAdminEmails(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
): Promise<string[]> {
  const { data: rows, error } = await admin
    .from("user_organizations")
    .select("user_id")
    .eq("organization_id", orgId)
    .eq("role", "admin")
    .is("revoked_at", null);
  if (error || !rows || rows.length === 0) return [];

  const emails: string[] = [];
  for (const r of rows) {
    const userId = (r as { user_id: string }).user_id;
    try {
      const { data: u } = await admin.auth.admin.getUserById(userId);
      const email = u?.user?.email;
      if (email) emails.push(email);
    } catch (err) {
      console.warn("[ai-budget] getUserById failed", {
        orgId,
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return emails;
}

async function emitEvent(
  admin: ReturnType<typeof createAdminClient>,
  eventType: string,
  orgId: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const { error } = await admin.rpc("emit_event" as never, {
    p_event_type: eventType,
    p_entity_kind: "organization",
    p_entity_id: orgId,
    p_organization_id: orgId,
    p_payload: payload,
  } as never);
  if (error) {
    console.warn("[ai-budget] emit_event failed", {
      eventType,
      orgId,
      error: error.message,
    });
    return false;
  }
  return true;
}

export async function runBudgetChecker(): Promise<BudgetCheckerStats> {
  const admin = createAdminClient();
  const stats: BudgetCheckerStats = {
    scanned: 0,
    warnings_emitted: 0,
    throttled: 0,
  };

  const { error: expiryError } = await admin.rpc("expire_ai_budget_reservations" as never);
  if (expiryError) {
    // An expired in-flight estimate is retained as consumed; failing to sweep
    // can only hold capacity back, never permit additional unreserved spend.
    console.warn("[ai-budget] stale reservation sweep failed", { error: expiryError.message });
  }

  const { data: rows, error } = await admin
    .from("ai_budgets")
    .select("*")
    .gt("monthly_limit_cents", 0);

  if (error) {
    console.warn("[ai-budget] scan query failed", { error: error.message });
    return stats;
  }

  const budgets = ((rows ?? []) as unknown as BudgetRow[]).filter((budget) => budget.enforcement_enabled);
  stats.scanned = budgets.length;
  for (const b of budgets) {
    const committedCents = Number(b.current_month_consumed_cents) + Number(b.reserved_cents ?? 0);
    const pct = pctOf(committedCents, b.monthly_limit_cents);
    let alert100Claimed = false;

    for (const threshold of ALERT_THRESHOLDS) {
      if (pct < threshold) continue;
      const { data: claimed, error: claimError } = await admin.rpc(
        "claim_ai_budget_alert_threshold" as never,
        { p_organization_id: b.organization_id, p_threshold_pct: threshold } as never,
      );
      if (claimError || claimed !== true) {
        if (claimError) console.warn("[ai-budget] alert threshold claim failed", {
          orgId: b.organization_id, threshold, error: claimError.message,
        });
        continue;
      }

      const eventSent = await emitEvent(admin, "ai.budget_warning", b.organization_id, {
        pct,
        threshold_pct: threshold,
        consumed_cents: b.current_month_consumed_cents,
        reserved_cents: b.reserved_cents,
        limit_cents: b.monthly_limit_cents,
      });
      if (!eventSent) {
        await admin.rpc("release_ai_budget_alert_threshold" as never, {
          p_organization_id: b.organization_id, p_threshold_pct: threshold,
        } as never);
        continue;
      }
      if (threshold === 100) alert100Claimed = true;

      try {
        const [orgName, emails] = await Promise.all([
          fetchOrgName(admin, b.organization_id),
          fetchAdminEmails(admin, b.organization_id),
        ]);
        if (emails.length > 0) {
          const tpl = buildBudgetAlarmEmail({
            pct: Math.max(pct, threshold),
            consumedCents: committedCents,
            limitCents: b.monthly_limit_cents,
            orgName,
            dashboardUrl: `${appUrl()}/app/ai/usage`,
          });
          await sendEmail({
            to: emails,
            subject: tpl.subject,
            html: tpl.html,
            text: tpl.text,
            tags: [
              { name: "kind", value: "ai-budget-alarm" },
              { name: "org", value: b.organization_id },
              { name: "threshold", value: String(threshold) },
            ],
          });
        }
      } catch (err) {
        // The event is durable in event_log; email is secondary and never
        // changes enforcement or causes a paid model retry.
        console.warn("[ai-budget] alarm email dispatch failed", {
          orgId: b.organization_id,
          threshold,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      stats.warnings_emitted += 1;
    }

    if (pct >= 100 && Number(b.current_month_consumed_cents) >= b.monthly_limit_cents) {
      const { error: disableError } = await admin
        .from("ai_budgets")
        .update({ is_disabled: true })
        .eq("organization_id", b.organization_id);
      if (disableError) console.warn("[ai-budget] failed to apply 100% disable", {
        orgId: b.organization_id, error: disableError.message,
      });
      else if (!b.is_disabled) stats.throttled += 1;
    }
    if (alert100Claimed) {
      await emitEvent(admin, "ai.budget_throttled", b.organization_id, {
        pct,
        consumed_cents: b.current_month_consumed_cents,
        reserved_cents: b.reserved_cents,
        limit_cents: b.monthly_limit_cents,
        action: b.action_at_100pct,
      });
    }
  }

  return stats;
}
