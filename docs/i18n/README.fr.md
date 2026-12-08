# Memro : mémoire à long terme et coordination pour les agents de code

[English](../../README.md) | [Español](README.es.md) | [简体中文](README.zh-CN.md) | **Français** | [日本語](README.ja.md) | [Deutsch](README.de.md) | [Português (Brasil)](README.pt-BR.md)

**Vos agents de code se souviennent de ce que les sessions précédentes ont appris, suivent les règles que vous fixez dans chaque outil et arrêtent d'écraser les fichiers des autres.** Claude Code, Codex, Cursor, Gemini CLI et OpenCode, dans un terminal classique ou dans herdr, T3 Code et Orca.

```bash
npx memro-cli connect   # mémoire et coordination : choisissez vos outils, une seule connexion
npx memro-cli init      # ou sans compte : règles dans .memro/rules.md, hooks dans chaque outil d'agent
```

<p align="center">
  <img src="../assets/memro-coordination.gif" width="720" alt="Memro: agents in herdr, T3 Code and Orca">
</p>

- **Se souvient d'une session et d'un outil à l'autre :** une décision, un correctif ou une préférence enregistrés dans un outil reviennent à la session suivante, dans n'importe quel outil.
- **Des règles que chaque agent suit :** « ne jamais… », « toujours… », « à partir de maintenant… » dans un prompt est enregistré dans `.memro/rules.md` avec vos mots et montré à chaque agent à chaque prompt.
- **Coordination entre worktrees :** dans un même checkout, les modifications attendent celui qui tient le fichier. Entre worktrees, Memro utilise la prédiction de merge de Git pour rester silencieux quand le merge est propre et donner aux deux agents des consignes précises en cas de conflit.
- **Voir et contacter chaque agent :** `npx memro-cli agents` les liste avec leur état et leurs fichiers ; `send` envoie un message et réveille un agent inactif.
- **Le contexte de votre équipe aussi :** Slack, GitHub, Linear, Notion et [plus de 40 autres](https://memro.co/docs/connectors.html), hébergé ou auto-hébergé avec Docker.

## Démarrage rapide

```bash
npx memro-cli connect
npx memro-cli status
```

Dans votre assistant, dites : *« Souviens-toi que notre base de données principale est PostgreSQL 16 avec pgvector. »* Redémarrez la session et demandez : *« Quelle base de données et quelles extensions utilisons-nous ? »*

### Auto-hébergement avec Docker

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env              # ajoutez OPENAI_API_KEY pour la recherche hybride
docker compose up -d
curl http://localhost:8081/health
```

**Code source disponible (source-available) :** gratuit pour un usage personnel, de recherche et tout autre usage non commercial, auto-hébergement compris ; l'usage commercial passe par [Memro Cloud](https://memro.co/pricing/) ou une licence commerciale ([PolyForm Noncommercial 1.0.0](../../LICENSE)).

---

Cette page traduit la première partie du README. La documentation complète est en anglais : [README.md](../../README.md). Les corrections de traduction sont bienvenues.
