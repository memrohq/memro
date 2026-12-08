# Memro: memoria a largo plazo y coordinación para agentes de programación

[English](../../README.md) | **Español** | [简体中文](README.zh-CN.md) | [Français](README.fr.md) | [日本語](README.ja.md) | [Deutsch](README.de.md) | [Português (Brasil)](README.pt-BR.md)

**Tus agentes de programación recuerdan lo que aprendieron en sesiones anteriores, siguen las reglas que defines en cada herramienta y dejan de sobrescribir los archivos de los demás.** Claude Code, Codex, Cursor, Gemini CLI y OpenCode, en una terminal normal o en herdr, T3 Code y Orca.

```bash
npx memro-cli connect   # memoria y coordinación: elige tus herramientas, un solo inicio de sesión
npx memro-cli init      # o sin cuenta: reglas en .memro/rules.md, hooks en cada herramienta de agentes
```

<p align="center">
  <img src="../assets/memro-coordination.gif" width="720" alt="Memro: agents in herdr, T3 Code and Orca">
</p>

- **Recuerda entre sesiones y herramientas:** una decisión, una corrección o una preferencia guardada en una herramienta vuelve en la siguiente sesión, en cualquier herramienta.
- **Reglas que todos los agentes siguen:** "nunca…", "siempre…", "a partir de ahora…" en un prompt se guarda en `.memro/rules.md` con tus palabras y se muestra a cada agente en cada prompt.
- **Coordinación entre worktrees:** las ediciones en el mismo checkout esperan a quien tiene el archivo. Entre worktrees, Memro usa la predicción de merge de Git para callar en merges limpios y dar a ambos agentes indicaciones exactas sobre los conflictos.
- **Ve y escribe a cada agente:** `npx memro-cli agents` los lista con su estado y sus archivos; `send` entrega un mensaje y despierta a un agente inactivo.
- **También el contexto de tu equipo:** Slack, GitHub, Linear, Notion y [más de 40](https://memro.co/docs/connectors.html), en la nube o autoalojado con Docker.

## Inicio rápido

```bash
npx memro-cli connect
npx memro-cli status
```

En tu asistente, di: *"Recuerda que nuestra base de datos principal es PostgreSQL 16 con pgvector."* Reinicia la sesión y pregunta: *"¿Qué base de datos y extensiones usamos?"*

### Autoalojado con Docker

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env              # añade OPENAI_API_KEY para la búsqueda híbrida
docker compose up -d
curl http://localhost:8081/health
```

**Código disponible (source-available):** gratis para uso personal, de investigación y otros usos no comerciales, incluido el autoalojamiento; el uso comercial funciona en [Memro Cloud](https://memro.co/pricing/) o con una licencia comercial ([PolyForm Noncommercial 1.0.0](../../LICENSE)).

---

Esta página traduce la primera parte del README. La documentación completa está en inglés: [README.md](../../README.md). Se agradecen correcciones de la traducción.
