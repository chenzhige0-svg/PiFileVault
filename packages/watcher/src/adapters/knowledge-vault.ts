import {
  bibliographicDate,
  bibliographicToSidecar,
  readBibliographicMetadata,
  type BibliographicReadResult,
  type SourceContext,
  type SourcePolicy,
} from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

function clipHint(value: string, max = 200): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 3)}...` : cleaned;
}

/**
 * Obsidian / Zotero / Calibre are reference libraries, not download caches.
 * The adapter is always index-only: the source file stays where the vault
 * expects it, while bibliographic metadata is lifted into SourceContext where
 * the router and the L3 ledger index can search it.
 */
export class KnowledgeVaultAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(
      { ...policy, kind: "l2", role: "asset", strategy: "index-only" },
      {
        ignoreExtensions: [
          ".db",
          ".db-shm",
          ".db-wal",
          ".sqlite",
          ".sqlite-shm",
          ".sqlite-wal",
          ".sqlite3",
          ".ini",
          ".tmp",
          ".lock",
          ".log",
        ],
        ignoreNamePatterns: [
          "^~\\$",
          "^\\.",
          "^metadata\\.opf$",
          "^cover\\.(?:jpe?g|png|webp|gif)$",
          "^metadata_db_prefs_backup\\.json$",
          "^thumbs\\.db$",
          "^desktop\\.ini$",
        ],
        ignoreDirNames: [
          ".obsidian",
          ".trash",
          ".git",
          ".stfolder",
          ".stversions",
          "node_modules",
          "cache",
          "caches",
          "logs",
          "temp",
          "tmp",
          "__pycache__",
        ],
      },
    );
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const result: BibliographicReadResult = await readBibliographicMetadata(filePath).catch(
      (error: unknown) => ({
        warnings: [`bibliographic metadata unavailable: ${String(error)}`],
      }),
    );
    if (!result.metadata) {
      return {
        ...context,
        hints: [...new Set([...(context.hints ?? []), "knowledge-vault", "index-only"])].slice(0, 20),
      };
    }

    const metadata = result.metadata;
    const date = bibliographicDate(metadata.date);
    const subject = metadata.subjects?.[0];
    const hints = [
      ...(context.hints ?? []),
      "knowledge-vault",
      "index-only",
      `knowledge-format:${metadata.format}`,
      ...(metadata.title ? [clipHint(`knowledge-title:${metadata.title}`)] : []),
      ...(metadata.creators?.[0] ? [clipHint(`knowledge-creator:${metadata.creators[0]}`)] : []),
      ...(date ? ["date-source:bibliographic"] : []),
      ...(subject ? [clipHint(`knowledge-subject:${subject}`)] : []),
      ...result.warnings.map((warning) => clipHint(`knowledge-warning:${warning}`)),
    ].filter((hint) => hint.length > 0);
    return {
      ...context,
      software: context.software ?? "Knowledge Vault",
      ...(metadata.title ? { channelOrProject: clipHint(metadata.title, 160) } : {}),
      ...(date ? { inferredDate: date } : {}),
      sidecarMetadata: {
        ...(context.sidecarMetadata ?? {}),
        ...bibliographicToSidecar(metadata),
      },
      hints: [...new Set(hints)].slice(0, 24),
    };
  }
}
