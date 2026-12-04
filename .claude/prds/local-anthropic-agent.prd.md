# Chat do Sim servido pela Anthropic (worker local)

## Problem
O chat do Sim (Mothership/Copilot) depende de um backend proprietário hospedado pela Sim
(`copilot.sim.ai`), que exige uma `COPILOT_API_KEY` emitida por eles, roteia o conteúdo das
conversas por um terceiro e cobra/limita o uso pelas regras deles. No fork da Repforce isso
significa que o chat não funciona (ou funciona sob controle de outra empresa) sem um contrato
com a Sim, e os dados da conversa passam por um intermediário além da Anthropic.

## Evidence
- Pedido direto do dono do fork: "quero que o chat seja pela Anthropic e não pelo copilot deles".
- O código encaminha todo turno de chat para `SIM_AGENT_API_URL` (padrão `https://www.copilot.sim.ai`); sem esse backend não há turno.
- Ambiente local da Repforce não tem `COPILOT_API_KEY`; só é possível obter uma chave da Anthropic diretamente.
- Custo/qualidade comparados ao backend da Sim: Assumption — needs validation via uso real após o MVP.

## Users
- **Primary**: equipe da Repforce que usa o Sim self-hosted e conversa com o chat do workspace para criar/editar workflows, tabelas, arquivos e consultar dados — precisa que o chat funcione com a chave Anthropic da própria empresa.
- **Not for**: usuários do Sim hospedado (sim.ai); instâncias que já têm contrato com o backend da Sim e querem continuar nele (a flag fica desligada para elas).

## Hypothesis
We believe **um worker local que fala o mesmo protocolo de stream do backend da Sim e chama a API da Anthropic (Claude Opus 5.5) diretamente** will **tornar o chat utilizável sem depender do copilot.sim.ai** for **a equipe da Repforce**.
We'll know we're right when **um usuário consegue, com só a chave Anthropic configurada, ter uma conversa de múltiplos turnos em que o Claude responde em streaming e executa ferramentas do Sim (ex.: ler/criar workflow, consultar tabela) com o resultado aparecendo na UI do chat sem erros**.

## Success Metrics
| Metric | Target | How measured |
|---|---|---|
| Turno de texto simples concluído com flag ligada e sem `COPILOT_API_KEY` | 100% dos testes | Teste E2E contra o app rodando |
| Turno com ao menos uma ferramenta executada pelo Sim e resposta final | Funciona para as ferramentas de leitura e escrita principais do workspace | Teste E2E + uso manual na UI |
| Nenhuma chamada de rede ao copilot.sim.ai durante um turno com a flag ligada | 0 chamadas | Log/inspeção de rede no teste E2E |
| Comportamento com flag desligada | Idêntico ao atual (suíte de testes existente verde) | `bun run test` / type-check |

## Scope
**MVP** — Com a flag ligada, o chat do workspace:
- responde em streaming (texto e, quando houver, raciocínio resumido) usando Claude Opus 5.5 com a chave Anthropic do servidor;
- mantém o contexto da conversa entre turnos;
- oferece ao modelo as ferramentas que o Sim já sabe executar e devolve os resultados ao modelo até a resposta final;
- gera título da conversa;
- trata cancelamento (parar) e erros da API da Anthropic com mensagem clara na UI;
- não quebra recursos auxiliares que hoje chamam o backend da Sim (falham de forma suave em vez de derrubar o chat).

**Out of scope**
- Ferramentas que só existem dentro do backend da Sim (sub-agentes proprietários, pesquisa profunda, busca na documentação deles, memórias de longo prazo deles) — não temos o código; podem ser recriadas depois.
- Paridade de cobrança/créditos da Sim (billing de uso do Mothership) — a cobrança passa a ser direto na conta Anthropic.
- Bloco "Mothership" dentro de workflows, agentes em segundo plano/agendados, CLI do agente e benchmarks — só o chat interativo no MVP.
- Fork de conversa, "steer" (mensagem no meio do turno) e replay de log durável do worker — degradam de forma suave.
- Troca de modelo pela UI — modelo vem de configuração do servidor.

## Delivery Milestones
| # | Milestone | Outcome | Status | Plan |
|---|---|---|---|---|
| 1 | Conversa de texto via Anthropic | Com a flag ligada, o chat responde em streaming usando Claude, com histórico e título | complete | .claude/plans/local-anthropic-agent.plan.md |
| 2 | Ferramentas do Sim | O Claude chama ferramentas executadas pelo Sim e continua o turno com os resultados | complete | .claude/plans/local-anthropic-agent.plan.md |
| 3 | Robustez | Cancelar, erros da API, recursos auxiliares sem backend da Sim não quebram o chat; E2E documentado | in-progress | .claude/plans/local-anthropic-agent.plan.md |

## Open Questions
- [ ] Quantas ferramentas do catálogo são executadas pelo Sim vs. pelo backend da Sim — define o quão útil o MVP é sem as do backend. TBD — needs validation via leitura do catálogo gerado.
- [ ] O histórico da conversa pode ser reconstruído do banco do Sim (incluindo chamadas/resultados de ferramentas), ou o worker local precisa guardar o próprio estado?
- [ ] O prompt de sistema do backend da Sim não está no repo — qual a qualidade do comportamento com um prompt de sistema escrito por nós?
- [ ] Limites de custo por usuário/workspace são necessários no MVP?

## Risks
| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Protocolo de stream tem detalhes implícitos não documentados (ordem de frames, checkpoints) e a UI trava | Med | High | Basear-se nos testes e fixtures existentes do lado Sim; teste E2E frame a frame |
| Catálogo de ferramentas muito grande (centenas) estoura contexto/custo por turno | Med | Med | Enviar só ferramentas executáveis pelo Sim; cache de prompt do bloco de ferramentas |
| Upstream da Sim muda o protocolo e quebra o worker local em merges | Med | Med | Worker local isolado atrás de flag e validado pelos mesmos schemas gerados |
| Chave Anthropic do servidor exposta ou usada sem limite | Low | High | Chave só no servidor via env; sem log do valor |

---
*Status: APPROVED (auto-aprovada a pedido do usuário) — requirements only. Implementation planning via /plan.*
