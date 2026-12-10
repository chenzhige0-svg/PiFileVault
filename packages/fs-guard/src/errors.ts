export type FsGuardErrorCode =
  | "INVALID_PATH"
  | "PATH_OUTSIDE_SANDBOX"
  | "SOURCE_NOT_FOUND"
  | "SOURCE_CHANGED"
  | "NOT_A_FILE"
  | "DEST_EXISTS"
  | "HASH_MISMATCH"
  | "FILE_LOCKED"
  | "TX_NOT_FOUND"
  | "TX_ALREADY_UNDONE"
  | "TX_NOT_UNDOABLE"
  | "NOT_REVIEW_TX"
  | "REVIEW_ALREADY_RESOLVED"
  | "REVIEW_NOT_PENDING"
  | "NO_SUGGESTED_TARGET"
  | "SECURITY_QUARANTINE"
  | "NO_LAST_TX"
  | "OP_FAILED"
  | "CACHE_OBSERVATION_NOT_FOUND"
  | "CACHE_OBSERVATION_NOT_DUE"
  | "CACHE_OBSERVATION_CONFIRM_REQUIRED"
  | "CACHE_OBSERVATION_NOT_ACTIVE"
  | "UNSAFE_SANDBOX_ROOT";

export class FsGuardError extends Error {
  readonly code: FsGuardErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: FsGuardErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "FsGuardError";
    this.code = code;
    this.details = details;
  }
}

export function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}
