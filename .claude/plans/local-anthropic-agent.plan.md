# Plan: Chat do Sim servido pela Anthropic (worker local)

**Source PRD**: .claude/prds/local-anthropic-agent.prd.md
**Selected Milestone**: 1 + 2 + 3 (cobertos juntos: o milestone 1 já exige toda a infraestrutura do worker; 2 e 3 são incrementos pequenos sobre ela)
**Complexity**: Large

## Summary
Um "worker local" in-process em `apps/sim/lib/mothership/local-agent/` implementa o subconjunto do
protocolo do worker Mothership (`/api/mothership`, `/api/copilot`, `/api/tools/resume`,
`/api/generate-chat-title` e stubs dos auxiliares) chamando a API da Anthropic (Claude Opus 5.5).
Com `MOTHERSHIP_LOCAL_AGENT=true`, `getMothershipBaseURL` devolve uma origem sentinela e
`fetchWorker` — o único ponto por onde todo tráfego Sim → worker passa — despacha para o worker
local em vez de fazer rede. Todo o resto (checkpoint loop, execução de ferramentas, persistência,
UI, SSE para o browser) fica inalterado.

## Contrato (do mapeamento do protocolo)
- Sim envia só a mensagem nova (`ChatRequest`, `generated/protocol.ts:366`); o worker é dono do histórico e das definições de ferramentas.
- Frames SSE `data: {v:1,type,seq,ts,stream:{streamId,chatId},payload}` + `data: [DONE]`; `seq` crescente entre pernas.
- Ferramenta `sim`/`client`: emitir `tool {phase:'call', executor, mode:'async', arguments}` → Sim despacha na hora; fechar a perna com `run {kind:'checkpoint_pause', checkpointId, executionId, runId, pendingToolCallIds}`; Sim chama `/api/tools/resume` com `{streamId, results:[{callId,name,data,success}], receivedTextChars}`.
- Terminal: `complete {status, usage}` ou `error {message}`; sem terminal → Sim re-POSTa o mesmo `messageId` (precisa ser idempotente).

## Decisões de design
| Decisão | Escolha | Por quê |
|---|---|---|
| Onde plugar | Interceptar em `fetchWorker` por origem sentinela | Ponto único (todos os 13 callers usam), sem rota HTTP nova, sem contrato/auth novo |
| Ativação | `MOTHERSHIP_LOCAL_AGENT` (bool) em `env.ts` | Escolha do usuário; flag off = comportamento atual intacto |
| Modelo | `MOTHERSHIP_LOCAL_AGENT_MODEL` default `claude-opus-5-5`; título com `claude-haiku-5-5` | Escolha do usuário; título é tarefa barata secundária |
| Chave | `getRotatingApiKey('anthropic')` (`ANTHROPIC_API_KEY_1..3`) | Já existe e é o padrão dos providers |
| Cliente | `new Anthropic({ apiKey, fetch: outboundFetch })`, `client.beta.messages.stream`, thinking adaptive `display:'summarized'`, `output_config.effort` (default `high`), `fallbacks:'default'` (beta `server-side-fallback-2026-07-01`) | Padrão de `providers/anthropic/index.ts`; recomendações atuais da API para Opus 5.5 |
| Ferramentas | Catálogo gerado `TOOL_CATALOG`: rota `sim` + família `run_workflow*`/`run_block`/`run_from_block` (`client`), sem `internal`/`hidden`; ordem determinística | São as que o Sim executa; `go`/`subagent` só existem no worker proprietário |
| Histórico entre turnos | Reconstruído de `copilot_messages` (texto + resumo compacto das chamadas de ferramenta), sem blocos de thinking | Sim persiste isso; remover todos os thinking de turnos anteriores é permitido pelo preserved-thinking |
| Estado dentro do turno | LRU in-process por `streamId` com a lista `messages` exata (append-only, inclui thinking/tool_use), `seq`, pendências e buffer da última perna | Resume vem do mesmo processo que roda o checkpoint loop; append-only mantém thinking válido e cache quente |
| System prompt | Prompt próprio estável (sem timestamp); `systemPromptOverride` respeitado; contexto/inventário vão na mensagem do usuário | Prefixo estável = cache + sem quebra de preserved thinking |
| `eager_input_streaming` | Desligado | Não renderizamos argumentos parciais; evita validar JSON truncado |
| Auxiliares | `steer` → 409 (cliente reenvia como mensagem normal); `explicit-abort` aborta o stream; `replay` → 404; `tasks/cleanup`, `memories/cleanup`, `healthz` → 200; resto → 404 | Contrato de degradação suave já existente no Sim |

## Patterns to Mirror
| Category | Source | Pattern |
|---|---|---|
| Naming | `lib/mothership/request/worker/*.ts` | kebab-case, arquivo não repete nome da pasta |
| Cliente Anthropic | `providers/anthropic/index.ts:46-55` | `new Anthropic({ apiKey, maxRetries, fetch: outboundFetch })` |
| Chave | `lib/core/config/api-keys.ts:18` | `getRotatingApiKey('anthropic')` |
| Base URL | `lib/mothership/server/agent-url.ts:61` | ponto único de resolução da origem do worker |
| Frames | `generated/mothership-stream-v1.ts`, `request/session/contract.ts:200` | envelope v1 validado por `parsePersistedStreamEventEnvelope` |
| Logs | `createLogger` de `@sim/logger` | mensagem estática + ids em metadata |
| Testes | `request/session/stream-recovery.integration.ts:12-40` | servidor `node:http` falso + Postgres/Redis reais + rota real |

## Files to Change
| File | Action | Why |
|---|---|---|
| `apps/sim/lib/core/config/env.ts` | UPDATE | `MOTHERSHIP_LOCAL_AGENT`, `_MODEL`, `_EFFORT`, `_ANTHROPIC_WORKSPACE_ID` |
| `apps/sim/lib/mothership/server/agent-url.ts` | UPDATE | flag on → origem sentinela |
| `apps/sim/lib/mothership/request/worker/fetch.ts` | UPDATE | origem sentinela → handler lido do slot em `config.ts` (nunca importa o router: `fetch.ts` fica sob rotas que não podem alcançar o registry de ferramentas, `check:tool-registry-boundary`) |
| `apps/sim/instrumentation-node.ts` | UPDATE | com a flag ligada, registra `handleLocalAgentRequest` no slot na subida do servidor |
| `apps/sim/lib/mothership/local-agent/config.ts` | CREATE | flag, origem, modelo, esforço, slot do handler (só depende de `env`, para não fechar ciclo de import na subida) |
| `apps/sim/lib/mothership/local-agent/client.ts` | CREATE | cliente Anthropic (chave rotativa ou BYOK, `anthropic-workspace-id`) |
| `apps/sim/lib/mothership/local-agent/router.ts` | CREATE | despacho por path → `Response` |
| `apps/sim/lib/mothership/local-agent/frames.ts` | CREATE | encoder SSE do envelope v1 |
| `apps/sim/lib/mothership/local-agent/tools.ts` | CREATE | catálogo → `Anthropic.Tool[]` + executor por ferramenta |
| `apps/sim/lib/mothership/local-agent/prompt.ts` | CREATE | system prompt + conteúdo do turno (mensagem, contexto, inventário) |
| `apps/sim/lib/mothership/local-agent/history.ts` | CREATE | histórico de `copilot_messages` |
| `apps/sim/lib/mothership/local-agent/turns.ts` | CREATE | estado LRU do turno |
| `apps/sim/lib/mothership/local-agent/leg.ts` | CREATE | uma perna: stream Anthropic → frames → pause/complete/error |
| `apps/sim/lib/mothership/local-agent/title.ts` | CREATE | título da conversa |
| `apps/sim/lib/mothership/local-agent/anthropic-turn.integration.ts` | CREATE | contra Postgres/Redis reais + Anthropic falso (HTTP) |
| `apps/sim/lib/mothership/local-agent/anthropic-request.live.test.ts` | CREATE | uma chamada real à API com o pedido completo (`LOCAL_AGENT_LIVE=1`) |
| `apps/sim/scripts/test-local-agent-e2e.ts` | CREATE (pendente) | E2E contra o app rodando + Anthropic real, gera relatório |
| `apps/sim/.env.example` | UPDATE | documentar as variáveis |

## Tasks
### Task 1: Configuração e roteamento (flag)
- **Action**: env vars; `getMothershipBaseURL` curto-circuita; `fetchWorker` despacha a origem sentinela; `router.ts` com 404 padrão.
- **Validate**: teste de falha primeiro: com flag on, `fetchWorker(base + '/api/streams/replay')` não toca rede e devolve 404; flag off inalterado.

### Task 2: Turno de texto (Milestone 1)
- **Action**: `frames.ts`, `prompt.ts`, `history.ts`, `turns.ts`, `leg.ts` (text/thinking → frames, `complete` com usage, `refusal`/erro da API → frame `error` legível), `title.ts`.
- **Validate**: integration: POST real em `/api/mothership/chat` com flag on e Anthropic falso → mensagem do assistente persistida, título gerado, nenhuma requisição ao copilot; segundo turno envia o histórico do primeiro.

### Task 3: Ferramentas (Milestone 2)
- **Action**: `tools.ts`; em `leg.ts`, `stop_reason: tool_use` → frames `tool call` + `checkpoint_pause` e guarda estado; `/api/tools/resume` acrescenta `tool_result` (um user message com todos) e roda nova perna.
- **Validate**: integration: Anthropic falso pede uma ferramenta `sim` só-leitura → Sim executa, resume chega com resultado, segunda perna termina com texto.

### Task 4: Robustez (Milestone 3)
- **Action**: re-POST do mesmo `messageId` reenvia a última perna a partir de `receivedTextChars`; `explicit-abort` aborta o stream ativo e a perna fecha com `complete {status:'cancelled'}`; estado perdido no resume → `error` claro; stubs auxiliares.
- **Validate**: casos de falha no integration (abort, resume sem estado, erro 500/529 da Anthropic falsa).

### Task 5: E2E real
- **Action**: script que sobe sessão no app rodando, manda 2 turnos (um com ferramenta) e grava relatório em `LOCAL_AGENT_E2E_REPORT_PATH`.
- **Validate**: rodar com chave real; inspecionar UI no browser.

## Validation
```bash
bun run type-check
bun run lint
bunx vitest run --mode integration lib/mothership/local-agent   # em apps/sim, com DATABASE_URL/REDIS_URL locais
bun run check:audits
bun run test
```

## Risks
| Risk | Likelihood | Mitigation |
|---|---|---|
| Turno retomado em outro processo (recuperação após crash) perde o estado in-memory | Low | `error` claro; Redis como evolução futura |
| Ferramentas `sim` cujas descrições citam ferramentas `go`/`subagent` inexistentes | Med | System prompt lista o que existe; ferramenta desconhecida → `tool_result` de erro |
| Catálogo grande → custo por turno | Med | Cache de prompt (breakpoint no system, tools antes dele) |
| Auditorias do repo (`check:*`) rejeitam padrões novos | Med | Rodar `check:audits` cedo e seguir as mensagens |

## Acceptance
- [ ] All tasks complete
- [ ] Validation passes
- [ ] Patterns mirrored, not reinvented

*Status: APPROVED (auto-aprovado a pedido do usuário).*
