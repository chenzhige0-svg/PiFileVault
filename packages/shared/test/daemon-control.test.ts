import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  daemonEventPath,
  daemonStatePath,
  publishDaemonReload,
  readDaemonReloadEvent,
  readDaemonState,
  writeDaemonState,
} from "../src/index.js";

describe("daemon control files", () => {
  it("persists the daemon endpoint and spools reloads when no daemon answers", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-daemon-"));
    const databasePath = path.join(tempDir, "ledger.db");
    try {
      const state = {
        pid: process.pid,
        url: "http://127.0.0.1:1",
        hostname: "127.0.0.1",
        port: 1,
        token: "test-token",
        startedAt: Date.now(),
        updatedAt: Date.now(),
      };
      await writeDaemonState(databasePath, state);
      expect(await readDaemonState(databasePath)).toMatchObject({
        url: state.url,
        token: state.token,
      });
      expect(daemonStatePath(databasePath)).toContain("daemon.json");

      const delivery = await publishDaemonReload(databasePath, ["rules", "skills"], {
        origin: "test",
        timeoutMs: 100,
      });
      expect(delivery).toBe("event");
      const event = await readDaemonReloadEvent(databasePath);
      expect(event?.reasons).toEqual(["rules", "skills"]);
      expect(event?.origin).toBe("test");
      expect(daemonEventPath(databasePath)).toContain("daemon-reload.json");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
