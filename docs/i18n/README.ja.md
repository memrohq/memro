# Memro：コーディングエージェントのための長期記憶と協調

[English](../../README.md) | [Español](README.es.md) | [简体中文](README.zh-CN.md) | [Français](README.fr.md) | **日本語** | [Deutsch](README.de.md) | [Português (Brasil)](README.pt-BR.md)

**コーディングエージェントが過去のセッションで学んだことを覚え、どのツールでもあなたが決めたルールに従い、互いのファイルを上書きしなくなります。** Claude Code、Codex、Cursor、Gemini CLI、OpenCode に対応。普通のターミナルでも、herdr、T3 Code、Orca の中でも使えます。

```bash
npx memro-cli connect   # 記憶と協調：ツールを選んで、サインインは一度だけ
npx memro-cli init      # アカウントなしでも：ルールは .memro/rules.md に、フックは各エージェントツールに
```

<p align="center">
  <img src="../assets/memro-coordination.gif" width="720" alt="Memro: agents in herdr, T3 Code and Orca">
</p>

- **セッションやツールをまたいで記憶：** あるツールで保存した決定・修正・好みが、次のセッションで、どのツールからでも呼び出されます。
- **すべてのエージェントが守るルール：** プロンプト中の「絶対に〜しない」「常に〜する」「今後は〜」は、あなたの言葉のまま `.memro/rules.md` に保存され、毎回のプロンプトで全エージェントに表示されます。
- **worktree をまたいだ協調：** 同じチェックアウト内の編集は、ファイルを持っているエージェントを待ちます。worktree 間では Git のマージ予測を使い、きれいにマージできるときは黙り、衝突するときは両方のエージェントに具体的な指示を出します。
- **すべてのエージェントを確認・連絡：** `npx memro-cli agents` で状態と編集中のファイルを一覧でき、`send` でメッセージを送り、待機中のエージェントを起こせます。
- **チームのコンテキストも：** Slack、GitHub、Linear、Notion ほか[40 以上のコネクタ](https://memro.co/docs/connectors.html)。ホスト版でも、Docker でのセルフホストでも使えます。

## クイックスタート

```bash
npx memro-cli connect
npx memro-cli status
```

アシスタントにこう伝えます：*「メインのデータベースは pgvector 付きの PostgreSQL 16 だと覚えておいて」*。セッションを再起動して聞きます：*「使っているデータベースと拡張機能は？」*

### Docker でセルフホスト

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env              # ハイブリッド検索には OPENAI_API_KEY を追加
docker compose up -d
curl http://localhost:8081/health
```

**ソース公開（source-available）：** 個人利用・研究・その他の非商用利用は無料（セルフホストを含む）。商用利用は [Memro Cloud](https://memro.co/pricing/) または商用ライセンスで（[PolyForm Noncommercial 1.0.0](../../LICENSE)）。

---

このページは README の冒頭部分の翻訳です。完全なドキュメントは英語版をご覧ください：[README.md](../../README.md)。翻訳の修正を歓迎します。
