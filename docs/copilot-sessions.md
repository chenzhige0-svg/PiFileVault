# Copilot 会话仓库

L3 Copilot 有两份状态：Web/UI 投影是 `CopilotSession.id`（`cop_*`），模型上下文是 pi 的 JSONL transcript。两者分开持久化，`/clear` 只切换当前会话，不覆盖旧记录。

## 目录布局

默认根目录是 `path.dirname(config.paths.database)/copilot`（默认 `<repo>/data/copilot`）。应用状态不进入 `D:\PiFileVault`，也不写 `ledger.db`。

```text
data/copilot/
  sessions/<cop_id>.json        # UI 投影 + titleSource/pinned/archived/origin/piSessionFile
  transcripts/<pi-session>.jsonl # pi 模型上下文
  prefs.json                    # { activeSessionId }
  deleted/<cop_id>-<timestamp>/ # 软删除证据
    session.json
    <pi-session>.jsonl
```

业务文件一律通过 `@pifv/shared` 的 `writeFileAtomic` 写入。session id 必须匹配 `^cop_[a-z0-9_]+$`，所有路径在解析后校验仍位于 `data/copilot` 下。

## 状态机

```text
idle -> running -> idle
             \-> waiting_approval -> running -> idle
             \-> error
running/waiting_approval --abort--> aborted
server restart: running/waiting_approval -> aborted
                lastError = "Server restarted before the turn completed."
                pendingApprovals = []
```

恢复会话时还会删除末尾内容为空的 assistant 消息。`pendingApprovals`、函数和 handle 从不落盘；pi handle 由下一次消息或 `/compact` 懒创建，最多保留 3 个 live handle，空闲时按 `updatedAt` LRU 淘汰，只 `dispose`，不删除 transcript。

## 命令语义

命令在服务端解析，命中后不进入模型；未知 `/foo` 仍按普通消息发送给模型。

| 命令 | 别名 | 行为 |
| --- | --- | --- |
| `/clear [force]` | `/new` | 新建并切换会话；旧会话文件保留。`running`/`waiting_approval` 且没有 `force` 时返回 409 `COPILOT_BUSY` |
| `/compact [instructions]` | — | 压缩 pi 模型上下文；mock 驱动返回 409 `COPILOT_COMMAND_UNSUPPORTED` |
| `/rename <title>` | `/name` | 更新标题并固定 `titleSource: "user"`；空标题返回 400 |
| `/resume [id/title]` | — | 无参返回会话列表；有参先精确匹配 id，再按标题前缀匹配；多个候选只返回候选列表 |
| `/abort` | — | 中止当前轮次 |
| `/export [jsonl\|md]` | — | jsonl 返回 transcript 文件内容，缺失时序列化投影消息；md 按 role 渲染 |
| `/status` | — | 返回 id、driver、model、status、tokens、cost |
| `/help` | — | 返回命令描述符，不落库 |

TUI 只额外注册 `/clear` 和 `/pifv-help`；`/new`、`/resume`、`/compact`、`/name`、`/export` 由 pi 内置命令负责。TUI 通过 `--session-dir data/copilot/transcripts` 与 Web 共享 transcript 目录。

## 列表与摘要

`GET /api/v1/copilot/sessions` 的 `items` 和 `PATCH /api/v1/copilot/sessions/{id}` 返回 `CopilotSessionSummary`：保留完整 `CopilotSession` 字段（含 `messages`），并增加 `pinned`、`archived`、`titleSource`、`origin`、`messageCount`、`lastMessagePreview`。`lastMessagePreview` 取最后一条非空消息，折叠空白后截断到 160 字符；`messages` 仍然返回，旧客户端无需改动。列表按 `pinned` 优先、`updatedAt` 降序返回。

`GET /api/v1/copilot/state` 返回 `{ activeSessionId? }`；`PUT` 接受 `{ activeSessionId: string | null }`，`null` 清空活动指针。Web 控制台启动时以该接口为准，`localStorage` 只在请求失败时作为回退。

## HTTP 示例

```powershell
$headers = @{ Authorization = "Bearer $env:PIFV_API_TOKEN"; "Content-Type" = "application/json" }

# 命令目录与会话列表
Invoke-RestMethod http://127.0.0.1:4317/api/v1/copilot/commands -Headers $headers
Invoke-RestMethod "http://127.0.0.1:4317/api/v1/copilot/sessions?limit=20&q=report&pinned=true" -Headers $headers

# 切换会话（TUI/Web 共享的 lastActive）
Invoke-RestMethod http://127.0.0.1:4317/api/v1/copilot/state -Headers $headers
Invoke-RestMethod http://127.0.0.1:4317/api/v1/copilot/state -Method Put -Headers $headers `
  -Body '{"activeSessionId":"cop_..."}'

# 不经过模型的命令
Invoke-RestMethod http://127.0.0.1:4317/api/v1/copilot/sessions/cop_.../commands -Method Post -Headers $headers `
  -Body '{"name":"resume","args":"cop_..."}'

# 管理与导出
Invoke-RestMethod http://127.0.0.1:4317/api/v1/copilot/sessions/cop_... -Method Patch -Headers $headers `
  -Body '{"title":"Quarterly report","pinned":true}'
Invoke-WebRequest "http://127.0.0.1:4317/api/v1/copilot/sessions/cop_.../export?format=md" -Headers $headers
Invoke-RestMethod http://127.0.0.1:4317/api/v1/copilot/sessions/cop_... -Method Delete -Headers $headers
```

`POST /api/v1/copilot/sessions/{id}/messages` 收到 `/status` 等已知命令时返回 `{ session, command }`，不再启动 SSE；未知 `/foo` 保持原行为。

## 软删除

`DELETE /api/v1/copilot/sessions/{id}` 把 session JSON 和受管的 transcript 移入 `deleted/<id>-<timestamp>/`。列表和 `GET` 立即不可见，但文件仍可人工恢复；`deleted/` 不会自动清理。
