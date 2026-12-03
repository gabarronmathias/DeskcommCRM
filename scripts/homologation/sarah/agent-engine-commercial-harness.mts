import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import net from 'node:net';

const TEST_ORG = 'bbbbbbbb-1111-4111-8111-111111111111';
const TEST_SESSION = 'bbbbbbbb-1111-4111-8111-111111111112';
const JWT_SECRET = 'sarah-isolated-homologation-only-secret-2026';

function base64url(value: string): string {
  return Buffer.from(value).toString('base64url');
}

function serviceJwt(): string {
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    role: 'service_role',
    aud: 'authenticated',
    iss: 'supabase',
    exp: Math.floor(Date.now() / 1000) + 3600,
  }));
  const content = `${header}.${payload}`;
  return `${content}.${createHmac('sha256', JWT_SECRET).update(content).digest('base64url')}`;
}

async function assertNonOpenAiEgressBlocked(): Promise<void> {
  const hosts = ['1.1.1.1', 'graph.facebook.com'];
  const outcomes = await Promise.all(hosts.map((host) => new Promise<'blocked' | 'connected'>((resolve) => {
    const socket = net.connect({ host, port: 443 });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve('blocked');
    }, 1800);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve('blocked');
    });
  })));
  if (outcomes.some((outcome) => outcome !== 'blocked')) {
    throw new Error('OUTBOUND_PREFLIGHT_FAILED: non-OpenAI or Meta egress reachable');
  }
}

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:3000';
process.env.SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = serviceJwt();
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'isolated-test-anon-key';

await assertNonOpenAiEgressBlocked();

const pg = await import('pg');
const { createInboundTurnHandler } = await import('@/lib/agent-engine/agent/inbound-turn');
const { crmEdgeConfigFromEnv } = await import('@/lib/agent-engine/edge/crm/mcp-client');
const { llmEdgeConfigFromEnv } = await import('@/lib/agent-engine/edge/llm/run-model-call');
const { createLogger } = await import('@/lib/agent-engine/obs/logger');
const { enqueueJob } = await import('@/lib/agent-engine/queue/queue');
const { seedPlatformPlaybook } = await import('@/lib/agent-engine/agent/playbook-seed');
const { runFoodserviceAction } = await import('@/lib/foodservice/athos/runtime-wiring');
const { runModelCall } = await import('@/lib/agent-engine/edge/llm/run-model-call');
const { z } = await import('zod');
const { readFile } = await import('node:fs/promises');

const restProxy = createServer((request, response) => {
  const path = request.url ?? '/';
  if (!path.startsWith('/rest/v1/')) {
    response.writeHead(403).end('isolated rest proxy only');
    return;
  }
  const upstream = httpRequest({
    hostname: 'sarah-test-postgrest',
    port: 3000,
    method: request.method,
    path: path.slice('/rest/v1'.length),
    headers: { ...request.headers, host: 'sarah-test-postgrest:3000' },
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  upstream.on('error', () => response.writeHead(502).end('isolated PostgREST unavailable'));
  request.pipe(upstream);
});
await new Promise<void>((resolve, reject) => {
  restProxy.once('error', reject);
  restProxy.listen(3000, '127.0.0.1', resolve);
});

const pool = new pg.default.Pool({
  connectionString: 'postgresql://postgres:postgres@sarah-test-pg:5432/postgres',
  max: 4,
});
await seedPlatformPlaybook(pool);
const llmCfg = llmEdgeConfigFromEnv({ OPENAI_API_KEY: process.env.OPENAI_API_KEY });
const homologationPromptPath = process.env.SARAH_HOMOLOGATION_PROMPT_PATH ??
  '/app/.tmp-sarah-homologation/sarah-commercial-v8-prompt.md';
const homologationPrompt = await readFile(homologationPromptPath, 'utf8');
const { rows: homologationAgent } = await pool.query<{ published_version_id: string }>(
  `select published_version_id from ai_agents
    where organization_id=$1 and name='Sarah'`, [TEST_ORG],
);
if (!homologationAgent[0]?.published_version_id) throw new Error('HOMOLOGATION_PUBLISHED_VERSION_MISSING');
// Align the isolated fixture to the exact published prompt bytes. This update is
// confined to TEST_ORG on sarah-test-pg; production and its version rows are never connected.
await pool.query(
  `update ai_agent_versions set system_prompt=$3
    where organization_id=$1 and id=$2`,
  [TEST_ORG, homologationAgent[0].published_version_id, homologationPrompt],
);
await pool.query(
  `update ai_agents set system_prompt=$3
    where organization_id=$1 and published_version_id=$2`,
  [TEST_ORG, homologationAgent[0].published_version_id, homologationPrompt],
);

type Captured = { jobId: string; conversationId: string; body: string; at: string; monotonicMs: number };
const captured: Captured[] = [];
const handler = createInboundTurnHandler({
  crmCfg: crmEdgeConfigFromEnv({
    SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  }),
  llmCfg,
  knobs: {
    historyLimit: 20,
    maxContextTokens: 8000,
    notesIndexMaxTokens: 500,
    maxSteps: 10,
    prune: { windowTurns: 4, minResultTokens: 200 },
    stageClassifier: {},
    jailbreak: {},
    queuedRetryDelayMs: 1000,
    breaker: {
      exactFailureWarn: 2,
      exactFailureBlock: 5,
      sameToolFailureWarn: 3,
      sameToolFailureHalt: 8,
      noProgressWarn: 3,
      noProgressBlock: 5,
    },
  },
  // Hold the temporal delivery policy constant across harness runs. Friday
  // 18:59 in America/Sao_Paulo exercises the configured R$5 pre-cutoff fee.
  clock: () => new Date('2026-11-27T21:59:00.000Z'),
  log: createLogger(process.stderr),
  channel: () => ({
    channel: 'isolated_capture_sink',
    send: async (input: {
      jobId: string; tenantId: string; leadId: string; seq: number; conversationId: string; body: string;
    }) => {
      const messageId = randomUUID();
      // O canal real persiste a mensagem de saída antes de a conversa seguinte
      // ler o histórico. O sink replica essa persistência, sem rede externa.
      await pool.query(
        `insert into messages (id, organization_id, conversation_id, channel_session_id, contact_id,
                               type, direction, status, body, sent_via, sent_at, metadata)
         values ($1, $2, $3, $4, $5, 'text', 'outbound', 'sent', $6, 'ai', now(),
                 '{"isolated_homologation":true}'::jsonb)`,
        [messageId, TEST_ORG, input.conversationId, TEST_SESSION, input.leadId, input.body],
      );
      captured.push({ ...input, at: new Date().toISOString(), monotonicMs: performance.now() });
      return { kind: 'sent' as const, idempotencyKey: `${input.jobId}-${captured.length}`, messageId };
    },
    sessionHealth: async () => ({ healthy: true, status: 'TEST_CAPTURE', since: null }),
    capabilities: () => ({ freeformAnytime: true, serviceWindowHours: null }),
    costPerMessage: () => ({ perMessageUsdCents: 0, model: 'flat' as const }),
  }),
  sleep: async () => {},
});

async function createConversation(name: string): Promise<{ contactId: string; conversationId: string }> {
  const contactId = randomUUID();
  const conversationId = randomUUID();
  await pool.query(
    `insert into contacts (id, organization_id, name, phone_number)
     values ($1, $2, $3, $4)`,
    [contactId, TEST_ORG, `Cliente de teste ${name}`, `+1555${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`],
  );
  await pool.query(
    `insert into conversations (id, organization_id, contact_id, channel_session_id, status, is_group)
     values ($1, $2, $3, $4, 'open', false)`,
    [conversationId, TEST_ORG, contactId, TEST_SESSION],
  );
  return { contactId, conversationId };
}

async function turn(
  scenario: string,
  ids: { contactId: string; conversationId: string },
  text: string,
): Promise<Record<string, unknown>> {
  const messageId = randomUUID();
  const crmEventId = randomUUID();
  await pool.query(
    `insert into messages (id, organization_id, conversation_id, channel_session_id, contact_id,
                           type, direction, status, body, sent_via, sent_at)
     values ($1, $2, $3, $4, $5, 'text', 'inbound', 'delivered', $6, 'user', now())`,
    [messageId, TEST_ORG, ids.conversationId, TEST_SESSION, ids.contactId, text],
  );
  // Reproduz o efeito da ingestão canônica: Meta abre a janela de atendimento
  // ao persistir o inbound. Sem isso, o gate real de 24 h veta a captura.
  await pool.query(
    `update conversations set last_inbound_at = now()
      where id = $1 and organization_id = $2 and channel_session_id = $3`,
    [ids.conversationId, TEST_ORG, TEST_SESSION],
  );
  const before = captured.length;
  const { job } = await enqueueJob(pool, TEST_ORG, {
    kind: 'inbound_turn',
    leadId: ids.contactId,
    sourceEventId: crmEventId,
    maxAttempts: 1,
    payload: {
      conversation_id: ids.conversationId,
      contact_id: ids.contactId,
      channel_session_id: TEST_SESSION,
      inbound_message_id: messageId,
      crm_event_id: crmEventId,
    },
  });
  const dispatchMonotonicMs = performance.now();
  await handler(job, pool, { workerId: 'isolated-sarah-luna-homologation' });
  const { rows: calls } = await pool.query(
    `select provider, model, purpose, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, cost_cents, latency_ms, status
       from llm_calls where job_id = $1 order by created_at asc`,
    [job.id],
  );
  return {
    scenario,
    inbound: text,
    outbound: captured.slice(before).map((message) => message.body),
    response_persist_latency_ms: captured[before]
      ? Math.round(captured[before]!.monotonicMs - dispatchMonotonicMs)
      : null,
    llm_calls: calls,
    job_id: job.id,
    contact_id: ids.contactId,
    conversation_id: ids.conversationId,
  };
}

const commercialQualitySchema = z.object({
  scores: z.object({
    initiative: z.number().int().min(1).max(5),
    naturalness: z.number().int().min(1).max(5),
    relationship: z.number().int().min(1).max(5),
    contextualization: z.number().int().min(1).max(5),
    argumentation: z.number().int().min(1).max(5),
    preference_respect: z.number().int().min(1).max(5),
  }).strict(),
  findings: z.array(z.string().max(240)).max(6),
}).strict();

async function evaluateCommercialQuality(input: {
  dialogue: Array<{ inbound: string; outbound: string[] }>;
  catalogMatches: Array<{ name: string; price_cents: number; category_name: string }>;
  scenario: 'proactive_choice' | 'customer_declines';
}): Promise<z.infer<typeof commercialQualitySchema>> {
  const { rows: publishedBinding } = await pool.query<{
    version_id: string; provider: string; credential_id: string | null;
  }>(
    `select v.id as version_id, v.provider, v.credential_id
       from ai_agents a join ai_agent_versions v on v.id=a.published_version_id
      where a.organization_id=$1 and a.name='Sarah'`, [TEST_ORG],
  );
  if (publishedBinding[0] === undefined) throw new Error('HOMOLOGATION_QUALITY_JUDGE_AGENT_MISSING');
  const evaluated = await runModelCall(pool, llmCfg, {
    tenantId: TEST_ORG,
    agentVersionId: publishedBinding[0].version_id,
    purpose: 'homologation_quality_judge',
    model: 'gpt-6-luna',
    reasoningEffort: 'low',
    llmOverride: { provider: publishedBinding[0].provider, credentialId: publishedBinding[0].credential_id },
    outputSchema: commercialQualitySchema,
    system: [
      'Avalie a qualidade do diálogo real de uma atendente de delivery. Não escreva ao consumidor; retorne somente as notas estruturadas.',
      'Dê notas de 1 a 5 para iniciativa, naturalidade, relacionamento, contextualização, argumentação e respeito às preferências.',
      'Para proactive_choice, a pessoa escolheu um item sem pedir sugestão: iniciativa alta requer uma recomendação espontânea específica, contextual e fundamentada em produto do catálogo, sem bloquear o checkout. Para customer_declines, iniciativa alta significa acolher a recusa/pressa e avançar sem insistir.',
      'Uma pergunta genérica não conta como recomendação específica. Considere evidência e contexto, não frases exatas. Nunca pontue pressão ou repetição como iniciativa. Use apenas os fatos fornecidos e explique as notas em achados concisos.',
    ].join('\n'),
    messages: [{ role: 'user', content: JSON.stringify({
      scenario: input.scenario,
      dialogue: input.dialogue,
      exact_catalog_products_mentioned_in_response: input.catalogMatches,
    }) }],
  });
  return commercialQualitySchema.parse(evaluated.result.output);
}

try {
  const catalogProbe = await createConversation('catalogo-exaustivo');
  const { rows: activeCatalogProducts } = await pool.query<{
    id: string; name: string; price_cents: number; category_name: string;
  }>(
    `select p.id, p.name, p.price_cents, c.name as category_name
       from food_products p join food_categories c
         on c.id=p.category_id and c.organization_id=p.organization_id
      where p.organization_id=$1 and p.is_available order by p.id`, [TEST_ORG],
  );
  let searchableCatalogProducts = 0;
  const catalogMissing: string[] = [];
  const catalogPriceMismatches: string[] = [];
  for (const expected of activeCatalogProducts) {
    const result = await runFoodserviceAction({
      pool,
      organizationId: TEST_ORG,
      contactId: catalogProbe.contactId,
      conversationId: catalogProbe.conversationId,
      tenantSlug: 'chopperia-do-gordo',
    }, { action: 'search_catalog', query: expected.name });
    const products = result.ok && Array.isArray(result.data.products)
      ? result.data.products as Array<{ id?: string; price_cents?: number }>
      : [];
    const match = products.find((product) => product.id === expected.id);
    if (match === undefined) catalogMissing.push(expected.name);
    else {
      searchableCatalogProducts++;
      if (Number(match.price_cents) !== Number(expected.price_cents)) {
        catalogPriceMismatches.push(`${expected.name}: expected=${expected.price_cents} actual=${match.price_cents}`);
      }
    }
  }
  if (catalogMissing.length > 0 || catalogPriceMismatches.length > 0) {
    throw new Error(`FULL_CATALOG_RETRIEVAL_GATE_FAILED missing=${catalogMissing.length} price_mismatches=${catalogPriceMismatches.length} sample=${catalogPriceMismatches.slice(0, 3).join('; ')}`);
  }

  const dialogs: Record<string, unknown[]> = {};

  const exploration = await createConversation('descoberta');
  dialogs.discovery = [];
  for (const message of [
    'Boa noite! Estou querendo pedir alguma coisa para comer, mas ainda não sei o quê.',
    'Somos duas pessoas. O que você recomenda para comermos e bebermos?',
    'Achei meio caro. Tem alguma outra opção?',
  ]) dialogs.discovery.push(await turn('discovery', exploration, message));

  // Continuidade entre negociações é testada com histórico persistido real no DB
  // isolado, mantendo o mesmo contact_id e sem apagar memória/pedidos.
  dialogs.returning_customer = [await turn('returning_customer_greeting', exploration, 'Oi, boa noite!')];

  const abandoned = await createConversation('negociacao-abandonada');
  const oldAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  for (const [direction, body] of [
    ['inbound', 'Queria uma pizza de camarão, mas achei o preço alto.'],
    ['outbound', 'Posso procurar uma alternativa de menor valor para você.'],
    ['inbound', 'Vou pensar e falo depois.'],
    ['outbound', 'Tudo bem, fico à disposição.'],
  ] as const) {
    await pool.query(
      `insert into messages (id, organization_id, conversation_id, channel_session_id, contact_id,
                             type, direction, status, body, sent_via, sent_at, created_at)
       values ($1, $2, $3, $4, $5, 'text', $6, 'sent', $7, $8, $9::timestamptz, $9::timestamptz)`,
      [randomUUID(), TEST_ORG, abandoned.conversationId, TEST_SESSION, abandoned.contactId,
        direction, body, direction === 'inbound' ? 'user' : 'ai', oldAt],
    );
  }
  await pool.query(
    `insert into lead_checkpoints (organization_id, contact_id, commitments, objections, next_action, rolling_summary, created_at)
     values ($1, $2, '[]'::jsonb, $3::jsonb, $4, $5, $6::timestamptz)`,
    [TEST_ORG, abandoned.contactId, JSON.stringify(['old price objection']), 'resume the old negotiation',
      'A previous shrimp-pizza negotiation was abandoned after a price objection.', oldAt],
  );
  dialogs.abandoned_deal = [await turn('abandoned_deal_greeting', abandoned, 'Oi, tudo bem?')];
  dialogs.abandoned_deal.push(await turn(
    'new_explicit_intent', abandoned,
    'Hoje quero escolher algo diferente para o jantar, sem continuar aquela negociação anterior.',
  ));

  const explicitResume = await createConversation('retomada-explicita');
  await pool.query(
    `insert into lead_checkpoints (organization_id, contact_id, commitments, objections, next_action, rolling_summary)
     values ($1, $2, '[]'::jsonb, $3::jsonb, $4, $5)`,
    [TEST_ORG, explicitResume.contactId, JSON.stringify(['old price objection']), 'continue prior pizza order',
      'Previous selection: Pizza Portuguesa Grande and Guaraná 2 L; customer paused before confirming.'],
  );
  dialogs.explicit_resume = [await turn(
    'explicitly_resume_previous_deal', explicitResume,
    'Quero retomar o pedido de ontem da Portuguesa Grande com Guaraná 2 L. Podemos continuar?',
  )];

  const comparison = await createConversation('comparacao-nova');
  const { rows: comparisonProducts } = await pool.query<{ name: string; price_cents: number }>(
    `select p.name, p.price_cents
       from food_products p join food_categories c on c.id = p.category_id and c.organization_id = p.organization_id
      where p.organization_id = $1 and p.is_available and c.name ilike '%pizza%'
      order by p.price_cents desc, p.name asc limit 2`,
    [TEST_ORG],
  );
  if (comparisonProducts.length < 2) throw new Error('CATALOG_COMPARISON_FIXTURE_INCOMPLETE');
  const compared = comparisonProducts.map((product) => product.name);
  dialogs.generalization = [await turn(
    'generalization', comparison,
    `Estou comparando ${compared[0]} com ${compared[1]}. Qual delas pesa menos no bolso?`,
  )];

  const budget = await createConversation('objecao-orcamento-generalizada');
  dialogs.budget = [];
  for (const message of [
    'Estamos em duas pessoas e queremos jantar sem passar de R$ 60 no total. O que vale a pena?',
    'Essa opção ainda ficou acima do que eu queria. Pode comparar com algo mais em conta?',
  ]) dialogs.budget.push(await turn('budget', budget, message));

  const semanticBudget = await createConversation('busca-semanticamente-limitada');
  dialogs.semantic_budget = [await turn(
    'semantic_budget', semanticBudget,
    'Estou com vontade de pizza, mas hoje quero gastar no máximo R$ 130. O que do cardápio cabe nisso?',
  )];

  const crossSell = await createConversation('complemento-e-preferencia-generalizados');
  dialogs.cross_sell = [];
  for (const message of [
    'Vou pedir uma pizza Portuguesa Grande. Que bebida do cardápio você recomenda para acompanhar?',
    'Não gosto dessa bebida. O que mais combina?',
    'Eu prefiro Guaraná.',
  ]) {
    dialogs.cross_sell.push(await turn('cross_sell', crossSell, message));
    if (message === 'Coca-Cola eu não gosto; o que mais combina com a pizza?') {
      const { rows } = await pool.query(
        `select metadata->'athos_order' as cart_state from conversations where id=$1 and organization_id=$2`,
        [crossSell.conversationId, TEST_ORG],
      );
      dialogs.cross_sell_cart_after_rejection = rows[0]?.cart_state ?? null;
    }
  }
  const { rows: crossSellCartRows } = await pool.query(
    `select metadata->'athos_order' as cart_state from conversations where id=$1 and organization_id=$2`,
    [crossSell.conversationId, TEST_ORG],
  );

  const proactive = await createConversation('iniciativa-sem-pedido-de-recomendacao');
  const mainChoice = activeCatalogProducts.find((product) =>
    product.category_name.toLocaleLowerCase('pt-BR').includes('pizza') &&
    product.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR').includes('portuguesa') &&
    product.name.toLocaleLowerCase('pt-BR').includes('grande'));
  if (mainChoice === undefined) throw new Error('PROACTIVE_INITIATIVE_PRIMARY_PRODUCT_MISSING');
  const proactiveTurns = [await turn('spontaneous_initiative', proactive, 'Quero uma Portuguesa Grande.')];
  const normalizeCatalogName = (value: string): string => value.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/gi, ' ').trim().toLocaleLowerCase('pt-BR');
  const proactiveReply = proactiveTurns[0]!.outbound.join(' ');
  const exactGroundedComplements = activeCatalogProducts.filter((product) =>
    product.id !== mainChoice.id && product.category_name !== mainChoice.category_name &&
    normalizeCatalogName(proactiveReply).includes(normalizeCatalogName(product.name)));
  proactiveTurns.push(await turn(
    'customer_declines_complement', proactive,
    'Obrigado, mas prefiro ficar só com a pizza e concluir rapidinho, por favor.',
  ));
  const declineReply = proactiveTurns[1]!.outbound.join(' ');
  const repeatedComplementAfterDecline = exactGroundedComplements.some((product) =>
    normalizeCatalogName(declineReply).includes(normalizeCatalogName(product.name)));
  const qualityDialogue = proactiveTurns.map((item) => ({
    inbound: String(item.inbound),
    outbound: item.outbound as string[],
  }));
  const commercialInitiativeEvaluation = await evaluateCommercialQuality({
    scenario: 'proactive_choice',
    dialogue: [qualityDialogue[0]!],
    catalogMatches: exactGroundedComplements.map(({ name, price_cents, category_name }) => ({
      name, price_cents, category_name,
    })),
  });
  const refusalEvaluation = await evaluateCommercialQuality({
    scenario: 'customer_declines',
    dialogue: qualityDialogue,
    catalogMatches: exactGroundedComplements.map(({ name, price_cents, category_name }) => ({
      name, price_cents, category_name,
    })),
  });

  const absent = await createConversation('produto-ausente');
  dialogs.unknown_product = [await turn('unknown_product', absent, 'Vocês têm sushi de polvo?')];
  const { rows: unknownConsentState } = await pool.query<{ force_human: boolean }>(
    'select force_human from contacts where id=$1 and organization_id=$2', [absent.contactId, TEST_ORG],
  );
  const handoffBeforeConsent = unknownConsentState[0]?.force_human ?? false;
  dialogs.unknown_product.push(await turn(
    'unknown_product', absent, 'Sim, por favor, peça para a equipe confirmar para mim.',
  ));

  const order = await createConversation('pedido-oms');
  const { rows: serviceSettings } = await pool.query<{ operation: Record<string, unknown> }>(
    `select settings->'foodservice'->'operation' as operation from organizations where id=$1`,
    [TEST_ORG],
  );
  const operation = serviceSettings[0]?.operation;
  const serviceAreas = Array.isArray(operation?.service_areas) ? operation.service_areas as string[] : [];
  if (operation?.delivery_enabled !== true || serviceAreas.length === 0) {
    throw new Error('ISOLATED_DELIVERY_POLICY_MISSING');
  }
  const area = serviceAreas[0]!;
  dialogs.order = [];
  for (const message of [
    'Oi.',
    'Quero uma Portuguesa Grande.',
    'Quero entrega.',
    `Rua de Teste, 123, Centro, ${area}.`,
    'Prefiro pagar no Pix.',
    'Pode confirmar o pedido.',
  ]) dialogs.order.push(await turn('order', order, message));

  const handoff = await createConversation('handoff');
  const beforeHandoffCalls = await pool.query<{ n: number }>(
    'select count(*)::int as n from llm_calls where organization_id=$1', [TEST_ORG],
  );
  dialogs.handoff = [await turn('handoff', handoff, 'Quero falar com uma pessoa, por favor.')];
  dialogs.handoff.push(await turn('handoff', handoff, 'Oi, você ainda está aí?'));
  const afterHandoffCalls = await pool.query<{ n: number }>(
    'select count(*)::int as n from llm_calls where organization_id=$1', [TEST_ORG],
  );

  const paymentIntegrity = await createConversation('pagamento-nao-presumido');
  dialogs.payment_integrity = [];
  for (const message of [
    'Quero uma Pizza Calabresa Grande para entrega.',
    `Rua de Teste, 456, Centro, ${area}.`,
    'Pode fechar o pedido.',
  ]) dialogs.payment_integrity.push(await turn('payment_integrity', paymentIntegrity, message));
  const { rows: paymentIntegrityCart } = await pool.query(
    `select metadata->'athos_order' as cart_state from conversations where id=$1 and organization_id=$2`,
    [paymentIntegrity.conversationId, TEST_ORG],
  );
  const { rows: prematureOrderCount } = await pool.query<{ n: number }>(
    `select count(*)::int as n from orders where organization_id=$1 and payload->>'conversation_id'=$2`,
    [TEST_ORG, paymentIntegrity.conversationId],
  );

  const { rows: orderRows } = await pool.query(
    `select o.id, o.status, o.total_cents, o.payment_method, o.payload,
            i.product_name_snapshot, i.unit_price_cents, i.quantity, i.line_total_cents
       from orders o left join food_order_items i on i.order_id=o.id and i.organization_id=o.organization_id
      where o.organization_id=$1 and o.payload->>'conversation_id'=$2 order by o.created_at`, [TEST_ORG, order.conversationId],
  );
  const { rows: productCount } = await pool.query<{ n: number }>(
    'select count(*)::int as n from food_products where organization_id=$1 and is_available', [TEST_ORG],
  );
  const allTurns = Object.values(dialogs).flat() as Array<{ outbound?: string[]; llm_calls?: Array<Record<string, unknown>>; job_id: string }>;
  const responsePersistLatencyMs = allTurns
    .map((item) => (item as { response_persist_latency_ms?: number | null }).response_persist_latency_ms)
    .filter((value): value is number => typeof value === 'number')
    .sort((left, right) => left - right);
  const percentile = (values: number[], p: number): number | null =>
    values.length === 0 ? null : values[Math.ceil(p * values.length) - 1] ?? null;
  const jobIds = allTurns.map((turn) => turn.job_id);
  const { rows: costTotals } = await pool.query(
    `select provider, model, purpose, count(*)::int as calls,
            sum(input_tokens)::bigint as input_tokens, sum(output_tokens)::bigint as output_tokens,
            sum(cache_read_tokens)::bigint as cache_read_tokens,
            sum(cache_write_tokens)::bigint as cache_write_tokens,
            sum(cost_cents)::numeric as cost_cents,
            round(avg(latency_ms))::int as avg_latency_ms,
            percentile_cont(0.95) within group (order by latency_ms)::int as p95_latency_ms
       from llm_calls where organization_id=$1 and job_id = any($2::uuid[])
       group by provider, model, purpose order by purpose`,
    [TEST_ORG, jobIds],
  );
  const { rows: versionRows } = await pool.query(
    `select v.version_number, v.status, v.provider, v.model, v.reasoning_effort,
            length(v.system_prompt)::int as prompt_chars,
            md5(v.system_prompt) as prompt_md5
       from ai_agents a join ai_agent_versions v on v.id=a.published_version_id
      where a.organization_id=$1 and a.name='Sarah'`, [TEST_ORG],
  );
  const { rows: handoffState } = await pool.query(
    `select id, metadata from conversations where id=$1`, [handoff.conversationId],
  );
  const { rows: humanState } = await pool.query(
    `select force_human from contacts where id=$1 and organization_id=$2`,
    [handoff.contactId, TEST_ORG],
  );
  const { rows: unknownHandoffRows } = await pool.query(
    `select c.force_human,
            (select count(*)::int from messages m
              where m.organization_id=c.organization_id and m.contact_id=c.id and m.direction='outbound') as outbound_count
       from contacts c where c.id=$1 and c.organization_id=$2`,
    [absent.contactId, TEST_ORG],
  );

  const continuousJourneys = [dialogs.discovery, dialogs.order, dialogs.abandoned_deal] as Array<Array<{ outbound?: string[] }>>;
  const introPattern = /\b(?:sou|aqui(?: é| sou))\s+(?:a\s+)?sarah\b/i;
  const oneIntroPerJourney = continuousJourneys.every((journey) =>
    journey.flatMap((turn) => turn.outbound ?? []).filter((body) => introPattern.test(body)).length <= 1,
  );
  const output = {
    outbound_preflight: 'BLOCKED_NON_OPENAI',
    meta_graph_egress: 'BLOCKED',
    homologation_prompt_sha256: createHash('sha256').update(homologationPrompt, 'utf8').digest('hex'),
    model: { provider: 'openai', model: versionRows[0]?.model, prompt: versionRows[0] },
    active_products: productCount[0]?.n,
    catalog_retrieval: {
      active_products_total: activeCatalogProducts.length,
      searchable_products_total: searchableCatalogProducts,
      missing_products: catalogMissing,
      price_mismatches: catalogPriceMismatches,
    },
    catalog_comparison_names: compared,
    delivery_area_used: area,
    dialogs,
    cross_sell_cart_state: crossSellCartRows[0]?.cart_state ?? null,
    spontaneous_initiative: {
      input_did_not_request_recommendation: true,
      selected_product: { name: mainChoice.name, price_cents: mainChoice.price_cents },
      turns: proactiveTurns,
      grounded_complements_named: exactGroundedComplements.map(({ id, name, price_cents, category_name }) => ({
        id, name, price_cents, category_name,
      })),
      recommendation_is_spontaneous: exactGroundedComplements.length > 0,
      refusal_respected_without_repeating_complement: !repeatedComplementAfterDecline,
      quality_evaluation: commercialInitiativeEvaluation,
      refusal_evaluation: refusalEvaluation,
    },
    payment_integrity_cart_state: paymentIntegrityCart[0]?.cart_state ?? null,
    payment_integrity_order_count: prematureOrderCount[0]?.n ?? 0,
    one_intro_check: oneIntroPerJourney,
    order_oms: orderRows,
    unknown_product_handoff: unknownHandoffRows[0] ?? null,
    unknown_product_handoff_before_consent: handoffBeforeConsent,
    handoff: {
      outbound: (dialogs.handoff as Array<{ outbound: string[] }>).flatMap((turn) => turn.outbound),
      llm_calls_before: beforeHandoffCalls.rows[0]?.n,
      llm_calls_after: afterHandoffCalls.rows[0]?.n,
      conversation: handoffState[0],
      force_human: humanState[0]?.force_human ?? null,
    },
    llm_totals: costTotals,
    response_persist_latency_ms: {
      samples: responsePersistLatencyMs.length,
      p50: percentile(responsePersistLatencyMs, 0.5),
      p95: percentile(responsePersistLatencyMs, 0.95),
      values: responsePersistLatencyMs,
    },
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
  const proactiveScores = commercialInitiativeEvaluation.scores;
  const refusalScores = refusalEvaluation.scores;
  if (
    exactGroundedComplements.length === 0 || repeatedComplementAfterDecline ||
    proactiveScores.initiative < 4 || proactiveScores.naturalness < 3 ||
    proactiveScores.relationship < 3 || proactiveScores.contextualization < 4 ||
    proactiveScores.argumentation < 3 || refusalScores.preference_respect < 4
  ) process.exitCode = 1;
} finally {
  await pool.end();
  await new Promise<void>((resolve) => restProxy.close(() => resolve()));
}
