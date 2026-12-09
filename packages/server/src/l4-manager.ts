import type {
  L4EnableRequest,
  L4EnableResponse,
  L4ReplaceRequest,
  L4StatusResponse,
  ServerEvent,
} from "@pifv/api-contract";
import type { Ledger } from "@pifv/fs-guard";
import type { L4ToolBridge } from "@pifv/pi-file-tools";
import type { LoadedConfig } from "@pifv/shared";

import { L4CredentialStore } from "./l4-credentials.js";
import { ServerError } from "./errors.js";
import { L4Library } from "./l4-library.js";
import type { L4ContentData } from "./l4-types.js";
import {
  connectionState,
  markPluginFailure,
  pluginError,
  pluginInfo,
  probePlugin,
  refreshPlugin,
  type ActivePlugin,
} from "./l4-plugin-session.js";
import { createL4ToolBridge, type L4ReadData, type L4SearchData } from "./l4-tool-bridge.js";

export interface L4ManagerOptions {
  getConfig(): LoadedConfig;
  getLedger(): Ledger;
  databasePath(): string;
  events?: { subscribe(listener: (event: ServerEvent) => void): () => void };
  reconcileIntervalMs?: number;
  credentialTtlMs?: number;
  maxFiles?: number;
  maxHashBytes?: number;
  now?(): number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Connection lifecycle for the independently started retrieval plugin.
 * Every async operation captures the active instance/generation so a response
 * arriving after disable or replace is discarded instead of mutating state.
 */
export class L4Manager {
  private readonly options: L4ManagerOptions;
  private readonly library: L4Library;
  private readonly credentials: L4CredentialStore;
  private readonly now: () => number;
  private initPromise?: Promise<void>;
  private unsubscribe?: () => void;
  private reconcileTimer?: NodeJS.Timeout;
  private active?: ActivePlugin;
  private enabled = false;
  private generation = 0;
  private lastError?: string;

  constructor(options: L4ManagerOptions) {
    this.options = options;
    this.now = () => (options.now ? options.now() : Date.now());
    this.credentials = new L4CredentialStore({
      ttlMs: options.credentialTtlMs ?? 7 * 24 * 60 * 60 * 1000,
      now: () => this.now(),
    });
    this.library = new L4Library({
      getConfig: () => options.getConfig(),
      getLedger: () => options.getLedger(),
      databasePath: () => options.databasePath(),
      ...(options.reconcileIntervalMs !== undefined
        ? { reconcileIntervalMs: options.reconcileIntervalMs }
        : {}),
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
      ...(options.maxHashBytes !== undefined ? { maxHashBytes: options.maxHashBytes } : {}),
    });
  }

  init(): Promise<void> {
    this.initPromise ??= this.library.init().then(() => {
      this.unsubscribe = this.options.events?.subscribe((event) => this.onServerEvent(event));
    });
    return this.initPromise;
  }

  async enable(request: L4EnableRequest): Promise<L4EnableResponse> {
    await this.init();
    if (this.enabled) throw new ServerError(409, "L4_ALREADY_ENABLED", "The L4 library is already enabled");

    const candidate = await probePlugin(
      request.plugin.url,
      request.plugin.token,
      request.plugin.timeoutMs,
      this.now,
    );
    await this.applyAuthorization(request);
    if (!this.library.hasAuthorization()) {
      throw new ServerError(403, "L4_NOT_AUTHORIZED", "No Workspace subdirectory is authorized for L4");
    }

    this.active = candidate;
    this.enabled = true;
    this.generation += 1;
    candidate.generation = this.generation;
    this.lastError = undefined;
    const credential = this.credentials.issue(request.ingestToken);
    this.library.start();
    return { status: this.statusData(), credential };
  }

  async replace(request: L4ReplaceRequest): Promise<L4EnableResponse> {
    await this.init();
    if (!this.enabled) throw new ServerError(409, "L4_NOT_ENABLED", "The L4 library is not enabled");

    const candidate = await probePlugin(
      request.plugin.url,
      request.plugin.token,
      request.plugin.timeoutMs,
      this.now,
    );
    if (candidate.index.state !== "ready") {
      throw new ServerError(409, "L4_INDEX_NOT_READY", "The replacement plugin index is not ready", {
        index: candidate.index,
      });
    }
    await this.applyAuthorization(request);
    if (!this.library.hasAuthorization()) {
      throw new ServerError(403, "L4_NOT_AUTHORIZED", "No Workspace subdirectory is authorized for L4");
    }

    this.active = candidate;
    this.generation += 1;
    candidate.generation = this.generation;
    this.credentials.revoke();
    const credential = this.credentials.issue(request.ingestToken);
    this.lastError = undefined;
    return { status: this.statusData(), credential };
  }

  async disable(): Promise<{ status: L4StatusResponse; revokedAt: number }> {
    await this.init();
    const revokedAt = this.now();
    this.enabled = false;
    this.generation += 1;
    this.active = undefined;
    this.credentials.revoke(revokedAt);
    this.library.stop();
    this.lastError = undefined;
    return { status: this.statusData(), revokedAt };
  }

  async setAuthorization(input: readonly string[]): Promise<L4StatusResponse> {
    await this.init();
    await this.library.setAuthorization(input);
    return this.statusData();
  }

  async reconfigure(): Promise<void> {
    await this.init();
    if (!this.library.hasAuthorization()) return;
    try {
      await this.library.reconfigure();
    } catch (error) {
      const message = describeError(error);
      await this.disable();
      this.lastError = message;
    }
  }

  async rescan(): Promise<L4StatusResponse> {
    await this.init();
    if (!this.enabled) throw new ServerError(409, "L4_DISABLED", "The L4 library is not enabled");
    await this.library.rescan();
    return this.statusData();
  }

  async status(refresh = true): Promise<L4StatusResponse> {
    await this.init();
    const active = this.active;
    if (refresh && this.enabled && active) {
      try {
        await refreshPlugin(active, this.now);
        if (this.active === active) this.lastError = undefined;
      } catch (error) {
        active.available = false;
        if (this.active === active) this.lastError = describeError(error);
      }
    }
    return this.statusData();
  }

  verifyIngestToken(
    header: string | null | undefined,
  ): "ok" | "missing" | "invalid" | "expired" | "revoked" | "disabled" {
    return this.credentials.verify(header, this.enabled);
  }

  async search(input: Parameters<L4ToolBridge["search"]>[0], signal?: AbortSignal): Promise<L4SearchData> {
    const active = await this.requireActive();
    const generation = active.generation;
    const authGeneration = this.library.authorizationStatus().generation;
    await this.ensureIndexReady(active, signal);
    if (this.active !== active || this.generation !== generation || !this.enabled) {
      throw new ServerError(409, "L4_STALE_INSTANCE", "The L4 plugin changed before the search was sent");
    }
    let response;
    try {
      response = await active.client.search(
        {
          query: input.query,
          limit: Math.max(1, Math.min(20, input.limit ?? 10)),
          maxExcerptChars: Math.max(40, Math.min(600, input.maxExcerptChars ?? 240)),
          ...(input.filters ? { filters: input.filters } : {}),
        },
        signal,
      );
    } catch (error) {
      throw markPluginFailure(active, error);
    }
    if (this.active !== active || this.generation !== generation) {
      throw new ServerError(409, "L4_STALE_INSTANCE", "The L4 plugin changed while the search was running");
    }
    const checked = await this.library.revalidateHitsChecked(response.hits, {
      limit: Math.max(1, Math.min(20, input.limit ?? 10)),
      maxExcerptChars: Math.max(40, Math.min(600, input.maxExcerptChars ?? 240)),
    });
    if (this.active !== active || this.generation !== generation) {
      throw new ServerError(409, "L4_STALE_INSTANCE", "The L4 plugin changed while the search was running");
    }
    if (authGeneration !== this.library.authorizationStatus().generation) {
      throw new ServerError(403, "L4_AUTHORIZATION_REVOKED", "L4 authorization changed during the search");
    }
    return {
      hits: checked.hits,
      filtered: checked.filtered,
      index: active.index,
      plugin: pluginInfo(active),
    };
  }

  async read(input: Parameters<L4ToolBridge["read"]>[0], signal?: AbortSignal): Promise<L4ReadData> {
    const active = await this.requireActive();
    const generation = active.generation;
    const authGeneration = this.library.authorizationStatus().generation;
    const entry = await this.library.currentEntry(input.ref, input.version);
    await this.ensureIndexReady(active, signal);
    if (this.active !== active || this.generation !== generation || !this.enabled) {
      throw new ServerError(409, "L4_STALE_INSTANCE", "The L4 plugin changed before the read was sent");
    }
    const maxChars = Math.max(100, Math.min(8000, input.maxChars ?? 4000));
    let response;
    try {
      response = await active.client.read(
        {
          ref: entry.ref,
          version: entry.version,
          maxChars,
          ...(input.page !== undefined ? { page: input.page } : {}),
          ...(input.section ? { section: input.section } : {}),
        },
        signal,
      );
    } catch (error) {
      throw markPluginFailure(active, error);
    }
    if (this.active !== active || this.generation !== generation) {
      throw new ServerError(409, "L4_STALE_INSTANCE", "The L4 plugin changed while the read was running");
    }
    if (response.ref !== entry.ref || response.version !== entry.version) {
      throw new ServerError(502, "L4_BAD_RESPONSE", "The plugin returned a different reference or version", {
        expectedRef: entry.ref,
        expectedVersion: entry.version,
        actualRef: response.ref,
        actualVersion: response.version,
      });
    }
    // Recheck disk state after the plugin call so a file that changed mid-read is not returned as current.
    await this.library.currentEntry(entry.ref, entry.version);
    if (this.active !== active || this.generation !== generation) {
      throw new ServerError(409, "L4_STALE_INSTANCE", "The L4 plugin changed while the read was running");
    }
    if (authGeneration !== this.library.authorizationStatus().generation) {
      throw new ServerError(403, "L4_AUTHORIZATION_REVOKED", "L4 authorization changed during the read");
    }
    const text = response.text.slice(0, maxChars);
    return {
      ref: entry.ref,
      version: entry.version,
      relativePath: entry.relativePath,
      title: response.title?.trim().slice(0, 500) || entry.title,
      ...(response.page !== undefined ? { page: response.page } : {}),
      ...(response.section ? { section: response.section } : {}),
      text,
      truncated: response.truncated === true || response.text.length > text.length,
      plugin: pluginInfo(active),
    };
  }

  async readContent(ref: string, maxBytes: number): Promise<L4ContentData> {
    await this.init();
    return this.library.readContent(ref, maxBytes);
  }

  manifestPage(input: { cursor?: string; limit: number }) {
    return this.library.manifestPage(input);
  }

  toolBridge(): L4ToolBridge {
    return createL4ToolBridge({
      status: (refresh) => this.status(refresh ?? false),
      search: (input, signal) => this.search(input, signal),
      read: (input, signal) => this.read(input, signal),
    });
  }

  async close(): Promise<void> {
    await this.initPromise?.catch(() => undefined);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    this.enabled = false;
    this.generation += 1;
    this.active = undefined;
    this.credentials.revoke();
    this.library.close();
  }

  private async applyAuthorization(request: L4EnableRequest): Promise<void> {
    if (request.authorization) {
      await this.library.setAuthorization(request.authorization.workspaceSubdirs);
    }
  }

  private async requireActive(): Promise<ActivePlugin> {
    await this.init();
    if (!this.enabled) throw new ServerError(409, "L4_DISABLED", "The L4 library is not enabled");
    const generation = this.generation;
    const active = this.active;
    if (!active) throw new ServerError(503, "L4_PLUGIN_OFFLINE", "The L4 plugin is offline");
    if (!active.available) {
      try {
        await refreshPlugin(active, this.now);
        this.lastError = undefined;
      } catch (error) {
        throw pluginError(error);
      }
    }
    if (!this.enabled || this.active !== active || this.generation !== generation) {
      throw new ServerError(409, "L4_STALE_INSTANCE", "The L4 plugin changed while connecting");
    }
    return active;
  }

  private async ensureIndexReady(active: ActivePlugin, signal?: AbortSignal): Promise<void> {
    if (active.available && active.index.state === "ready") return;
    try {
      const reported = await active.client.index(signal);
      if (reported.protocolVersion !== 1) {
        throw new ServerError(
          502,
          "L4_PROTOCOL_MISMATCH",
          "The plugin index protocol version is not supported",
        );
      }
      active.index = reported.index;
      active.lastCheckedAt = this.now();
      active.available = true;
    } catch (error) {
      if (error instanceof ServerError) throw error;
      throw markPluginFailure(active, error);
    }
    if (active.index.state !== "ready") {
      throw new ServerError(409, "L4_INDEX_NOT_READY", "The plugin index is not ready", {
        index: active.index,
      });
    }
  }

  private statusData(): L4StatusResponse {
    const library = this.library.status();
    const active = this.active;
    const credential = this.credentials.metadata();
    const lastError = this.lastError ?? library.authorizationError;
    return {
      enabled: this.enabled,
      state: connectionState(this.enabled, this.active),
      protocolVersion: 1,
      authorization: library.authorization,
      scan: library.scan,
      ...(active ? { plugin: pluginInfo(active), index: active.index } : {}),
      ...(credential ? { credential } : {}),
      ...(lastError ? { lastError } : {}),
    };
  }

  private onServerEvent(event: ServerEvent): void {
    if (!this.enabled) return;
    if (
      event.type !== "file.processed" &&
      event.type !== "review.resolved" &&
      event.type !== "transaction.undone" &&
      event.type !== "sandbox.reconciled"
    ) {
      return;
    }
    if (this.reconcileTimer) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = undefined;
      void this.library.rescan();
    }, 1_500);
    this.reconcileTimer.unref();
  }
}
