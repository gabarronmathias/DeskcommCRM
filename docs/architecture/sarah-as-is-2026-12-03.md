# CRM Sarah — arquitetura AS-IS observada

Data da coleta: 2026-12-03 (America/Sao_Paulo). Auditoria somente leitura do checkout local e da VPS 2.25.202.129. Nenhum serviço, configuração ou registro foi alterado. Não foram lidos valores de credenciais, prompts, mensagens ou dados pessoais.

## Limites da evidência

- Docker reportou app, worker e scheduler saudáveis e todos com revision label 5c787eff18e74e3ed26b72f39298354857cfe58e. Imagens: app sha256:254a8456fcc735aa7f7c7336be0dd96208b791a57e6727be58bef9e4aaa50962, worker sha256:bad6a3b361c2ea56435682db4c302ce4031f39efe51952b187a65eae787f4fa2, scheduler sha256:192f83b1231672cd819fb224707275f96b67502db550656327f4684ae5da8d03. sb-db (Supabase Postgres 17.6.1.155) também healthy.
- O app conecta ao host interno sb-db e database athos_sandbox. No database consultado havia duas organizações e uma sessão não arquivada meta_cloud/WORKING. Em ai_agent_runs, últimos 30 dias: seis completed dry-run e uma handoff dry-run (25–26/11), zero execuções não dry-run.
- llm_calls tinha timestamps até 2026-12-03 14:29 UTC. Isso comprova chamadas de modelo registradas nesse runtime/database, mas, sem ai_agent_runs recentes correlacionados, não prova turnos comerciais externos. Portanto, health dos containers não comprova atendimento real.
- A revisão do container está comprovada pelos labels; equivalência byte a byte do checkout local com a imagem não foi verificada. Referências de código abaixo localizam os mecanismos, mas a árvore implantada não foi extraída do container.
- Foram lidos apenas nomes de variáveis, metadados de schema e agregados. Valores de chaves e payloads não foram consultados.

## Mapa do fluxo observado no código

Meta webhook (app/api/v1/webhooks/meta/[token]/route.ts; lib/channels/meta/webhook.ts)
→ HMAC/roteamento
→ persistência inbound e deduplicação (lib/channels/meta/ingest.ts)
→ aplicarEfeitosPosEntrada (lib/channels/pos-entrada.ts)
→ event_log: ai_agent.dispatch_requested
→ agent-worker drain (workers/agent-worker/main.ts; lib/agent-engine/edge/crm/drain.ts)
→ job inbound_turn e createInboundTurnHandler/runAgentTurn (lib/agent-engine/agent/inbound-turn.ts)
→ versão publicada + histórico/contexto/checkpoint
→ provider/credencial/resolução de modelo (lib/agent-engine/edge/llm/run-model-call.ts, credentials.ts, providers.ts)
→ ferramentas comerciais (lib/foodservice/athos/runtime-wiring.ts; runtime-repository.ts; athos-catalog.ts)
→ persistência/ledger e sendMessageHandler (lib/agent-engine/edge/crm/send-message.ts; app/api/v1/messages/_handler.ts)
→ getAdapter da channel_session
→ Meta Cloud API oficial quando provider=meta_cloud (lib/channels/adapters/meta-cloud.ts).

Detalhes e evidências:

1. O webhook Meta valida a origem em app/api/v1/webhooks/meta/[token]/route.ts e encaminha para lib/channels/meta/ingest.ts. A ingestão resolve a sessão/tenant, persiste e não repete efeitos para duplicatas. lib/channels/meta/ingest.tenant-routing.test.ts cobre tenant e deduplicação.
2. Pós-processamento genérico em lib/channels/pos-entrada.ts emite ai_agent.dispatch_requested em event_log após persistência.
3. O consumidor atual indicado por workers/agent-worker/main.ts é runDrainLoop; ele drena event_log e registra inbound_turn. app/api/v1/cron/agent-dispatcher/route.ts declara-se NO-OP permanente.
4. Há código de dispatcher concorrente em lib/ai/dispatcher/index.ts, que implementa poll/claim e runner HTTP. Não foram encontrados callsites de dispatchAgents() fora do próprio arquivo no checkout. É redundância candidata, mas a revisão exata implantada não foi comparada ao checkout.
5. runAgentTurn compõe turno e contexto em inbound-turn.ts. Histórico/checkpoint/memória e contexto de foodservice são montados no runtime; estado de carrinho/checkout é persistido pelo runtime-repository. As ferramentas de catálogo, recomendação, carrinho e checkout ficam em runtime-wiring.ts e retornam dados para o Agent Engine.
6. run-model-call.ts usa credentials.ts para resolver provider e credencial por tenant/plataforma e providers.ts para transporte. llm_calls armazena provider/model/purpose/tokens/cache/custo/latência; ai_agent_runs registra status, versão, tokens, latência, dry-run e tool_calls.
7. O envio do Agent Engine passa por send-message.ts, que usa send_ledger idempotente e chama sendMessageHandler. O handler escolhe adapter conforme channel_sessions.provider; meta_cloud seleciona o adapter oficial Meta em lib/channels/adapters/meta-cloud.ts.

## Runtime, canais e modelo observados

- App, worker e scheduler estavam healthy e sincronizados em commit 5c787eff. Supabase/Postgres self-hosted sb-db estava healthy.
- O database efetivamente usado pelo app era athos_sandbox, não um database comercial identificado como produção. Uma sessão ativa era meta_cloud/WORKING; nenhuma sessão WAHA ou Zernio estava registrada nesse database.
- App e worker têm nomes META_* no ambiente. Isso, somado à sessão meta_cloud e ao adapter escolhido por provider, comprova configuração/seleção Meta Cloud. Não foi observado ack recente de envio nem extraído payload de Meta; entrega outbound não foi comprovada.
- Nos últimos três dias, llm_calls registrou OpenAI gpt-6-luna: 17 agent_turn, 17 checkpoint, 8 stage_classifier e 8 jailbreak_detect. Anthropic anthropic/claude-haiku-4-5: 39 sentiment_classify. AI Gateway está configurado por nome de env e workers/ai-sentiment-worker.ts escolhe esse gateway para sentimento. Os registros de Luna não estão correlacionados a ai_agent_runs não-dry-run.
- Nos últimos 30 dias foram registrados OpenAI gpt-6.1-terra (agent_turn/checkpoint/stage_classifier/jailbreak_detect, 16 cada), gpt-5-mini (11 de cada finalidade no total), Luna e Anthropic. Nenhuma chamada OpenRouter, Google ou Alibaba apareceu na janela.
- ai_provider_credentials_safe mostrou uma única credencial ativa/validada, provider OpenAI. ai_models inclui catálogo grande de OpenRouter e modelos Google; catálogo não prova credencial nem uso.
- A telemetria tem pares suspeitos: flywheel_judge tem 106 linhas OpenAI e 106 Anthropic com timestamps quase coincidentes; intent_router também possui linhas pareadas. Contagem de linhas não deve ser tratada como quantidade física de HTTP calls até reconciliar logger/correlation IDs.

## Integrações solicitadas

### OpenRouter

Implementação em lib/agent-engine/edge/llm/providers.ts, credentials.ts, lib/ai/gateway.ts, gateway-binding.ts, validadores e sincronizador de catálogo. OPENROUTER_API_KEY e OPENROUTER_BASE_URL aparecem pelo nome no ambiente app/worker; modelos aparecem em ai_models; não há chamada em llm_calls nos últimos 30 dias nem credencial safe ativa do provider. Implementado/configurado no ambiente, sem uso recente registrado; opcional para o Luna OpenAI observado. Remover quebra agentes, credenciais, bindings e catálogo OpenRouter de qualquer tenant. Testes em lib/ai/gateway-resolve-model.test.ts e testes de alcance/resolver.

### Vercel AI Gateway

Implementação em lib/ai/gateway.ts e lib/ai/embed.ts. workers/ai-sentiment-worker.ts resolve anthropic/claude-haiku-4-5 pelo Gateway. AI_GATEWAY_API_KEY, AI_GATEWAY_BASE_URL e VERCEL_AI_GATEWAY_URL aparecem pelo nome no ambiente. Há 39 chamadas sentiment_classify recentes e o código do worker faz essa resolução. Ativo para sentimento; não é o caminho principal da Sarah, cujo Agent Engine usa run-model-call. Remover sem migração quebra sentimento e possivelmente embeddings. Testes em lib/ai/gateway-resolve-model.test.ts e lib/ai/embed.test.ts.

### OpenCode Zen

providers.ts tem endpoint especial https://opencode.ai/zen/v1; run-model-call.ts tenta resolver OPENCODE_ZEN_API_KEY no Vault. Não há variável correspondente no ambiente e nenhuma chamada foi registrada. A consulta somente ao nome da chave falhou: relation vault.decrypted_secrets does not exist. Assim, não foi possível comprovar se o segredo existe noutro mecanismo; o caminho não é operacionalmente comprovado neste database. Remover quebra seleções Zen se existirem noutros ambientes. Testes associados devem ser procurados em tests/unit e providers antes de descontinuar.

### Zernio

Implementação em lib/channels/adapters/zernio.ts, lib/channels/zernio/*, lib/channels/inbound.ts e lib/channels/connect.ts. ZERNIO_ACCOUNT_ID, ZERNIO_API_BASE_URL e ZERNIO_API_KEY aparecem pelo nome no ambiente; nenhuma channel_session Zernio existe no database observado e não há evidência de uso recente. Configurado por ambiente, sem canal ativo observado. Remoção quebra tenants Zernio; inventariar outros databases antes. Testes em lib/channels relativos a connect, inbound e adapter.

### WAHA

Código residual extenso em lib/waha/*, app/api/v1/webhooks/waha/*, adapters, mídia, prospecção e health. Não havia container WAHA nem nomes WAHA_* no ambiente app/worker; nenhuma sessão WAHA no database observado. O Agent Engine ainda instancia WahaChannelAdapter como wrapper default, mas esse adapter chama sendTurnMessage/sendMessageHandler; o handler seleciona o transporte real pela sessão, portanto Meta Cloud não implica envio por WAHA. Classificação: transporte ausente neste runtime, código legado ainda acoplado. Remover sem inventário global pode quebrar onboarding, mídia, phone-check, prospecção e tenants WAHA. Testes em lib/waha/* e adapters WAHA.

### Anthropic

Há provider direto no Agent Engine e integração Anthropic via AI Gateway para sentimento. ANTHROPIC_API_KEY aparece pelo nome no ambiente; 39 sentiment_classify recentes foram registrados com Claude Haiku; a credencial safe ativa observada é OpenAI e não houve agent_turn Anthropic recente. Ativo como modelo auxiliar via Gateway; opção direta permanece suportada. Remover quebra sentimento/agentes Anthropic. Testes em provider validators, gateway e agent-engine/edge/llm.

### Google

Suporte via @ai-sdk/google em lib/agent-engine/edge/llm/providers.ts, lib/ai/runtime/agent.ts e gateway-binding.ts; Gemini consta em ai_models. Não havia env Google, credencial safe Google ou chamada Google nos últimos 30 dias. Implementado, não configurado/ativo observado; opcional. Remoção quebra bindings Gemini e validação. Testes do provider e bindings devem acompanhar qualquer descontinuação.

### Alibaba / DashScope

Suporte OpenAI-compatible via ALIBABA_ENDPOINT nos providers.ts, lib/ai/runtime/agent.ts, gateway-binding.ts e prova de crédito em lib/instalacao/prova-de-credito.ts. Não havia env de chave Alibaba/DashScope, credencial safe ou chamada registrada nos últimos 30 dias. Implementado, inativo observado; opcional. Remoção quebra modelos Alibaba e teste de conexão.

### Athos

lib/foodservice/athos/* contém catálogo, bridge de foodservice, carrinho, checkout, confirmação, espelhamento/recuperação OMS e adapter opcional de order-write. ATHOS_* está configurado por nome no app, inclusive variáveis de teste, catálogo e escrita; valores não foram inspecionados. No database conectado, as duas organizações tinham order_provider ausente/default internal. Não há prova de chamada de escrita Athos na telemetria consultada. Não é seguro classificar o namespace inteiro como obsoleto: runtime-wiring e catálogo são utilizados pelo Agent Engine, enquanto integração externa de order-write é condicional. Remover tudo quebra runtime Foodservice; avaliar adapter e secrets separadamente. Testes em lib/foodservice/athos/* e tests/unit/athos-*.

## Redundâncias e plano de simplificação — não executado

1. Confirmar a árvore do revision implantado e remover somente um dos dispatchers se for demonstrado que lib/ai/dispatcher/index.ts não tem função alcançável; manter testes de claim, retry, ack e isolamento do drain.
2. Inventariar channel_sessions e variáveis por todos os databases/tenants. Se não houver WAHA ativo, descontinuar em fases: health/UI, onboarding/connect, mídias/workers, endpoints e adapter; rodar testes de Meta Cloud em cada fase.
3. Auditar bindings ativos por tenant antes de retirar OpenRouter, Google ou Alibaba; catálogo de modelos sozinho não autoriza remoção.
4. Resolver a discrepância de OpenCode Zen: o código espera Vault, mas a relação consultada não existe.
5. Corrigir telemetria para registrar request/correlation ID e um único provider efetivo por chamada; investigar as linhas pareadas antes de usar custo/contagem como ground truth.
6. No Athos, preservar runtime/catálogo enquanto compartilhados e avaliar apenas o adapter externo de pedido, após confirmar backend selecionado em todos os tenants.

## Rastreio de conversa Meta real — complemento de 2026-12-03

Para validar a trilha, foi selecionado o inbound mais recente da sessão autorizada, sem ler body, telefone do consumidor, prompt nem payloads.

| Etapa | Evidência observada (UTC) |
|---|---|
| Banco efetivo | App e worker reportam host sb-db e database athos_sandbox. A conversa e os registros seguintes existem nesse database. Portanto athos_sandbox é efetivamente o database que processou esta conversa comercial; o nome não justifica renomear ou migrar. A intenção administrativa por trás do nome não é inferível tecnicamente. |
| Tenant/sessão | organization_id 20e9decd-4c08-4363-a080-e088e1357ffd; channel_session_id 2621d717-2ae1-4dd5-98a0-d23f577a358c; provider meta_cloud; Meta phone_number_id 1173046102563059. Conversation b4fb2458-2eb9-4f67-8d22-c8e9cc13c1d2, status open, force_human=false. |
| Webhook/persistência | Inbound message 4570eede-3d36-4289-8bbb-28ccc64689ca persistido em 2026-12-03 14:28:51.477751 UTC, external id Meta com prefixo wamid (redigido), direction inbound. Seu event message.received foi concluído, attempts=0. |
| Dispatch | event_log id d6c4db5f-bc02-433a-9ca7-ed29eee28fc2, tipo ai_agent.dispatch_requested, entity_id igual ao inbound; criado 14:28:51.523749, done 14:28:54.985471, attempts=1, consumed_by={agent-engine}. |
| Job | job_queue id b62f328e-0189-41d5-ac61-1a1682d19f99; kind inbound_turn; source_event_id igual ao dispatch; created 14:28:54.982146; status done; attempts=1/max_attempts=5; lock liberado. Payload continha as chaves channel_session_id, contact_id, conversation_id, crm_event_id, inbound_message_id e service_boundary; valores não foram consultados. |
| Sarah publicada | Sarah ativa, versão 8 id a63f58bf-d71c-49c4-8f00-980533ea0c5e; publicada em 2026-12-02 21:37:11.394395 UTC; provider=openai, model=gpt-6-luna; associada à session acima. Tool IDs configurados: crm_search_food_products e crm_request_human_handoff. |
| LLM principal | Log do worker registra modelo/provider gpt-6-luna/openai às 14:28:55.035 e a chamada termina/loga em 14:28:58.876. llm_calls associa ao mesmo job uma chamada agent_turn, openai/gpt-6-luna, status=ok, criada 14:28:58.877107; latência 3.788 s, input 17.793 tokens, output 94 tokens. A linha foi localizada pelo job_id e pelo contact UUID relacionado ao inbound; UUID do consumidor não foi publicado. |
| Checkpoint | Uma chamada checkpoint OpenAI/gpt-6-luna associada ao mesmo job, status=ok, 14:29:02.723020; latência 3.841 s, input 6.917 e output 337 tokens. Havia ainda checkpoint de job anterior às 14:28:48.136742, não atribuído a este inbound. |
| Ferramentas | Logs filtrados pelo job_id registram foodservice_search_catalog (14:28:56.545/14:28:56.550) e send_message (14:28:58.259/14:28:58.876). lib/agent-engine/edge/crm/mcp-tools.ts mapeia o tool_id permitido crm_search_food_products para foodservice_search_catalog. Cada nome tem dois registros de log; não há tool-call ledger persistido para este fluxo, portanto os pares parecem início/fim da mesma chamada, mas a cardinalidade não pode ser provada só pelo log. A busca real de catálogo e o envio estão evidenciados pelos nomes, pelo send_ledger e pela mensagem outbound. |
| Persistência/outbound | Um único outbound message 63ba81fc-ea2f-4437-9359-e0cc74a140df, criado 14:28:58.283613, status=sent; sent_at 14:28:58.279. Decorrido entre inbound persistido e envio: 6.801 s; entre criação do job e envio: 3.297 s. Um único send_ledger id 90369160-e46f-4e68-8846-1f5f09b685d7 para o job, seq=1, status=accepted, atualizado 14:28:58.870099. |
| Confirmação Meta | A linha outbound possui external_id wamid com sufixo mascarado …EMgA=; o adapter Meta Cloud registra o id retornado no endpoint Graph /{phone_number_id}/messages. O estado CRM é sent e o ledger accepted: prova de aceitação pelo endpoint e resposta com ID Meta. ack=0 e delivered_at ausente: não há confirmação persistida de entrega/read do destinatário. |

### Causa fundamental do falso negativo da auditoria anterior

A auditoria anterior usou ai_agent_runs como proxy da operação do Agent Engine. Isso é incorreto para o caminho nativo: lib/agent-engine/agent/inbound-turn.ts e o drain do worker não gravam em ai_agent_runs. O runtime legado lib/ai/runtime/agent.ts/lib/ai/runtime/finalize.ts e POST /api/internal/agents/run usam essa tabela; a trilha nativa observada grava job_queue, llm_calls, event_log, messages e send_ledger. O inbound acima está em job_queue done e tem chamadas Luna e outbound ligados ao mesmo job, embora não haja linha ai_agent_runs. Logo, ausência de run nessa tabela não significava ausência de atendimento real.

### Duplicidade e classificador auxiliar

- Para este inbound há um message.received, um dispatch_requested, um job inbound_turn concluído, uma chamada agent_turn, um send_ledger accepted e um único outbound. Isso não mostra duplicidade de resposta. message.received possui vários consumidores independentes (resposta legada, sentimento, automação e follow-up) enquanto ai_agent.dispatch_requested pertence ao Engine; a fan-out é estruturalmente esperada. O worker legado contém guard engine_owns_reply quando há agente publicado para a sessão, e Sarah v8 estava publicada. Não foi encontrado log de skip correlacionado pelo message_id, portanto o acionamento/skip específico do consumidor legado não pode ser provado diretamente; não há segundo outbound para esta mensagem.
- O classificador de sentimento não foi necessário para a resposta: após o outbound, llm_calls registrou duas sentiment_classify Anthropic/Claude Haiku com status erro, em 14:29:00.642190 e 14:29:01.097875. Ambas têm error_code legado e não têm job_id/contact_id; não podem ser atribuídas com certeza a este inbound. A resposta já estava persistida/enviada às 14:28:58.279. Assim, sentimento é atividade auxiliar assíncrona e falha sem bloquear esta resposta. Pode continuar sendo necessário a automações de sentimento/handoff, mas não ao caminho principal da Sarah.
- Telemetria legada ainda apresenta linhas pareadas flywheel_judge/intent_router. O rastreio deste inbound comprova uma chamada LLM principal e um checkpoint, sem duplicate outbound; não prova a causa/cardinalidade dos pares históricos. Para resolver esses pares, o mecanismo necessário é request_id único do provider persistido junto ao llm_calls/log de ferramenta e correlação com event/job id. O banco atual não guarda esses vínculos para sentiment nem ai_agent_runs para Engine.

### Dependências externas efetivamente necessárias a esta resposta

- OpenAI API: chamada Luna agent_turn e checkpoint com status ok, diretamente associadas ao job. Necessária para esta resposta generativa.
- Meta Cloud API oficial: adapter e sessão meta_cloud produziram ID wamid, outbound sent e ledger accepted. Necessária para receber/responder este WhatsApp.
- App/agent-worker/PostgreSQL self-hosted: sessão, mensagem, evento, job, estado, saída e ledger estão persistidos nesses componentes; essenciais.
- Vercel AI Gateway + Anthropic: chamadas sentiment_classify falharam depois do envio e não foram pré-requisito para a resposta. São auxiliares de sentimento, não dependência para a geração Luna desta conversa.
- WAHA, Zernio, OpenRouter, OpenCode Zen, Google e Alibaba: nenhuma evidência de que tenham sido necessários neste turno. A busca comercial observada foi no tool foodservice_search_catalog; pedido não foi criado nesta mensagem. O ramo de integração externa Athos não foi acionado: order_provider das duas organizações no database era default/internal.

### Conclusão corrigida e limites restantes

Está comprovada uma trajetória real da sessão Meta da Chopperia, no database athos_sandbox, até uma resposta produzida por Sarah v8/Luna e aceita pela API Meta. O nome athos_sandbox é semanticamente ambíguo, mas a evidência prova que ele é o database operacional efetivo deste tráfego; nenhuma migração/renomeação foi feita. A confirmação disponível termina em aceitação pelo Graph API com wamid, não em delivered/read.

Esta conclusão é específica à mensagem correlacionada. Não demonstra que todos os tenants usem esse database nem explica as linhas pareadas antigas do logger; para isso é necessário instrumentar/capturar request IDs dos providers e IDs dos jobs de cada consumer. Nenhum texto de conversa ou credencial foi coletado. Esta auditoria não removeu componentes nem alterou produção.
