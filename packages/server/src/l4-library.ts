import { createHash, randomBytes } from "node:crypto";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

import { resolveDirectPath, type Ledger } from "@pifv/fs-guard";
import { isInsideRoot, type LoadedConfig } from "@pifv/shared";

import { ServerError } from "./errors.js";
import {
  persistAuthorization,
  readPersistedAuthorization,
  validateAuthorization,
} from "./l4-authorization.js";
import { L4ScanError, scanAuthorizedDirs } from "./l4-scan.js";
import {
  buildSnapshot,
  currentSnapshotEntry,
  manifestPage,
  revalidateHits,
  type L4ManifestPageData,
  type L4PluginHitInput,
  type L4Snapshot,
  type L4SnapshotFile,
  type L4ValidatedHit,
} from "./l4-snapshot.js";
import type { L4ContentData, L4LibraryScanStatus, L4LibraryStatus } from "./l4-types.js";

export interface L4LibraryOptions {
  getConfig(): LoadedConfig;
  getLedger(): Ledger;
  databasePath(): string;
  reconcileIntervalMs?: number;
  maxFiles?: number;
  maxHashBytes?: number;
  readFile?(absolutePath: string, maxBytes: number): Promise<{ data: Buffer; truncated: boolean }>;
  now?(): number;
  refSecret?: string;
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns the authorized scan snapshot and the short-lived opaque references.
 * It never follows links, never returns absolute paths to plugins, and keeps
 * the current complete snapshot only for move detection and in-flight paging.
 */
export class L4Library {
  private readonly options: L4LibraryOptions;
  private readonly secret: string;
  private readonly now: () => number;
  private authorization = { workspaceSubdirs: [] as string[], generation: 0, updatedAt: 0 };
  private snapshot?: L4Snapshot;
  private scan: L4LibraryScanStatus = { status: "idle", files: 0 };
  private scanPromise?: Promise<L4LibraryScanStatus>;
  private timer?: NodeJS.Timeout;
  private running = false;
  private epoch = 0;
  private initialized = false;
  private authorizationError?: string;

  constructor(options: L4LibraryOptions) {
    this.options = options;
    this.secret = options.refSecret ?? randomBytes(32).toString("base64url");
    this.now = () => (options.now ? options.now() : Date.now());
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    const stored = await readPersistedAuthorization(this.options.databasePath()).catch(() => undefined);
    if (!stored || stored.workspaceSubdirs.length === 0) return;
    try {
      const normalized = await validateAuthorization(this.options.getConfig(), stored.workspaceSubdirs);
      this.authorization = {
        workspaceSubdirs: normalized,
        generation: 1,
        updatedAt: stored.updatedAt,
      };
    } catch (error) {
      this.authorizationError = describeError(error);
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  hasAuthorization(): boolean {
    return this.authorization.workspaceSubdirs.length > 0;
  }

  authorizationStatus(): L4LibraryStatus["authorization"] {
    return {
      workspaceSubdirs: [...this.authorization.workspaceSubdirs],
      generation: this.authorization.generation,
      updatedAt: this.authorization.updatedAt,
    };
  }

  status(): L4LibraryStatus {
    return {
      authorization: this.authorizationStatus(),
      scan: { ...this.scan, files: this.snapshot?.files.length ?? this.scan.files },
      ...(this.authorizationError ? { authorizationError: this.authorizationError } : {}),
    };
  }

  async setAuthorization(input: readonly string[]): Promise<L4LibraryStatus> {
    const normalized = await validateAuthorization(this.options.getConfig(), input);
    const changed =
      normalized.length !== this.authorization.workspaceSubdirs.length ||
      normalized.some((value, index) => value !== this.authorization.workspaceSubdirs[index]);
    this.authorization = {
      workspaceSubdirs: normalized,
      generation: changed ? this.authorization.generation + 1 : this.authorization.generation,
      updatedAt: this.now(),
    };
    this.authorizationError = undefined;
    await persistAuthorization(
      this.options.databasePath(),
      this.authorization.workspaceSubdirs,
      this.authorization.updatedAt,
    );
    if (changed) this.snapshot = undefined;
    if (this.running && changed) {
      this.epoch += 1;
      await this.scanPromise?.catch(() => undefined);
      await this.rescan();
    }
    return this.status();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.snapshot = undefined;
    this.scanPromise = undefined;
    this.startTimer();
    void this.rescan();
  }

  /** Revalidates authorization after a config/runtime reload and invalidates old refs. */
  async reconfigure(): Promise<void> {
    const current = this.authorization.workspaceSubdirs;
    if (current.length === 0) return;
    const normalized = await validateAuthorization(this.options.getConfig(), current);
    this.authorization = {
      workspaceSubdirs: normalized,
      generation: this.authorization.generation + 1,
      updatedAt: this.now(),
    };
    this.authorizationError = undefined;
    await persistAuthorization(
      this.options.databasePath(),
      this.authorization.workspaceSubdirs,
      this.authorization.updatedAt,
    );
    this.snapshot = undefined;
    if (this.running) {
      this.epoch += 1;
      await this.scanPromise?.catch(() => undefined);
      await this.rescan();
    }
  }

  stop(): void {
    this.running = false;
    this.epoch += 1;
    this.scan = { status: "idle", files: this.snapshot?.files.length ?? 0 };
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  close(): void {
    this.stop();
    this.snapshot = undefined;
    this.scanPromise = undefined;
  }

  /** Runs or joins one full reconcile. A failed scan keeps the snapshot but blocks paging. */
  async rescan(): Promise<L4LibraryScanStatus> {
    if (!this.running) return this.status().scan;
    if (this.scanPromise) return this.scanPromise;
    const epoch = this.epoch;
    const promise = this.runScan(epoch).finally(() => {
      if (this.scanPromise === promise) this.scanPromise = undefined;
    });
    this.scanPromise = promise;
    return promise;
  }

  manifestPage(input: { cursor?: string; limit: number }): L4ManifestPageData {
    this.requireRunning();
    if (this.scan.status === "failed") throw this.scanError();
    const snapshot = this.requireSnapshot();
    return manifestPage(snapshot, this.secret, input);
  }

  async readContent(ref: string, maxBytes: number): Promise<L4ContentData> {
    const entry = await this.currentEntry(ref);
    const absolute = await this.resolveAuthorizedPath(entry);
    let data: { data: Buffer; truncated: boolean };
    try {
      data = await this.readBounded(absolute, entry.size, maxBytes);
      if (!data.truncated && entry.version.startsWith("sha256:")) {
        const digest = `sha256:${createHash("sha256").update(data.data).digest("hex")}`;
        if (digest !== entry.version) {
          throw new ServerError(409, "L4_FILE_CHANGED", "The file content changed after the scan", {
            relativePath: entry.relativePath,
            currentRef: entry.ref,
            currentVersion: entry.version,
          });
        }
      }
      await this.assertOnDisk(entry);
    } catch (error) {
      if (error instanceof ServerError) throw error;
      const code = errorCode(error);
      if (code === "EACCES" || code === "EPERM") {
        throw new ServerError(403, "L4_FILE_UNREADABLE", `L4 file is not readable: ${entry.relativePath}`);
      }
      if (code === "ENOENT") {
        throw new ServerError(409, "L4_FILE_DELETED", "L4 file disappeared while reading", {
          relativePath: entry.relativePath,
        });
      }
      throw new ServerError(500, "L4_FILE_UNREADABLE", `L4 file read failed: ${describeError(error)}`);
    }
    const text = entry.kind === "markdown" || entry.kind === "text";
    return {
      ref,
      version: entry.version,
      relativePath: entry.relativePath,
      kind: entry.kind,
      mime: entry.mime,
      size: entry.size,
      encoding: text ? "utf8" : "base64",
      content: data.data.toString(text ? "utf8" : "base64"),
      truncated: data.truncated,
    };
  }

  /** Validates an opaque reference before the daemon asks the plugin to read it. */
  async currentEntry(ref: string, expectedVersion?: string): Promise<L4SnapshotFile> {
    this.requireRunning();
    const snapshot = this.requireSnapshot();
    const entry = currentSnapshotEntry(
      snapshot,
      this.secret,
      this.authorization.generation,
      ref,
      expectedVersion,
    );
    await this.assertOnDisk(entry);
    return entry;
  }

  revalidateHits(
    hits: readonly L4PluginHitInput[],
    options: { limit: number; maxExcerptChars: number },
  ): { hits: L4ValidatedHit[]; filtered: number } {
    this.requireRunning();
    const snapshot = this.requireSnapshot();
    return revalidateHits(snapshot, this.secret, this.authorization.generation, hits, options);
  }

  /** Snapshot validation plus a per-hit on-disk check before results reach the model. */
  async revalidateHitsChecked(
    hits: readonly L4PluginHitInput[],
    options: { limit: number; maxExcerptChars: number },
  ): Promise<{ hits: L4ValidatedHit[]; filtered: number }> {
    const checked = this.revalidateHits(hits, options);
    const valid: L4ValidatedHit[] = [];
    let filtered = checked.filtered;
    for (const hit of checked.hits) {
      try {
        await this.currentEntry(hit.ref, hit.version);
        valid.push(hit);
      } catch {
        filtered += 1;
      }
    }
    return { hits: valid, filtered };
  }

  private async runScan(epoch: number): Promise<L4LibraryScanStatus> {
    const startedAt = this.now();
    const generation = this.authorization.generation;
    const subdirs = [...this.authorization.workspaceSubdirs];
    const scanId = `scan_${startedAt.toString(36)}_${randomBytes(4).toString("hex")}`;
    this.scan = {
      status: "scanning",
      scanId,
      startedAt,
      files: this.snapshot?.files.length ?? 0,
    };
    try {
      const config = this.options.getConfig();
      const workspaceRoot = path.join(config.agent.sandbox.root, config.agent.sandbox.workspaceDir);
      const previousVersions = new Map(
        (this.snapshot?.files ?? []).map((file) => [
          file.absolutePath,
          { size: file.size, modifiedAt: file.modifiedAt, version: file.version },
        ]),
      );
      const files = await scanAuthorizedDirs({
        workspaceRoot,
        authorizedSubdirs: subdirs,
        ledger: this.options.getLedger(),
        previousVersions,
        ...(this.options.maxFiles !== undefined ? { maxFiles: this.options.maxFiles } : {}),
        ...(this.options.maxHashBytes !== undefined ? { maxHashBytes: this.options.maxHashBytes } : {}),
      });
      if (epoch !== this.epoch || !this.running || generation !== this.authorization.generation) {
        return this.status().scan;
      }
      const snapshot = buildSnapshot(this.secret, generation, scanId, files, this.now());
      this.snapshot = snapshot;
      this.scan = {
        status: "complete",
        scanId,
        startedAt,
        completedAt: snapshot.completedAt,
        files: files.length,
      };
      return { ...this.scan };
    } catch (error) {
      if (epoch !== this.epoch || !this.running || generation !== this.authorization.generation) {
        return this.status().scan;
      }
      const message = error instanceof L4ScanError ? error.message : describeError(error);
      this.scan = {
        status: "failed",
        scanId,
        startedAt,
        completedAt: this.now(),
        files: this.snapshot?.files.length ?? 0,
        error: message,
      };
      return { ...this.scan };
    }
  }

  private async assertOnDisk(entry: L4SnapshotFile): Promise<void> {
    let info;
    try {
      info = await lstat(entry.absolutePath);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") {
        throw new ServerError(409, "L4_FILE_DELETED", "The file disappeared after the scan", {
          relativePath: entry.relativePath,
          currentRef: entry.ref,
        });
      }
      throw new ServerError(403, "L4_FILE_UNREADABLE", `Cannot inspect L4 file: ${describeError(error)}`);
    }
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size !== entry.size ||
      Math.trunc(info.mtimeMs) !== entry.modifiedAt
    ) {
      throw new ServerError(409, "L4_FILE_CHANGED", "The file changed after the scan", {
        relativePath: entry.relativePath,
        currentRef: entry.ref,
        currentVersion: entry.version,
      });
    }
  }

  private async resolveAuthorizedPath(entry: L4SnapshotFile): Promise<string> {
    const config = this.options.getConfig();
    const workspaceRoot = path.join(config.agent.sandbox.root, config.agent.sandbox.workspaceDir);
    try {
      const resolved = await resolveDirectPath(entry.absolutePath, [workspaceRoot]);
      if (!isInsideRoot(workspaceRoot, resolved)) {
        throw new ServerError(403, "L4_AUTHORIZATION_REVOKED", "L4 path escapes the Workspace");
      }
      return resolved;
    } catch (error) {
      if (error instanceof ServerError) throw error;
      if (errorCode(error) === "PATH_OUTSIDE_SANDBOX") {
        throw new ServerError(403, "L4_AUTHORIZATION_REVOKED", "L4 path is no longer inside the Workspace");
      }
      throw new ServerError(403, "L4_FILE_UNREADABLE", `L4 path check failed: ${describeError(error)}`);
    }
  }

  private async readBounded(
    absolutePath: string,
    size: number,
    maxBytes: number,
  ): Promise<{ data: Buffer; truncated: boolean }> {
    const limit = Math.max(1, Math.min(8 * 1024 * 1024, Math.trunc(maxBytes)));
    if (this.options.readFile) return this.options.readFile(absolutePath, limit);
    const handle = await open(absolutePath, "r");
    try {
      const buffer = Buffer.alloc(Math.min(limit, Math.max(size, 1)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return { data: buffer.subarray(0, bytesRead), truncated: size > bytesRead };
    } finally {
      await handle.close();
    }
  }

  private requireRunning(): void {
    if (!this.running) {
      throw new ServerError(409, "L4_DISABLED", "The L4 library is not enabled");
    }
  }

  private requireSnapshot(): L4Snapshot {
    if (this.scan.status === "failed") throw this.scanError();
    if (!this.snapshot) {
      throw new ServerError(409, "L4_SCAN_IN_PROGRESS", "The first L4 scan has not completed yet");
    }
    return this.snapshot;
  }

  private scanError(): ServerError {
    return new ServerError(409, "L4_SCAN_FAILED", "The latest L4 scan failed", {
      scanId: this.scan.scanId,
      error: this.scan.error ?? "unknown scan failure",
    });
  }

  private startTimer(): void {
    const interval = this.options.reconcileIntervalMs ?? 60_000;
    if (interval <= 0) return;
    this.timer = setInterval(() => {
      void this.rescan();
    }, interval);
    this.timer.unref();
  }
}
