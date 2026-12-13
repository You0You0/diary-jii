# 参与日记姬

欢迎带着一个具体场景来：哪条消息没有按预期保存？哪个步骤让你不敢继续？用虚构内容复现，比粘贴真实对话更有帮助。涉及隐私或安全问题时，请先看 [安全反馈](SECURITY.md)。

## 本地验证

使用 Node.js 24 和 npm，在项目根目录执行：

```sh
npm ci
npm run check
```

测试用 Node 内置 SQLite 加载 `schema.sql`，用模拟请求代替 Telegram 和 DeepSeek。无需云账号、密钥或真实日记。单独验证一个场景可运行 `node --test tests/conversation.test.mjs`。构建产物位于 `dist/worker.js`，无需提交。

## 从哪里改起

| 改动 | 入口和回归重点 |
| --- | --- |
| 命令与路由 | `src/handlers.js`、`src/commands.js`：检查普通记录、对话中、问答中和超时后的行为。 |
| 对话日记 | `src/conversation.js`：预览不是保存，继续补充不能覆盖已有草稿。 |
| 问答与记忆 | `src/agent_session.js`、`src/agent.js`、`src/tools.js`、`src/memory.js`：检查账号隔离及确认操作。 |
| 存储与媒体 | `src/db.js`、`schema.sql`、`src/vision.js`：验证同一天多次追加后，标签和附件仍对应正确段落。 |
| 网页与复盘 | `src/api.js`、`src/insights.js`：用虚构数据验证空状态和有数据的页面。 |

## 提交前

1. 一次解决一个问题。行为有变化时，补一条能说明区别的测试；新增命令同步更新帮助、命令菜单和 README。
2. 修改表结构时说明旧库如何升级和回退。初始化脚本不能代替存量数据迁移。
3. 运行 `npm run check` 和 `git diff --check`。只提交源码、必要的锁文件和文档，不提交本地配置、数据库、日志、导出文件或生成的 Worker。
4. 在 PR 中写清使用场景、验证步骤和结果；截图和示例一律使用虚构数据。
