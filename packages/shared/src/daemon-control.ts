import { readFile, unlink } from "node:fs/promises";
import path from "node:path";

import { ignoreExpectedError } from "./async.js";
import { writeFileAtomic } from "./atomic-write.js";

export type DaemonReloadReason = "rules" | "sources" | "taxonomy" | "agent" | "skills";

export interface DaemonState {
  pid: number;
  url: string;
  token?: string;
  hostname: string;
  port: number;
  startedAt: number;
  updatedAt: number;
}

export interface DaemonReloadEvent {
  seq: number;
  requestedAt: number;
  reasons: DaemonReloadReason[];
  origin: string;
}

export type DaemonReloadDelivery = "http" | "event" | "none";

/** Runtime coordination files live beside ledger.db, not inside the sandbox. */
export function daemonControlDir(databasePath: string): string {
  return path.join(path.dirname(databasePath), "runtime");
}

export function daemonStatePath(databasePath: string): string {
  return path.join(daemonControlDir(databasePath), "daemon.json");
}

export function daemonEventPath(databasePath: string): string {
  return path.join(daemonControlDir(databasePath), "daemon-reload.json");
}

export async function readDaemonState(databasePath: string): Promise<DaemonState | undefined> {
  let raw: string;
  try {
    raw = await readFile(daemonStatePath(databasePath), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return undefined;
    const record = parsed as Partial<DaemonState>;
    if (
      typeof record.pid !== "number" ||
      typeof record.url !== "string" ||
      typeof record.hostname !== "string" ||
      typeof record.port !== "number"
    ) {
      return undefined;
    }
    return {
      pid: record.pid,
      url: record.url,
      hostname: record.hostname,
      port: record.port,
      startedAt: typeof record.startedAt === "number" ? record.startedAt : 0,
      updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
      ...(typeof record.token === "string" ? { token: record.token } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function writeDaemonState(databasePath: string, state: DaemonState): Promise<void> {
  await writeFileAtomic(daemonStatePath(databasePath), JSON.stringify(state));
}

export async function clearDaemonState(databasePath: string, pid?: number): Promise<void> {
  const state = await readDaemonState(databasePath);
  if (pid !== undefined && state && state.pid !== pid) return;
  await unlink(daemonStatePath(databasePath)).catch(ignoreExpectedError);
}

export async function readDaemonReloadEvent(databasePath: string): Promise<DaemonReloadEvent | undefined> {
  let raw: string;
  try {
    raw = await readFile(daemonEventPath(databasePath), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return undefined;
    const record = parsed as Partial<DaemonReloadEvent>;
    if (typeof record.seq !== "number" || !Array.isArray(record.reasons)) return undefined;
    return {
      seq: record.seq,
      requestedAt: typeof record.requestedAt === "number" ? record.requestedAt : 0,
      origin: typeof record.origin === "string" ? record.origin : "unknown",
      reasons: record.reasons.filter(isReloadReason),
    };
  } catch {
    return undefined;
  }
}

export async function publishDaemonReload(
  databasePath: string,
  reasons: readonly DaemonReloadReason[],
  options: { origin?: string; timeoutMs?: number } = {},
): Promise<DaemonReloadDelivery> {
  if (reasons.length === 0) return "none";
  const state = await readDaemonState(databasePath);
  if (state) {
    const delivered = await postReload(state, reasons, options.timeoutMs ?? 2_000);
    if (delivered) return "http";
  }
  await writeDaemonReloadEvent(databasePath, reasons, options.origin ?? "l3");
  return "event";
}

async function postReload(
  state: DaemonState,
  reasons: readonly DaemonReloadReason[],
  timeoutMs: number,
): Promise<boolean> {
  try {
    const response = await fetch(new URL("/api/v1/daemon/reload", state.url), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      },
      body: JSON.stringify({ reasons }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function writeDaemonReloadEvent(
  databasePath: string,
  reasons: readonly DaemonReloadReason[],
  origin: string,
): Promise<DaemonReloadEvent> {
  const previous = await readDaemonReloadEvent(databasePath).catch(() => undefined);
  // Coalesce bursts (for example promote_rules followed by promote_source)
  // so a slow poller never loses the earlier reason.
  const recent = previous && Date.now() - previous.requestedAt < 5_000 ? previous.reasons : [];
  const seq = Math.max(Date.now(), (previous?.seq ?? 0) + 1);
  const event: DaemonReloadEvent = {
    seq,
    requestedAt: Date.now(),
    reasons: [...new Set([...recent, ...reasons])],
    origin,
  };
  await writeFileAtomic(daemonEventPath(databasePath), JSON.stringify(event));
  return event;
}

function isReloadReason(value: unknown): value is DaemonReloadReason {
  return (
    value === "rules" ||
    value === "sources" ||
    value === "taxonomy" ||
    value === "agent" ||
    value === "skills"
  );
}
