# 部署自己的日记姬

目标是让一个仅供自己私聊的 Telegram Bot 能够保存和查阅日记。建议第一次先不启用 AI，用虚构内容验证，再决定是否接入模型。已部署的用户请先备份现有配置和数据库，不要覆盖自己的 `wrangler.toml`。

## 1. 准备并检查项目

- Node.js 24 和 npm。项目锁定了 Wrangler 和 esbuild，不必全局安装。
- 一个可以使用 Workers 和 D1 的 Cloudflare 账号。
- 在 Telegram 的 [@BotFather](https://t.me/BotFather) 发送 `/newbot`，保存 Bot 用户名和 Token。另准备自己 Telegram 账号的**数字用户 ID**，它不是手机号、用户名或机器人的 ID。

在项目根目录执行：

```sh
npm ci
npm run check
npx wrangler login
```

如果是首次配置，复制模板。macOS / Linux 用 `cp wrangler.example.toml wrangler.toml`，PowerShell 用 `Copy-Item wrangler.example.toml wrangler.toml`。下文只编辑副本，不在示例文件里填真实值。

## 2. 创建 D1 并填写配置

```sh
npx wrangler d1 create diary-db
```

把输出中的 `database_id` 填回 `wrangler.toml` 已有的 `[[d1_databases]]` 段，不要重复添加绑定。若工具询问是否自动写入配置，可选择手动填写。

| 配置项 | 如何填写 |
| --- | --- |
| `name` | Worker 名，默认 `diary-jii`。如与已有服务重名，请先更改，避免覆盖。 |
| `binding` | 保持 `DB`，代码使用 `env.DB`。 |
| `database_name` / `database_id` | 自己创建的数据库名称和 ID。模板全零 ID 必须替换。 |
| `BOT_USERNAME` | Bot 用户名，不含 `@`。用于网页跳转。 |
| `ALLOWED_USERS` | 引号内填自己的 Telegram 数字 ID；多个主账号用英文逗号分隔。空值拒绝普通访问。绑定账号会共享主账号数据。 |
| `WORKER_URL` | 首次可留空。部署后填完整 HTTPS 地址，末尾不带 `/`，不含 `/webhook`。用于报告链接。 |

确认目标数据库无误，再初始化**远程新库**：

```sh
npx wrangler d1 execute diary-db --remote --file=schema.sql
```

若使用其他数据库名，请同步替换命令里的 `diary-db`。`schema.sql` 用于初始化，不保证旧表会自动加列；升级已有数据库前先核对结构差异并备份。

## 3. 部署 Worker，设置机密

```sh
npm run deploy
```

记下实际输出的 HTTPS 地址，填入 `WORKER_URL`，再运行一次 `npm run deploy`。在 Cloudflare 尚未开通默认子域时，按控制台提示先完成开通。随后逐条运行，在交互提示中输入值，不要把值追加在命令后：

```sh
npx wrangler secret put BOT_TOKEN
npx wrangler secret put CRON_SECRET
```

- `BOT_TOKEN`：BotFather 给出的 Token。
- `CRON_SECRET`：自行生成的独立随机字符串，保护 `/setup` 和手动 `/cron/*` 入口。可以用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 在本机生成并妥善保管。
- `DEEPSEEK_API_KEY`：可选，确认接受 [数据处理方式](SECURITY.md) 后再运行 `npx wrangler secret put DEEPSEEK_API_KEY`。模型名称集中在 `src/constants.js`，图片描述还需要账号支持相应视觉模型。定时任务和后台处理也可能消耗额度。

## 4. 注册 Webhook 和命令菜单

先打开 `https://你的域名/health`，预期返回包含 `"status":"ok"` 的 JSON。它只检查 Worker 是否能响应，不代表数据库、Telegram 或模型已连通。

在**自己的终端**执行以下命令，把 `https://example.com` 替换成上一步的 Worker 地址。启动后按提示输入 `CRON_SECRET`。命令只打印两项注册结果，不必把含密钥的完整链接粘贴到浏览器中。

```sh
npm run setup -- https://example.com
```

两项都应为 `true`。输入会在终端回显，请在私密环境操作。现有 `/setup` 通过查询参数接收 `key`，服务端请求日志可能包含该值，请勿公开日志。每个 Bot 请只注册到一个目标环境；换域名后要更新 `WORKER_URL`、重新部署并重新注册。

## 5. 私聊验收

1. 在 Telegram 向自己的 Bot 发 `/start`，确认出现菜单。
2. 依次发 `平静 散步经过河边` 和 `桥上的灯亮了`，再发 `/read`，应能看到两段带时间的文字。
3. 用 `/search 河边` 找回记录，发 `/export` 检查当月文本。附件原件、人物档案和数据库状态不包含在文本导出中。
4. 启用 AI 后，可以用 `/chat` 开始对话，发 `/done` 检查草稿，确认后保存。再用 `/agent 今天散步去了哪里？` 提问，最后用 `/cancel` 返回日记模式。

## 定时任务

`wrangler.example.toml` 默认配置前三项。Cron 表达式使用 UTC，业务日期按 UTC+8 划分。`src/index.js` 按表达式原文分发，调整时间时要同步修改 `scheduled()` 中对应的分支。

| 表达式 | 北京时间 | 用途 |
| --- | --- | --- |
| `0 0 * * *` | 每天 08:00 | 早安、记忆回填与画像刷新 |
| `0 13 * * *` | 每天 21:00 | 按设置提醒尚未记录的用户 |
| `0 2 1 * *` | 每月 1 日 10:00 | 有上月记录时发送上月文本备份 |
| `0 4 * * 1` | 每周一 12:00 | 可选：预生成周复盘。加入 `crons` 数组后重新部署。 |

## 本地开发与排查

想先看本地页面时，复制 `wrangler.example.toml` 为 `wrangler.toml`，执行下列命令。`--local` 使用本地数据库，不会初始化远程库。仅在需要本地联调时复制 `.dev.vars.example` 为 `.dev.vars`，填入专用测试值。不要用生产 Bot 注册本地环境。

```sh
npx wrangler d1 execute diary-db --local --file=schema.sql
npm run dev
```

访问终端显示的本地地址和 `/health`。`npm run build` 仅打包到 `dist/worker.js`；`npm run deploy` 才会发布。可选的 `bash build.sh` 还会在系统支持时复制打包内容到剪贴板。

| 现象 | 优先检查 |
| --- | --- |
| `/setup` 返回 403 | `CRON_SECRET` 是否已写入对应的 Worker，输入是否一致。 |
| 机器人没有回复 | 注册两项结果、`BOT_TOKEN`、主账号数字 ID、白名单和远程 D1 是否已初始化。 |
| `no such table` | 确认 `DB` 指向正确的库，初始化命令的 `--local` / `--remote` 与运行环境一致。 |
| 能记日记但没有 AI 回复 | 检查可选密钥、模型可用性和服务额度；基础写入无需模型。 |

更多参考：[Cloudflare D1 入门](https://developers.cloudflare.com/d1/get-started/) · [Workers 机密管理](https://developers.cloudflare.com/workers/configuration/secrets/) · [Telegram Bot API](https://core.telegram.org/bots/api)
