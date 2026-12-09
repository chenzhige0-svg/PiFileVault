# PiFileVault

基于 [`pi`](https://github.com/badlogic/pi-mono)（`pi-coding-agent` / `pi-agent-core`）二次开发的本地文件管理 Agent 骨架。

Phase 0 的目标不是“把文件整理得很聪明”，而是把**安全底座、可回滚账本、分层管道和 pi 接入点**做干净。具体分类策略可以在不改动这些边界的前提下持续演进。

```text
L1 通用下载管理     监听/收件箱 -> 稳定态检测 -> 分类 -> 沙盒归档
L2 第三方软件目录   命名源适配器（copy / hardlink / index-only / lifecycle-archive）接管软件数据与缓存
L3 用户自由探索     pi CodeAgent + Extension + Skill，在 L1/L2 底座上沉淀规则
```

## 1. 架构

```text
                    +-----------------------------+
  inbox / cache --->|  @pifv/watcher              |
                    |  stability + adapters       |
                    +-------------+---------------+
                                  | FileEvent
                                  v
+-------------------+   +-----------------------------+   +----------------------+
| @pifv/pi-bridge   |<->|  @pifv/pipeline             |-->| @pifv/fs-guard       |
| Mock / Pi SDK     |   |  Tier0 -> Tier1 -> Tier2    |   | sandbox + move/copy  |
+-------------------+   +--------------+--------------+   | SQLite ledger + undo |
                                       |                  +----------+-----------+
                                       v                             |
                        @pifv/shared (Zod contracts/config)          v
                                                              @pifv/cli
```

| 包 | 职责 |
|---|---|
| `packages/shared` | Zod 数据契约与配置加载：`FileEvent`、`FileProfile`、`ActionPlan`、`TransactionRecord`、`SourcePolicy`、`RuleConfig`；L2 的 `role` / `lifecycle` / `cacheGovernance` / `hardlinkFallback` 与结构化 `SourceContext`。 |
| `packages/fs-guard` | 路径沙盒、跨盘原子移动、重名冲突处理、软删除、SQLite 账本、`undo`、单文件缓存隔离 `quarantineCacheFile` 与 `soft-delete` 事务恢复。 |
| `packages/watcher` | 文件稳定态防抖、L1 `generic-download`、L2 适配器三件套（`classifyEntry` / `extractContext` / `evaluateLifecycle`）、不跟随 symlink 的有界递归遍历。 |
| `packages/pipeline` | Tier 0 过滤/哈希去重、Tier 1 YAML 规则、Tier 2 内容提取 + 语义路由、目录生长治理、低置信度转 `_Review`；`ContextAssembler` 同时为 L1/L2 路由与 L3 系统提示提供沙盒/规则/纠偏快照；`CacheGovernanceService` 负责 L2 缓存审计、观察期暂存与显式释放。 |
| `packages/pi-bridge` | `SemanticRouter` 抽象、离线 `MockRouter`（支持 sourceContext 证据与语义改名）、`PiRuntimeHost`：pi 1.8 SDK、每文件内存会话、并发队列、AbortSignal、token/费用统计；另保留 `PiRpcRouter` 作为 RPC 调试后备。 |
| `packages/cli` | `init-sandbox` / `process` / `scan` / `watch` / `review` / `undo` / `status` / `copilot` / `rules analyze,test,promote` / `skills list,validate,scaffold` / `sources list,enable` / `cache audit,stage,status,release,quarantine` / `l2 init-fixtures`。 |
| `workers/extractor` | Python 只读侧车，输出单行 `FileProfile` JSON；可选 PDF/DOCX/EXIF 解析。 |
| `extensions/pi-file-tools` | L3 pi Extension：`query_index`（跨源检索）/ `plan_batch` / `apply_plan` / `undo_tx` / `audit_caches` / `stage_cache_cleanup` / `propose_rule` / `analyze_patterns` / `test_rule_proposal` / `promote_rules` / `validate_skill` / `scaffold_skill` / `recall_corrections` / `review_list` / `resolve_review` / `override_plan`，自动注入上下文并注册 `tool_call` / `user_bash` 守卫。 |
| `extensions/skills` | L3 自定义 Skill 沉淀规范。 |
| `extensions/user-workflows` | 用户自定义工作流放置规范。 |
| `scripts/win-fs-helper.ps1` | Windows 文件占用检测与“移入回收站”轻量辅助。 |

## 2. 目录结构

```text
.
├── package.json                 # workspace 根脚本
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── vitest.config.ts
├── config/
│   ├── agent.yaml               # 沙盒根、allowedRoots、dryRun、阈值、pi 配置
│   ├── sources.yaml             # L1 测试收件箱 + 禁用的 L2 示例
│   ├── rules.yaml               # Tier-1 确定性规则（0 Token）
│   └── taxonomy.md              # 给语义路由/pi 的目录分类宪法
├── packages/
│   ├── shared/
│   ├── fs-guard/
│   ├── watcher/src/adapters/    # generic-download / wechat / cloud-drive / knowledge-vault / app-export / cache-store / declarative
│   ├── pipeline/
│   ├── pi-bridge/
│   └── cli/
├── workers/extractor/
├── scripts/win-fs-helper.ps1
├── extensions/
│   ├── pi-file-tools/
│   ├── skills/README.md
│   └── user-workflows/README.md
└── data/                        # ledger.db（.gitignore，保留 .gitkeep）
```

## 3. 环境与安装

已验证环境（2026-12）：

| 组件 | 版本 |
|---|---|
| Node.js | v26.12.1 |
| pnpm | 12.14.0 |
| Python | 3.14.6 |
| uv | 0.13.4 |
| pi | 1.8.0 |
| D:\ | 可访问 |

要求：Node.js >= 22.13（`node:sqlite` 后备）、Python >= 3.11、可选 `uv` 与 `pi`。

```powershell
pnpm install
pnpm -r typecheck
pnpm -r build
pnpm test
```

说明：

- `better-sqlite3` 是本机首选驱动；Windows 使用预编译二进制。若原生模块不可用，`Ledger.open(..., "auto")` 会自动降级到 Node 内置 `node:sqlite`，DAO 接口不变。
- `pnpm-workspace.yaml` 使用 pnpm 12 的 `allowBuilds` 显式允许 `better-sqlite3`、`esbuild`、`protobufjs` 的安装脚本。
- Python 侧车首次 `uv run` 会创建 `workers/extractor/.venv` 并安装本项目与默认解析依赖（pypdf / python-docx / Pillow / openpyxl / python-pptx / pypdfium2 / py7zr / rarfile）；之后启动很快。可选 OCR：`uv sync --project workers/extractor --extra ocr`。

## 4. 安全模型（红线）

默认配置只指向 `D:\PiFileVault`，不会读取、移动或删除真实的 `C:\Users\...\Downloads`、桌面或微信/QQ 目录。测试使用系统临时目录，并通过 `--root` / `--db` 重定向。

1. **目标路径必须落在 `allowedRoots` 内**。先 `path.resolve`，再拒绝任何 `..` 路径段、NUL、非法绝对路径；写入前额外检查最近存在祖先的 `realpath`，拦截 symlink/junction 逃逸。
2. **移动不是简单 `fs.rename`**。同盘用 `link + unlink`（目标原子创建，绝不覆盖）；跨盘 `EXDEV` 时 `copyFile(COPYFILE_EXCL) -> SHA-256 校验 -> unlink 源`。重名自动追加 ` (1)`、` (2)`。
3. **没有硬删除 API**。`softDelete` 只把文件移入 `<sandbox>/_Trash/<txId>/`；undo 复制/硬链接操作时产生的副本也进入 `_Trash`。
4. **dry-run 零副作用**。只计算目标与冲突名，不建目录、不写账本。
5. **L2 策略优先**。即使规则或模型建议 `move`，`kind: l2` 的源仍按策略执行：`copy` / `hardlink` / `index-only`，或 `lifecycle-archive`（热文件只索引，冷文件按 `copy`/`hardlink` 归档）。缓存条目默认只观察，不会因为模型建议就被搬进 `Workspace`。
6. **低置信度不猜**。`confidence < confidenceThreshold`、目标不在 `Workspace/**`、解析失败或路由失败，都转入 `_Review`。
7. **目录生长受治理**。已有目录沿用普通阈值；新目录必须是 `Workspace/<已有一级领域>/<NewName>`，总深度不超过 3 层，一级领域在白名单内且已存在，名称必须是 ASCII PascalCase/大写缩写，且不能是现有兄弟目录的同义变体。默认新目录不自动创建，文件进入 `_Review` 并记录 `suggestedDir`，用户 `review approve <txId>` 确认后才建目录；关闭确认时也要求 `confidence >= newDirConfidenceThreshold`（默认 0.90）。
8. **不硬编码 Key**。pi 桥接继承环境变量或 pi 自身认证，代码与配置中没有 API Key。
9. **路由阶段只读**。语义路由的 pi SDK 会话关闭全部内置工具，只注册三个只读探针和 `pifv_submit_plan`；目录、文本和 ZIP 条目读取均限制在沙盒根与已启用源目录内，路径经 realpath 校验，无法写出沙盒。
10. **缓存清理先观察、后显式释放**。`cache stage` 只把冷且安全的候选移入 `_Trash/cache-observation/<txId>/`，观察期内 `undo` 原样恢复；到期后也必须由用户运行 `cache release <txId> --confirm` 才会删除暂存副本。没有后台定时器、没有静默硬删。

## 5. 配置

### `config/agent.yaml`

- `sandbox.root`：默认 `D:\PiFileVault`。
- `sandbox.allowedRoots`：所有可写目标的硬白名单；`--root` 覆盖时自动收窄为单根。
- `dryRun`：全局 dry-run 默认值；CLI `--dry-run` 优先。
- `confidenceThreshold`：默认 `0.7`。
- `directoryGovernance`：目录生长闸门。`maxDepth`（默认 3，`Workspace` 算第 1 层）、`newDirConfidenceThreshold`（默认 0.90）、`requireConfirmationForNewDirs`（默认 `true`）和 `topLevelAllowlist`（默认九大领域）。默认新目录进入 `_Review`，用 `suggestedDir` 记录建议，确认后创建。
- `watcher`：稳定窗口、轮询间隔、失速超时、并发数、临时后缀。
- `database.driver`：`auto`（优先 better-sqlite3）| `better-sqlite3` | `node-sqlite`。
- `extraction`：uv 命令、Python 命令、项目目录、超时、预览字符数。
- `router.mode`：`mock`（默认，离线）或 `pi`；`router.pi` 下可配 `provider` / `model` / `timeoutMs` / `concurrency`（并发分类数，默认 2）/ `maxToolCalls` / `hardMaxToolCalls` / `promptBudget` / `tools` / `images`。
- `learning`：`enabled` 控制纠偏记忆与规则晋升；`feedbackRecallLimit` 是每次 Tier-2 注入的最近纠偏条数；`promotionThreshold` 是同类正面纠偏晋升为 `rules.proposed.yaml` 草案所需的次数（默认 2）。
- `cacheGovernance`：L2 缓存治理。`coldAfterDays`（默认 30）之前算热/温并保留；`hotWindowDays`（默认 7）只影响报告中的冷热分布；`observationDays`（默认 7）是暂存观察期；`bloatThresholdBytes`（默认 512 MB）是子类聚合膨胀阈值；`stagingSubtypes` 是唯一允许进入暂存的子类白名单（缩略图、头像、媒体缓存、更新残包、日志）；`protectedExtensions` / `protectedNamePatterns` / `protectedPathPatterns` 排除数据库、配置、应用文件和受保护目录；`maxScanFiles` 与 `maxStageFiles` 是审计和单次暂存的上限。L2 源可用 `software` 指定聚合名称，用 `bloatThresholdBytes` 覆盖本源的膨胀阈值。

### `config/sources.yaml`

每个源都有显式 `root` 和策略。默认只启用沙盒内的 `D:\PiFileVault\_Inbox_Test`（L1，`move`）。`kind: l2` 的源在配置加载时会拒绝 `move`，只允许 `copy` / `hardlink` / `index-only` / `lifecycle-archive`。示例源全部 `enabled: false`，指向 `_Fixtures` 或占位路径；真实软件目录必须先复制一份再验证。

L2 源有四个治理字段：

- `role`：`asset` | `cache` | `mixed`。L1 只能是 `asset`；L2 默认由适配器决定（微信 `mixed`，云盘/知识库/创作导出 `asset`，纯缓存 `cache`）。
- `lifecycle`：仅配合 `strategy: lifecycle-archive`。`minAgeDays`（默认 30）之前保持原位并只写索引；达到年龄后按 `archiveStrategy`（`copy` / `hardlink`）归档。
- `cacheGovernance`：本源覆盖 `bloatWarnThresholdMb`（膨胀告警阈值，MB）、`coldCacheDays`（冷缓存天数）、`softDeleteObservationDays`（缓存隔离观察期）。未声明时继承 `agent.yaml` 的 `cacheGovernance` 阈值。
- `hardlinkFallback`：`fail`（默认，硬链接失败就报错）或 `copy`（Windows 跨 C:/D: 盘时退化为 SHA-256 校验后的复制）。

`maxDepth` 是目录递归深度。L1 默认 `0`，只处理根目录下的文件；`move` 策略的 L1 源如果配置 `maxDepth > 0` 会直接拒绝加载。原因很直接：一个解压后的项目或绿色软件目录，watcher 若逐个搬走里面的 `.json` / `.dll` / `.png`，会把文件夹拆散。L2 的默认深度按适配器固定：微信 `5`、云盘 `6`、知识库 `6`、创作导出 `4`、纯缓存 `8`，其余 `3`。

`pifv scan` 按适配器规则递归遍历 L2 目录树（不跟随 symlink/junction、遵守 `maxDepth` 和 `--max-files` 上限）。L1 的 `maxDepth` 仍默认 `0`，因此首次整理下载目录时只处理顶层文件。

### L2 适配器矩阵

| 适配器 | 默认策略 / 角色 | 默认深度 | 识别与处理 |
|---|---|---|---|
| `wechat` | `copy` / `mixed` | 5 | 3.x `<account>/FileStorage/File/YYYY-MM` 与 4.x `<account>/msg/file/YYYY-MM` 是资产；`Thumb` / `Avatar` / `Emoji` / `Cache` / `Image` / `Video` / `Attach` 归为 cache；`.db` / `.ini` / `.dat` 缓存和数据库受保护。资产目录里的 `.dat` 允许归档，加密图片 `.dat` 只作为 cache，不在本阶段解码。 |
| `cloud-drive` | `lifecycle-archive` / `asset` | 6 | 百度网盘 / 阿里云盘 / 夸克 / OneDrive 下载根目录。热文件只索引，超过 `minAgeDays` 才按 `copy`/`hardlink` 归档；第一个有意义的源子目录（跳过 `2026`、`Downloads`、`output`）作为项目线索写入 `channelOrProject` 和 `project:*` hint，完整相对路径也进入提示与账本。 |
| `knowledge-vault` | `index-only` / `asset` | 6 | Obsidian / Zotero / Calibre。适配器强制 `index-only`，配置写 `copy` 会在加载时拒绝。Markdown frontmatter、Calibre `metadata.opf`、Zotero/JSON 导出中的 title / creators / date / publisher / subjects / identifiers 会进入 `SourceContext.sidecarMetadata`，随 `files.source_context` 进入 FTS5，L3 可直接检索。`metadata.opf` / `cover.*` / `.zotero-ft-cache` 不单独入索引。 |
| `app-export` | `copy` / `asset` | 4 | Snipaste / OBS / 剪映 / CapCut / DaVinci / Premiere 等导出目录。自动识别软件名，把最近的工程目录作为项目；读取 `<stem>.json`、`<stem>.info.json`、`metadata.json` 等伴生 JSON。原文件名属于 `未命名/export/output/纯时间戳` 时，离线 `MockRouter` 或 pi 路由会结合侧车标题/工程名生成 `targetName`。 |
| `cache-store` | `index-only` / `cache` | 8 | 浏览器 / Electron / 渲染 / 更新缓存。适配器把所有非保护文件归为 cache，正常 `watch`/`scan` 直接跳过，不进入 `Workspace`；只有 `pifv cache audit` / `cache stage` 读取它。配置成 `asset` 会在加载时拒绝。 |
| `declarative` / `third-party` | `copy` / `mixed` | 3 | 没有专用适配器时，用 `includeExtensions` / `includeNamePatterns` / `ignoreDirNames` / `ignorePathPatterns` 在 YAML 里声明过滤规则，无需改 TypeScript。 |

新增 L2 源时：

1. 优先选上表里的命名适配器；确实没有对应软件时再用 `declarative`。
2. 复制一份配置，`kind: l2`，`enabled: false` 起步，先指向**副本目录**。
3. 用 `pnpm cli scan <dir> --dry-run` 和 `pnpm cli cache audit --source <id> --include-entries` 观察分类与体积。
4. 需要新软件特征时，继承 `BaseSourceAdapter` 或 `ThirdPartyBaseAdapter`，实现 `classifyEntry` / `extractContext`，不要改 L1 管道。

### `config/rules.yaml`

Tier-1 只保留“看元信息就无歧义”的强规则：安装包容器（`.msi/.msix/.dmg/.pkg/.deb/.rpm`）、安装包/绿色软件的文件名组合规则（`setup|installer|x64`、`portable|绿色版`）、字幕、字体、ISO。命中后完全不调用语义路由器，`targetDir` 必须是相对路径，且最终会被限制在 `Workspace/**`。

`.pdf`、`.doc/.docx/.xls/.xlsx/.ppt/.pptx`、`.csv`、`.txt/.md`、`.zip/.7z/.rar`、图片、音视频和代码文件不写进 Tier-1，统一交给 Tier-2 的提取器与语义路由。规则的 `match.excludeNamePatterns` 可以在文件名命中 `未命名`、`unnamed`、`document`、`archive`、`新建`、`^\d{8}_\d{6}` 等泛化模式时主动放弃匹配，让文件继续走 Tier-2。文件名正则均按不区分大小写编译。

## 6. CLI

先构建：

```powershell
pnpm build
```

### 初始化沙盒

```powershell
pnpm cli init-sandbox
# 只建 D:\PiFileVault\{_Inbox_Test,_Review,_Trash,Workspace} 与 data\ledger.db
```

只想在临时目录演练：

```powershell
$tmp = Join-Path $env:TEMP ("pifv-demo-" + [guid]::NewGuid())
pnpm cli --root "$tmp\sandbox" --db "$tmp\ledger.db" init-sandbox
```

### 单文件演练

```powershell
pnpm cli process "D:\PiFileVault\_Inbox_Test\notes.txt" --dry-run
pnpm cli process "D:\PiFileVault\_Inbox_Test\notes.txt"
pnpm cli status
pnpm cli undo --last
```

`--router mock|pi` 覆盖本次路由。Tier-1 命中的文件不会触发 pi。

### 监听

```powershell
pnpm cli watch --router mock
pnpm cli watch --dry-run
```

监听默认只包含启用的源；稳定窗口由 `watcher.stabilityMs` 控制，`.crdownload` / `.part` / `.tmp` 等不会触发。启动时会把源目录里已有的顶层文件也补处理一遍（相当于自动 catch-up），重复内容仍由 Tier-0 去重。`watcher.concurrency` 限制同时处理的文件数；`watcher.stabilityTimeoutMs` 是“多久没有新进展就放弃”的失速超时，文件大小或 mtime 每次变化都会重新计时，所以几个 GB 的持续下载不会因为固定 30 秒而失败。

### 批量整理存量文件

```powershell
pnpm cli scan "D:\PiFileVault\_Inbox_Test"
pnpm cli scan "D:\PiFileVault\_Inbox_Test" --dry-run
pnpm cli scan "D:\PiFileVault\_Inbox_Test" --concurrency 1
```

`scan <dir>` 递归处理 `maxDepth` 范围内的普通文件，不跟随 symlink/junction，并要求目录位于一个已启用的 source root 内，且相对 source root 的深度不超过该源的 `maxDepth`（L1 move 源通常只能扫描源根目录）。目录大小默认上限为 50000 个文件，可用 `--max-files <n>` 调整；被跳过的 symlink、不可读目录和截断状态都会在输出中报告。它复用与 `watch` 相同的稳定检测、适配器分类、Tier-0/1/2 管道、账本与 `undo`。适合首次接入下载目录或 L2 软件目录时批量整理旧文件；`--dry-run` 只打印计划。

### L2 缓存审计与观察期清理

```powershell
pnpm cli sources list
pnpm cli cache audit
pnpm cli cache audit --source l2-wechat-demo --include-entries
pnpm cli cache audit --source l2-cache-store --include-entries
pnpm cli cache stage --dry-run
pnpm cli cache stage
pnpm cli cache status
pnpm cli cache quarantine "D:\WeChat\FileStorage\thumb\a.jpg" --reason "cold thumbnail"
pnpm cli cache release <txId> --confirm   # only after the observation deadline
pnpm cli l2 init-fixtures                 # zero-risk rehearsal tree under _Fixtures
```

`cache audit` 默认扫描启用的 `role: cache` / `role: mixed` L2 源；`role: asset` 的云盘、知识库和创作导出默认跳过，避免每次审计都遍历整个 Calibre / Obsidian / OBS 目录。显式 `--source <id>` 可以点名任意 L2 源（包括未启用或 asset 源），便于先对 `_Fixtures` 演练。报告按软件和缓存子类（缩略图、头像、媒体缓存、更新残包、日志、数据库、文档、其他）聚合文件数、体积、冷热分布和膨胀阈值，并生成结构化 Cleanup Manifest：

- 只有 subtype 在 `stagingSubtypes` 白名单里、超过 `coldAfterDays`、且不是数据库/配置/应用文件、没有被占用或临时后缀的条目才会进入 `release`。审计同时复用 L2 adapter 的 `classifyEntry()`：adapter 判为 `asset` 或 `protected` 的条目不会被暂存，避免把 `FileStorage` 之类的用户资产当成缓存。
- 热文件、温文件、未配置为可暂存的子类（例如文档和未知缓存）进入 `keep`，只报告不动。
- 被占用、临时文件、符号链接/目录联接和受保护文件单独标记为 `locked` / `temporary` / `symlink` / `protected`。注意：源的 `ignoreNamePatterns` / `ignoreDirNames` 是 watcher 队列过滤器，不是删除保护；要保护文件不被缓存清理命中，请写 `cacheGovernance.protectedNamePatterns` / `protectedPathPatterns` / `protectedExtensions`。
- 资产与伴生 `.json/.xml/.meta/.info/.idx` 作为一个整体判断：只要一侧要保留，另一侧也不会被单独暂存。

`cache stage` 把候选移入 `<sandbox>/_Trash/cache-observation/<txId>/<sourceId>/<原相对路径>`，同时写入 `manifest.json` 和账本里的 `cache_observations` 记录（含 `release_after`）。观察期内宿主软件异常时，直接 `pnpm cli undo <txId>` 原样恢复；缓存观察的 undo 只恢复文件，不会写入路由纠偏负样本，也不会回撤学习偏好。`cache status` 会列出剩余天数、已到期条目和缺失的观察目录。到期后不会自动删除，必须由用户显式运行 `cache release <txId> --confirm`，且只删除该 `txId` 的观察目录，永远不会碰源目录。

`cache quarantine <file>` 是单文件、显式确认的窄入口：它先用适配器确认 `classifyEntry` 为 `cache`，再按 SHA-256 校验移入 `_Trash/cache-observation/<txId>/`，写一条 `soft-delete` 事务和同目录 `manifest.json`。它与 `cache stage` 共用观察期与 `undo` 恢复语义，但不会批量挑选文件，适合处理 `_Review` 或 L3 会话里单独确认的一个缓存文件。

`l2 init-fixtures` 在 `<sandbox>/_Fixtures/wechat` 生成一套零风险演练目录：热/冷媒体、缩略图、头像、更新残包、临时下载、伴生 JSON、日志和受保护的 `account.db`。它默认对应 `l2-wechat-demo` 的 `root`，所以即使该源保持 `enabled: false`，也可以直接运行 `pnpm cli cache audit --source l2-wechat-demo --include-entries` 验证整条链路。

`cache-store` 是纯审计源：`watch` / `scan` 会通过适配器把所有条目判为 cache 并跳过，不会把浏览器或 Electron 缓存复制进 `Workspace`。它只由 `cache audit` / `cache stage` 读取；`stage` 仍然只把冷且安全的候选移入观察区。

`knowledge-vault` 是纯索引源：原文件永远留在 Obsidian / Zotero / Calibre 的目录中。书目元数据和完整相对路径写入 `files.source_context`，`query_index` 可以用标题、作者、主题或 vault 名称跨源搜索，不需要把书搬到 `Workspace`。Zotero 的 `zotero.sqlite` 不会被读取；需要书目信息时请在 vault 里放 JSON 导出，或使用 Calibre `metadata.opf` / Markdown frontmatter。

### 状态、回滚与 _Review 闭环

```powershell
pnpm cli status
pnpm cli undo <txId>
pnpm cli undo --last --reason "这个文件不该去 Finance"
pnpm cli review list
pnpm cli review approve <txId>
pnpm cli review move <txId> --to Workspace/Finance --reason "发票都在这里"
```

`status` 显示沙盒、白名单、阈值、驱动、队列计数、反馈/偏好计数、源列表、最近事务与最近索引文件。

`review list` 只显示仍停在 `_Review`、且尚未处理的文件。`review approve` 接受路由器当时的 `suggestedDir`；`review move --to` 指定一个 `Workspace/**` 下的相对目录。两者都会把文件移出 `_Review`、关闭原事务并写入一条正面纠偏（`review_resolve` / `manual_move`）。如果随后 `undo` 这次移动，文件会回到 `_Review`，原 review 事务重新打开，队列不会出现“文件在半空、账本已关闭”的状态。

`undo --reason` 记录的是负反馈：文件名、类型、原预测目录、恢复目录和原因会进入 `feedback_events`，但不会参与正面偏好累计。Tier-2 路由会把最近的同类纠偏作为 few-shot 注入 pi prompt；离线 `MockRouter` 只在文件共享一个有意义的名字 token 时才复用正面纠偏，避免一条 PDF 纠偏劫持所有 PDF。同类正面纠偏达到 `learning.promotionThreshold` 后，系统会向 `config/rules.proposed.yaml` 写入规则草案；生效规则仍必须经过回放和人工合并。

### 规则进化（0-Token 沉淀）

```powershell
pnpm cli rules analyze            # 只读：挖掘高频 Tier-2 决策与纠偏
pnpm cli rules analyze --write    # 把安全的候选写入 rules.proposed.yaml
pnpm cli rules test               # 用历史账本回放 active + proposed，显示新增命中/冲突
pnpm cli rules promote            # 校验后原子合并进 rules.yaml
pnpm cli rules promote --id <id>  # 只合并指定草案
```

规则语法现在支持 `extensions`、`mimePrefixes`、`namePattern`、`excludeNamePatterns`、`minSizeBytes` / `maxSizeBytes`、`sourceIds`（按源匹配）、`strategy` 和 `renameTemplate`（如 `{date}_{name}`）。`rules analyze` 不会把“所有 PDF → Finance”这种过宽的模式自动写成草案，除非显式加 `--include-broad`；`rules test` 发现草案被现有规则遮蔽时会报告冲突，`rules promote` 默认拒绝带冲突的合并。

`watch` 守护进程会在每次处理文件前检查 `rules.yaml` 与 `taxonomy.md` 的 mtime/size；`rules promote` 合并后无需重启即可生效。新文件解析失败时保留上一份可用配置，不会因为半写入的 YAML 停止归档。

## 7. 接入真实 pi

### 7.1 作为语义路由器

```powershell
pnpm cli process "D:\PiFileVault\_Inbox_Test\quote.pdf" --router pi
```

`PiRuntimeHost` 走 pi 1.8.0 的 TypeScript SDK，不再为每个文件拉起一个 `pi` 子进程，也不再手写 JSONL 协议：

- `ModelRuntime`、`SettingsManager`、`DefaultResourceLoader` 只初始化一次；每个文件新建一个 `AgentSession` + `SessionManager.inMemory()`，分类结束后立即 `dispose`，文件之间不共享 transcript。
- 加载器显式关闭项目扩展、skills、prompt templates 和 context files。路由面就是四个受限工具：`pifv_list_dir`、`pifv_read_text`、`pifv_read_archive_entry`、`pifv_submit_plan`。前三个只读，所有路径必须落在沙盒根、已启用源目录或源文件目录内；`realpath` 阻断 symlink/junction 逃逸。`pifv_submit_plan` 只校验并返回计划，不落地任何文件。
- 并发由 `router.pi.concurrency` 控制（默认 2）。超出的分类排队；`AbortSignal` 会取消排队和运行中的会话；`timeoutMs` 超时会 abort，2 秒内不收敛则丢弃该会话。
- 每次分类后通过 `AgentSession.getSessionStats()` 累计 token 与费用，`PiRuntimeHost.stats()` 可读取 `started / completed / failed / aborted / timedOut / tokens / cost`。`classifyBatch()` 保序返回逐文件结果，单个失败不会拖垮整批（`continueOnError: false` 可改为快速失败）。
- 提示仍包含 `FileProfile.metadata`、`warnings`、源文件信息、`sourcePolicy`、目录地图和历史纠偏，并新增受控的 `SOURCE CONTEXT CLUES` 区块：软件名、相对路径、推断日期、频道/项目、缓存冷热与生命周期、以及被截断/脱敏的伴生 `.json` / `.meta` 元数据。sidecar 内容会包在 untrusted 数据边界内；文件原名无信息量时，模型可以结合这些线索生成规范 `targetName`（保留原扩展名，不编造日期/金额）。`router.pi.maxToolCalls` 控制软探针预算，超限时向会话发送 steer 消息；`hardMaxToolCalls` 是硬上限。`promptBudget` 对 preview、metadata、目录地图、taxonomy 和总提示长度做截断。
- 图片/扫描 PDF 首页只有在当前模型声明支持 `image` 输入时才作为 image block 发送；`router.pi.images: false` 可关闭。

首次使用前请确认 pi 已登录并存在可用模型（`pi auth check`，或按 pi 文档登录 provider）。凭据来自环境变量或 pi 自己的认证存储，代码与配置中不保存 Key。

```yaml
router:
  mode: pi
  pi:
    provider: anthropic
    model: claude-sonnet-4-5
    timeoutMs: 120000
    concurrency: 2
    maxToolCalls: 10
    hardMaxToolCalls: 14
    tools: true
    images: true
```

`PiRpcRouter` 仍保留在 `packages/pi-bridge` 中，作为需要进程级隔离或手工调试 RPC 时的后备实现；默认运行路径是 `PiRuntimeHost`。

### 7.2 作为 L3 Extension（交互共创态）

一键拉起托管会话：

```powershell
pnpm build
pnpm cli copilot
# 或：pnpm copilot

# 一次性打印模式，便于脚本或冒烟测试
pnpm cli copilot --print "先列出 _Review 里的文件，再解释每个文件的建议目录"

# 只看启动参数，不真正启动 pi
pnpm cli copilot --dry-run --json
```

`copilot` 会：

- 用 `--no-extensions -e <repo>/extensions/pi-file-tools/index.ts` 只挂载 PiFileVault 扩展，避免项目扩展重复注册；
- 自动发现 `extensions/skills/<name>/SKILL.md` 并通过 `--skill` 挂载；`--skill <path>` 可追加；
- 注入 `PIFV_CONFIG_DIR`、`PIFV_SANDBOX_ROOT`、`PIFV_DB_PATH`、`PIFV_ROUTER`，扩展读取的配置与 CLI 完全一致；
- 优先启动本仓库 `@earendil-works/pi-coding-agent` 固定版本的 CLI，避免 PATH 上的 pi 版本漂移；
- 失败的退出码原样传回 `pifv`。

仓库内已提交 `.pi/extensions/pifv.ts` 与 `.pi/settings.json`：前者把项目级扩展入口转给 `extensions/pi-file-tools/index.ts`，后者把 pi 的 skill 加载目录直指 `extensions/skills`。如果你绕过 `pifv copilot` 直接运行 `pi --approve`，构建后用 `/reload` 即可重新加载扩展和 Skill，不需要手工创建文件。

详见 `extensions/pi-file-tools/README.md`。先 `plan_batch` 预演、再 `apply_plan` 人工确认执行；`propose_rule` 只写 `rules.proposed.yaml`，不会直接改生效规则。`analyze_patterns` 从账本挖高频候选，`test_rule_proposal` 用历史决策回放草案并报告新增命中/冲突，`promote_rules` 在 `ctx.ui.confirm` 后原子合并并触发热加载。`validate_skill` / `scaffold_skill` 共用 `pnpm cli skills ...` 的安全契约检查，禁止硬编码 key、裸删和绕过 fs-guard 的直接移动。`tool_call` / `user_bash` 守卫会拦截绕过 fs-guard 的原生写删命令。

扩展启动时通过 `before_agent_start` 自动注入一份由 `ContextAssembler` 生成的上下文：`taxonomy.md`、沙盒与来源摘要、Workspace 目录树（目录 + 直接文件数 + 代表文件名）、未处理的 `_Review` 队列、生效/草案规则和历史纠偏。底栏通过 `ctx.ui.setStatus` 常驻显示 `PIFV · <文件数> files · _Review <积压数>`。`recall_corrections` 按路径/扩展名/关键词召回历史纠偏，`review_list` / `resolve_review` 关闭 `_Review` 闭环，`override_plan` 在应用前修改暂存目标并把“原提案 -> 最终去向 + 原因 + 文件特征”写入账本。

## 8. Python 侧车

```powershell
uv run --project workers/extractor extractor .\some.pdf
# 无 uv 时也可：
python workers/extractor/src/extractor/cli.py .\some.pdf
```

输出单行 JSON：

```json
{"path":"...","name":"...","ext":".pdf","mime":"application/pdf","size":123,"sha256":"...","textPreview":"...","metadata":{},"warnings":[]}
```

约束：

- 只读；不会把任何归档解压到磁盘。ZIP 只读中央目录和少量清单文本；7z/RAR 只列条目。
- SHA-256 流式计算；文本预览按 `--max-preview` 截断。
- 默认依赖已包含 `pypdf`、`python-docx`、`Pillow`、`openpyxl`、`python-pptx`、`pypdfium2`、`py7zr`、`rarfile`。PDF 取首尾 3 页文本，XLSX/PPTX 提取表格/幻灯片预览，图片生成缩略图与 EXIF；扫描版 PDF 会渲染首页缩略图，交给视觉路由。
- `pytesseract` 与 tesseract 二进制是可选 OCR 兜底（`--extra ocr`），默认不启用。
- 任一可选解析器缺失只产生 warning，不崩溃。
- TS 侧 `ExtractorClient` 在无 Python、uv 超时、退出码异常或 JSON 非法时自动降级到内置提取器，并记录 `Python extractor unavailable: ...`。

## 9. 数据库

`data/ledger.db`（WAL）：

- `files`：路径、SHA-256、大小、MIME、扩展名、`category`、`tags`、`summary`、`original_name`、`source_id`、`source_path`、`source_context`、首末次索引时间、最后事务。`source_context` 是结构化 JSON（software / relativePath / inferredDate / channelOrProject / sidecarMetadata / hints / entryClass / lifecycle），FTS5 与 LIKE 都能检索。
- `transactions`：事务状态（`planned` / `pending` / `applied` / `failed` / `undone`）、dry-run、来源、置信度、规则，以及 `category` / `tags` / `summary` / `original_name` / `mime` / `router` / `text_preview` / `source_context` / `target_dir` / `suggested_dir` / `review`。`resolved_at`、`resolution`、`resolution_tx_id` 记录 review 处置结果。
- `operations_log`：每个事务的完整 `srcPath` / `dstPath` / `hashBefore` / `hashAfter` / 状态。
- `task_queue`：监听事件的处理状态、重试次数与错误。
- `feedback_events`：每次用户纠偏的原始记录，`kind` 为 `undo` / `review_resolve` / `manual_move` / `override`，保存文件特征、预测目录、修正目录、原因和关联事务。
- `corrections`：`feedback_events` 的只读视图，把 `predicted_*` 映射为 `proposed_*`、`corrected_*` 映射为 `final_*`，便于直接回答“原来提案去哪、用户最后放哪、为什么”。
- `preferences`：正面纠偏的聚合行，按“扩展名 + MIME + 修正目录”累计 `sample_count`；达到阈值并写出规则草案后记录 `proposed_at`。
- `cache_observations`：每次缓存暂存一条观察记录，保存 `tx_id`、涉及的 `source_ids`、观察目录、清单路径、`created_at`、`release_after`、状态（`observing` / `released` / `restored` / `failed`）、文件数与总字节数；`undo` 会自动把对应观察标记为 `restored`，显式释放标记为 `released`。

旧版账本在 `Ledger.open()` 时自动补列（`ALTER TABLE`），不需要删库重建；`category = 'Review'` 的历史事务会回填 `review = 1`。

`undo(move|soft-delete)` 校验当前哈希、恢复原路径并再次校验；`undo(copy|hardlink)` 将副本移入 `_Trash/<txId>/`。缓存隔离（`quarantineCacheFile` 或 `cache stage`）留下的观察事务也通过同一 undo 路径恢复，并把 `cache_observations` 标记为 `restored`。undo 成功后同步删除该事务写入 `files` 索引的行，避免恢复出来的源文件在下一次处理时被 Tier-0 当成“已归档的重复内容”跳过。undo 具有幂等保护：重复 undo 返回 `TX_ALREADY_UNDONE`。

### Windows 轻量辅助

`scripts/win-fs-helper.ps1` 只做两件窄事，且只接受绝对路径、不允许通配符：

```powershell
powershell -NoProfile -File scripts/win-fs-helper.ps1 Test-FileLock -Path "D:\PiFileVault\_Inbox_Test\a.zip"
powershell -NoProfile -File scripts/win-fs-helper.ps1 Move-ToRecycleBin -Path "D:\PiFileVault\_Trash\old.bin"
```

`Test-FileLock` 已被 `watch` 在 Windows 上用作共享占用探测；`Move-ToRecycleBin` 只用于用户显式维护，管道自身的软删除始终使用沙盒 `_Trash`。

## 10. 测试

```powershell
pnpm test
```

覆盖：

- 白名单外路径、`..` 穿越、拒绝 Desktop 作为沙盒。
- dry-run 无文件/账本副作用；移动 + 重名冲突；软删除只进 `_Trash`。
- undo 恢复路径与内容；重复 undo 拒绝；undo 后索引行被清理，重新处理不会被 Tier-0 误判重复；索引里的路径已消失时不再命中去重。
- 哈希透传（`sourceSha256` + size/mtime 校验）；文件在处理途中变化返回 `SOURCE_CHANGED`，不会带着旧哈希移动。
- Tier-1 命中不调用语义路由器；高歧义后缀穿透到 Tier-2；`excludeNamePatterns` 强制穿透；低置信度进入 `_Review`；L2 的 `move` 被策略覆盖为 `copy`；Tier-0 哈希去重。
- 目录地图只扫描 `Workspace/`，附带直接文件数与代表性样本；目录治理区分现有/新建，拒绝新顶层、超深路径、中文/数字名和同义兄弟目录；默认新目录进 `_Review` 并可用 `review approve <txId>` 一次性确认建目录。
- L1 源 `maxDepth` 默认 0；`move` + 递归深度的 L1 配置在加载时被拒绝。
- 稳定态检测在文件持续增长时续期，只在长时间没有进展时超时；`.crdownload`/`.part` 兄弟文件消失前不处理，watcher 启动时补处理存量文件，并对并发数设上限；处理途中再次变化的文件会在稳定后重跑一次。
- 伪装后缀：扩展名与文件头不一致时写入 warning；可执行文件或 HTML/脚本藏在文档/媒体后缀后会直接隔离到 `_Review`，不调用模型。
- 间接 Prompt Injection：文件正文/元数据命中“忽略之前指令 / pifv_* / targetDir”等模式时直接隔离；普通文件内容被包在明确的 untrusted 数据边界内，工具输出同样包裹。
- 默认 `PiRuntimeHost` 为每个文件创建独立内存会话，文件之间不共享 transcript；保留的 `PiRpcRouter` 也会在复用进程时发送 `new_session` 清除上下文。
- 探针预算软上限触发 steer，只有硬上限才 abort；提示词预算对 preview、metadata、目录地图、taxonomy 和总长度做截断与相关性排序。
- 纠偏记忆：反馈写入/聚合、按扩展名/路径/关键词召回、override 正样本、undo 负反馈并回撤对应 preference 计数、review 移动与 approve、重复纠偏晋升出带 `namePattern` + `extensions` + `mimePrefixes` 的规则草案、旧账本自动补列。
- 统一上下文：L1/L2 路由与 L3 共用 `ContextAssembler`；提示词包含 metadata/warnings/sourcePolicy、`SOURCE CONTEXT CLUES` 和带计数、样本的目录地图；L3 的 PIFV 系统提示块可重复注入而不累积。
- L2 生命周期：`classifyEntry` 区分 asset/cache/protected，`extractContext` 解析软件、相对路径、日期、频道/项目与有上限/脱敏的伴生元数据；`evaluateLifecycle` 把热文件降为 `index-only`、冷文件按 `copy`/`hardlink` 归档；`scan` 递归遍历 L2 目录且不跟随 symlink/junction。
- 缓存隔离与恢复：单文件 `quarantineCacheFile` 做 SHA-256 校验、写入 `soft-delete` 事务和 `cache_observations`；`undo` 恢复 `soft-delete` 事务的原路径并标记观察为 `restored`；旧账本自动补 `files.source_id/source_path/source_context` 列。
- Python 侧车真实输出；无 Python/uv 时 TS 降级。
- L2 缓存治理：按软件/子类聚合、冷热分布、膨胀阈值、数据库/配置/占用/临时文件排除、伴生 JSON 联动保护；`stage` 只写入 `_Trash/cache-observation/<txId>/`，dry-run 零副作用，`undo` 恢复全部路径，未到期或未显式确认的 `release` 被拒绝；`query_index` 的 source 过滤与逐源计数。

## 11. 已知边界（Phase 0）

- L1 只处理顶层文件（`maxDepth: 0`），不递归处理目录树；目录整体归档留给后续 Phase。
- `undo` 对“执行过程中崩溃留下的 pending 事务”不自动恢复；Phase 0 只回滚 `applied`。
- `hardlink` 跨盘默认失败并报错；需要 Windows C:/D: 兼容时在源上显式设置 `hardlinkFallback: copy`，届时会退化为 SHA-256 校验后的复制，并在事务 notes 里注明。微信与创作导出默认仍用 `copy`；cloud-drive 在 `lifecycle-archive` 下只对冷文件复制/硬链接。
- 默认路由在 CLI 进程内运行 pi SDK：会话级隔离，但没有进程级崩溃隔离。需要后者时改用保留的 `PiRpcRouter`。
- Windows 文件占用检测默认不启用（`checkLocked` 由 CLI watch 在 win32 注入 `testFileLocked`，失败时视为未知，不阻塞）。
- `extensions/pi-file-tools` 依赖 `pnpm build` 后的 `@pifv/*/dist`；`pifv copilot` 会检查入口文件是否存在。
- 缓存观察目录不会自动清理：到期后需要用户运行 `pifv cache release <txId> --confirm`。在此之前 `_Trash/cache-observation/` 会持续占用磁盘；这是为了保留原样恢复能力。
- `cache stage` 对每个候选做一次 SHA-256 校验和逐文件移动，首次接入超大缓存目录的耗时与文件总量成正比；先用 `cache audit` 和 `cache stage --dry-run` 估算范围。
- 微信 `Image/` / `Video/` 下的 `.dat` 是加密缓存，本阶段只按 cache 分类和审计，不解码、不预览；`FileStorage/File/YYYY-MM` 里的 `.dat` 仍按普通资产处理。
- Zotero 书目信息主要在 `zotero.sqlite`；本阶段不读取运行中的数据库，只解析 Markdown frontmatter、Calibre `metadata.opf` 和 JSON 导出。需要完整 Zotero 元数据时，先导出 JSON。
- `app-export` 的语义重命名只作用于低信息文件名（`未命名` / `export` / `output` / 纯时间戳等），有意义的原名不会被强行加前缀；侧车 JSON 只读取有大小上限的 `*.json` / `*.info.json` / `*.metadata.json`。

## 12. 后续路线

1. **目录级事务**：项目文件夹作为单个操作单元，undo 只回滚整组变更；在此之前 L1 不会递归搬单个文件。
2. **开发工具缓存只读顾问**：pnpm / uv / pip / HuggingFace / Docker 等不可直接搬移的缓存只做体积审计，并给出官方清理命令；不进入 `cache stage`。
3. **微信 `.dat` 加密图片只读预览**：仅在内存中解码并喂给视觉路由，不改动原文件；当前只做 cache 分类与审计。
4. **规则学习闭环的生产化**：当前已能从同类纠偏生成 `rules.proposed.yaml`；下一步是规则合并前的灰度启用和回滚审计。
5. **Windows 专用可靠性**：锁占用重试、长路径（`\\?\`）策略、卷影副本兼容。
