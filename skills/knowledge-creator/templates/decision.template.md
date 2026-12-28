---
id: dec-{{slug}}
type: decision
title: "{{title}}"
status: active # active | superseded | revoked | draft
source_type: manual # manual | code | teams | meeting | jira | azdo
source_ref: "{{source_ref}}"
decided_by:
  - "[[person-{{decider}}]]"
valid_from: {{date}}
updated_at: {{date}}
anchors:
  - "{{anchor}}"
tags: [decision, {{tags}}]
---

# {{title}}

## Contexto
{{context}}

## Decisão
{{decision}}

## Impacto
- **Serviços:** `[[proj-service]]`
- **Regras:** `[[rule-name]]`
- **Tabelas:** `[[table-name]]`
