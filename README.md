# Antigravity Addon (`rastrokit-antigravity`)

Addon oficial do Rastro para observar sessões de agentes **Antigravity** localmente (sem API externa):

- **Histórico passado:** lê os arquivos `transcript.jsonl` gravados em `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl` mesmo para sessões iniciadas antes de o Rastro abrir.
- **Ao vivo:** detecta conversas com atividade recente e atualiza o bloco em tempo real no **Observar** (`isLive`), persistindo blocos encerrados no JSONL local.
- **Contexto rico:** extrai os pedidos do usuário (`USER_EXPLICIT`), contagem de prompts/passos, modelo utilizado e arquivos manipulados por ferramentas.
