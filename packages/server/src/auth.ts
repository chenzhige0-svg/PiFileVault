import { randomBytes, timingSafeEqual } from "node:crypto";

import { resolveApiToken } from "@pifv/shared";
import type { StreamTicketScopeSchema } from "@pifv/api-contract";
import type { z } from "zod";

type StreamTicketScope = z.infer<typeof StreamTicketScopeSchema>;

export interface AuthServiceOptions {
  token?: string;
  required?: boolean;
  now?: () => number;
  /** Enables token reuse across restarts via data/runtime/api-token. */
  databasePath?: string;
}

export interface StreamTicketRecord {
  ticket: string;
  scope: StreamTicketScope;
  fileId?: number;
  expiresAt: number;
}

export interface StreamTicketView {
  ticket: string;
  scope: StreamTicketScope;
  fileId?: number;
  expiresAt: number;
  expiresInSeconds: number;
}

export const STREAM_TICKET_TTL_MS = 60_000;

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Bearer-token auth plus short-lived, scope-bound stream tickets. Tickets live
 * only in memory and are consumed by the SSE/preview routes so the long-lived
 * token never has to appear in a URL or browser history.
 */
export class AuthService {
  readonly token: string;
  readonly required: boolean;
  private readonly tickets = new Map<string, StreamTicketRecord>();
  private readonly now: () => number;

  constructor(options: AuthServiceOptions = {}) {
    const configured = options.token?.trim();
    this.token = configured ? configured : randomBytes(32).toString("hex");
    this.required = options.required ?? true;
    this.now = options.now ?? Date.now;
  }

  /**
   * Prefer an explicit token, then the environment, then the persisted token
   * file, and finally generate one on first run. Keeping the file stable is
   * what stops every restart from invalidating browser tabs.
   */
  static async create(options: AuthServiceOptions = {}): Promise<AuthService> {
    const configured = options.token?.trim();
    const required = options.required ?? true;
    if (!required || configured || !options.databasePath) return new AuthService(options);

    const resolved = await resolveApiToken({ databasePath: options.databasePath });
    return new AuthService({ ...options, token: resolved.token });
  }

  verifyBearer(header: string | null | undefined): boolean {
    if (!this.required) return true;
    if (!header) return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match?.[1]) return false;
    return safeEqual(match[1], this.token);
  }

  issueTicket(scope: StreamTicketScope, fileId?: number): StreamTicketView {
    this.prune();
    const ticket = `tk_${randomBytes(24).toString("base64url")}`;
    const expiresAt = this.now() + STREAM_TICKET_TTL_MS;
    const record: StreamTicketRecord = {
      ticket,
      scope,
      ...(fileId !== undefined ? { fileId } : {}),
      expiresAt,
    };
    this.tickets.set(ticket, record);
    return {
      ticket,
      scope,
      ...(fileId !== undefined ? { fileId } : {}),
      expiresAt,
      expiresInSeconds: Math.floor(STREAM_TICKET_TTL_MS / 1000),
    };
  }

  verifyTicket(
    ticket: string | null | undefined,
    scope: StreamTicketScope,
    fileId?: number,
  ): "ok" | "invalid" | "expired" | "scope" {
    if (!this.required) return "ok";
    if (!ticket) return "invalid";
    const record = this.tickets.get(ticket);
    if (!record) return "invalid";
    if (record.expiresAt <= this.now()) {
      this.tickets.delete(ticket);
      this.prune();
      return "expired";
    }
    this.prune();
    if (record.scope !== scope) return "scope";
    if (scope === "file-preview") {
      if (record.fileId === undefined || fileId === undefined || record.fileId !== fileId) {
        return "scope";
      }
    }
    return "ok";
  }

  private prune(): void {
    const now = this.now();
    for (const [ticket, record] of this.tickets) {
      if (record.expiresAt <= now) this.tickets.delete(ticket);
    }
  }
}
