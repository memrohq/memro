# Memro：面向编程智能体的长期记忆与协作

[English](../../README.md) | [Español](README.es.md) | **简体中文** | [Français](README.fr.md) | [日本語](README.ja.md) | [Deutsch](README.de.md) | [Português (Brasil)](README.pt-BR.md)

**你的编程智能体会记住之前会话学到的东西，在每个工具里遵守你定下的规则，并且不再互相覆盖文件。** 支持 Claude Code、Codex、Cursor、Gemini CLI 和 OpenCode，可在普通终端或 herdr、T3 Code、Orca 中使用。

```bash
npx memro-cli connect   # 记忆与协作：选择你的工具，一次登录
npx memro-cli init      # 或无需账号：规则存于 .memro/rules.md，钩子装进每个智能体工具
```

<p align="center">
  <img src="../assets/memro-coordination.gif" width="720" alt="Memro: agents in herdr, T3 Code and Orca">
</p>

- **跨会话、跨工具记忆：** 在一个工具里保存的决定、修复或偏好，会在下一次会话、任何工具中被想起。
- **每个智能体都遵守的规则：** 提示里的“永远不要……”“总是……”“从现在起……”会按你的原话保存到 `.memro/rules.md`，并在每次提示时展示给每个智能体。
- **跨 worktree 协作：** 同一检出目录中的编辑会等待持有者。跨 worktree 时，Memro 用 Git 的合并预测：合并干净时保持安静，有冲突时给双方精确的指引。
- **查看并联系每个智能体：** `npx memro-cli agents` 列出它们的状态和文件；`send` 发送消息，并唤醒空闲的智能体。
- **团队上下文也在其中：** Slack、GitHub、Linear、Notion 以及[40 多个其他连接器](https://memro.co/docs/connectors.html)，可托管，也可用 Docker 自托管。

## 快速开始

```bash
npx memro-cli connect
npx memro-cli status
```

在你的助手里说：*“记住，我们的主数据库是带 pgvector 的 PostgreSQL 16。”* 重启会话后问：*“我们用的是什么数据库和扩展？”*

### 用 Docker 自托管

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env              # 添加 OPENAI_API_KEY 以启用混合搜索
docker compose up -d
curl http://localhost:8081/health
```

**源码可用（source-available）：** 个人、研究及其他非商业用途免费，包括自托管；商业用途请使用 [Memro Cloud](https://memro.co/pricing/) 或商业许可（[PolyForm Noncommercial 1.0.0](../../LICENSE)）。

---

本页翻译了 README 的开头部分。完整文档为英文：[README.md](../../README.md)。欢迎改进翻译。
