# Memro: Langzeitgedächtnis und Koordination für Coding-Agents

[English](../../README.md) | [Español](README.es.md) | [简体中文](README.zh-CN.md) | [Français](README.fr.md) | [日本語](README.ja.md) | **Deutsch** | [Português (Brasil)](README.pt-BR.md)

**Deine Coding-Agents erinnern sich an das, was frühere Sitzungen gelernt haben, halten sich in jedem Tool an deine Regeln und überschreiben nicht mehr gegenseitig ihre Dateien.** Claude Code, Codex, Cursor, Gemini CLI und OpenCode, im normalen Terminal oder in herdr, T3 Code und Orca.

```bash
npx memro-cli connect   # Gedächtnis und Koordination: Tools auswählen, eine Anmeldung
npx memro-cli init      # oder ohne Konto: Regeln in .memro/rules.md, Hooks in jedem Agent-Tool
```

<p align="center">
  <img src="../assets/memro-coordination.gif" width="720" alt="Memro: agents in herdr, T3 Code and Orca">
</p>

- **Erinnert sich über Sitzungen und Tools hinweg:** Eine Entscheidung, ein Fix oder eine Vorliebe, die in einem Tool gespeichert wurde, ist in der nächsten Sitzung wieder da, in jedem Tool.
- **Regeln, an die sich jeder Agent hält:** „nie…“, „immer…“, „ab jetzt…“ in einem Prompt wird mit deinen Worten in `.memro/rules.md` gespeichert und jedem Agent bei jedem Prompt gezeigt.
- **Koordination über Worktrees hinweg:** Änderungen im selben Checkout warten auf den, der die Datei hält. Zwischen Worktrees nutzt Memro Gits Merge-Vorhersage: still bei sauberen Merges, genaue Hinweise für beide Agents bei Konflikten.
- **Jeden Agent sehen und anschreiben:** `npx memro-cli agents` listet sie mit Status und Dateien; `send` stellt eine Nachricht zu und weckt einen untätigen Agent.
- **Auch der Kontext deines Teams:** Slack, GitHub, Linear, Notion und [über 40 weitere](https://memro.co/docs/connectors.html), gehostet oder selbst gehostet mit Docker.

## Schnellstart

```bash
npx memro-cli connect
npx memro-cli status
```

Sag deinem Assistenten: *„Merke dir, dass unsere Hauptdatenbank PostgreSQL 16 mit pgvector ist.“* Starte die Sitzung neu und frag: *„Welche Datenbank und welche Erweiterungen nutzen wir?“*

### Selbst hosten mit Docker

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env              # OPENAI_API_KEY für die hybride Suche eintragen
docker compose up -d
curl http://localhost:8081/health
```

**Quelloffen einsehbar (source-available):** kostenlos für private, wissenschaftliche und andere nicht-kommerzielle Nutzung, auch selbst gehostet; kommerzielle Nutzung über [Memro Cloud](https://memro.co/pricing/) oder eine kommerzielle Lizenz ([PolyForm Noncommercial 1.0.0](../../LICENSE)).

---

Diese Seite übersetzt den ersten Teil der README. Die vollständige Dokumentation ist auf Englisch: [README.md](../../README.md). Korrekturen an der Übersetzung sind willkommen.
