# 个人领域工作流

每个可执行定义放在 `extensions/user-workflows/<id>/workflow.yaml`。`WORKFLOW.md` 仍可用于保存人工操作说明。运行器只执行 YAML 里声明的抽取、汇总和输出。

```powershell
pnpm cli workflows scaffold invoice-ledger
pnpm cli workflows validate invoice-ledger
pnpm cli workflows list
pnpm cli workflows jobs
```

模板默认停用，且 `approvalPolicy` 为 `required`。检查定义后在编辑器里将 `enabled` 设为 `true`。`pnpm cli watch` 和开启文件监听的本地服务器每 5 秒检查工作流。单次 `process` 或 `scan` 也会记录已提交的归档事件，等待守护进程领取。`index-only`、`_Review`、目录对象和预演均不会派发文件归档工作流。

## 发票抽取与台账

将示例替换到 `invoice-ledger/workflow.yaml`，再按自己的分类规则和票面字段调整。这里用捕获组读取固定版式的金额和日期。`method: pi` 适合字段位置不固定的文档，使用现有 Pi 模型配置，删除字段下的 `pattern`。抽取输入来自 Python 侧车的文本或 OCR 预览，侧车不可用时沿用 TypeScript 文本预览。模型只接收有长度上限的文档文本和字段契约。会话没有工具，字段和值类型由程序验证。高风险指令文本会在调用 Pi 前被拦下。

```yaml
version: 1
id: invoice-ledger
enabled: true
trigger:
  type: archive
  match:
    category: [Finance]
    ext: [.pdf]
scope:
  inputDir: Finance
steps:
  - id: invoice
    type: extract
    method: pattern
    fields:
      invoiceNo:
        type: text
        description: 发票号码
        pattern: '发票号码[：:\s]*([0-9]+)'
      amount:
        type: number
        description: 价税合计金额
        pattern: '价税合计[：:\s￥¥]*([0-9]+(?:\.[0-9]+)?)'
      date:
        type: date
        description: 开票日期
        pattern: '开票日期[：:\s]*(\d{4}-\d{2}-\d{2})'
outputs:
  - from: invoice
    format: jsonl
    path: Finance/Ledgers/invoices.jsonl
    keyField: invoiceNo
approvalPolicy: required
```

`match` 支持 `category`、`targetDir`、`ruleId`、`tags` 和 `ext`。已填写的条件须同时满足，同一条件的多个值任选其一，`tags` 要求包含所列标签。`targetDir` 和 `scope.inputDir` 都相对 `Workspace`，并包含子目录。`scope.sourceIds` 可进一步限制来源。`ext` 使用归档后的扩展名。

JSONL 每行保存工作流、记录键、时间、来源和字段。默认每个任务追加一行。`keyField` 可按必填字段更新同一工作流的已有记录。`obsidian` 输出为带 frontmatter 的 Markdown 索引，每个归档路径占一个分节，并链接到该文件。将 `Workspace` 用作 Obsidian Vault 根目录。`markdown` 生成或更新本工作流的报告。Markdown 更新要求文件已有本工作流的标记。累计 JSONL 和索引各有 4 MiB 上限。

## 审批、重试和撤销

```powershell
pnpm cli workflows run invoice-ledger --job <job-id> --dry-run
pnpm cli workflows run invoice-ledger --job <job-id> --approve <preview-token>
pnpm cli undo <output-tx-id>
```

也可以用 `--tx <archive-tx-id>` 预演符合范围的已归档文件。手动汇总可以省略 `--job` 和 `--tx`。预演显示输入、步骤和输出路径，限时审批码绑定当前定义和这次运行。预演不会调用模型或生成产物。Pi 工具对应为 `scaffold_workflow`、`validate_workflow`、`list_workflows` 和 `run_workflow`，写入前由界面确认。

配置 `approvalPolicy: automatic` 后，已启用的归档或定时工作流可在后台执行。归档任务按归档事务、文件 SHA-256 和工作流 ID 去重。失败后按退避间隔共尝试 5 次。手动重试用同一个任务 ID 重新预演和审批。每个输出文件有独立事务，失败后重试会继续处理剩余输出。撤销时使用产物事务 ID。已有产物被更新时，原文由 SQLite 写入日志保存。产物随后被修改时，撤销会拒绝覆盖它。修改或停用工作流定义会阻止已有任务继续执行，恢复任务时需恢复其原定义。

## 周报和月报

定时触发使用 `trigger.type: schedule`。`schedule` 支持 `frequency: interval` 加 `minutes`，或 `frequency: weekly` 加 `day` 和 `at`。周日为 `0`。月报使用 `frequency: monthly`、`day`（1–28）和 `at`。`at` 格式为 `HH:MM`，统一按 UTC。进程启动时补最近一个到期时点，按工作流 ID 和时点去重。

```yaml
version: 1
id: paper-weekly
enabled: true
approvalPolicy: required
trigger:
  type: schedule
  schedule: { frequency: weekly, day: 1, at: "01:00" }
scope:
  inputDir: Papers
steps:
  - id: weekly
    type: summarize
    windowDays: 7
outputs:
  - from: weekly
    format: markdown
    path: Reports/papers-weekly.md
```

汇总默认查询归档账本，也包括启用工作流前的归档。配置 `ledgerPath: Finance/Ledgers/invoices.jsonl` 和 `sumFields: [amount]` 可改为统计台账行数和数值合计。`windowDays` 从运行时间向前取固定天数。月报可使用 `period: previous-month`，例如每月 1 日汇总上一个完整的 UTC 月。台账可另加 `dateField: date`，按开票日期筛选。金额需要精确合计时，建议使用整数最小货币单位。
