# Arquitetura do Knowledge Graph Agnóstico para Agentes de IA

Este documento descreve a arquitetura técnica da base de conhecimento projetada para ser consultada e mantida primordialmente por **Agentes de IA**, mantendo compatibilidade nativa com visualizadores humanos como **Obsidian** e repositórios **Git**.

---

## 1. Problema de Engenharia

Quando agentes de IA consomem documentação técnica em grafos tradicionais:
- **Sobrecarga de Contexto (Token Bloat):** Documentos monolíticos ou navegação cega de link em link aumentam drasticamente o custo e a latência.
- **Incompatibilidade de Plugins:** Recursos como Dataview do Obsidian executam no runtime do aplicativo desktop; agentes lendo arquivos brutos no disco não enxergam esses resultados dinâmicos.

## 2. A Solução: Tríade de Governança

A solução adota três skills operacionais com responsabilidades isoladas:

```
                  ┌────────────────────────┐
                  │    Entrada de Dados    │
                  └───────────┬────────────┘
                              │
                              ▼
                  ┌────────────────────────┐
                  │   1. Skill de Criação  │ ──► Gera nós atômicos (100-300 tokens)
                  │  (knowledge-creator)   │     com Frontmatter YAML estrito.
                  └───────────┬────────────┘
                              │
                              ▼
                  ┌────────────────────────┐
                  │  2. Skill de Validação │ ──► Linter de integridade referencial,
                  │   (knowledge-linter)   │     validação de schemas e links órfãos.
                  └───────────┬────────────┘
                              │
                              ▼
                  ┌────────────────────────┐
                  │ 3. Skill de Governança │ ──► Sincroniza o grafo no SQLite (.brain/graph.db)
                  │ (knowledge-governance) │     com FTS5, tenants e âncoras federadas.
                  └────────────────────────┘
```

## 3. O Conceito de Grafo Compilado (SQLite `.brain/graph.db`)

Para evitar que o agente faça "hopping" cego ou leia um JSON gigante com milhares de nós, o compilador sincroniza os arquivos Markdown (versionados no Git) em um banco **SQLite local nativo (`node:sqlite` + FTS5)** em `.brain/graph.db` (ignorado no Git e reconstruível a qualquer momento via `node scripts/brain.js sync`).

Principais tabelas:
- **`tenants`**: manifestos dos times/domínios (`knowledge-base/tenants/<time>/tenant.json`).
- **`nodes`**: ID canônico (`<tenant>:<slug>` ou `<slug>` em `shared`), tipo, título, status, proveniência (`source_type`/`source_ref`), `content_hash` (sync incremental) e corpo em texto.
- **`edges`**: arestas explícitas e arestas federadas (`origin = 'anchor'`, geradas automaticamente quando nós compartilham a mesma âncora global).
- **`node_anchors`**: âncoras universais (`db:...`, `repo:...`, `concept:...`, `person:...`, `team:...`) que conectam times diferentes no Company Brain e permitem detectar conflitos semânticos reais.
- **`nodes_fts`**: índice textual FTS5 em português (`unicode61 remove_diacritics 2`).
- **`connector_checkpoints`**: estado/cursor incremental para conectores de entrada (Azure DevOps, Jira, Teams).

### Migração de Bases Legadas (`graph-index.json`)
Para importar uma base antiga baseada em `graph-index.json` para o novo modelo SQLite multi-tenant, utilize:
```bash
node scripts/import-graph-json.js <caminho-graph-index.json> --tenant <time> [--kb-root <pasta>] [--materialize-md]
```

### Vantagens:
- **Resolução em Milissegundos:** Consultas FTS5, travessias multi-salto (`WITH RECURSIVE`), detecção de conflitos e `who-knows` direto na memória do SQLite.
- **Sem Limite de Arquivo JSON:** Escala facilmente para dezenas de milhares de nós sem estourar janela de contexto da IA.
- **Carregamento Seletivo:** A LLM consulta o grafo via CLI/API e abre apenas os nós relevantes para a pergunta.
