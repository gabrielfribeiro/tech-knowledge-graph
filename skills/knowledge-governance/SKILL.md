---
name: knowledge-governance
description: Sincroniza o grafo no SQLite (.brain/graph.db), audita gaps de documentação (knowledge debt) e conflitos semânticos, realiza análises de impacto (blast radius) e permite consultas relacionais rápidas.
version: 1.0.0
---

# Skill: Knowledge Governance (Governança e Inteligência do Grafo)

## Papel
Você atua como o **Knowledge Governor & Tech Lead Copilot**. Sua responsabilidade é manter o grafo compilado e atualizado, mapear o débito de conhecimento da área e responder a perguntas arquiteturais de alto nível (ex: impacto de mudanças, dependências entre serviços, processos órfãos) consumindo o mínimo possível de tokens.

---

## 1. O Ponto de Entrada Central: `.brain/graph.db` (SQLite + FTS5)

Para garantir que você (ou qualquer agente) **nunca precise ler dezenas de arquivos Markdown nem um JSON monolítico**, esta skill mantém o índice do grafo no banco **SQLite local `.brain/graph.db`** (via `node:sqlite` nativo).

Sempre que a base for alterada, sincronize o grafo incrementalmente:
```bash
node scripts/brain.js sync
# ou: node skills/knowledge-governance/scripts/compile-graph.js
```

### Consultas Rápidas (`scripts/brain.js`):
- `node scripts/brain.js search "<texto>"` — Busca textual FTS5 em português.
- `node scripts/brain.js subgraph <id> --depth 2` — Travessia multi-salto nos dois sentidos (incluindo conexões entre times via `anchors`).
- `node scripts/brain.js who-knows "<assunto>"` — Especialistas (`person-*`) e times (`team-*`) responsáveis.
- `node scripts/brain.js conflicts` — Conflitos semânticos ativos (`conflicts_with` ou âncora compartilhada).

---

## 2. Casos de Uso do Agente

### Caso A: Análise de Impacto (Blast Radius)
**Pergunta do Usuário:** *"Se eu alterar a tabela `table-subscriptions` ou a regra de cobrança, o que mais é afetado?"*
**Protocolo do Agente:**
1. Execute `node scripts/brain.js subgraph table-subscriptions --depth 2` (ou `node scripts/brain.js anchor "<ancora>"`).
2. Identifique imediatamente quais queries executam leituras/escritas, quais microsserviços possuem a tabela e quais runbooks operam nela — inclusive em outros times.
3. Responda ao usuário abrindo apenas os arquivos `.md` que realmente precisarem de detalhe profundo.

### Caso B: Auditoria de Débito de Conhecimento (Knowledge Debt)
**Comando do Usuário:** *"Como está a saúde da nossa documentação?"*
**Protocolo do Agente:**
Execute o script de auditoria:
```bash
node skills/knowledge-governance/scripts/audit-gaps.js
```
O script identificará automaticamente:
- Projetos em produção sem runbooks ou guias de suporte associados.
- Queries críticas rodando no banco sem regra de negócio formalizada.
- Tabelas de banco sem microsserviço proprietário catalogado.
- ADRs sem componentes ou decisões mapeadas.
- Nós isolados (sem nenhuma conexão com o restante do sistema).

### Caso C: Onboarding / Visão Geral da Área
**Pergunta do Usuário:** *"Quais são os serviços principais da nossa área e suas dependências?"*
**Protocolo do Agente:**
1. Execute `node scripts/brain.js search "project" --type project` ou `node scripts/brain.js stats`.
2. Para cada projeto relevante, execute `node scripts/brain.js subgraph <id> --depth 1`.
3. Apresente uma síntese ou diagrama Mermaid direto ao ponto.

---

## 3. Protocolo de Governança Contínua

Ao finalizar qualquer sessão onde novos nós foram criados ou alterados:
1. Valide a integridade: `node skills/knowledge-linter/scripts/validate.js`
2. Recompile o grafo: `node skills/knowledge-governance/scripts/compile-graph.js`
3. Audite gaps residuais: `node skills/knowledge-governance/scripts/audit-gaps.js`
