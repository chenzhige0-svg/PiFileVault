import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { L4Credential } from "@pifv/api-contract";

interface CredentialRecord {
  hash: Buffer;
  scope: "l4:read";
  issuedAt: number;
  expiresAt: number;
  revokedAt?: number;
}

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function sameHash(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

/** One active, scoped credential per enabled plugin instance. */
export class L4CredentialStore {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private record?: CredentialRecord;

  constructor(options: { ttlMs: number; now: () => number }) {
    this.ttlMs = Math.max(60_000, options.ttlMs);
    this.now = options.now;
  }

  issue(provided?: string): L4Credential {
    const token = provided ?? `l4_${randomBytes(32).toString("base64url")}`;
    const issuedAt = this.now();
    const expiresAt = issuedAt + this.ttlMs;
    this.record = { hash: hashToken(token), scope: "l4:read", issuedAt, expiresAt };
    return { token, scope: "l4:read", issuedAt, expiresAt };
  }

  revoke(at = this.now()): void {
    if (this.record && this.record.revokedAt === undefined) this.record.revokedAt = at;
  }

  verify(
    header: string | null | undefined,
    enabled: boolean,
  ): "ok" | "missing" | "invalid" | "expired" | "revoked" | "disabled" {
    if (!enabled) return "disabled";
    if (!header) return "missing";
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match?.[1]) return "missing";
    const record = this.record;
    if (!record) return "invalid";
    if (record.revokedAt !== undefined) return "revoked";
    if (record.expiresAt <= this.now()) return "expired";
    if (!sameHash(hashToken(match[1]), record.hash)) return "invalid";
    return "ok";
  }

  metadata(): { scope: "l4:read"; issuedAt: number; expiresAt: number; revokedAt?: number } | undefined {
    const record = this.record;
    if (!record) return undefined;
    return {
      scope: record.scope,
      issuedAt: record.issuedAt,
      expiresAt: record.expiresAt,
      ...(record.revokedAt !== undefined ? { revokedAt: record.revokedAt } : {}),
    };
  }
}
