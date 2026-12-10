import type { TransactionRecord } from "@pifv/shared";

const SECURITY_QUARANTINE_REASON = /(?:quarantined before routing|prompt-injection signals)/i;

/** True when notes carry the safety gate's quarantine marker. */
export function isSecurityQuarantineReason(notes: string | undefined): boolean {
  return SECURITY_QUARANTINE_REASON.test(notes ?? "");
}

/**
 * True when a review record was parked by the safety gate (malware-shaped
 * bytes or prompt-injection content) rather than by an ordinary low-confidence
 * classification. These items must stay out of bulk approval and rejudge.
 */
export function isSecurityQuarantineTransaction(
  record: Pick<TransactionRecord, "category" | "notes" | "review">,
): boolean {
  const review = record.review === true || record.category === "Review";
  return review && isSecurityQuarantineReason(record.notes);
}
