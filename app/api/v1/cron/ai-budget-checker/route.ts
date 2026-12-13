/**
 * GET /api/v1/cron/ai-budget-checker
 * Delivers the existing budget threshold alerts and conservatively settles
 * abandoned reservations. Enforcement itself remains synchronous in the LLM seam.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { env } from "@/lib/env";
import { runBudgetChecker } from "@/workers/ai-budget-checker.cron";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  const authorization = req.headers.get("authorization") ?? "";
  const provided = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : "";
  const accepted = [env.INTERNAL_CRON_SECRET, env.INTERNAL_SECRET].filter(
    (secret): secret is string => Boolean(secret),
  );
  if (!provided || !accepted.includes(provided)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  try {
    return ok(await runBudgetChecker(), { requestId });
  } catch (error) {
    console.error("[ai-budget] checker route failed", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return fail("internal_error", "AI budget checker failed.", 500, { requestId });
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  return GET(req);
}
