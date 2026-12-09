# L4 本地资料库插件协议（v1）

本文是主工程与独立检索插件之间的实现契约。主工程负责授权、文件清单、内容读取、连接生命周期和结果复查；插件负责正文提取、索引数据库、搜索和按引用回读。

- 协议版本：`1`（整数，任何破坏性字段或语义变化都要升主版本）
- 主工程：`@pifv/server`，所有接口走本地回环 HTTP
- 插件：由操作者独立启动，只能监听回环地址
- 首版文件类型：Markdown（`.md`、`.markdown`）、TXT、PDF、DOCX

## 1. 数据流

```text
操作者 --管理 API--> 主工程
主工程 --健康/索引/搜索/回读--> 插件
插件 --清单/内容(仅 l4:read 凭证)--> 主工程
Web Copilot / 终端 pi --L3 工具--> 主工程 --复查授权和版本--> 插件
```

主工程只连接通过管理 API 登记的本机回环地址。插件不能访问管理 API；主工程给插件的凭证只允许读取 L4 清单和内容。

## 2. 认证

### 2.1 插件调用主工程

插件在请求头带：

```http
Authorization: Bearer <ingestToken>
```

- `ingestToken` 由操作者在启用时提供，或由主工程在启用响应中一次性生成并返回。
- 凭证 scope 固定为 `l4:read`，只能用于：
  - `GET /api/v1/l4/files`
  - `POST /api/v1/l4/files/content`
- 即使主服务使用 `--no-auth` 启动，这两个接口仍然校验凭证。
- 停用或替换时旧凭证立即撤销；旧凭证请求返回 `401 L4_CREDENTIAL_INVALID`，`details.reason` 为 `missing | invalid | expired | revoked | disabled`。

### 2.2 主工程调用插件

启用时操作者可登记插件自己的 bearer：

```json
{ "url": "http://127.0.0.1:4321", "token": "plugin-secret", "timeoutMs": 5000 }
```

主工程对插件的每个请求都会带：

```http
Authorization: Bearer plugin-secret
```

插件应校验该 token。未登记 token 时主工程不发送该头。

## 3. 主工程提供给插件的接口

所有响应都是管理 API 的统一信封：

```json
{
  "ok": true,
  "data": {},
  "requestId": "req_...",
  "timestamp": 1730000000000
}
```

错误信封：

```json
{
  "ok": false,
  "error": { "code": "L4_FILE_MOVED", "message": "...", "details": {} },
  "requestId": "req_...",
  "timestamp": 1730000000000
}
```

### 3.1 分页文件清单

```http
GET /api/v1/l4/files?limit=100&cursor=<opaque>
Authorization: Bearer <ingestToken>
```

`limit` 为 1–200，默认 100。首次请求不传 `cursor`；后续把上一页的 `nextCursor` 原样传回。

响应：

```json
{
  "ok": true,
  "data": {
    "protocolVersion": 1,
    "scanId": "scan_m5x2_ab12cd34",
    "complete": false,
    "items": [
      {
        "ref": "l4ref_eyJ2IjoxLCJwIjoi...",
        "relativePath": "Documents/notes/alpha.md",
        "version": "sha256:9f2c...",
        "size": 2048,
        "modifiedAt": 1730000000000,
        "kind": "markdown",
        "mime": "text/markdown",
        "title": "Alpha Notes",
        "project": "North",
        "category": "Notes",
        "tags": ["alpha", "research"],
        "ledgerId": 42
      }
    ],
    "total": 125,
    "generatedAt": 1730000000000,
    "nextCursor": "l4cur_eyJ2IjoxLCJzIjoi..."
  },
  "requestId": "req_...",
  "timestamp": 1730000000000
}
```

字段：

| 字段 | 说明 |
| --- | --- |
| `ref` | 不透明、带签名的文件引用。插件必须原样保存和回传，不要解析。 |
| `relativePath` | 相对 Workspace 根的 POSIX 路径，永远不是绝对路径。 |
| `version` | 内容版本。插件必须原样回传，用于主工程复查。 |
| `size` / `modifiedAt` | 字节数 / Unix 毫秒修改时间。 |
| `kind` | `markdown` / `text` / `pdf` / `docx`。 |
| `mime` | 由扩展名推导的 MIME。 |
| `title` | 账本标题；没有时用文件名去扩展名。 |
| `project` / `category` / `tags` | 账本命中时补充，均可缺省；`tags` 最多 20 个。 |
| `ledgerId` | 命中账本时的文件 id，可缺省。 |

分页语义：

1. 同一个 `scanId` 的所有页来自同一份完整快照。
2. `complete: true` 只出现在这次扫描的最后一页；此时没有 `nextCursor`。
3. `total` 是整份快照的条目数，不是本页数量。
4. 插件只有收到 `complete: true` 后才能撤下本地索引里缺失的旧条目。看到 `complete: false` 时只能新增/更新，不能删除。
5. 扫描中断、首次扫描未完成、目录不可读时主工程返回错误；插件应保留旧索引，等下一次完整清单。
6. 分页期间主工程完成了新扫描时，旧 cursor 返回 `409 L4_SCAN_CHANGED`；插件从第一页重新拉。

清单错误：

| HTTP | code | 场景 |
| --- | --- | --- |
| 401 | `L4_CREDENTIAL_INVALID` | 凭证缺失、错误、过期、撤销或 L4 已停用 |
| 409 | `L4_DISABLED` | L4 从未启用或已停用 |
| 409 | `L4_SCAN_IN_PROGRESS` | 还没有任何完整快照 |
| 409 | `L4_SCAN_FAILED` | 最近一次扫描失败；`details.error` 给出原因 |
| 409 | `L4_SCAN_CHANGED` | cursor 属于旧扫描 |
| 400 | `L4_CURSOR_INVALID` | cursor 被篡改或格式错误 |

### 3.2 按引用读取内容

```http
POST /api/v1/l4/files/content
Authorization: Bearer <ingestToken>
Content-Type: application/json

{ "ref": "l4ref_...", "maxBytes": 1048576 }
```

`maxBytes` 为 1–8388608，默认 1 MiB。

响应：

```json
{
  "ok": true,
  "data": {
    "ref": "l4ref_...",
    "version": "sha256:9f2c...",
    "relativePath": "Documents/notes/alpha.md",
    "kind": "markdown",
    "mime": "text/markdown",
    "size": 2048,
    "encoding": "utf8",
    "content": "# Alpha\n...",
    "truncated": false
  },
  "requestId": "req_...",
  "timestamp": 1730000000000
}
```

- Markdown/TXT 用 `encoding: "utf8"`；PDF/DOCX 用 `encoding: "base64"`，由插件解码后提取。
- `truncated: true` 表示 `size > maxBytes`；插件需要更大内容时提高 `maxBytes`，上限 8 MiB。
- 主工程在读取前会重新检查引用签名、授权代次、快照路径和磁盘状态。

内容错误：

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `L4_REF_INVALID` | 引用格式错误或被篡改 |
| 403 | `L4_AUTHORIZATION_REVOKED` | 引用签发后授权发生变化 |
| 403 | `L4_FILE_UNREADABLE` | 文件存在但当前不可读 |
| 409 | `L4_DISABLED` | L4 已停用 |
| 409 | `L4_SCAN_FAILED` | 最近扫描失败 |
| 409 | `L4_FILE_MOVED` | 文件被移动；`details.currentRef` 和 `details.relativePath` 指向新位置 |
| 409 | `L4_FILE_DELETED` | 文件已删除 |
| 409 | `L4_FILE_CHANGED` | 文件内容或版本已变化；`details.currentRef` 指向当前版本 |

## 4. 插件提供给主工程的接口

插件基础 URL 只允许 `http://127.0.0.1:*`、`http://localhost:*`、`http://[::1]:*`（也接受 https）。不得带用户名、密码、query 或 fragment。

插件错误统一返回：

```json
{ "error": { "code": "REF_NOT_INDEXED", "message": "Reference is not indexed", "details": {} } }
```

### 4.1 健康检查

```http
GET /pifv-l4/v1/health
Authorization: Bearer <pluginToken>   # 若登记了 token
```

```json
{
  "protocolVersion": 1,
  "state": "ready",
  "name": "my-l4-plugin",
  "version": "1.2.0",
  "libraryId": "default",
  "index": {
    "state": "ready",
    "documents": 125,
    "indexedDocuments": 125,
    "updatedAt": 1730000000000,
    "progress": 1
  },
  "capabilities": ["search", "read"]
}
```

- `protocolVersion` 必须等于 `1`，否则启用/替换返回 `L4_PROTOCOL_MISMATCH`。
- `state`: `ready` 或 `indexing`。
- `index.state`: `empty` / `indexing` / `ready` / `stale` / `error`。只有 `ready` 允许查询。
- `documents`、`indexedDocuments`、`updatedAt`、`progress` 可缺省；`progress` 为 0–1。
- `capabilities` 最多 20 项，建议包含 `search`、`read`。

### 4.2 索引进度

```http
GET /pifv-l4/v1/index
```

```json
{
  "protocolVersion": 1,
  "index": {
    "state": "indexing",
    "documents": 125,
    "indexedDocuments": 40,
    "progress": 0.32
  }
}
```

主工程在启用、替换、状态刷新和查询前会读取该接口。索引未就绪时，搜索返回 `409 L4_INDEX_NOT_READY`。

### 4.3 搜索

```http
POST /pifv-l4/v1/search
Content-Type: application/json

{
  "query": "本地资料库 授权",
  "limit": 10,
  "maxExcerptChars": 240,
  "filters": { "kinds": ["markdown", "pdf"], "project": "North", "category": "Notes" }
}
```

`limit` 1–20，`maxExcerptChars` 40–600；`filters` 可缺省。

响应：

```json
{
  "hits": [
    {
      "ref": "l4ref_...",
      "version": "sha256:9f2c...",
      "title": "Alpha Notes",
      "page": 3,
      "section": "Overview",
      "excerpt": "授权目录内的文件清单……",
      "score": 0.82
    }
  ]
}
```

- 每次最多返回 100 条，主工程会再按 `limit` 截断。
- `ref` 和 `version` 必须来自清单或上一次搜索结果，不能自己构造。
- `page` 从 1 开始；`section` 用于 DOCX/Markdown 标题。
- `excerpt` 必须非空；主工程会再次截断到 `maxExcerptChars`。
- 主工程把结果交给 AI 前会逐条复查：引用不在当前快照、版本不一致、授权代次变化、文件移动/删除的命中会被过滤，并在响应的 `filtered` 中计数。

### 4.4 按引用回读

```http
POST /pifv-l4/v1/read
Content-Type: application/json

{
  "ref": "l4ref_...",
  "version": "sha256:9f2c...",
  "maxChars": 4000,
  "page": 3,
  "section": "Overview"
}
```

`maxChars` 100–8000；`page`、`section` 可缺省。

响应：

```json
{
  "ref": "l4ref_...",
  "version": "sha256:9f2c...",
  "title": "Alpha Notes",
  "page": 3,
  "section": "Overview",
  "text": "提取出的正文……",
  "truncated": false
}
```

- 插件返回的 `ref` 和 `version` 必须与请求完全一致；否则主工程返回 `502 L4_BAD_RESPONSE`。
- 插件索引里没有该引用时返回 `404 REF_NOT_INDEXED`；版本不一致返回 `409 VERSION_MISMATCH`。主工程会分别映射为 `L4_REF_NOT_INDEXED` 或文件版本错误。

## 5. 管理接口（操作者使用）

所有管理接口复用现有 daemon bearer：`Authorization: Bearer <daemonToken>`。`--no-auth` 时管理接口不校验，但 L4 插件凭证仍然强制。

### 5.1 启用

```http
POST /api/v1/l4/enable
```

```json
{
  "plugin": {
    "url": "http://127.0.0.1:4321",
    "token": "plugin-secret",
    "timeoutMs": 5000
  },
  "authorization": {
    "workspaceSubdirs": ["Documents", "Projects/Research"]
  },
  "ingestToken": "ingest-secret-123"
}
```

- `authorization.workspaceSubdirs` 必须是 Workspace 下真实存在的普通目录，不能是 Workspace 根、绝对路径、`..`、隐藏目录、`_` 开头目录、符号链接或目录联接。
- `ingestToken` 可省略；省略时响应里返回一次性生成的凭证，操作者需要把它配置给插件。
- 启用时校验插件 URL、健康状态和协议版本；索引未就绪不算失败，返回 `state: "indexing"`，但搜索会等待/拒绝。
- 成功返回 `201`：

```json
{
  "ok": true,
  "data": {
    "status": {
      "enabled": true,
      "state": "indexing",
      "protocolVersion": 1,
      "authorization": { "workspaceSubdirs": ["Documents"], "generation": 1, "updatedAt": 1730000000000 },
      "scan": { "status": "scanning", "scanId": "scan_...", "files": 0 },
      "plugin": { "name": "my-l4-plugin", "version": "1.2.0", "url": "http://127.0.0.1:4321/", "protocolVersion": 1, "lastCheckedAt": 1730000000000 },
      "index": { "state": "indexing", "documents": 0, "indexedDocuments": 0 },
      "credential": { "scope": "l4:read", "issuedAt": 1730000000000, "expiresAt": 1730604800000 }
    },
    "credential": { "token": "l4_...", "scope": "l4:read", "issuedAt": 1730000000000, "expiresAt": 1730604800000 }
  }
}
```

### 5.2 查看状态

```http
GET /api/v1/l4/status
```

返回同样的 `status` 结构。状态接口会顺带刷新插件健康；插件掉线时 `state` 变为 `offline`，`lastError` 给出原因。

### 5.3 停用

```http
POST /api/v1/l4/disable
```

停止扫描和转发，撤销插件读取凭证，丢弃停用后到达的迟到响应。授权目录保留；重新启用后立即重扫并补齐离线期间变化。

### 5.4 替换插件

```http
POST /api/v1/l4/replace
```

请求体与启用相同。主工程先验证新插件的协议、健康和索引状态；新索引不是 `ready` 或验证失败时返回错误，旧实例继续服务。验证通过后原子切换查询流量、撤销旧凭证并签发新凭证。

### 5.5 修改授权

```http
PUT /api/v1/l4/authorization

{ "workspaceSubdirs": ["Documents/Text"] }
```

传空数组等于撤销全部授权。授权代次 `generation` 增加，之前签发的所有引用立即失效（读取返回 `L4_AUTHORIZATION_REVOKED`）。

### 5.6 手动对账

```http
POST /api/v1/l4/scan
```

执行一次完整扫描并返回最终 `scan.status`。正常情况下由启动扫描、定期对账和文件事件触发，不需要手动调用。

### 5.7 搜索 / 回读（Web 和终端工具共用）

```http
POST /api/v1/l4/search
{ "query": "授权", "limit": 10, "maxExcerptChars": 240 }

POST /api/v1/l4/read
{ "ref": "l4ref_...", "version": "sha256:...", "maxChars": 4000 }
```

这两个管理接口供 L3 工具使用，返回结构分别见第 4.3、4.4 节的主机版字段（额外包含 `filtered`、`index`、`plugin`）。

## 6. 文件范围与版本语义

- 只扫描用户显式授权的 Workspace 子目录；默认关闭。
- 只收普通文件；排除符号链接、Windows 目录联接、隐藏目录、`_` 开头内部目录、`node_modules`、`$RECYCLE.BIN`、`System Volume Information`。
- 只收 `.md`、`.markdown`、`.txt`、`.pdf`、`.docx`；Office 临时文件 `~$*` 忽略。
- 账本按绝对路径命中时补充 `project`、`category`、`tags`、`title`、`ledgerId`。
- `version` 优先为 `sha256:<hex>`；超大文件回退为 `stat:<size>:<mtimeMs>`。插件不要解析版本字符串，只原样回传。
- 授权代次写进引用。授权变更后旧引用一律失效，即使文件没变。
- 引用签名密钥和插件凭证都是进程内状态；主服务重启后旧引用和旧凭证失效，插件应对 `401`/`L4_REF_INVALID` 重新拉取清单，操作者需要重新启用。

## 7. 错误码速查

| code | 含义 |
| --- | --- |
| `L4_DISABLED` / `L4_NOT_ENABLED` | L4 未启用或已停用 |
| `L4_ALREADY_ENABLED` | 已启用时再次 enable；应改用 replace |
| `L4_NOT_AUTHORIZED` | 授权目录非法或为空 |
| `L4_INVALID_PLUGIN_URL` | 不是回环地址或 URL 非法 |
| `L4_PROTOCOL_MISMATCH` | 插件协议版本不是 1 |
| `L4_PLUGIN_OFFLINE` | 插件不可达 |
| `L4_TIMEOUT` / `L4_CANCELLED` | 插件请求超时 / 调用方取消 |
| `L4_PLUGIN_ERROR` / `L4_BAD_RESPONSE` | 插件返回错误 / 响应不符合协议 |
| `L4_INDEX_NOT_READY` | 插件索引未就绪 |
| `L4_SCAN_FAILED` / `L4_SCAN_IN_PROGRESS` / `L4_SCAN_CHANGED` | 主机扫描失败 / 未完成 / 分页跨扫描 |
| `L4_REF_INVALID` / `L4_CURSOR_INVALID` | 引用或 cursor 非法 |
| `L4_REF_NOT_INDEXED` | 插件索引里没有该引用 |
| `L4_FILE_MOVED` / `L4_FILE_DELETED` / `L4_FILE_CHANGED` | 文件移动 / 删除 / 变化 |
| `L4_FILE_UNREADABLE` | 文件当前不可读 |
| `L4_AUTHORIZATION_REVOKED` | 授权代次已变化 |
| `L4_CREDENTIAL_INVALID` | 插件凭证缺失、错误、过期、撤销或已停用 |
| `L4_STALE_INSTANCE` | 停用/替换后到达的迟到响应，已丢弃 |

## 8. 本机联调

### 8.1 启动模拟插件

```powershell
pnpm serve
# 另开一个终端
node scripts/l4-mock-plugin.mjs `
  --host-url http://127.0.0.1:4317 `
  --plugin-token plugin-secret `
  --ingest-token ingest-secret-123
```

模拟插件会轮询清单；启用前会收到 401/409，这是正常的。它只在完整清单和内容读取都成功后替换索引。

### 8.2 启用并授权

```powershell
$daemon = "<serve 输出里的 bearer token，或 PIFV_API_TOKEN>"
$headers = @{ Authorization = "Bearer $daemon" }
$body = @{
  plugin = @{ url = "http://127.0.0.1:4321"; token = "plugin-secret"; timeoutMs = 5000 }
  authorization = @{ workspaceSubdirs = @("Documents") }
  ingestToken = "ingest-secret-123"
} | ConvertTo-Json -Depth 6
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4317/api/v1/l4/enable `
  -Headers $headers -ContentType "application/json" -Body $body
```

### 8.3 查看、搜索、停用、替换

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:4317/api/v1/l4/status -Headers $headers

$search = @{ query = "资料"; limit = 5; maxExcerptChars = 200 } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4317/api/v1/l4/search `
  -Headers $headers -ContentType "application/json" -Body $search

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4317/api/v1/l4/disable -Headers $headers

# 替换：把 plugin.url / token 换成新实例；新索引必须 ready
$replace = @{
  plugin = @{ url = "http://127.0.0.1:4322"; token = "new-plugin-secret"; timeoutMs = 5000 }
  ingestToken = "new-ingest-secret"
} | ConvertTo-Json -Depth 6
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4317/api/v1/l4/replace `
  -Headers $headers -ContentType "application/json" -Body $replace
```

### 8.4 已验证范围

本仓模拟插件已覆盖：默认关闭、`--no-auth` 下仍校验凭证、分页清单、内容读取、搜索/回读、移动/删除/变更、授权撤销、扫描失败与恢复、超时、错误协议版本、停用后迟到响应、替换失败保留旧实例、替换成功切换流量、定期对账、L4 掉线时文件整理继续工作。

仍需真实插件验证：PDF/DOCX 正文与页码/章节提取、真实索引进度、真实排序质量、大资料库扫描/索引耗时、插件进程重启后的索引持久化、插件对入站 `pluginToken` 的校验实现。
