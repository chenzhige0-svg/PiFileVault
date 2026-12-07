# User workflows

Natural-language workflows belong here when they are too personal for a packaged
skill but worth keeping. They are prompt/runbook documents, not a second
automation engine.

## Layout

```text
extensions/user-workflows/
└── monthly-finance-cleanup/
    ├── WORKFLOW.md
    └── notes.md
```

Each `WORKFLOW.md` should answer:

1. **Trigger** — what the user says or what schedule applies.
2. **Scope** — exact sandbox paths and source ids involved.
3. **Preview** — the `plan_batch` / `process --dry-run` command to run first.
4. **Apply** — the single `apply_plan` command (or CLI apply). No loops that hide failures.
5. **Verify** — `status`, `query_index`, and an explicit spot check.
6. **Rollback** — which transaction id or `undo --last` restores the state.
7. **Promotion** — if the workflow stabilises, convert it into a skill or a
   Tier-1 rule proposal.

## Rules of the road

- Never point a workflow at `C:\Users\...\Downloads`, the Desktop, or a live
  WeChat/QQ directory during development or testing.
- Every mutating step must produce a ledger transaction.
- Secrets come from environment variables managed outside this repository.
- If a step cannot be previewed, it is not ready to be automated.
- Prefer naming the sandbox root explicitly (`D:\PiFileVault`) over inheriting
  whatever directory the agent happens to run in.
- Delete nothing directly. The only deletion-equivalent is moving a file into
  `_Trash/<txId>/` through fs-guard.

These documents are input to pi, not executable code. Review them before letting
an agent follow them.
