---
name: invoice-summary
description: Query indexed invoices, receipts, and financial records in the SQLite ledger and organize unfiled financial batches cleanly. Use when summarizing expenses, finding historical invoices, or filing incoming billing documents.
---

# Invoice Summary

Find historical financial filings accurately from the ledger and stage unfiled invoices safely.

## Workflow

1. **Search the indexed vault first**
   - Call `query_index` with `category: "Finance"` or keywords matching vendor names, invoice numbers, or periods (searches original names, categories, tags, and extracted summaries via FTS5).
   - Call `recall_corrections` when user conventions exist for specific vendors, reimbursements, or tax periods.

2. **Organize unfiled batches cleanly**
   - When the user asks to sort an incoming folder of invoices or statements, call `plan_batch` with `dir` and optional `extension` / `namePattern` filters to generate a dry-run plan.
   - Review destination folders (`Finance/Invoices`, `Finance/Receipts`, `Finance/Statements`) and filenames (`{date}_{name}`) with the user.
   - Only run `apply_plan` after explicit confirmation; use `override_plan` if any destination needs adjustment beforehand.

3. **Produce concise financial summaries**
   - Present findings clearly by period, vendor, category, and vault location (`path` and `originalName`), noting any items still sitting in `Workspace/_Review`.

## Safety Contract

- Never bypass `fs-guard` when moving or renaming invoices; always use `plan_batch` / `apply_plan` / `resolve_review`.
- Validate any new custom skills derived from financial workflows with `validate_skill`.
