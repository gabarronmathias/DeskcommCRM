import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { aplicarEfeitosPosEntrada } from "../pos-entrada";
import { ingestMetaInbound } from "./ingest";

vi.mock("../pos-entrada", () => ({
  aplicarEfeitosPosEntrada: vi.fn().mockResolvedValue(undefined),
}));
import type { InboundMessageEvent } from "./webhook";

const ORG = "chopperia-org";
const SESSION = "meta-session";
const CONTACT = "org-contact";
const CONVERSATION = "org-conversation";

function makeAdmin(options: { session?: { id: string; organization_id: string } | null; insertError?: { code: string; message: string } } = {}) {
  const filters: Array<{ table: string; method: string; column: string; value: unknown }> = [];
  const writes: Array<{ table: string; value: unknown }> = [];
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let table = "";
  let inserted: unknown;
  const resultForTerminal = () => ({
    data:
      table === "channel_sessions"
        ? options.session === undefined ? { id: SESSION, organization_id: ORG } : options.session
        : table === "contacts"
          ? null
          : { id: "inbound-message" },
    error: table === "messages" ? options.insertError ?? null : null,
  });
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "in", "limit", "insert"]) {
    builder[method] = (...args: unknown[]) => {
      if (method === "insert") {
        inserted = args[0];
        writes.push({ table, value: inserted });
      }
      if (["eq", "is", "in"].includes(method)) {
        filters.push({ table, method, column: String(args[0]), value: args[1] });
      }
      return builder;
    };
  }
  builder.maybeSingle = vi.fn(async () => resultForTerminal());
  const admin = {
    from(name: string) {
      table = name;
      return builder;
    },
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return {
        data: name === "fn_upsert_wa_contact" ? CONTACT : CONVERSATION,
        error: null,
      };
    }),
  };
  return { admin: admin as unknown as SupabaseClient, filters, writes, rpcCalls };
}

describe("Meta inbound tenant routing", () => {
  it("deriva organização da sessão pelo phone_number_id antes de resolver contato", async () => {
    const db = makeAdmin();
    const event: InboundMessageEvent = {
      kind: "inbound_message",
      wabaId: "waba",
      phoneNumberId: "recipient-phone-number-id",
      externalId: "wamid-test",
      from: "5511932192207",
      profileName: "Contato de teste",
      sentAt: new Date("2026-11-26T12:00:00Z"),
      type: "text",
      text: "Oi",
      media: null,
    };

    await expect(ingestMetaInbound(db.admin, event, "request-1")).resolves.toMatchObject({ status: "ingested" });
    expect(db.filters).toContainEqual({
      table: "channel_sessions",
      method: "eq",
      column: "meta_phone_number_id",
      value: event.phoneNumberId,
    });
    expect(db.filters).toContainEqual({
      table: "contacts",
      method: "eq",
      column: "organization_id",
      value: ORG,
    });
    expect(db.rpcCalls.slice(0, 2).map(({ args }) => args.p_org)).toEqual([ORG, ORG]);
    expect(db.rpcCalls[2]).toMatchObject({
      name: "fn_mark_conversation_message",
      args: { p_conv: CONVERSATION },
    });
    expect(db.writes).toContainEqual({
      table: "messages",
      value: expect.objectContaining({
        organization_id: ORG,
        channel_session_id: SESSION,
        contact_id: CONTACT,
        conversation_id: CONVERSATION,
      }),
    });
    expect(aplicarEfeitosPosEntrada).toHaveBeenCalledWith(db.admin, {
      organizationId: ORG,
      contactId: CONTACT,
      conversationId: CONVERSATION,
      messageId: "inbound-message",
      channelSessionId: SESSION,
      texto: "Oi",
      nomeDoContato: "Contato de teste",
      requestId: "request-1",
      origem: "meta_webhook",
    });
  });

  it("reentrega duplicada não executa efeitos nem emite outro dispatch", async () => {
    vi.mocked(aplicarEfeitosPosEntrada).mockClear();
    const db = makeAdmin({ insertError: { code: "23505", message: "duplicate key" } });
    await expect(ingestMetaInbound(db.admin, {
      kind: "inbound_message", wabaId: "waba", phoneNumberId: "recipient-phone-number-id",
      externalId: "wamid-test", from: "5511932192207", profileName: "Contato",
      sentAt: new Date("2026-11-26T12:00:00Z"), type: "text", text: "Oi", media: null,
    })).resolves.toEqual({ status: "duplicate" });
    expect(aplicarEfeitosPosEntrada).not.toHaveBeenCalled();
  });

  it("sessão de outro tenant não é aceita e não despacha", async () => {
    vi.mocked(aplicarEfeitosPosEntrada).mockClear();
    const db = makeAdmin({ session: null });
    await expect(ingestMetaInbound(db.admin, {
      kind: "inbound_message", wabaId: "waba", phoneNumberId: "foreign-phone-number-id",
      externalId: "wamid-foreign", from: "5511932192207", profileName: "Contato",
      sentAt: new Date("2026-11-26T12:00:00Z"), type: "text", text: "Oi", media: null,
    })).resolves.toEqual({ status: "no_session" });
    expect(aplicarEfeitosPosEntrada).not.toHaveBeenCalled();
    expect(db.rpcCalls).toHaveLength(0);
  });
});
