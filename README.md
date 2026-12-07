# PiFileVault

基于 [`pi`](https://github.com/badlogic/pi-mono)（`pi-coding-agent` / `pi-agent-core`）二次开发的本地文件管理 Agent 骨架。

Phase 0 的目标不是“把文件整理得很聪明”，而是把**安全底座、可回滚账本、分层管道和 pi 接入点**做干净。具体分类策略可以在不改动这些边界的前提下持续演进。

```text
L1 通用下载管理     监听/收件箱 -> 稳定态检测 -> 分类 -> 沙盒归档
L2 第三方软件目录   源适配器（copy / hardlink / index-only）接管缓存目录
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
| `packages/shared` | Zod 数据契约与配置加载：`FileEvent`、`FileProfile`、`ActionPlan`、`TransactionRecord`、`SourcePolicy`、`RuleConfig`。 |
| `packages/fs-guard` | 路径沙盒、跨盘原子移动、重名冲突处理、软删除、SQLite 账本、`undo`。 |
| `packages/watcher` | 文件稳定态防抖、L1 `generic-download`、L2 `wechat-stub` 与第三方适配器基类。 |
| `packages/pipeline` | Tier 0 过滤/哈希去重、Tier 1 YAML 规则、Tier 2 内容提取 + 语义路由、目录生长治理、低置信度转 `_Review`；`ContextAssembler` 同时为 L1/L2 路由与 L3 系统提示提供沙盒/规则/纠偏快照。 |
| `packages/pi-bridge` | `SemanticRouter` 抽象、离线 `MockRouter`、`PiRuntimeHost`：pi 1.8 SDK、每文件内存会话、并发队列、AbortSignal、token/费用统计；另保留 `PiRpcRouter` 作为 RPC 调试后备。 |
| `packages/cli` | `init-sandbox` / `process` / `scan` / `watch` / `review` / `undo` / `status` / `copilot` / `rules analyze,test,promote` / `skills list,validate,scaffold`。 |
| `workers/extractor` | Python 只读侧车，输出单行 `FileProfile` JSON；可选 PDF/DOCX/EXIF 解析。 |
| `extensions/pi-file-tools` | L3 pi Extension：`query_index` / `plan_batch` / `apply_plan` / `undo_tx` / `propose_rule` / `analyze_patterns` / `test_rule_proposal` / `promote_rules` / `validate_skill` / `scaffold_skill` / `recall_corrections` / `review_list` / `resolve_review` / `override_plan`，自动注入上下文并注册 `tool_call` / `user_bash` 守卫。 |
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
│   ├── watcher/src/adapters/    # generic-download.ts, third-party-base.ts, wechat-stub.ts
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
5. **L2 策略优先**。即使规则或模型建议 `move`，`kind: l2` 的源仍按 `copy` / `hardlink` / `index-only` 执行。
6. **低置信度不猜**。`confidence < confidenceThreshold`、目标不在 `Workspace/**`、解析失败或路由失败，都转入 `_Review`。
7. **目录生长受治理**。已有目录沿用普通阈值；新目录必须是 `Workspace/<已有一级领域>/<NewName>`，总深度不超过 3 层，一级领域在白名单内且已存在，名称必须是 ASCII PascalCase/大写缩写，且不能是现有兄弟目录的同义变体。默认新目录不自动创建，文件进入 `_Review` 并记录 `suggestedDir`，用户 `review approve <txId>` 确认后才建目录；关闭确认时也要求 `confidence >= newDirConfidenceThreshold`（默认 0.90）。
8. **不硬编码 Key**。pi 桥接继承环境变量或 pi 自身认证，代码与配置中没有 API Key。
9. **路由阶段只读**。语义路由的 pi SDK 会话关闭全部内置工具，只注册三个只读探针和 `pifv_submit_plan`；目录、文本和 ZIP 条目读取均限制在沙盒根与已启用源目录内，路径经 realpath 校验，无法写出沙盒。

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

### `config/sources.yaml`

每个源都有显式 `root` 和策略。默认只启用沙盒内的 `D:\PiFileVault\_Inbox_Test`（L1，`move`）。微信示例 `l2-wechat-demo` 默认 `enabled: false`、策略 `copy`，并过滤 `.db`、缩略图、头像等噪声。`kind: l2` 的源在配置加载时会拒绝 `move`，只允许 `copy` / `hardlink` / `index-only`。

`maxDepth` 是目录递归深度。L1 默认 `0`，只处理根目录下的文件；`move` 策略的 L1 源如果配置 `maxDepth > 0` 会直接拒绝加载。原因很直接：一个解压后的项目或绿色软件目录，watcher 若逐个搬走里面的 `.json` / `.dll` / `.png`，会把文件夹拆散。目录级事务做出来之前，只能整理顶层文件。L2 默认 `3`，但必须用 `copy` / `hardlink` / `index-only`，不会破坏源目录。

新增 L2 源时：

1. 复制一份适配器配置，`kind: l2`，`enabled: false` 起步。
2. 先用 `copy` 或 `index-only` 对**副本目录**验证，不要直接指向生产缓存。
3. 需要新软件特征时，继承 `ThirdPartyBaseAdapter`，只扩展过滤规则，不要改 L1 管道。
4. 在 `sources.yaml` 启用前，用 `pnpm cli watch --dry-run` 观察事件。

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

`scan <dir>` 只处理该目录顶层的普通文件（不递归），并且要求目录位于一个已启用的 source root 内，且相对 source root 的深度不超过该源的 `maxDepth`（L1 move 源因此只能扫描源根目录）。它复用与 `watch` 相同的稳定检测、Tier-0/1/2 管道、账本与 `undo`。适合首次接入下载目录时批量整理旧文件；`--dry-run` 只打印计划。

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
- 提示仍包含 `FileProfile.metadata`、`warnings`、源文件信息、`sourcePolicy`、目录地图和历史纠偏。`router.pi.maxToolCalls` 控制软探针预算，超限时向会话发送 steer 消息；`hardMaxToolCalls` 是硬上限。`promptBudget` 对 preview、metadata、目录地图、taxonomy 和总提示长度做截断。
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

- `files`：路径、SHA-256、大小、MIME、扩展名、`category`、`tags`、`summary`、`original_name`、首末次索引时间、最后事务。
- `transactions`：事务状态（`planned` / `pending` / `applied` / `failed` / `undone`）、dry-run、来源、置信度、规则，以及 `category` / `tags` / `summary` / `original_name` / `mime` / `router` / `text_preview` / `target_dir` / `suggested_dir` / `review`。`resolved_at`、`resolution`、`resolution_tx_id` 记录 review 处置结果。
- `operations_log`：每个事务的完整 `srcPath` / `dstPath` / `hashBefore` / `hashAfter` / 状态。
- `task_queue`：监听事件的处理状态、重试次数与错误。
- `feedback_events`：每次用户纠偏的原始记录，`kind` 为 `undo` / `review_resolve` / `manual_move` / `override`，保存文件特征、预测目录、修正目录、原因和关联事务。
- `corrections`：`feedback_events` 的只读视图，把 `predicted_*` 映射为 `proposed_*`、`corrected_*` 映射为 `final_*`，便于直接回答“原来提案去哪、用户最后放哪、为什么”。
- `preferences`：正面纠偏的聚合行，按“扩展名 + MIME + 修正目录”累计 `sample_count`；达到阈值并写出规则草案后记录 `proposed_at`。

旧版账本在 `Ledger.open()` 时自动补列（`ALTER TABLE`），不需要删库重建；`category = 'Review'` 的历史事务会回填 `review = 1`。

`undo(move)` 校验当前哈希、恢复原路径并再次校验；`undo(copy|hardlink)` 将副本移入 `_Trash/<txId>/`。undo 成功后同步删除该事务写入 `files` 索引的行，避免恢复出来的源文件在下一次处理时被 Tier-0 当成“已归档的重复内容”跳过。undo 具有幂等保护：重复 undo 返回 `TX_ALREADY_UNDONE`。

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
- 统一上下文：L1/L2 路由与 L3 共用 `ContextAssembler`；提示词包含 metadata/warnings/sourcePolicy 和带计数、样本的目录地图；L3 的 PIFV 系统提示块可重复注入而不累积。
- Python 侧车真实输出；无 Python/uv 时 TS 降级。

## 11. 已知边界（Phase 0）

- L1 只处理顶层文件（`maxDepth: 0`），不递归处理目录树；目录整体归档留给后续 Phase。
- `undo` 对“执行过程中崩溃留下的 pending 事务”不自动恢复；Phase 0 只回滚 `applied`。
- `hardlink` 跨盘会失败并报错，不会静默降级为 copy；L2 默认用 `copy`。
- 默认路由在 CLI 进程内运行 pi SDK：会话级隔离，但没有进程级崩溃隔离。需要后者时改用保留的 `PiRpcRouter`。
- Windows 文件占用检测默认不启用（`checkLocked` 由 CLI watch 在 win32 注入 `testFileLocked`，失败时视为未知，不阻塞）。
- `extensions/pi-file-tools` 依赖 `pnpm build` 后的 `@pifv/*/dist`；`pifv copilot` 会检查入口文件是否存在。

## 12. 后续路线

1. **目录级事务**：项目文件夹作为单个操作单元，undo 只回滚整组变更；在此之前 L1 不会递归搬单个文件。
2. **L2 适配器矩阵**：微信、OneDrive、百度网盘、浏览器缓存各自一个只读适配器；统一 `index-only` 索引先行的接管方式。
3. **规则学习闭环的生产化**：当前已能从同类纠偏生成 `rules.proposed.yaml`；下一步是规则合并前的冲突检测、灰度启用和回滚审计。
4. **检索层**：SQLite FTS5 + 标签，供 L3 的 `query_index` 做自然语言查询。
5. **Windows 专用可靠性**：锁占用重试、长路径（`\\?\`）策略、卷影副本兼容。
