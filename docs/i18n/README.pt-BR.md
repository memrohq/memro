# Memro: memória de longo prazo e coordenação para agentes de programação

[English](../../README.md) | [Español](README.es.md) | [简体中文](README.zh-CN.md) | [Français](README.fr.md) | [日本語](README.ja.md) | [Deutsch](README.de.md) | **Português (Brasil)**

**Seus agentes de programação lembram o que sessões anteriores aprenderam, seguem as regras que você define em cada ferramenta e param de sobrescrever os arquivos uns dos outros.** Claude Code, Codex, Cursor, Gemini CLI e OpenCode, em um terminal comum ou no herdr, T3 Code e Orca.

```bash
npx memro-cli connect   # memória e coordenação: escolha suas ferramentas, um único login
npx memro-cli init      # ou sem conta: regras em .memro/rules.md, hooks em cada ferramenta de agente
```

<p align="center">
  <img src="../assets/memro-coordination.gif" width="720" alt="Memro: agents in herdr, T3 Code and Orca">
</p>

- **Lembra entre sessões e ferramentas:** uma decisão, correção ou preferência salva em uma ferramenta volta na próxima sessão, em qualquer ferramenta.
- **Regras que todo agente segue:** "nunca…", "sempre…", "de agora em diante…" em um prompt é salvo em `.memro/rules.md` com as suas palavras e mostrado a cada agente em cada prompt.
- **Coordenação entre worktrees:** edições no mesmo checkout esperam quem está com o arquivo. Entre worktrees, o Memro usa a previsão de merge do Git para ficar em silêncio em merges limpos e dar aos dois agentes orientações exatas sobre conflitos.
- **Veja e fale com cada agente:** `npx memro-cli agents` lista todos com status e arquivos; `send` entrega uma mensagem e acorda um agente ocioso.
- **O contexto do seu time também:** Slack, GitHub, Linear, Notion e [mais de 40 outros](https://memro.co/docs/connectors.html), na nuvem ou auto-hospedado com Docker.

## Início rápido

```bash
npx memro-cli connect
npx memro-cli status
```

No seu assistente, diga: *"Lembre que nosso banco de dados principal é PostgreSQL 16 com pgvector."* Reinicie a sessão e pergunte: *"Que banco de dados e extensões usamos?"*

### Auto-hospedagem com Docker

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env              # adicione OPENAI_API_KEY para a busca híbrida
docker compose up -d
curl http://localhost:8081/health
```

**Código disponível (source-available):** gratuito para uso pessoal, de pesquisa e outros usos não comerciais, incluindo auto-hospedagem; uso comercial roda no [Memro Cloud](https://memro.co/pricing/) ou com uma licença comercial ([PolyForm Noncommercial 1.0.0](../../LICENSE)).

---

Esta página traduz a primeira parte do README. A documentação completa está em inglês: [README.md](../../README.md). Correções na tradução são bem-vindas.
