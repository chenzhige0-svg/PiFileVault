# L3 工程资料库（Project Library）

面向「收藏创作者探索」侧栏的后端契约。用户先选一个已授权目录中的工程，后端只读扫描并给出候选；用户确认规则后建库，再逐批预览、批准和复制入库。所有写入都经过 `@pifv/fs-guard`，带账本、撤销和事务状态。

## 1. 交付边界

- 发现、建库和每批入库都是只读预览先行；批准前零业务写入。
- 库有稳定 ID（来源 + 工程相对路径 + 目标子目录），规则版本独立。
- 建库和导入是两次确认；每份预览不可变，批准只绑定该 `previewId`。
- 首版入库只做 `copy`，源文件原地保留；目标目录必须为空或不存在。
- 资料库规则只作用于该库；通用 Copilot、全局分类、L2、L4 行为不变。
- 规则记录和导入结果都是 fs-guard 事务，`txId` 可用于现有撤销接口。
- 通用计划、文件移动、`/process` 和通用 L3 计划工具都会拒绝进入已登记库目录或 `.pifv-libraries`。

## 2. 前端入口

| 按钮 / 动作        | 方法 | 路径                                             | 关键字段                                                                |
| ------------------ | ---- | ------------------------------------------------ | ----------------------------------------------------------------------- |
| 扫描候选工程       | GET  | `/api/v1/libraries/discover?sourceId=...`        | `candidates[].candidateId/projectPath/proposedTargetDir/reasons/target` |
| 生成建库预览       | POST | `/api/v1/libraries/previews`                     | `sourceId/projectPath/targetDir/rules/sessionId?`                       |
| 生成无来源建项预览 | POST | `/api/v1/libraries/idea-previews`                | `name/purpose/targetDir/directories?/rules/sessionId?`                  |
| 生成来源绑定预览   | POST | `/api/v1/libraries/{libraryId}/binding-previews` | `sourceId/subdir?/sessionId?`                                           |
| 生成项目接入预览   | POST | `/api/v1/libraries/{libraryId}/intake-previews`  | `sessionId?`                                                            |
| 读取生效契约       | GET  | `/api/v1/libraries/{libraryId}/contract`         | `contractVersion/bindings/directories/drift`                            |
| 回读预览           | GET  | `/api/v1/libraries/previews/{previewId}`         | `status/approvable/conflicts/execution`                                 |
| 批准建库           | POST | `/api/v1/libraries/previews/{previewId}/approve` | `sessionId?/reason?`                                                    |
| 拒绝预览           | POST | `/api/v1/libraries/previews/{previewId}/reject`  | `reason?/sessionId?`                                                    |
| 库列表             | GET  | `/api/v1/libraries`                              | `items[]`                                                               |
| 库详情             | GET  | `/api/v1/libraries/{libraryId}`                  | 规则、目标目录、来源                                                    |
| 读取当前规则       | GET  | `/api/v1/libraries/{libraryId}/rules`            | `version/rules/rulePath`                                                |
| 生成规则更新预览   | POST | `/api/v1/libraries/{libraryId}/rule-previews`    | `rules/sessionId?`                                                      |
| 生成下一批预览     | POST | `/api/v1/libraries/{libraryId}/previews`         | `includePaths?/excludePaths?/sessionId?`                                |
| 查询执行结果       | GET  | `/api/v1/libraries/{libraryId}/results`          | `items[].txId/status/notes`                                             |
| 撤销建库或导入     | POST | `/api/v1/transactions/{txId}/undo`               | `reason?`                                                               |

Copilot 会话创建沿用 `POST /api/v1/copilot/sessions`；可选地传：

```json
{
  "driver": "pi",
  "context": {
    "kind": "project-library",
    "sourceId": "creator-projects",
    "projectPath": "alpha-studio"
  }
}
```

这类会话只拿到 `library_*` 工具；审批卡在 `pendingApprovals[]` 中带：

```json
{
  "toolName": "library_commit_preview",
  "context": {
    "kind": "project-library",
    "sourceId": "creator-projects",
    "projectPath": "alpha-studio",
    "libraryId": "lib_...",
    "previewId": "prv_...",
    "action": "import"
  },
  "input": { "previewId": "prv_...", "libraryId": "lib_...", "action": "import", "ruleVersion": 1 }
}
```

## 3. 规则模型

```json
{
  "rules": [
    {
      "id": "include-docs",
      "effect": "include",
      "reason": "Markdown 文档归入 docs",
      "extensions": [".md"],
      "category": "docs"
    },
    {
      "id": "exclude-tmp",
      "effect": "exclude",
      "reason": "临时文件不入库",
      "extensions": [".tmp"]
    }
  ],
  "categories": [{ "id": "docs", "label": "文档", "targetDir": "docs" }],
  "defaultCategory": "docs"
}
```

- 每条规则同时包含人看的 `reason` 和后端可执行的 `extensions/pathGlobs/names`。
- 明确排除优先；没有命中 include 的文件进入 `needs_confirmation`。
- `.env*`、密钥类文件、`node_modules`、`dist` 等由内置规则直接排除。
- 目标路径按 `库 targetDir / category.targetDir / 文件名` 生成；同名冲突进入待确认。

## 4. 可复现链路

以下请求假设 `pnpm serve` 已在 `127.0.0.1:4317` 启动，且 `PIFV_API_TOKEN` 已导出：

```bash
TOKEN="$PIFV_API_TOKEN"
BASE="http://127.0.0.1:4317/api/v1"
AUTH="Authorization: Bearer $TOKEN"
JSON="Content-Type: application/json"
```

### 4.1 发现

```bash
curl -s -H "$AUTH" "$BASE/libraries/discover?sourceId=creator-projects"
```

响应（截断）：

```json
{
  "ok": true,
  "data": {
    "scannedAt": 1796894700000,
    "candidates": [
      {
        "candidateId": "cand_1a2b3c4d5e6f",
        "sourceId": "creator-projects",
        "projectPath": "alpha-studio",
        "name": "alpha-studio",
        "proposedTargetDir": "Projects/alpha-studio",
        "confidence": 0.82,
        "fileCount": 128,
        "markers": ["package.json", "README.md", ".git"],
        "reasons": ["Found Node package manifest (package.json)", "128 file(s) across 14 directories"],
        "target": {
          "targetDir": "Projects/alpha-studio",
          "exists": false,
          "empty": true,
          "entries": [],
          "conflicts": []
        }
      }
    ],
    "scannedRoots": [{ "sourceId": "creator-projects", "root": "/path/to/projects", "status": "scanned" }],
    "truncated": false
  }
}
```

### 4.2 建库预览 + 批准

```bash
curl -s -H "$AUTH" -H "$JSON" -X POST "$BASE/libraries/previews" -d '{
  "sourceId": "creator-projects",
  "projectPath": "alpha-studio",
  "targetDir": "Projects/alpha-studio",
  "rules": {
    "rules": [
      { "id": "include-docs", "effect": "include", "reason": "文档", "extensions": [".md"], "category": "docs" },
      { "id": "exclude-tmp", "effect": "exclude", "reason": "临时文件", "extensions": [".tmp"] }
    ],
    "categories": [{ "id": "docs", "label": "文档", "targetDir": "docs" }],
    "defaultCategory": "docs"
  }
}'
```

响应关键字段：

```json
{
  "ok": true,
  "data": {
    "previewId": "prv_...",
    "kind": "create",
    "status": "pending",
    "approvable": true,
    "conflicts": [],
    "libraryId": "lib_...",
    "targetDir": "Projects/alpha-studio",
    "ruleVersion": 1,
    "rules": { "version": 1 },
    "execution": { "state": "pending" }
  }
}
```

```bash
curl -s -H "$AUTH" -H "$JSON" -X POST \
  "$BASE/libraries/previews/$PREVIEW_ID/approve" -d '{}'
```

响应中 `preview.execution.state === "applied"`，并带 `transaction.txId`。

### 4.3 首批预览 + 批准

```bash
curl -s -H "$AUTH" -H "$JSON" -X POST \
  "$BASE/libraries/$LIBRARY_ID/previews" -d '{}'
```

逐项结果：

```json
{
  "items": [
    {
      "path": "docs/guide.md",
      "verdict": "included",
      "action": "copy",
      "matchedRules": ["include-docs"],
      "targetPath": "Projects/alpha-studio/docs/guide.md",
      "reason": "文档",
      "conflict": null
    },
    {
      "path": "src/main.ts",
      "verdict": "needs_confirmation",
      "matchedRules": [],
      "reason": "No include rule matched; this file requires a rule change or explicit classification"
    }
  ],
  "summary": {
    "total": 2,
    "included": 1,
    "excluded": 0,
    "needsConfirmation": 1,
    "bytes": 8,
    "conflicts": 0,
    "excludedByRule": {}
  }
}
```

批准后 `preview.status = "applied"`，`execution.txId` 可查询或撤销。

### 4.4 刷新回读与 SSE

```bash
curl -s -H "$AUTH" "$BASE/libraries/$LIBRARY_ID"
curl -s -H "$AUTH" "$BASE/libraries/$LIBRARY_ID/rules"
curl -s -H "$AUTH" "$BASE/libraries/$LIBRARY_ID/results"
curl -s -N -H "$AUTH" "$BASE/events"
```

`/api/v1/events` 会推送：

```text
event: message
data: {"id":"evt_42","type":"library.updated","timestamp":1796894700000,"payload":{"libraryId":"lib_...","previewId":"prv_...","kind":"import","status":"applied","executionState":"applied","txId":"vault_..."}}
```

Copilot 消息 SSE（`POST /copilot/sessions/{id}/messages?stream=true`）在审批前推送：

```text
event: copilot
data: {"type":"approval.requested","sessionId":"cop_...","approval":{"toolName":"library_commit_preview","context":{"previewId":"prv_...","action":"import"}}}
```

### 4.5 撤销

```bash
curl -s -H "$AUTH" -H "$JSON" -X POST \
  "$BASE/transactions/$TX_ID/undo" -d '{"reason":"wrong batch"}'
```

- 导入撤销只移除该批复制出的文件；被修改的文件会因哈希不一致拒绝撤销。
- 存在后续批次时，撤销建库/规则版本返回 `409 LIBRARY_TX_DEPENDENCY`。
- 撤销后 `GET /libraries/{id}/results` 显示事务 `undone`。

## 5. 项目契约（idea / binding / intake）

### 5.1 契约记录

`ProjectLibraryRecord` 在旧字段之外新增：

```json
{
  "id": "lib_b32a812ab71a",
  "kind": "idea",
  "name": "批量视频下载",
  "purpose": "管理批量脚本下载的视频",
  "status": "active",
  "targetDir": "Media/批量视频下载",
  "directories": [{ "path": "脚本", "purpose": "用户主动导入的脚本" }],
  "bindings": [
    {
      "sourceId": "l2-media-downloads",
      "subdir": "bilibili",
      "mode": "copy",
      "contractVersion": 2,
      "txId": "vault_...",
      "approvedAt": 1796894700000
    }
  ],
  "conflictPolicy": { "duplicateTarget": "ask", "ambiguousBinding": "ask", "protectedSource": "refuse" },
  "provenance": {
    "previewId": "prv_...",
    "txId": "vault_...",
    "approvedAt": 1796894700000,
    "contractSha256": "..."
  },
  "rules": { "version": 2 }
}
```

`kind` 缺省 `source`；旧记录不需要迁移。`directories[]` 只声明空目录，`rules.categories[].targetDir` 才是分类目录；两者合并去重构成完整目录树。`bindings[]` 是唯一授权来源，空数组表示项目已建但尚未绑定来源。`status` 只有 `active` 参与归属与接入判断。

### 5.2 一次事务写一个版本

创建、绑定和规则更新都由同一份契约渲染，并在一次 fs-guard 事务里写：

1. 目标根与全部目录（父目录优先）。
2. `契约.json`。
3. `README.md`。
4. `.pifv-libraries/<id>/rules/v<version>.json`。
5. `.pifv-libraries/<id>/rule.json`（兼容镜像）。

账本 `notes` 以 `pifv-library:<id>:create|rules|bind` 开头，并带 `contractVersion=N`、`contractSha256=<digest>`、`previewId=prv_...`。`sourceId` 固定为 `library:<id>`。

### 5.3 生效版本与 drift

- 当前契约 = 账本里状态为 `applied` 的最高 `contractVersion`。
- `rule.json` / `契约.json` 只是镜像，哈希、版本或 `txId` 对不上即为 drift。
- drift 的项目暂停接入：`GET /contract` 返回 `drift.state = "drift"`；`intake-previews` 与规则/绑定预览返回 `409 LIBRARY_CONTRACT_DRIFT`；归属判断返回 `none`，文件回落到通用分类。
- 失败或未批准的建项不写 `rule.json`，`GET /libraries` 不出现该项目。

### 5.4 归属判断与归类判断分开

`@pifv/pipeline` 只依赖 `ProjectOwnershipResolver` 接口：

```ts
type ProjectOwnership =
  | { kind: "none" }
  | { kind: "owned"; libraryId: string; contractVersion: number; subdir: string }
  | { kind: "ambiguous"; candidates: Array<{ libraryId: string; subdir: string }> };
```

挂钩点在来源门禁与 Tier 0 去重之后、Tier 1 匹配之前，且只对 `policy.kind === "l2"` 生效：

- `owned` → `skipped`，理由 `owned by project <id>; intake is handled by the project contract`。
- `ambiguous` → `skipped`，理由写明多个绑定重叠、需要确认。
- `none` → 完全走现有逻辑。
- L1 通用收件箱从不调用归属判断；`video.mp4` 仍走通用分类或 `_Review`。

归类只认契约：`intake-previews` 扫描全部 bindings，复用 `MediaDownloaderAdapter` 的忽略规则，只收 mtime 静置 ≥ 60 秒且两次采样一致的文件；`evaluateFile` 决定目标。字幕按 `video.<lang>.srt|vtt` 配对，`pairedWith` 写入账本；`SUBTITLE_AMBIGUOUS` / `SUBTITLE_UNPAIRED` 一律进入 `needs_confirmation`。

### 5.5 撤销与重启

- 撤销建项前检查项目目录里是否有非本事务创建的文件/目录；有则 `409 LIBRARY_TX_DEPENDENCY`，`details.entries` 列出条目。
- 目录非空时不会强行删除；fs-guard 保留用户新增内容。
- 服务重启后从目录 + 账本重建项目、绑定与生效版本，不依赖内存预览。

### 5.6 学习提案

重复纠正达到 `config.agent.learning.promotionThreshold` 后，若该来源与目标目录属于某个 active 项目，则生成项目规则预览，而不是全局 `rules.proposed.yaml`。规则预览可带：

```json
{
  "derivedFrom": { "sampleCount": 3, "sampleFileNames": ["invoice.pdf"], "signature": "..." },
  "impact": {
    "changed": [
      {
        "file": "成品/video.mp4",
        "oldTargetPath": ".../成品/video.mp4",
        "newTargetPath": ".../视频/video.mp4"
      }
    ],
    "stats": { "total": 2, "changed": 2, "unchanged": 0 }
  }
}
```

批准即 `version + 1`；旧批次继续绑定旧版本，不回写。

## 6. 错误与状态

| 场景                        | HTTP           | code                                                        |
| --------------------------- | -------------- | ----------------------------------------------------------- |
| 未经授权/不存在的来源       | 404/403        | `LIBRARY_SOURCE_NOT_FOUND` / `LIBRARY_SOURCE_UNAUTHORIZED`  |
| 工程路径越界或目录联接      | 400/404        | `LIBRARY_PROJECT_NOT_FOUND` / `LIBRARY_SCOPE_INVALID`       |
| 目标非空                    | 409            | `LIBRARY_TARGET_NOT_EMPTY`                                  |
| 规则或文件已变化            | 200 + failed   | `execution.code = LIBRARY_PREVIEW_STALE` / `SOURCE_CHANGED` |
| 目标冲突                    | 200 + failed   | `execution.code = DEST_EXISTS`                              |
| 重复批准                    | 200            | 返回同一 `preview.execution.txId`                           |
| 预览过期                    | 410            | `LIBRARY_PREVIEW_EXPIRED`                                   |
| 用户拒绝                    | 200            | `preview.status = rejected`                                 |
| 错误会话审批                | 409/404        | `LIBRARY_SESSION_MISMATCH` / `COPILOT_APPROVAL_NOT_FOUND`   |
| 后续批次依赖阻止撤销        | 409            | `LIBRARY_TX_DEPENDENCY`                                     |
| 来源未启用时批准绑定        | 409            | `LIBRARY_SOURCE_UNAUTHORIZED`                               |
| 同来源 subdir 重叠          | 200 + 不可批准 | `LIBRARY_BINDING_OVERLAP`                                   |
| 契约镜像与账本不一致        | 409            | `LIBRARY_CONTRACT_DRIFT`                                    |
| 同一批次目标重复            | 200 + 不可批准 | `DEST_DUPLICATE_TARGET`                                     |
| 字幕匹配多个视频 / 没有视频 | 200 + 待确认   | `SUBTITLE_AMBIGUOUS` / `SUBTITLE_UNPAIRED`                  |

“批准”“执行完成”“执行失败”是独立字段：`preview.decision`、`preview.execution.state`、`preview.status`。前端以服务端返回的 `execution` 和 `transaction.status` 为准，不解析聊天文本或工具日志。

## 7. 验证

```powershell
pnpm check
pnpm build
pnpm test
```

新增测试位于：

- `packages/server/test/project-library.test.ts`
- `packages/server/test/project-library-operations.test.ts`
- `packages/server/test/project-library-copilot.test.ts`
- `packages/server/test/project-library-idea.test.ts`
- `packages/server/test/project-library-binding.test.ts`
- `packages/server/test/project-library-intake.test.ts`
- `packages/server/test/project-library-restart.test.ts`
- `packages/fs-guard/test/vault-batch-project.test.ts`
- `packages/pipeline/test/project-ownership.test.ts`
- `packages/pipeline/test/project-learning.test.ts`

HTTP/SSE 链路用可控 pi 会话替身覆盖；真实模型未在本次验收中实测。
