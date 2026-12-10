import type { TransactionRecord } from "@pifv/api-contract";

export type LibraryContractOperation = "create" | "rules" | "bind";

export interface LibraryContractMarker {
  libraryId: string;
  operation: LibraryContractOperation;
  contractVersion?: number;
  contractSha256?: string;
}

const MARKER_RE = /pifv-library:([a-z0-9_]+):(create|rules|bind|import)/i;

/** Parses the provenance tags fs-guard appends to `meta.notes`. */
export function parseLibraryTransaction(tx: TransactionRecord): LibraryContractMarker | undefined {
  if (!tx.sourceId?.startsWith("library:")) return undefined;
  const match = MARKER_RE.exec(tx.notes ?? "");
  if (!match?.[2]) return undefined;
  const operation = match[2].toLowerCase();
  if (operation !== "create" && operation !== "rules" && operation !== "bind") return undefined;
  const version = /(?:^|\n)contractVersion=(\d+)(?:\n|$)/.exec(tx.notes ?? "");
  const sha = /(?:^|\n)contractSha256=([a-f0-9]{64})(?:\n|$)/.exec(tx.notes ?? "");
  return {
    libraryId: match[1] ?? tx.sourceId.slice("library:".length),
    operation,
    ...(version?.[1] ? { contractVersion: Number(version[1]) } : {}),
    ...(sha?.[1] ? { contractSha256: sha[1] } : {}),
  };
}

export interface AppliedContractVersion {
  version: number;
  txId: string;
  contractSha256?: string;
  createdAt: number;
  legacy: boolean;
}

/**
 * The ledger is the only authority for the active contract version. Legacy
 * rows written before contractVersion tags existed stay readable: they lose
 * the strict hash comparison but never invent a version beyond the mirror.
 */
export function appliedContractVersion(
  transactions: readonly TransactionRecord[],
  mirrorVersion: number,
): AppliedContractVersion | undefined {
  const create = transactions.find((tx) => parseLibraryTransaction(tx)?.operation === "create");
  if (!create) return undefined;
  const tagged: AppliedContractVersion[] = [];
  let hasLegacy = false;
  for (const tx of transactions) {
    const marker = parseLibraryTransaction(tx);
    if (!marker) continue;
    if (marker.contractVersion === undefined) {
      hasLegacy = true;
      continue;
    }
    tagged.push({
      version: marker.contractVersion,
      txId: tx.txId,
      ...(marker.contractSha256 ? { contractSha256: marker.contractSha256 } : {}),
      createdAt: tx.createdAt,
      legacy: false,
    });
  }
  const best = tagged.sort(
    (left, right) => right.version - left.version || right.createdAt - left.createdAt,
  )[0];
  if (best) return best;
  if (!hasLegacy) return undefined;
  return { version: mirrorVersion, txId: create.txId, createdAt: create.createdAt, legacy: true };
}

export interface DriftInput {
  mirrorVersion: number;
  /** contractDigest(rule.json record), not the raw file hash. */
  mirrorSha256: string;
  contractMirrorMatches: boolean;
  recordTxId?: string;
  effective: AppliedContractVersion | undefined;
}

export function contractDriftReasons(input: DriftInput): string[] {
  const reasons: string[] = [];
  if (!input.effective) {
    reasons.push("No applied create transaction backs this mirror");
    return reasons;
  }
  if (input.effective.legacy) return reasons;
  if (input.mirrorVersion !== input.effective.version) {
    reasons.push(`rule.json version v${input.mirrorVersion} != applied contract v${input.effective.version}`);
  }
  if (input.effective.contractSha256 && input.mirrorSha256 !== input.effective.contractSha256) {
    reasons.push("rule.json hash does not match the applied transaction");
  }
  if (!input.contractMirrorMatches) {
    reasons.push("契约.json hash does not match the rule.json mirror");
  }
  if (input.recordTxId && input.recordTxId !== input.effective.txId) {
    reasons.push(`contract provenance txId ${input.recordTxId} != applied ${input.effective.txId}`);
  }
  return reasons;
}
