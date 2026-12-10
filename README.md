# PiFileVault

基于 [`pi`](https://github.com/badlogic/pi-mono)（`pi-coding-agent` / `pi-agent-core`）构建的本地文件治理 Agent 工作区，采用安全可回滚底座 + 三层渐进治理架构：

```text
L1 通用下载收件箱 -> 稳定态检测 -> Tier0/1/2 -> D:\PiFileVault 沙盒归档
L2 第三方软件目录 -> 命名软件/目录适配器（copy / hardlink / index-only / lifecycle-archive）与可逆缓存观察
L3 交互式共创扩展 -> pi Extension + Skills，在 @pifv/fs-guard 与规则进化闭环上受控演进
L4 本地资料库接入 -> 显式授权 Workspace 子目录 -> 独立检索插件（健康/索引/搜索/回读）
```

## 1. 环境与快速开始

环境要求：Windows、Node.js `>= 22.13`（带内置 `node:sqlite` 后备）、`pnpm@12`、Python `3.11+` / `uv`。

```powershell
pnpm install
pnpm build
pnpm cli init-sandbox
pnpm check
pnpm test
```

## 2. 常用命令

所有 CLI 选项与子命令说明以内嵌的 Commander 描述为准（运行 `pnpm cli --help` 查看完整帮助）：

```powershell
pnpm cli status                                      # 查看沙盒、配置、源与最近账本事务
pnpm cli process "D:\PiFileVault\_Inbox_Test\a.txt" --dry-run
pnpm cli watch --router mock                         # 监听已启用源并自动整理
pnpm cli scan "D:\PiFileVault\_Inbox_Test" --dry-run
pnpm cli review list                                 # 查看滞留在 _Review 中的文件
pnpm cli undo --last --reason "misclassified"        # 通过 fs-guard 可逆回滚
pnpm cli cache audit                                 # 只读 L2 缓存审计
pnpm cli l2 init-fixtures                            # 在 <sandbox>/_Fixtures 生成零风险演练树
pnpm cli copilot                                     # 启动受控 L3 pi 交互会话
pnpm cli workflows list                              # 查看个人领域工作流
pnpm serve                                           # 启动本地回环 HTTP + SSE API
pnpm openapi:export                                  # 导出 openapi/openapi.json
```

### L4 本地资料库

L4 默认关闭。先用管理 API 显式授权 Workspace 子目录，再启用一个独立运行的本机检索插件：

```powershell
pnpm serve
node scripts/l4-mock-plugin.mjs --host-url http://127.0.0.1:4317 `
  --plugin-token plugin-secret --ingest-token ingest-secret-123
```

然后调用 `POST /api/v1/l4/enable`、`GET /api/v1/l4/status`、`POST /api/v1/l4/disable`、`POST /api/v1/l4/replace`。完整字段、认证、错误和示例见 [L4 插件协议](docs/l4-plugin-protocol.md)。Web Copilot 和终端 pi 共用只读工具 `search_library`、`read_library_reference`。

归档触发、结构化抽取、台账和定时报告见 [个人领域工作流](extensions/user-workflows/README.md)。

### Web 控制台联调

后端默认只监听回环地址（`127.0.0.1:4317`），并同时校验 Host 与浏览器 Origin。Vite 开发端口 `5173` 和预览端口 `4173`（`localhost` 与 `127.0.0.1`）已内置允许；开发阶段应固定端口（`strictPort: true`），改用其他端口时把实际 Web 地址显式传给后端：

```powershell
pnpm serve --cors-origin http://localhost:5174
```

需要可重复的前端联调实例时，用独立入口在 `127.0.0.1:4318` 启动。它会生成独立的配置、样本源、沙盒与账本，默认关闭 Watcher、使用 mock 路由，并内置放行 Playwright 的 `http://127.0.0.1:5274`：

```powershell
pnpm build
pnpm serve:e2e
pnpm serve:e2e --run-id manual-4318 --cors-origin http://127.0.0.1:5281
```

Bearer Token 只从 `PIFV_API_TOKEN` 读取；未设置时沿用 `serve` 的随机生成并打印。运行目录、样本和 `run.json` 清单会打印在启动日志中，默认位于系统临时目录的 `pifv-e2e/<run-id>`。

同源反向代理（Vite dev/preview 或部署用 Nginx/Caddy）需要：

- 上游指向 `http://127.0.0.1:4317`，并让上游 Host 变为回环地址（Vite 的 `changeOrigin: true`），同时原样转发浏览器的 `Origin`；
- `/api/v1/events` 关闭缓冲（`X-Accel-Buffering: no`），保留 `Last-Event-ID` 供断线续传，读取超时大于后端 15 秒心跳；
- `/api/v1/files/:id/preview?raw=1&ticket=...` 按二进制直通，保留 `Authorization` 头和短期 `ticket` 查询参数。

联调验收顺序：健康检查 → 鉴权 → 实时事件 → 文件预览 → 扫描任务 → 隔离文件归档与撤销。

Python 侧车单独调用与检查：

```powershell
uv run --project workers/extractor extractor .\sample.pdf
pnpm check:py
pnpm check:fast
```

### Obsidian 笔记测试

在 PowerShell 中把 `PIFV_OBSIDIAN_VAULT` 指向 Vault 根目录。`l2-obsidian` 只索引 Markdown 笔记，跳过 `.obsidian` 和 `.trash`，原笔记留在原处。笔记顶部 YAML 中的标题、作者、日期和标签会随索引记录。先用本地 `mock` 路由预览少量笔记，再执行索引。

```powershell
$env:PIFV_OBSIDIAN_VAULT = 'D:\Path\To\YourVault'
pnpm exec tsx --tsconfig tsconfig.base.json packages/cli/src/index.ts sources list
pnpm exec tsx --tsconfig tsconfig.base.json packages/cli/src/index.ts scan "$env:PIFV_OBSIDIAN_VAULT" --router mock --max-files 5 --dry-run
pnpm exec tsx --tsconfig tsconfig.base.json packages/cli/src/index.ts scan "$env:PIFV_OBSIDIAN_VAULT" --router mock --max-files 5
```

## 3. 代码真相源索引

配置字段、工具参数与 API 契约不再在文档中重复抄写，统一以源码中的 Schema / TypeBox / Commander / OpenAPI 定义为准：

| 模块                | 真相源路径                               | 职责边界                                                                                    |
| ------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| 核心契约与配置      | `packages/shared/src/schemas.ts`         | 配置、事件、计划、账本、纠偏的 Zod Schema；缓存与 watcher 策略拆至同目录 `*-policy.ts`      |
| 安全底座与账本      | `packages/fs-guard/src/executor.ts`      | 路径沙盒、防 symlink 逃逸、原子移动/硬链接、`_Trash` 软删除、SQLite 账本与 `undo`           |
| 监听与 L2 适配器    | `packages/watcher/src/watcher.ts`        | 文件稳定态检测、L1 队列及 `packages/watcher/src/adapters` L2 适配器                         |
| 分类与治理管道      | `packages/pipeline/src/pipeline.ts`      | Tier-0 去重、Tier-1/1.5 规则、Tier-2 提取路由、目录治理、缓存治理与手动对账                 |
| 语义路由器          | `packages/pi-bridge/src/router-tools.ts` | `MockRouter`、`PiRuntimeHost`（SDK）与只读探索/提交工具                                     |
| HTTP/SSE 契约与服务 | `packages/api-contract/src/routes.ts`    | OpenAPI 3.1.0 契约；服务端实现位于 `packages/server/src/app.ts`                             |
| CLI 入口            | `packages/cli/src/index.ts`              | Commander CLI 与受控 Copilot 启动器（`packages/cli/src/copilot.ts`）                        |
| L3 pi 扩展          | `extensions/pi-file-tools/index.ts`      | 对接 `.pi/extensions/pifv.ts`；实现与工具注册表位于 `extensions/pi-file-tools/src/index.ts` |
| L4 资料库连接       | `packages/server/src/l4-manager.ts`      | 授权目录扫描、插件热插拔、凭证撤销、命中复查；工具在 `extensions/pi-file-tools/src/l4-tools.ts` |
| Python 提取侧车     | `workers/extractor/src/extractor/cli.py` | 只读元数据/文本/缩略图/OCR 侧车（不解压归档、不写盘）                                       |
| 静态门禁与不变量    | `tools/check-invariants.mjs`             | ESLint `pifv/*` 分层与零逃生舱规则、单文件行数棘轮、文档体积守卫与 Ruff 检查                |

## 4. 静态安全与质量红线

- **沙盒默认路径**：默认仅读写 `D:\PiFileVault`（测试走系统临时目录），禁止在源码中硬编码真实个人用户目录或密钥（由 `pifv/no-hardcoded-secrets-or-user-paths` 静态拦截）。
- **唯一变更通道**：除 `@pifv/fs-guard` 与明确登记的 `@pifv/shared` 原子配置/Skill 辅助外，全仓禁止直接调用底层文件系统删除/覆盖 API（由 `pifv/no-raw-fs-mutation` 强制执行）。
- **零逃生舱门禁**：`pnpm check` 统一串行校验 Prettier/Ruff 格式、类型感知 ESLint、全包 `typecheck`、文件/文档不变量与 Python Ruff，严禁 `eslint-disable`、`@ts-ignore`、`any`、`as unknown as`、`!`、空 `catch {}`、`# noqa` 或 `# type: ignore`。
