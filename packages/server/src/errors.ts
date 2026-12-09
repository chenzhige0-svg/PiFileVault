import { ConfigError } from "@pifv/shared";
import { FsGuardError } from "@pifv/fs-guard";
import { RouterError } from "@pifv/pi-bridge";
import type { ApiErrorCode } from "@pifv/api-contract";
import { ZodError } from "zod";

export class ServerError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ServerError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface MappedError {
  status: number;
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

const CONFLICT_FS_CODES = new Set([
  "DEST_EXISTS",
  "SOURCE_CHANGED",
  "FILE_LOCKED",
  "TX_ALREADY_UNDONE",
  "REVIEW_ALREADY_RESOLVED",
  "REVIEW_NOT_PENDING",
  "CACHE_OBSERVATION_NOT_DUE",
  "CACHE_OBSERVATION_CONFIRM_REQUIRED",
  "CACHE_OBSERVATION_NOT_ACTIVE",
]);

const NOT_FOUND_FS_CODES = new Set([
  "TX_NOT_FOUND",
  "SOURCE_NOT_FOUND",
  "CACHE_OBSERVATION_NOT_FOUND",
  "NO_LAST_TX",
]);

function configStatus(error: ConfigError): number {
  switch (error.code) {
    case "FORBIDDEN_CONFIG_FIELD":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    default:
      return 400;
  }
}

function configCode(error: ConfigError): ApiErrorCode {
  switch (error.code) {
    case "FORBIDDEN_CONFIG_FIELD":
      return "FORBIDDEN_CONFIG_FIELD";
    case "NOT_FOUND":
      return "NOT_FOUND";
    case "CONFLICT":
      return "CONFLICT";
    default:
      return "CONFIG_INVALID";
  }
}

export function mapError(error: unknown): MappedError {
  if (error instanceof ServerError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }

  if (error instanceof ZodError) {
    return {
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Request validation failed",
      details: {
        issues: error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    };
  }

  if (error instanceof ConfigError) {
    const details = {
      ...(error.details ?? {}),
      ...(error.file ? { file: error.file } : {}),
    };
    return {
      status: configStatus(error),
      code: configCode(error),
      message: error.message,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    };
  }

  if (error instanceof FsGuardError) {
    if (NOT_FOUND_FS_CODES.has(error.code)) {
      return {
        status: 404,
        code: error.code === "SOURCE_NOT_FOUND" ? "SOURCE_NOT_FOUND" : "NOT_FOUND",
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      };
    }
    if (CONFLICT_FS_CODES.has(error.code)) {
      return {
        status: 409,
        code: error.code === "DEST_EXISTS" ? "DEST_EXISTS" : "OP_FAILED",
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      };
    }
    return {
      status: error.code === "PATH_OUTSIDE_SANDBOX" ? 403 : 400,
      code: error.code === "PATH_OUTSIDE_SANDBOX" ? "PATH_OUTSIDE_SANDBOX" : "OP_FAILED",
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }

  if (error instanceof RouterError) {
    return {
      status: error.code === "timeout" ? 504 : 502,
      code: error.code === "timeout" ? "ROUTER_TIMEOUT" : "ROUTER_ERROR",
      message: error.message,
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    status: 500,
    code: "INTERNAL_ERROR",
    message: process.env.PIFV_DEBUG ? message : "Internal server error",
  };
}
