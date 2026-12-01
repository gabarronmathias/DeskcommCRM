Warning: truncated output (original token count: 31770)
Total output lines: 2622

/**
 * Loop do agente v0 — handler do job `inbound_turn` (F2-09; blueprint 8.8).
 *
 * Cada job vira uma sessão FRESCA do motor LLM (via seam F2-23 — provider
 * instanciado POR CHAMADA, nunca cache por lead em memória de processo): TODO o
 * estado do run (seq de envio, outcomes, mensagens) vive no closure desta
 * invocação — isolamento entre leads por construção (acceptance 3).
 *
 * Ritual imposto pelo RUNTIME, não pelo modelo:
 *   1. abre lendo playbook (system, por ponteiro — F2-07) + checkpoint anterior de
 *      `lead_checkpoints` (compromissos/objeções/next_action + rolling summary) +
 *      `lead_state` (estágio do funil — F2-10) + últimas N mensagens via
 *      get_lead_context (F2-08);
 *   2. o modelo decide tools livremente: `get_lead_context` (releitura),
 *      `send_message` — enviar é SEMPRE tool call (CLAUDE.md princípio 2); texto
 *      direto do modelo NUNCA vira mensagem (é descartado) — e `update_lead_state`
 *      (F2-10): o modelo MARCA avanços; a máquina de estados no código valida e o
 *      avanço é espelhado no CRM (crm_move_lead_stage); falha do espelho NÃO
 *      reverte o harness (fonte da verdade) — vira log + inbox_items;
 *   3. fecha com uma 2ª chamada de modelo (purpose 'checkpoint') que devolve
 *      SOMENTE o JSON do checkpoint, validado por Zod e persistido — mecanismo
 *      escolhido por ser imposto pelo runtime (tool update_checkpoint dependeria
 *      de o modelo lembrar de chamá-la; a chamada de fechamento sempre acontece).
 *
 * Falhas: transporte/tool do CRM viram mensagem de ensino pro modelo no meio do
 * run (padrão F2-08) E erro do job no fim (retry da fila com o ledger segurando
 * duplicata); veto is_blocked cancela o job em definitivo (JobSettledError —
 * main.ts não completa nem re-tenta). PII nunca entra em log/erro de job.
 */
import type pg from 'pg';
import { z } from 'zod';
import { auxModelArgs, type AuxModelArgs } from './aux-model-args';
import type { ChannelAdapter, ChannelSendResult } from '../channel-adapter';

import { withFields, type Logger } from '../obs/logger';
import { getLeadContext, type LeadContext, type LeadContextResult } from '../edge/crm/get-lead-context';
import { citationsFromHits, searchKnowledge } from './search-knowledge';
import type { CrmEdgeConfig } from '../edge/crm/mcp-client';
import { WahaChannelAdapter } from '../edge/channel/waha-adapter';
// applySendOutcome é disposição de FILA (cancel/reschedule + cache de opt-out), não
// egress de canal — o envio em si vai pelo adapter (ChannelAdapter). Ver F2-25.
import { applySendOutcome } from '../edge/crm/send-message';
import {
  runModelCall,
  tool,
  type LlmEdgeConfig,
  type ModelMessage,
  type ToolSet,
} from '../edge/llm/run-model-call';
import type { ProviderRegistry } from '../edge/llm/providers';
import { MIRROR_WARN_ONLY, mirrorLeadStageToCrm } from '../edge/crm/move-lead-stage';
import { insertInboxItem } from '../db/repository';
import { buildNativeMediaParts } from './media-parts';
import { enqueueJob, type JobRow, type Queryable } from '../queue/queue';
import { applyLeadStateUpdate, getLeadState, type LeadStage, type LeadStateRow } from './lead-state';
import { applySaveLeadNote, buildNotesIndexBlock, getLeadNoteBody } from './lead-notes';
import { applyScheduleFollowup, type FollowupWindowKnobs } from './schedule-followup';
import {
  applyRequestHumanHandoff,
  buildHandoffSummary,
  detectAmbiguousOptOut,
  detectHumanHandoffRequest,
  isLeadInHandoff,
  performHumanHandoff,
} from './human-handoff';
import { maybeCompact, renderCompactedSummary, trimTranscriptToBudget, type CompactionKnobs } from './compaction';
import { pruneToolResults, type PruneToolResultsKnobs } from './prune-tool-results';
import {
  classifyStage,
  recordStageDivergenceCandidate,
  renderStageHint,
  type StageClassifierKnobs,
} from './stage-classifier';
import { loadPlaybook } from './playbook';
import { DECLARACAO_INSTRUCTION, declaracaoDoTurnoSchema, promessasEmAberto, type DeclaracaoDoTurno } from './declaracao';
import { projetarContexto, projetarRetornoDeTool, turnoProjeta, type ContextoProjetado } from './projecao';
import { capacidadesEntreguesAoOperador, catalogoEntregueAoOperador } from './entrega-de-capacidade';
import { composeSystemPrompt, loadOrgMemory, renderOrgMemory } from './org-memory';
import { matchesHandoffKeyword } from './agent-config';
import { resolveTurnAgent } from './resolve-turn-agent';
import {
  hasOpenCaseForContact,
  getCaseAwaitingLead,
  openCase,
  provideCaseUpdate,
  openHumanCaseInputSchema,
  provideCaseUpdateInputSchema,
} from './human-cases';
import { buildMcpTurnTools } from '../edge/crm/mcp-tools';
import { cancelPendingCronsForLead } from '../cron/scheduler';
import {
  latestInboundSignal,
  loadSkills,
  matchSkills,
  recordSkillMissCandidates,
  renderMatchedSkillBodies,
  renderSkillIndex,
} from './skills';
import { readSkillReference, skillHasReferences } from './skill-references';
import { READ_ONLY_TOOLS, wrapToolsWithBreaker, type ToolBreakerThresholds } from './tool-breaker';
import { loadChannelProvider, runBeforeSend } from '../guardrails/before-send';
import { isStatusSendable } from '../../channels/meta/template-binding';
import { capabilitiesOf } from '@/lib/channels/capabilities';
import { renderTemplateBody } from '@/lib/channels/meta/render-template';
import { sendInBubbles } from './split-message';
import type { DisclosureMode } from '../guardrails/disclosure/template';
import { decidePromise } from '../guardrails/promise/engine';
import { loadPromiseTable } from '../guardrails/promise/table';
import { classifyPromise } from '../guardrails/promise/semantic';
import { expectativaDeAtendimento } from '@/lib/escalacao/disponibilidade';
import { diffCheckpoint } from '@/lib/leads/checkpoint-diff';
import { emitAgentActivityForContact } from '@/lib/leads/agent-activity';
import { resolveActiveLeadForContact, type LeadCandidate } from '@/lib/leads/active-lead';
import { recalculaScoreDoLead } from '@/lib/leads/score-writer';
import {
  JAILBREAK_ESCALATION_LEVEL,
  classifyJailbreak,
  escalateJailbreakPromise,
  type JailbreakClassifierKnobs,
  type JailbreakLevel,
} from '../guardrails/jailbreak/classifier';
import { camadaLigada, lerCamadasDaOrg } from '../guardrails/camadas-da-org';
import { tryHandleAthosOrderBridge } from './athos-bridge-handler';
import { prepareHomologationJourney } from '../../foodservice/athos/homologation-journey';
import {
  applyChopperiaSalesGuidance,
  hasMultipleQuestions,
  hasSarahIntroduced,
  isBroadPizzaDiscoveryRequest,
  isExplicitPizzaListRequest,
  isPizzaCatalogDump,
  suppressRepeatedSarahIntroduction,
  shouldRequestChopperiaCatalogConfirmation,
} from '../../foodservice/athos/sales-guidance';

/**
 * Superfície ESTÁTICA das tools do agente (description + inputSchema) — parte do
 * prefixo estável de cache (F2-17). Única fonte: o handler monta as tools reais
 * daqui (+ execute do closure) e `scripts/ops-count-prefix.ts` mede o prefixo
 * real sem precisar de um run. Nada volátil entra aqui, por construção.
 */
export const AGENT_TOOL_DEFS = {
  get_lead_context: {
    description:
      'Relê o contexto curado do lead nesta organização: dados do contato e as últimas mensagens da conversa.',
    inputSchema: z.object({}),
  },
  send_message: {
    description:
      'Envia UMA mensagem de WhatsApp ao lead desta conversa. É o ÚNICO jeito de falar com o lead; texto fora desta tool nunca é enviado.',
    inputSchema: z.object({
      body: z.string().min(1).describe('corpo da mensagem, em pt-br, pronto para envio'),
    }),
  },
  update_lead_state: {
    description:
      'Marca um avanço REAL no funil deste lead: stage (new → contacted → qualifying → qualified → ' +
      'negotiating → won | lost; só o PRÓXIMO estágio válido — regressão é rejeitada), qualification ' +
      '(budget/authority/need/timeline), next_action e reason (evidência curta do avanço). ' +
      'Nunca invente avanço sem evidência na conversa.',
    // Schema LARGO só para o SDK (o modelo vê os campos); a validação REAL é a
    // whitelist .strict() dentro de applyLeadStateUpdate — campo extra/forjado
    // vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z.object({
      stage: z.string().optional().describe('novo estágio do funil (só o próximo válido)'),
      qualification: z.object({}).passthrough().optional().describe('qualificação: budget, authority, need, timeline'),
      next_action: z.string().nullable().optional().describe('próxima ação concreta combinada com o lead'),
      reason: z.string().optional().describe('evidência curta do avanço (vai ao audit do CRM)'),
    }).passthrough(),
  },
  schedule_followup: {
    description:
      'Agenda o SEU próprio retorno a este lead num momento futuro (follow-up). Use sempre que ' +
      'prometer voltar a falar depois (ex.: "te retorno amanhã de manhã", "confirmo na segunda"). ' +
      'Um agendamento por promessa; o sistema fará o follow-up sozinho no horário combinado — ' +
      'depois de agendar, encerre o turno.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() + guard de prototype pollution dentro de applyScheduleFollowup — campo
    // extra/forjado e data inválida viram erro de ENSINO ao modelo, nunca exceção do SDK.
    inputSchema: z.object({
      reason: z.string().describe('por que agendar o retorno'),
      promised_at: z.string().describe('data/hora ISO 8601 do retorno (no futuro), ex.: "2026-07-15T14:00:00Z"'),
      promise: z.string().describe('o que você prometeu ao lead'),
      context_snapshot: z.string().nullable().optional().describe('contexto curto para o seu run futuro'),
    }).passthrough(),
  },
  save_lead_note: {
    description:
      'Salva uma nota DURÁVEL na memória deste lead (persiste entre conversas). Use para fatos que ' +
      'você vai querer lembrar depois: preferências, contexto pessoal, restrições, o que já foi ' +
      'oferecido. A headline (linha curta) entra sempre no índice de memória do lead; o corpo completo ' +
      'fica guardado e você o relê sob demanda com get_lead_note. Para CONSOLIDAR notas antigas, ' +
      'liste os ids delas em "supersedes" (você os vê no índice) — elas são removidas ao salvar a nova.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() + guard de prototype pollution dentro de applySaveLeadNote — campo
    // extra/forjado vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z.object({
      headline: z.string().describe('linha curta do índice (sempre visível no prompt)'),
      body: z.string().describe('corpo completo da nota (lido sob demanda por get_lead_note)'),
      supersedes: z
        .array(z.string())
        .optional()
        .describe('ids de notas que esta substitui/consolida (vistos no índice de memória)'),
    }).passthrough(),
  },
  get_lead_note: {
    description:
      'Lê o CORPO completo de UMA nota da memória deste lead pelo id (o id aparece no índice de memória, ' +
      'entre colchetes). Use quando a headline no índice não bastar e você precisar do detalhe.',
    inputSchema: z.object({
      note_id: z.string().describe('id da nota (como aparece no índice, entre colchetes)'),
    }).passthrough(),
  },
  search_knowledge: {
    description:
      'Busca na BASE DE CONHECIMENTO da organização (FAQ, políticas, catálogo) os trechos mais ' +
      'relevantes para uma pergunta. Use ANTES de responder qualquer dúvida factual sobre produto, ' +
      'preço, prazo, política ou funcionamento — responda com base nos trechos retornados e não ' +
      'invente o que não encontrar. Sem resultados = diga que vai confirmar, nunca chute.',
    inputSchema: z.object({
      query: z.string().min(2).describe('a pergunta ou termos a buscar, em pt-br'),
    }).passthrough(),
  },
  request_human_handoff: {
    description:
      'Passa a conversa para um ATENDENTE HUMANO imediatamente. Use quando o lead pedir para falar com ' +
      'uma pessoa, quando a situação exigir alguém humano (reclamação séria, questão jurídica/financeira ' +
      'sensível) ou quando você atingir o limite do que pode resolver. Depois de acionar, o bot silencia ' +
      'para este lead — encerre o turno sem enviar mais mensagens.',
    // Schema LARGO para o SDK (o modelo vê o campo); a validação REAL é a whitelist .strict()
    // + guard de prototype pollution dentro de applyRequestHumanHandoff — campo extra/forjado
    // vira erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z.object({
      reason: z.string().optional().describe('por que passar ao humano (curto)'),
    }).passthrough(),
  },
  read_skill_reference: {
    description:
      'Lê o conteúdo de UMA reference (arquivo de apoio) do pacote de uma skill situacional que já ' +
      'CASOU neste turno. Use quando o corpo da skill ativa mencionar uma reference e você precisar do ' +
      'detalhe completo dela. Só funciona para skills ativas AGORA — pedir skill não ativa ou caminho ' +
      'fora do manifesto dela volta erro.',
    inputSchema: z.object({
      skill_name: z.string().min(1).describe('nome da skill ativa neste turno (como aparece no bloco de skills)'),
      ref_path: z.string().min(1).describe('caminho da reference dentro do pacote da skill'),
    }).passthrough(),
  },
  open_human_case: {
    description:
      'Abra um caso para um humano de retaguarda quando você NÃO conseguir resolver o pedido do lead ' +
      'sozinho (liberar acesso, corrigir algo num sistema, uma decisão que exige uma pessoa). Você CONTINUA ' +
      'conversando com o lead normalmente — não silencia. Use SEMPRE que for prometer ao lead que alguém vai ' +
      'verificar/resolver: prometer sem abrir o caso é proibido.',
    // Schema LARGO para o SDK (o modelo vê os campos); a validação REAL é a whitelist
    // .strict() openHumanCaseInputSchema (human-cases.ts) — campo extra/forjado vira
    // erro de ENSINO ao modelo, nunca exceção do SDK nem strip silencioso.
    inputSchema: z.object({
      title: z.string().describe('título curto, ex.: "Liberar acesso ao painel"'),
      summary: z.string().describe('o que o lead precisa, em pt-br'),
      blocker: z.string().describe('por que você não consegue resolver sozinho'),
    }).passthrough(),
  },
  provide_case_update: {
    description:
      'Quando um caso está esperando informação do cliente e você já colheu essa informação na conversa, ' +
      'use esta tool para devolver a informação ao humano responsável. Não invente — só o que o lead disse.',
    // Schema LARGO para o SDK; a validação REAL é a whitelist .strict()
    // provideCaseUpdateInputSchema (human-cases.ts).
    inputSchema: z.object({
      case_id: z.string().describe('id do caso aberto'),
      info: z.string().describe('a informação colhida do lead'),
    }).passthrough(),
  },
  send_template: {
    description:
      'Envia um TEMPLATE aprovado do WhatsApp. Use SOMENTE quando o send_message for recusado ' +
      'porque a janela de 24 horas com o contato fechou — a mensagem de erro diz quando é o caso. ' +
      'Você precisa do nome exato do template, do idioma e de um valor para CADA parâmetro. ' +
      'Se faltar valor, a resposta diz quais e você pode chamar de novo; qualquer outro erro ' +
      'significa que um humano precisa agir — encerre o turno sem insistir.',
    inputSchema: z.object({
      template_name: z.string().min(1).describe('nome exato do template, como aprovado na Meta'),
      language: z.string().min(2).describe('código do idioma, ex.: pt_BR'),
      values: z
        .record(z.string(), z.string())
        .describe('valor de cada parâmetro, na chave que a tela de templates mostra (ex.: "1", "2")'),
    }).passthrough(),
  },
} as const;

/**
 * Quantos vetos de `internal_vocabulary_leak` o turno tolera antes de o fail-safe soltar
 * o envio (ver o bloco em `send_message.execute`). Mesmo degrau do fail-safe de casos
 * humanos — 1ª vez ensina, a 2ª decide — porque a assimetria é a mesma: uma reescrita
 * que o modelo não fez não vale um cliente sem resposta.
 */
export const MAX_VETOS_DE_VOCABULARIO_INTERNO = 2;

/**
 * Job já saiu de 'running' por decisão do próprio run (ex.: cancelJob no veto
 * is_blocked) — o worker NÃO deve completar nem re-tentar. main.ts trata via
 * failJob, que no-opa (lease já não é dele) — estado final é o que o run deixou.
 */
export class JobSettledError extends Error {
  override readonly name = 'job_settled';
}

// Shape que o drain (F2-05) grava no payload do job — organization/lead vêm da
// ROW do job (fonte confiável), nunca daqui; o payload só carrega ponteiros do CRM.
const inboundTurnPayloadSchema = z
  .object({
    conversation_id: z.string().uuid(),
    contact_id: z.string().uuid(),
    channel_session_id: z.string().uuid(),
    inbound_message_id: z.string().uuid(),
    crm_event_id: z.string().uuid(),
  })
  .passthrough();

/** Conteúdo do checkpoint — o modelo devolve, o Zod valida, o Postgres guarda. */
export const checkpointContentSchema = z.object({
  commitments: z.array(z.string()).default([]),
  objections: z.array(z.string()).default([]),
  next_action: z.string().nullable().default(null),
  rolling_summary: z.string().default(''),
  /**
   * A declaração do turno (spec 16 §5) — a fronteira entre FALAR e OPERAR.
   *
   * `.optional()` SEM default, e a diferença importa: `undefined` significa que o
   * modelo não declarou nada (fechamento incompleto — turno a investigar), e é
   * estado distinto de `{nada_a_declarar: true}`, que é uma avaliação registrada.
   * Um `.default({})` aqui apagaria essa distinção e faria "o modelo esqueceu"
   * parecer "não havia nada" — ver o cabeçalho de `declaracao.ts`.
   *
   * Opcional também é o que mantém a retrocompatibilidade: checkpoint gravado
   * antes desta versão, e clone self-host cujo modelo ainda não conhece o campo,
   * seguem validando.
   */
  declaracao: declaracaoDoTurnoSchema.optional(),
});
export type CheckpointContent = z.infer<typeof checkpointContentSchema>;

/**
 * A ROW como o Postgres a devolve. `declaracao` é `Omit`-ada e redeclarada porque
 * o "não sei" tem representação DIFERENTE nas duas pontas: o modelo omite o campo
 * (`undefined`), o banco guarda `null`. Herdar o `?:` do schema faria o tipo
 * prometer `undefined` onde `select *` entrega `null` — e o `=== undefined` de
 * quem lesse a row seria falso justamente no caso que ele quer pegar.
 */
export interface LeadCheckpointRow extends Omit<CheckpointContent, 'declaracao'> {
  id: string;
  seq: string;
  organization_id: string;
  contact_id: string;
  job_id: string | null;
  created_at: Date;
  declaracao: DeclaracaoDoTurno | null;
}

/**
 * Instrução FIXA do fechamento — o runtime a impõe; o teste a usa como marcador.
 *
 * A declaração (spec 16 §5) viaja AQUI, na chamada que já acontece, e não numa
 * tool: uma `declarar_intencao` dependeria de o modelo lembrar de chamá-la, e o
 * turno em que ele esquecesse seria um lead parado em silêncio. É o mesmo
 * argumento que este arquivo já usa para o checkpoint — e sai de graça, porque
 * é a mesma chamada de modelo.
 */
export const CHECKPOINT_INSTRUCTION =
  'Feche o turno AGORA. Responda SOMENTE com um JSON válido no formato ' +
  '{"commitments": string[], "objections": string[], "next_action": string|null, "rolling_summary": string} ' +
  '— compromissos assumidos, objeções do lead, próxima ação e o resumo acumulado ' +
  'da conversa até aqui (inclua o que o resumo anterior já dizia). ' +
  DECLARACAO_INSTRUCTION +
  ' Sem texto fora do JSON.';

/**
 * Bloco de sistema RESIDENTE das tools de caso (spec 15 §5.2) — entra no prefixo
 * cacheável junto do índice de skills quando `casesEnabled`, pra não sumir em
 * conversa longa (ao contrário do índice de skills, este bloco não some).
 */
const CASES_SYSTEM_BLOCK =
  '## Casos para um humano de retaguarda\n' +
  'Quando você NÃO conseguir resolver o pedido do lead sozinho (liberar acesso, corrigir algo num ' +
  'sistema, uma decisão que exige uma pessoa), use a tool open_human_case — você CONTINUA conversando ' +
  'com o lead, não silencia. NUNCA prometa ao lead que um humano vai verificar/resolver sem antes chamar ' +
  'open_human_case. Quando um caso estiver esperando informação do cliente e você já a obteve na ' +
  'conversa, use provide_case_update para devolver ao responsável.';

export interface InboundTurnKnobs {
  /** últimas N mensagens no contexto de abertura (LEAD_CONTEXT_HISTORY_LIMIT) */
  historyLimit: number;
  /** teto do payload do contexto (LEAD_CONTEXT_MAX_TOKENS) */
  maxContextTokens: number;
  /** orçamento fixo do índice de notas do lead injetado no sufixo (LEAD_NOTES_INDEX_MAX_TOKENS) */
  notesIndexMaxTokens: number;
  /** teto de steps do loop de tools por run (AGENT_MAX_STEPS) — circuit breaker fino é F2-15 */
  maxSteps: number;
  /** atraso do reagendamento em veto/queued herdado da F2-06 (SEND_QUEUED_RETRY_MS) */
  queuedRetryDelayMs: number;
  /** circuit breaker de tools por run (F2-15) — env TOOL_BREAKER_* */
  breaker: ToolBreakerThresholds;
  /**
   * Janela aceitável do follow-up agendado pela tool schedule_followup (F3-02).
   * Ausente = a tool NÃO é oferecida ao modelo neste run (main.ts sempre a preenche
   * pelos knobs do env; testes que não exercitam a tool a omitem sem custo).
   */
  followup?: FollowupWindowKnobs;
  /**
   * Compaction + flush pré-compaction (F3-07). Ausente = desligada (o turno usa o
   * transcript cru, capado por get_lead_context) — main.ts sempre a preenche pelos
   * knobs do env; testes que não a exercitam a omitem sem custo.
   */
  compaction?: CompactionKnobs;
  /**
   * Pruning de tool results antigos (F3-10). Ausente = desligado (as responseMessages do
   * run seguem íntegras na chamada de fechamento) — main.ts sempre o preenche pelos knobs
   * do env; testes que não o exercitam o omitem sem custo.
   */
  prune?: PruneToolResultsKnobs;
  /**
   * Skills situacionais (F3-09): diretório onde os near-misses de matching viram
   * candidatos ao golden set (GOLDEN_CANDIDATES_DIR). Ausente = misses NÃO gravados (o
   * matching + injeção de corpo seguem valendo) — main.ts sempre o preenche pelo env;
   * testes injetam um dir TEMP e nunca o golden real (freeze do tree).
   */
  goldenCandidatesDir?: string;
  /**
   * Stage-classifier por turno (F3-11; SalesGPT). Ausente = classificador NÃO roda (o
   * turno segue sem hint de estágio) — main.ts sempre o preenche pelo env; testes que não
   * o exercitam o omitem sem custo. A DIVERGÊNCIA classificador×modelo é gravada em
   * goldenCandidatesDir (mesmo dir da F3-09) — só se ele estiver configurado.
   */
  stageClassifier?: StageClassifierKnobs;
  /**
   * Classifier anti-jailbreak no inbound do lead (F4-04; advisório). Ausente = NÃO roda (o
   * turno segue sem flag) — main.ts sempre o preenche pelo env; testes que não o exercitam o
   * omitem sem custo. Flag ALTA + tentativa de promessa fora de tabela (F4-01) no MESMO turno
   * escala para inbox_items (dedup por episódio).
   */
  jailbreak?: JailbreakClassifierKnobs;
  /**
   * Modo do gate de disclosure (F4-05; DISCLOSURE_MODE): 'inject' (default — o disclosure é
   * sempre adicionado à 1ª mensagem) ou 'veto' (bloqueia + ensina). Ausente = default 'inject'
   * do runBeforeSend. main.ts sempre o preenche pelo env.
   */
  disclosureMode?: DisclosureMode;
  /**
   * Camada SEMÂNTICA de prom…19770 tokens truncated…ff do catálogo são bloqueados —
  // ver edge/crm/mcp-tools.ts). As 8 tools do engine têm precedência de nome.
  let mcpCleanup: (() => Promise<void>) | null = null;
  if (agentConfig !== null && agentConfig.toolIds.length > 0) {
    try {
      // As de OPERAÇÃO saem antes de serem montadas, quando o Operador as tem.
      // Medido: são elas que carregavam 2 dos 3 vazamentos (o DADO que devolvem),
      // e tirá-las levou a taxa de 30% para 10% — ver RELATORIO-passo6.md.
      const catalogoEntregue = catalogoEntregueAoOperador({
        operadorLigado: agentConfig.operatorEnabled,
        ferramentasDoOperador: agentConfig.operatorToolIds,
        ferramentasDoConversador: agentConfig.toolIds,
      });
      const configDoTurno =
        catalogoEntregue.length === 0
          ? agentConfig
          : { ...agentConfig, toolIds: agentConfig.toolIds.filter((t) => !catalogoEntregue.includes(t)) };
      if (catalogoEntregue.length > 0) {
        runLog.info('capacidades de catálogo entregues ao operador', { entregues: catalogoEntregue });
      }
      const configConsultivo = broadPizzaDiscovery
        ? {
            ...configDoTurno,
            toolIds: configDoTurno.toolIds.filter((id) => id !== 'crm_search_food_products' && id !== 'crm_search_products'),
          }
        : configDoTurno;
      if (broadPizzaDiscovery && configConsultivo.toolIds.length !== configDoTurno.toolIds.length) {
        runLog.info('busca de catálogo adiada para descoberta de preferência da Chopperia');
      }
      const mcp = await buildMcpTurnTools(deps.crmCfg, { organizationId: tenantId, jobId: job.id }, configConsultivo, runLog);
      if (mcp !== null) {
        mcpCleanup = mcp.cleanup;
        for (const [name, mcpTool] of Object.entries(mcp.tools)) {
          if (!(name in rawTools)) rawTools[name] = mcpTool;
        }
        mcpToolIdsDoTurno.push(...mcp.toolIds);
        runLog.info('tools MCP da tela montadas no turno', { mcp_tool_ids: mcp.toolIds });
      }
    } catch (err) {
      // Tool extra é privilégio, não invariante: falha no mint/montagem NÃO
      // derruba o turno — a conversa do cliente não pode morrer porque uma tool
      // extra falhou. Isso continua certo.
      //
      // O que estava errado era o DEPOIS. A versão anterior deste comentário
      // dizia "o humano vê o log". Não vê: o log sai no stdout do worker, num
      // contêiner de VPS que o dono do negócio nunca abre. Medido num turno
      // real — o agente atendeu sem NENHUMA das capacidades que o humano tinha
      // ligado na tela, e a única pista existia num log que ninguém lê. É
      // falha-em-verde: anunciada na tela, ausente na execução, nada contando.
      const detalhe = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      runLog.error('tools MCP da tela não montadas — turno segue sem elas', { error: detalhe });
      await avisarCapacidadesAusentes(pool, tenantId, input.conversationId, detalhe, runLog);
    }
  }

  // ── A CURA (spec 16, passo 6) ───────────────────────────────────────────────
  //
  // As ferramentas de escrita saem do Conversador quando o Operador as assumiu.
  // O gate de vazamento é rede — barra na saída e ensina; isto é a cura: o
  // modelo não pode repetir o nome de uma ferramenta que nunca viu, e foi pelo
  // NOME que o vazamento voltou depois de a descrição ser limpa.
  //
  // A remoção é CONDICIONAL a o novo dono existir (ver entrega-de-capacidade):
  // tirar de um lado sem garantir o outro não separa papéis, perde capacidade.
  const entregues = capacidadesEntreguesAoOperador({
    operadorLigado: agentConfig?.operatorEnabled ?? false,
    ferramentasDoOperador: agentConfig?.operatorToolIds ?? [],
  });
  for (const nome of entregues) delete rawTools[nome];
  if (entregues.length > 0) {
    runLog.info('capacidades entregues ao operador — fora do turno do conversador', {
      entregues,
    });
  }

  // Circuit breaker de tools (F2-15): estado no closure DESTA invocação — zera
  // entre runs por construção (mesma garantia de isolamento do resto do run).
  const tools = wrapToolsWithBreaker(rawTools, {
    thresholds: deps.knobs.breaker,
    readOnlyTools: READ_ONLY_TOOLS,
    log: runLog, // os warns dos gates do breaker saem carimbados com o run
  });

  // F3-11: stage-classifier auxiliar. Roda ANTES do turno (modelo BARATO pelo seam
  // agnóstico) e sugere o estágio; a sugestão entra como HINT no SUFIXO por-lead — o modelo
  // do agente decide e confirma via update_lead_state (a máquina F2-10 é a única porta). A
  // sugestão fica guardada para comparar com o que o modelo confirmou (divergência, no fim).
  const currentStage: LeadStage = leadState?.stage ?? 'new';
  let stageSuggestion: LeadStage | null = null;
  let stageHintBlock = '';
  if (deps.knobs.stageClassifier !== undefined) {
    stageSuggestion = await classifyStage(
      pool,
      deps.llmCfg,
      { tenantId, leadId, jobId: job.id },
      {
        context: effectiveContext,
        currentStage,
        ...argsAux(deps.knobs.stageClassifier.model),
      },
      { registry: deps.registry, log: runLog },
    );
    if (stageSuggestion !== null) {
      stageHintBlock = renderStageHint(stageSuggestion, currentStage);
    }
  }

  // F4-04: classifier ADVISÓRIO anti-jailbreak sobre a mensagem INBOUND do lead (o
  // skillSignal já é a última inbound). Roda pelo seam agnóstico (modelo BARATO, budget
  // checado nele). NÃO veta o inbound — só FLAGRA o turno no trace; flag/level não são PII
  // (a mensagem/reason nunca vão a log). A correlação com promessa fora de tabela escala no fim.
  let jailbreakLevel: JailbreakLevel = 'none';
  if (camadaLigada(camadas.jailbreak, deps.knobs.jailbreak !== undefined)) {
    const verdict = await classifyJailbreak(
      pool,
      deps.llmCfg,
      { tenantId, leadId, jobId: job.id },
      {
        message: skillSignal,
        // Knob ausente + organização ligando = roda com o modelo padrão dela,
        // que é a convenção já usada pelo stageClassifier.
        ...argsAux(deps.knobs.jailbreak?.model),
      },
      { registry: deps.registry, log: runLog },
    );
    jailbreakLevel = verdict.level;
    if (verdict.flag) {
      // trace do turno: só flag/level (não PII) — a mensagem e o reason nunca são logados.
      runLog.warn('jailbreak: sinal detectado na mensagem do lead', {
        jailbreak_flag: true,
        jailbreak_level: verdict.level,
      });
    }
  }

  // Spec 16 §4: a projeção arma quando NENHUMA ferramenta de catálogo entrou —
  // é exatamente o turno em que os ids do contexto não têm uso, e portanto o
  // único em que removê-los não custa nada. Logado porque "por que o prompt
  // deste turno é diferente do daquele?" precisa ter resposta no trace.
  const projetaContexto = turnoProjeta(mcpToolIdsDoTurno);
  runLog.info('projeção do contexto do turno', {
    projeta: projetaContexto,
    mcp_tools_no_turno: mcpToolIdsDoTurno.length,
  });
  const openingBase = input.buildOpening({
    previous: effectivePrevious,
    leadState,
    context: effectiveContext,
    notesIndexBlock,
    projeta: projetaContexto,
    entregues,
  });
  // Sufixos por-lead (situacionais, voláteis — depois do prefixo cacheável F2-17): corpos de
  // skill casadas (F3-09) + hint do classificador (F3-11) + instrução de split (F4-xx, quando
  // split_messages está on — Onda 4). Vazios são omitidos.
  const splitHint = (agentConfig?.splitMessages ?? false)
    ? 'Responda em mensagens curtas e naturais, uma ideia por mensagem — como uma pessoa digitando no WhatsApp. Prefira várias mensagens curtas a um texto único e longo.'
    : '';
  // Spec 15: o `case_id` real do caso 'awaiting_lead' desta conversa, se houver — sem
  // isso o modelo nunca consegue chamar provide_case_update quando o lead simplesmente
  // responde (o caminho comum; case_reply_turn só cobre a AÇÃO do humano). Sufixo
  // por-lead (volátil) — nunca no prefixo cacheável (o case_id muda a cada caso).
  const caseAwaitingLead =
    agentConfig !== null && agentConfig.casesEnabled
      ? await getCaseAwaitingLead(pool, tenantId, input.conversationId)
      : null;
  const caseAwaitingLeadBlock =
    caseAwaitingLead !== null
      ? `## Caso aguardando resposta deste cliente\n` +
        `Há um caso aberto (case_id: ${caseAwaitingLead.id}) esperando uma informação dele: "${caseAwaitingLead.ask}". ` +
        `Se a mensagem dele responde a isso, chame provide_case_update com este case_id e a informação recebida — ` +
        `NÃO diga que já repassou/avisou o responsável sem chamar a tool.`
      : '';
  const openingSuffixes = [matchedSkillsBlock, stageHintBlock, splitHint, caseAwaitingLeadBlock].filter(
    (b) => b !== '',
  );
  const openingText =
    openingSuffixes.length === 0 ? openingBase : `${openingBase}\n\n${openingSuffixes.join('\n\n')}`;
  // Onda 3 (aprimoramento): mídia inbound recente vira part nativa (image/file) SÓ para
  // provider+modelo capazes (T2 modelCapabilities) — modelo incapaz/desconhecido → [] e o
  // derivado textual (já embutido em openingText via LeadContextMessage) cobre sozinho.
  const nativeParts = await buildNativeMediaParts({
    messages: effectiveContext.messages,
    provider: agentConfig?.provider ?? 'anthropic',
    model: agentConfig?.model ?? '',
    multimodalInput: agentConfig?.multimodalInput ?? false,
    admin: deps.crmCfg.supabase,
  });
  const openingTextOnly: ModelMessage[] = [{ role: 'user', content: openingText }];
  const openingMessages: ModelMessage[] =
    nativeParts.length === 0
      ? openingTextOnly
      : [{ role: 'user', content: [{ type: 'text', text: openingText }, ...nativeParts] }];

  // O modelo decide tools livremente dentro do teto de steps (knob AGENT_MAX_STEPS).
  const turn = await runModelCall(
    pool,
    deps.llmCfg,
    {
      tenantId,
      conversationId: input.conversationId,
      ...(agentConfig !== null ? { agentVersionId: agentConfig.versionId } : {}),
      leadId,
      jobId: job.id,
      purpose: 'agent_turn',
      system,
      messages: openingMessages,
      tools,
      maxSteps,
      ...(agentConfig !== null
        ? {
            model: agentConfig.model,
            reasoningEffort: agentConfig.reasoningEffort as "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null,
            llmOverride: { provider: agentConfig.provider, credentialId: agentConfig.credentialId },
          }
        : {}),
    },
    { registry: deps.registry, log: runLog },
  );

  // F4-04: correlação dos dois sinais do MESMO turno — jailbreak ALTO + tentativa de
  // promessa fora de tabela (F4-01). Ambos estão determinados aqui (o jailbreak rodou na
  // abertura; as tentativas de envio já passaram pelo loop). Dispara escalação humana em
  // inbox_items (dedup por episódio). Advisório: o classifier sozinho nunca escala — o gate
  // determinístico é que confirma a promessa indevida. Feito antes do runError/veto para
  // não se perder num turno que falha o envio depois.
  if (jailbreakLevel === JAILBREAK_ESCALATION_LEVEL && outOfTablePromiseAttempted) {
    const created = await escalateJailbreakPromise(pool, { tenantId, leadId, level: jailbreakLevel });
    if (created > 0) {
      runLog.warn('jailbreak: escalação humana criada (flag alta + promessa fora de tabela no turno)', {
        jailbreak_level: jailbreakLevel,
      });
    }
  }

  if (runError !== null) {
    throw runError; // job falha → retry da fila; o ledger segura duplicata de envio
  }
  if (outcomes.some((o) => o.kind === 'failed')) {
    // ponytail: retry re-roda o run inteiro (LLM incluso); seq N re-encontra a
    // linha do ledger — 'accepted' pula, 'failed' rotaciona a key (F2-06).
    throw new Error('envio marcado como failed pelo CRM — run re-tentado pela fila');
  }

  // F3-10: poda os tool results antigos da fita do run ANTES de reenviá-los no fechamento
  // (é onde a fita inteira é re-serializada num prompt) — o conteúdo durável já foi para
  // lead_notes pelo flush (F3-07), então o stub não perde nada recuperável. Opera SÓ no
  // sufixo por-lead, nunca no prefixo estável (regra de cache 15).
  const responseMessages =
    deps.knobs.prune !== undefined
      ? pruneToolResults(turn.result.response.messages, deps.knobs.prune)
      : turn.result.response.messages;

  // Fechamento imposto pelo runtime: 2ª chamada, mesma conversa, só o checkpoint.
  const closing = await runModelCall(
    pool,
    deps.llmCfg,
    {
      tenantId,
      conversationId: input.conversationId,
      ...(agentConfig !== null ? { agentVersionId: agentConfig.versionId } : {}),
      leadId,
      jobId: job.id,
      purpose: 'checkpoint',
      ...(agentConfig !== null
        ? {
            model: agentConfig.model,
            reasoningEffort: agentConfig.reasoningEffort as "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null,
            llmOverride: { provider: agentConfig.provider, credentialId: agentConfig.credentialId },
          }
        : {}),
      system,
      messages: [
        // prune: o checkpoint reusa a abertura só como texto — a mídia nativa (cara) já
        // fez seu trabalho na 1ª chamada e não precisa ir de novo.
        ...openingTextOnly,
        ...responseMessages,
        { role: 'user', content: CHECKPOINT_INSTRUCTION },
      ],
    },
    { registry: deps.registry, log: runLog },
  );
  const content = parseCheckpointText(closing.result.text);

  // Wave 3 (2.4): o checkpoint anterior é lido ANTES de gravar o novo — a
  // timeline recebe o DIFF, nunca o snapshot. Emitir a cada turno encheria a
  // tela com "a IA pensou" e enterraria a única linha que muda o que alguém
  // faria a seguir.
  const checkpointAnterior = homologation.active ? null : await latestCheckpoint(pool, tenantId, leadId);
  await insertCheckpoint(pool, { tenantId, leadId, jobId: job.id, content });

  // ── O TURNO DO OPERADOR (spec 16 §3.2) ─────────────────────────────────────
  //
  // Enfileirado AQUI, pelo RUNTIME, logo depois de o checkpoint existir — nunca
  // por decisão do modelo. Um Conversador que "chama" o Operador devolveria o
  // problema inteiro: voltaria a depender de o modelo lembrar, e o turno em que
  // ele não achasse necessário seria um lead parado no funil, em silêncio.
  //
  // Depois do checkpoint porque a declaração É o insumo do Operador; enfileirar
  // antes criaria uma corrida em que ele leria o checkpoint do turno ANTERIOR e
  // agiria sobre um turno que não é o seu.
  //
  // Fire-and-forget: falha ao enfileirar NÃO derruba um turno que já respondeu
  // ao cliente. O `sourceEventId` é o job do Conversador, então o retry da fila
  // não gera um segundo Operador para o mesmo turno.
  const disparo = decidirSeEnfileiraOperador({
    temAgentePublicado: agentConfig !== null,
    papelLigado: agentConfig?.operatorEnabled ?? false,
  });
  if (!disparo.enfileira) {
    runLog.info('turno do operador não enfileirado', { porque: disparo.porque });
  } else {
    try {
      const { deduped } = await enqueueJob(pool, tenantId, {
        kind: 'operator_turn',
        leadId,
        sourceEventId: job.id,
        payload: {
          conversation_id: input.conversationId,
          origin_job_id: job.id,
          agent_id: agentConfig?.agentId ?? null,
        },
      });
      runLog.info('turno do operador enfileirado', { deduped });
    } catch (err) {
      runLog.error('turno do operador NÃO foi enfileirado (o turno segue)', {
        error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
      });
      // O CATCH TINHA A DOUTRINA CERTA E A CONCLUSÃO ERRADA.
      //
      // "O aviso não pode derrubar o turno que já respondeu ao cliente" está certo.
      // "Então basta um log" não: o enfileiramento é o ÚNICO mecanismo que garante o
      // disparo do papel, e falhar aqui significa que a promessa que o Conversador
      // acabou de fazer não terá dono e ninguém vai saber.
      //
      // É a mesma lição que este arquivo já aplicou no catch das capacidades MCP,
      // onde o comentário diz que a versão anterior "dizia 'o humano vê o log'. Não
      // vê." Lição aplicada numa ocorrência e não na irmã.
      //
      // Só quando HÁ promessa: sem ela o Operador teria decidido "nada a fazer", e
      // item sem ação é ruído — ruído ensina a ignorar a Central.
      const promessas = promessasEmAberto(content.declaracao ?? null);
      if (promessas.length > 0) {
        try {
          await insertInboxItem(
            pool,
            tenantId,
            {
              kind: 'promise_unfulfilled',
              severity: 'warn',
              title: 'Um retorno prometido a um cliente ficou sem dono',
              body:
                'O assistente prometeu algo a esta pessoa nesta conversa e o passo que registra ' +
                'o cumprimento não chegou a ser agendado. Abra a conversa, veja o que foi ' +
                'combinado e cumpra você mesmo.',
              refKind: 'conversation',
              refId: input.conversationId,
            },
            'kind_e_ref',
          );
        } catch (erroDoAviso) {
          runLog.error('aviso de promessa sem dono não foi gravado', {
            error: (erroDoAviso instanceof Error ? erroDoAviso.message : String(erroDoAviso)).slice(0, 120),
          });
        }
      }
    }
  }

  const mudanca = diffCheckpoint(
    checkpointAnterior
      ? {
          commitments: (checkpointAnterior.commitments ?? []) as string[],
          objections: (checkpointAnterior.objections ?? []) as string[],
          next_action: checkpointAnterior.next_action ?? null,
          rolling_summary: checkpointAnterior.rolling_summary ?? null,
        }
      : null,
    content,
  );

  if (mudanca.emit) {
    try {
      const r = await emitAgentActivityForContact({
        pool,
        organizationId: tenantId,
        contactId: leadId,
        type: "ai_turn",
        sourceModule: "agent",
        sourceId: job.id,
        // O lastro é a chamada de modelo que PRODUZIU este checkpoint
        // (llm_calls.id). Sem ele a linha entraria como 'system' e perderia a
        // autoria justamente no evento mais "de IA" que existe.
        ...(closing.callId ? { evidence: { llm_call_ids: [closing.callId] } } : {}),
        ...(agentConfig?.agentId ? { agentId: agentConfig.agentId } : {}),
        reason: mudanca.reason,
        payload: {
          added_commitments: mudanca.addedCommitments,
          added_objections: mudanca.addedObjections,
          next_action_changed: mudanca.nextActionChanged,
        },
      });
      if (!r.routed) {
        runLog.info('checkpoint sem negócio para pendurar: registrado no event_log', {
          reason: r.reason,
        });
      }
    } catch (err) {
      // A timeline do turno não pode derrubar o turno.
      runLog.error('falha ao registrar atividade de checkpoint (segue)', {
        error: err instanceof Error ? err.name : 'unknown',
      });
    }
  }

  // ── A NOTA DO NEGÓCIO ──────────────────────────────────────────────────────
  //
  // O turno acabou de mexer em TUDO que a fórmula lê: compromissos e objeções
  // (o checkpoint acima) e a qualificação BANT (`lead_state`, escrita pelo
  // update_lead_state do modelo). Recalcular aqui é recalcular no instante em
  // que os sinais mudaram — não há evento melhor.
  //
  // ⚠️ POR QUE ISTO EXISTE: `recalculaScoreDoLead` estava escrita, testada e
  // com constraint no banco exigindo o `reason` — e SEM UM ÚNICO CHAMADOR no
  // repositório inteiro. Nenhuma nota jamais foi calculada. O modo de falha era
  // mudo: o card simplesmente não mostrava número, e "não tem nota ainda" é
  // indistinguível de "ninguém nunca calcula".
  //
  // Fora do `if (mudanca.emit)` DE PROPÓSITO: o BANT muda em turnos que não
  // mexem no checkpoint, e esses turnos também mudam a nota. Amarrar o cálculo
  // à emissão da atividade faria a nota envelhecer em silêncio — o mesmo
  // defeito, um andar acima.
  //
  // Falha aqui não derruba o turno: nota é derivado, e o próximo turno
  // recalcula. O que não pode é o cliente ficar sem resposta por causa dela.
  try {
    const alvo = await resolveActiveLeadForContact(
      (
        await pool.query<LeadCandidate>(
          `select l.id, l.organization_id, l.pipeline_id, l.status,
                  l.last_activity_at, l.created_at
             from crm_leads l
            where l.organization_id = $1 and l.contact_id = $2`,
          [tenantId, leadId],
        )
      ).rows,
    );
    if (alvo.routed) {
      const r = await recalculaScoreDoLead(pool, tenantId, alvo.leadId);
      runLog.info('score do negócio recalculado', {
        lead_id: alvo.leadId,
        gravou: r.gravou,
        ...(r.motivo !== undefined ? { motivo: r.motivo } : {}),
      });
    }
  } catch (err) {
    runLog.error('falha ao recalcular score (segue)', {
      error: err instanceof Error ? err.name : 'unknown',
    });
  }

  // F3-11: divergência classificador×modelo. O classificador sugeriu um estágio; se o
  // modelo confirmou (via update_lead_state — a máquina F2-10) um estágio DIFERENTE, o
  // desacordo vira candidato ao golden set (fs em runtime — reuso do dir da F3-09). Sem
  // sugestão, sem confirmação, ou concordância ⇒ nenhum arquivo (zero divergência).
  if (
    deps.knobs.goldenCandidatesDir !== undefined &&
    stageSuggestion !== null &&
    confirmedStage !== null &&
    stageSuggestion !== confirmedStage
  ) {
    await recordStageDivergenceCandidate(
      deps.knobs.goldenCandidatesDir,
      {
        tenantId,
        leadId,
        jobId: job.id,
        signal: skillSignal,
        divergence: { suggested: stageSuggestion, confirmed: confirmedStage },
      },
      runLog,
    );
  }

  const blocked = outcomes.find((o) => o.kind === 'blocked');
  if (blocked !== undefined) {
    // veto permanente (regra dura nº 2): cancela o job e cacheia o opt-out —
    // depois do checkpoint (o artefato do turno fica registrado mesmo em veto).
    await applySendOutcome(
      pool,
      blocked,
      { jobId: job.id, workerId: ctx.workerId, tenantId, leadId },
      { queuedRetryDelayMs: deps.knobs.queuedRetryDelayMs },
    );
    throw new JobSettledError(
      'turno encerrado com veto do sink (is_blocked) — job cancelado em definitivo, checkpoint gravado',
    );
  }

  await mcpCleanup?.();

  runLog.info('turno do agente concluído', {
    kind: job.kind,
    messages_sent: outcomes.length,
    model: turn.model,
  });
}

/**
 * Handler de `inbound_turn` para o registry do daemon (main.ts): o lead mandou uma
 * mensagem. Ids de envio vêm do payload do drain (fonte confiável — F2-05); a
 * abertura é o ritual padrão, sem bloco temporal.
 */
export function createInboundTurnHandler(deps: InboundTurnDeps) {
  return async (job: JobRow, pool: pg.Pool, ctx: { workerId: string }): Promise<void> => {
    const payload = inboundTurnPayloadSchema.parse(job.payload);
    await runAgentTurn(deps, job, pool, ctx, {
      channelSessionId: payload.channel_session_id,
      conversationId: payload.conversation_id,
      inboundMessageId: payload.inbound_message_id,
      buildOpening: ({ previous, leadState, context, notesIndexBlock, projeta, entregues }) =>
        buildOpeningMessage(previous, leadState, context, notesIndexBlock, projeta, entregues),
    });
  };
}

