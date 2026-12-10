import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { CopilotSessionSchema, type CopilotSession, type CopilotSessionSummary } from "@pifv/api-contract";
import { ignoreExpectedError, moveFileAtomic, writeFileAtomic } from "@pifv/shared";
import { z } from "zod";

export const COPILOT_SESSION_ID_PATTERN = /^cop_[a-z0-9_]+$/;

export const CopilotSessionMetaSchema = z.object({
  titleSource: z.enum(["auto", "user"]),
  pinned: z.boolean(),
  archived: z.boolean(),
  origin: z.enum(["web", "tui"]),
  piSessionFile: z.string().min(1).optional(),
});

export const CopilotSessionRecordSchema = z.object({
  version: z.literal(1),
  session: CopilotSessionSchema,
  titleSource: z.enum(["auto", "user"]),
  pinned: z.boolean(),
  archived: z.boolean(),
  origin: z.enum(["web", "tui"]),
  piSessionFile: z.string().min(1).optional(),
});

export const CopilotPrefsSchema = z.object({
  activeSessionId: z.string().min(1).optional(),
});

export type CopilotSessionMeta = z.infer<typeof CopilotSessionMetaSchema>;
export type CopilotSessionRecord = z.infer<typeof CopilotSessionRecordSchema>;
export type CopilotPrefs = z.infer<typeof CopilotPrefsSchema>;

function assertSafeSegment(segment: string): void {
  if (segment.length === 0 || segment === "." || segment === ".." || /[\\/]/.test(segment)) {
    throw new Error(`Unsafe Copilot state path segment: ${segment}`);
  }
}

export function assertCopilotSessionId(sessionId: string): void {
  assertSafeSegment(sessionId);
  if (!COPILOT_SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`Invalid Copilot session id: ${sessionId}`);
  }
}

function defaultMeta(): CopilotSessionMeta {
  return { titleSource: "auto", pinned: false, archived: false, origin: "web" };
}

/**
 * Application-state repository for Web Copilot sessions. The HTTP identity is
 * `CopilotSession.id`; the pi JSONL transcript is only the model context.
 */
export class CopilotSessionStore {
  readonly dataDir: string;
  readonly transcriptsDir: string;
  readonly warnings: string[] = [];

  private readonly sessionsDir: string;
  private readonly deletedDir: string;
  private readonly prefsPath: string;
  private readonly records = new Map<string, CopilotSessionRecord>();
  private prefs: CopilotPrefs = {};
  private initialized = false;
  private readonly onWarning?: (message: string) => void;

  constructor(dataDir: string, options: { onWarning?: (message: string) => void } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.transcriptsDir = path.join(this.dataDir, "transcripts");
    this.sessionsDir = path.join(this.dataDir, "sessions");
    this.deletedDir = path.join(this.dataDir, "deleted");
    this.prefsPath = path.join(this.dataDir, "prefs.json");
    this.onWarning = options.onWarning;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await Promise.all(
      [this.dataDir, this.sessionsDir, this.transcriptsDir, this.deletedDir].map((directory) =>
        mkdir(directory, { recursive: true }),
      ),
    );
    const entries = await readdir(this.sessionsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = path.join(this.sessionsDir, entry.name);
      const record = await this.readRecord(file);
      if (!record) continue;
      if (entry.name !== `${record.session.id}.json`) {
        this.warn(`${entry.name}: session id does not match its filename`);
        continue;
      }
      this.records.set(record.session.id, record);
    }
    this.prefs = await this.readPrefs();
    if (this.prefs.activeSessionId && !this.records.has(this.prefs.activeSessionId)) {
      this.prefs = {};
    }
  }

  recordsSnapshot(): CopilotSessionRecord[] {
    return [...this.records.values()].map((record) => structuredClone(record));
  }

  getRecord(sessionId: string): CopilotSessionRecord | undefined {
    assertCopilotSessionId(sessionId);
    const record = this.records.get(sessionId);
    return record ? structuredClone(record) : undefined;
  }

  async save(session: CopilotSession, meta: CopilotSessionMeta): Promise<void> {
    assertCopilotSessionId(session.id);
    const projection = structuredClone(session);
    projection.pendingApprovals = [];
    const record: CopilotSessionRecord = {
      version: 1,
      session: projection,
      ...structuredClone(meta),
    };
    await writeFileAtomic(this.sessionFile(session.id), `${JSON.stringify(record, null, 2)}\n`);
    this.records.set(session.id, record);
  }

  async softDelete(sessionId: string): Promise<boolean> {
    assertCopilotSessionId(sessionId);
    const record = this.records.get(sessionId);
    if (!record) return false;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const targetDir = this.resolvePath("deleted", `${sessionId}-${stamp}`);
    const source = this.sessionFile(sessionId);
    if (!existsSync(source)) {
      this.records.delete(sessionId);
      return false;
    }
    await moveFileAtomic(source, path.join(targetDir, "session.json"));
    const transcript = record.piSessionFile;
    if (transcript && this.isInside(this.transcriptsDir, transcript) && existsSync(transcript)) {
      await moveFileAtomic(transcript, path.join(targetDir, path.basename(transcript))).catch(
        ignoreExpectedError,
      );
    }
    this.records.delete(sessionId);
    return true;
  }

  getPrefs(): CopilotPrefs {
    return { ...this.prefs };
  }

  async setPrefs(prefs: CopilotPrefs): Promise<void> {
    this.prefs = prefs.activeSessionId ? { activeSessionId: prefs.activeSessionId } : {};
    await writeFileAtomic(this.prefsPath, `${JSON.stringify(this.prefs, null, 2)}\n`);
  }

  sessionFile(sessionId: string): string {
    assertCopilotSessionId(sessionId);
    return this.resolvePath("sessions", `${sessionId}.json`);
  }

  private resolvePath(...segments: string[]): string {
    for (const segment of segments) assertSafeSegment(segment);
    const target = path.resolve(this.dataDir, ...segments);
    if (!this.isInside(this.dataDir, target)) {
      throw new Error(`Copilot state path escapes ${this.dataDir}: ${target}`);
    }
    return target;
  }

  private isInside(root: string, candidate: string): boolean {
    const relative = path.relative(path.resolve(root), path.resolve(candidate));
    return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
  }

  private async readRecord(file: string): Promise<CopilotSessionRecord | undefined> {
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      return CopilotSessionRecordSchema.parse(parsed);
    } catch (error) {
      this.warn(`${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private async readPrefs(): Promise<CopilotPrefs> {
    if (!existsSync(this.prefsPath)) return {};
    try {
      const parsed: unknown = JSON.parse(await readFile(this.prefsPath, "utf8"));
      return CopilotPrefsSchema.parse(parsed);
    } catch (error) {
      this.warn(`prefs.json: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  private warn(message: string): void {
    this.warnings.push(message);
    this.onWarning?.(message);
  }
}

export const COPILOT_PREVIEW_LIMIT = 160;

/**
 * The list/patch projection keeps the full session so existing clients can
 * keep reading `messages`, then overlays repository metadata.
 */
export function copilotSessionSummary(
  session: CopilotSession,
  meta: CopilotSessionMeta,
): CopilotSessionSummary {
  const lastContent = [...session.messages]
    .reverse()
    .find((message) => message.content.trim().length > 0)?.content;
  const preview = lastContent?.replace(/\s+/g, " ").trim().slice(0, COPILOT_PREVIEW_LIMIT);
  return {
    ...structuredClone(session),
    pinned: meta.pinned,
    archived: meta.archived,
    titleSource: meta.titleSource,
    origin: meta.origin,
    messageCount: session.messages.length,
    ...(preview ? { lastMessagePreview: preview } : {}),
  };
}

export function copilotMetaFromRecord(record: CopilotSessionRecord): CopilotSessionMeta {
  return {
    titleSource: record.titleSource,
    pinned: record.pinned,
    archived: record.archived,
    origin: record.origin,
    ...(record.piSessionFile ? { piSessionFile: record.piSessionFile } : {}),
  };
}

export function defaultCopilotMeta(): CopilotSessionMeta {
  return defaultMeta();
}
