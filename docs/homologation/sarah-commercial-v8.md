# Sarah commercial intelligence v8 — homologation record

This record identifies the exact isolated runtime candidate accepted for release review. It does not claim that production already runs this candidate.

## Prompt and model

- Version in the isolated database: `8`, status `published`.
- Prompt file: [`sarah-commercial-v8-prompt.md`](sarah-commercial-v8-prompt.md).
- UTF-8 prompt length: 14,288 characters.
- Prompt MD5 (matches `results16.json`): `2b9112a2539da32f7299075f2cad1099`.
- Prompt SHA-256: `34affb560f0f062e91bd60116eefae1ea4ea832e0362e67d7905d61324d198c3`.
- Provider/model/reasoning: `openai` / `gpt-6-luna` / `low`.
- Versioned tool IDs: `crm_search_food_products`, `crm_request_human_handoff`.
- Version limits: `max_steps=10`, token budget `50000`, cost budget `50` cents, history windows `20` messages / `8000` tokens, human handoff enabled.
- Runtime also uses the tenant-scoped Foodservice actions from `lib/foodservice/athos/runtime-wiring.ts` for catalog, cart, checkout, and order operations; they remain server-validated.

## Runtime and isolation

The harness invoked `createInboundTurnHandler` and the canonical `runAgentTurn` path from `lib/agent-engine/agent/inbound-turn.ts`; the real OpenAI Luna API was called. Supporting code under `lib/agent-engine/edge/llm/`, `lib/agent-engine/edge/crm/`, and `lib/foodservice/athos/` supplied model accounting, CRM access, catalog retrieval, cart mutations, checkout, and OMS creation.

The test used a synthetic tenant/session, a separate PostgreSQL/PostgREST stack, a local outbound capture sink, and an egress firewall that allowed the OpenAI API only. A preflight probe to a non-OpenAI destination was blocked before dialogs began. No Meta request was issued.

## Evidence

- [`sarah-commercial-v8-results16.json`](sarah-commercial-v8-results16.json) is the unmodified runtime result artifact. Its SHA-256 is `493e87edb101851fa20fcd665f04f6d143a726060e521d4d6f6c9fd9bade8c23`.
- Exhaustive exact-name action retrieval: 192 active products, 192 searchable, zero missing, zero price mismatches.
- Real model calls recorded: 20 agent turns and 20 checkpoints, all `openai/gpt-6-luna`; actual token, cache, cost, and latency fields are in the result artifact.
- Checkout/order integrity: order created only after explicit Pix selection and explicit confirmation; isolated OMS row was pending for R$119.90. The incomplete-payment scenario created zero orders.
- Handoff: contact entered human-control state; subsequent inbound generated no outbound and no additional LLM call.

The full raw logs, SQL fixture, and intermediate run artifacts remain in the local `.tmp-sarah-homologation/` archive and are intentionally not committed; they are not needed to reproduce the reviewed result and may contain internal runtime details. This GitHub evidence contains the synthetic dialog/result artifact only, with no credentials or real customer identifiers.
