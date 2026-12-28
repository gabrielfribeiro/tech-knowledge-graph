# 🗺️ Roadmap & Arquitetura — Cérebro de Documentação em Grafo (Company Brain)

Documento vivo com todas as **decisões arquiteturais fechadas**, o que já foi entregue na **Parte 1** e o plano detalhado das **Partes 2, 3 e 4** para evoluir o projeto sem perder contexto entre sessões.

> **Foco atual:** 100% na **documentação viva em forma de grafo** (conectores + times + Company Brain).  
> **Estacionado temporariamente:** automação da Squad de desenvolvimento/código (será retomada no futuro já apoiada pelo grafo).

---

## 1. Decisões Arquiteturais Fechadas

- **Core 100% genérico:** nenhuma lógica de negócio do grafo fica presa a Bmg, Teams, Jira ou Azure DevOps. O Bmg é o laboratório real com **Teams + Jira + Azure DevOps + Microsoft Copilot Premium**.
- **Arquitetura hexagonal em 4 camadas:**

```text
[ CONECTORES DE ENTRADA ]     [ PIPELINE ÚNICO ]          [ CORE AGNÓSTICO ]               [ INTERFACES / AÇÕES ]
- Azure DevOps (Repos/PR/Wiki)                            - Git (Markdown):                - Copilot Studio (Teams)
- Jira (Epics/Stories/Bugs) ──▶ KnowledgeSignal       ──▶   tenants/<time>/ + shared/  ──▶ - API REST / OpenAPI & MCP
- Teams (Threads/Transcrições)  (Filtro -> Merge ->       - SQLite (.brain/graph.db):      - Action: Criar Ticket Jira
- Drop local (.vtt/.txt)         Supersede -> Drift)        FTS5 + Grafo + Anchors         - Export estático SharePoint
```

- **Multi-Tenant com IDs canônicos:**
  - Cada time vive isolado em `knowledge-base/tenants/<time>/` com seu manifesto `tenant.json`.
  - Nós globais (`team-*` e `person-*`) vivem em `knowledge-base/shared/`.
  - No banco SQLite, o ID canônico segue `<tenant>:<slug>` (ex.: `cobranca:rule-juros` e `contratacao:rule-juros`), e nós compartilhados mantêm `<slug>`.
- **Regra de Conflito Semântico Real (sem falsos positivos):**
  - Mesmo slug em times diferentes com âncoras diferentes (**juros de cobrança** vs. **juros de contratação**) **coexiste sem conflito**.
  - Conflito só dispara em dois casos: relação explícita `conflicts_with` **ou** 2+ nós normativos ativos (`rule` / `decision`) compartilhando a mesma âncora (ex.: `concept:cartao/juros-rotativo`).
  - Marcar o nó antigo como `superseded` / `deprecated_by` encerra o conflito preservando o histórico.
- **Federação do Company Brain via `anchors`:**
  - Nós declaram (ou recebem automaticamente) âncoras canônicas globais: `db:...`, `repo:...`, `concept:...`, `jira:...`, `person:...`, `team:...`.
  - Quando dois times apontam para a mesma âncora, o compilador gera automaticamente arestas federadas `shares_anchor`.
- **Proveniência e temporalidade:** campos opcionais no frontmatter (`source_type`, `source_ref`, `decided_by`, `valid_from`, `status`, `deprecated_by`) para rastrear *de onde* cada afirmação veio e *o que vale hoje*.
- **Armazenamento (Git + SQLite agora → Postgres na escala):**
  - **Fonte da verdade:** arquivos `.md` versionados no Git (Obsidian + auditoria).
  - **Único índice compilado:** `.brain/graph.db` (`node:sqlite` + **FTS5** nativo do Node.js 24, **zero dependências npm**, ignorado no Git e reconstruível via `node scripts/brain.js sync`).
  - **`graph-index.json` aposentado:** removido do fluxo novo; `scripts/import-graph-json.js` permanece exclusivamente para importar bases legadas.
  - **Contrato `GraphStore`:** todo acesso ao banco fica atrás de `core/store/graph-store.js`, permitindo trocar `SqliteGraphStore` por `PostgresGraphStore` na Parte 4 sem reescrever conectores ou interfaces.

---

## 2. Status Atual — Parte 1: Brain Core v2 (Concluída ✅)

### Módulos entregues
- **`core/ontology.js`**: 9 tipos (`proj-`, `rule-`, `qry-`, `proc-`, `adr-`, `table-`, `dec-`, `team-`, `person-`), IDs canônicos, parser YAML robusto, normalização e inferência automática de `anchors`.
- **`spec/relations-catalog.json` (v2.0.0)**: novas relações `owned_by_team`, `expert_in`, `decided_by`, `conflicts_with`, `shares_anchor` e `decision` habilitado em `deprecated_by`.
- **`skills/knowledge-creator/templates/`**: novos templates `decision.template.md`, `person.template.md` e `team.template.md`.
- **`core/store/graph-store.js`**: interface agnóstica de armazenamento (`GraphStore`).
- **`core/store/sqlite-store.js`**: implementação SQLite com `tenants`, `nodes`, `edges`, `node_anchors`, `nodes_fts` (FTS5 em português sem acentos), `connector_checkpoints`, `WITH RECURSIVE` (`getSubgraph`), `whoKnows`, `listConflicts`, `findByAnchor`, `rebuildAnchorFederation` e `exportGraphSnapshot`.
- **`core/tenant.js` e `core/sync.js`**: scaffolding de tenants (`tenant.json` + `team-<slug>.md`) e sync incremental por SHA-256.
- **`core/brain-loader.js`**: loader único para scripts internos consumirem `.brain/graph.db`.
- **`scripts/brain.js`**: CLI unificada (`tenant:init`, `tenants`, `sync`, `import-json`, `search`, `get`, `subgraph`, `who-knows`, `anchor`, `conflicts`, `stats`).
- **`scripts/import-graph-json.js`**: importador de `graph-index.json` legados (com `--kb-root`, `--materialize-md`, `--dry-run`, `--json`).
- **Migração completa para SQLite:** `compile-graph.js`, `audit-gaps.js`, `export-for-teams.js` (com sanitização `:` → `__` no Windows), `analyze-intake.js`, `web/server.js`, `scripts/context-pack.js`, `mcp-server/index.js`, `mcp-server/vector-indexer.js` e `validate.js` (multi-tenant).
- **`tests/brain-core.test.js`**: **10/10 testes passando**, incluindo benchmark de importação de **2.000 nós / ~6.000 arestas**.

### Validação Imediata Recomendada (antes da Parte 2)
Testar o motor com o `graph-index.json` real de 2.000 nós:

```powershell
# 1. Simular importação sem gravar
node scripts/import-graph-json.js "C:\caminho\do\seu\graph-index.json" --tenant cobranca --dry-run

# 2. Importar para o SQLite (opcional: --kb-root para puxar o texto dos .md antigos e --materialize-md para migrar os arquivos)
node scripts/import-graph-json.js "C:\caminho\do\seu\graph-index.json" --tenant cobranca --kb-root "C:\caminho\do\repo-antigo"

# 3. Validar métricas, busca, travessia e conflitos
node scripts/brain.js stats
node scripts/brain.js search "juros"
node scripts/brain.js subgraph cobranca:<slug> --depth 2
node scripts/brain.js conflicts
```

---

## 3. Status Atual — Parte 2: `KnowledgeSignal` + Ledger + Tools + `transcript-drop` + Digests (Concluída ✅)

**Objetivo alcançado:** ingestão padronizada e incremental de reuniões/threads, escrita estruturada controlada por tools, **Transaction Ledger** separado do grafo, **Digests** periódicos e **commits Git atômicos opcionais** (`--commit`).

### Módulos entregues
- **`core/git-commit.js`**: commit Git atômico (`execFileSync`) que adiciona exclusivamente os arquivos da ação (nunca `git add .`).
- **`core/writer.js` (Tool-Enforced Ownership):** `writeNode`, `recordDecision`, `supersedeNode`, `recordObservation` e `appendUpdateToNode` — validam schema/prefixos, normalizam `anchors` e relações, gravam no Markdown + Ledger (`ledger_entries` + `tenants/<t>/ledger/transactions.jsonl`), sincronizam no SQLite e suportam `--commit`.
- **`core/ingestion/`**: `signal-schema.js` (envelope `KnowledgeSignal`), `noise-gate.js`, `extractor.js` (parser `.vtt` do Teams + extrator determinístico plugável para LLM futura), `entity-resolver.js` (`NEW` / `UPDATE` / `SUPERSEDE` / `DRIFT`) e `pipeline.js` (`ingestSignal` / `ingestBatch`).
- **`core/connectors/`**: `base-connector.js` (contrato com checkpoints incrementais) e `transcript-drop.js` (lê `.vtt`/`.txt`/`.md` de `inbox/<tenant>/` ou `--file`).
- **`core/digest.js`**: gera digests executivos em `knowledge-base/tenants/<tenant>/digests/digest-<period>.md`.
- **`core/store/sqlite-store.js`**: adicionada tabela `ledger_entries` (1 linha por `source_id` com `history_json` embutido) e métodos `upsertLedgerEntry`, `getLedgerBySourceId` e `queryLedger`.
- **`core/tenant.js`**: adicionado `parent_group` opcional no `tenant.json` + pastas `ledger/` e `digests/` (ignoradas pelo `validate.js`).
- **CLI `scripts/brain.js`**: novos comandos `observe`, `decide`, `ingest`, `ledger` e `digest` (todos com `--json` e `--commit`).
- **`tests/ingestion-pipeline.test.js`**: suíte completa validando noise gate, `.vtt` do Teams, idempotência, histórico embutido no Ledger, detecção de Drift, supersede, observações, digests e commit Git atômico isolado.

### Como testar essa semana com um caso real
```powershell
# 1. Criar seu time (tenant)
node scripts/brain.js tenant:init cobranca --name "Cobrança" --group "credito"

# 2. (Opcional) Importar seu graph-index.json atual de 2.000 nós
node scripts/import-graph-json.js "C:\caminho\graph-index.json" --tenant cobranca --kb-root "C:\caminho\repo-antigo"

# 3. Jogar uma transcrição .vtt do Teams em inbox/cobranca/ (ou usar --file) e simular primeiro
node scripts/brain.js ingest --tenant cobranca --file "C:\caminho\reuniao.vtt" --dry-run

# 4. Ingerir de verdade (adicione --commit para já gerar 1 commit Git atômico)
node scripts/brain.js ingest --tenant cobranca --file "C:\caminho\reuniao.vtt"

# 5. Registrar uma decisão ou observação rápida via tool fechada
node scripts/brain.js observe --tenant cobranca --summary "Incidente resolvido após reprocessar fila" --actor "Gabriel"
node scripts/brain.js decide --tenant cobranca --title "Novo limite de retentativas" --decision "Reduzir de 5 para 3 tentativas" --by "Gabriel" --anchors "concept:cobranca/retentativas"

# 6. Conferir conflitos, ledger e gerar o digest da semana
node scripts/brain.js conflicts
node scripts/brain.js ledger --tenant cobranca
node scripts/brain.js digest --tenant cobranca --days 7 --write
```

---

## 4. Parte 3 — Conectores Reais (`Azure DevOps` + `Jira` + `Teams / Copilot Studio`)

**Objetivo:** alimentar o grafo automaticamente a partir das ferramentas do dia a dia e habilitar **ações com contexto** no chat.

### 4.1 Azure DevOps (`connectors/azure-devops/`)
- **Repos:** evoluir o `repo-analyzer` para emitir `KnowledgeSignal` com `source_type: code`, registrando commit hash e inferindo `anchors` (`repo:...`, `db:...`).
- **PRs mergeados:** leitura incremental (por data/ID no `connector_checkpoints`) para detectar mudanças de regra implementada e gerar alertas de **Drift** (código × documentação/reunião).
- **Wikis:** importação inicial e sync de alterações relevantes.
- **Config por time:** lida de `tenants/<slug>/tenant.json` (`connectors.azure_devops`).

### 4.2 Jira (`connectors/jira/`)
- **Inbound (leitura):** sincroniza Epics, Stories, Bugs e incidentes das `project_keys` definidas no `tenant.json`, gerando `anchors` (`jira:COB-123`) e relacionando com decisões/regras/serviços.
- **Outbound (ação):** tool `create_jira_issue` que recebe o contexto de uma thread + sub-grafo relacionado (serviço dono, regras afetadas, especialista) e cria o card no projeto Jira certo.

### 4.3 Teams & Microsoft Copilot Premium (`connectors/teams/`)
- **Captura com permissão mínima (sem precisar de Admin global):**
  - Transcrições de reunião salvas pelo Teams no OneDrive/SharePoint → puxadas via conector ou Power Automate para o pipeline (`source_type: meeting`).
  - Threads importantes → fluxo Power Automate *"Para uma mensagem selecionada"* (ou menção `@bot registra isso`) enviando a thread como `KnowledgeSignal`.
- **Consumo no Teams em 2 estágios:**
  - **Estágio A (Zero infra):** Azure Pipeline executa sync + `export-for-teams.js` paginado por tenant e publica no SharePoint consumido pelo Copilot Studio.
  - **Estágio B (Ao vivo — nível "Empresa X"):** API HTTP/OpenAPI + MCP Server sobre o `GraphStore`, conectada ao Copilot Studio Premium expondo:
    - `search_knowledge`, `get_subgraph`, `who_knows`, `get_conflicts`, `ingest_signal` e `create_jira_issue`.

### Critérios de pronto da Parte 3
- Pelo menos 1 conector de leitura real (Azure DevOps ou Jira) sincronizando via checkpoint incremental em um tenant de teste.
- Exportação paginada por tenant pronta para SharePoint (sem perder itens acima de 2.000 nós) **ou** endpoint OpenAPI/MCP testável no Copilot Studio Premium.
- Ação `create_jira_issue` validada com dry-run e payload real.

---

## 5. Parte 4 — Company Brain Federado & Escala Corporativa / Produto

**Objetivo:** unir múltiplos times em um único cérebro consultável de qualquer lugar e preparar para escala real (ou evolução como produto/SaaS genérico).

- **Federação Multi-Time:** adicionar 2º e 3º tenants reais (ex.: `pagamentos`, `cartao`, `contratacao`) e validar a costura automática por `anchors` (`db:...`, `repo:...`, `jira:...`, `concept:...`) e consultas cross-time (*"quem mexe nessa tabela além de Cobrança?"*).
- **Adapter `PostgresGraphStore`:** implementar `core/store/graph-store.js` usando PostgreSQL (`JSONB` + `tsvector` + `WITH RECURSIVE` + `pgvector` opcional). Funciona tanto em servidor interno do banco quanto em **Neon / Supabase (free tier)** para laboratório externo.
- **Busca Híbrida:** combinar FTS (exata/léxica) + embeddings vetoriais (semântica) para perguntas abertas sem termos exatos.
- **Governança Multi-Tenant:** controle de visibilidade/acesso por tenant para dados sensíveis e auditoria de conflitos cross-time.
- **Interface Visual Web:** evoluir `web/` para filtrar por tenant, destacar arestas federadas (`shares_anchor`) e listar alertas de Drift (`conflicts`).
- **Estacionado (Futuro):** reconectar a Squad de desenvolvimento/código ao Cérebro Vivo para implementar/testar demandas usando o grafo federado.
