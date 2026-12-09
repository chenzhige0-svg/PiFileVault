import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  acquireProcessLock,
  ProcessLockTimeoutError,
  pipelineLockPath,
  withProcessLock,
} from "../src/index.js";

describe("cross-process process lock", () => {
  it("serializes overlapping operations", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-lock-"));
    const lockFile = pipelineLockPath(path.join(tempDir, "ledger.db"));
    try {
      const first = await acquireProcessLock(lockFile, { acquireTimeoutMs: 100 });
      await expect(
        acquireProcessLock(lockFile, { acquireTimeoutMs: 50, owner: "second" }),
      ).rejects.toBeInstanceOf(ProcessLockTimeoutError);
      first.release();

      await expect(
        withProcessLock(
          lockFile,
          async () => {
            const raw = await readFile(lockFile, "utf8");
            expect(raw).toContain("pifv-test");
            return "done";
          },
          { acquireTimeoutMs: 100, owner: "pifv-test" },
        ),
      ).resolves.toBe("done");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("reclaims an expired lock left by a dead owner", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-lock-stale-"));
    const lockFile = pipelineLockPath(path.join(tempDir, "ledger.db"));
    try {
      await mkdir(path.dirname(lockFile), { recursive: true });
      await writeFile(
        lockFile,
        JSON.stringify({
          token: "stale",
          pid: 2_147_483_647,
          owner: "dead",
          acquiredAt: Date.now() - 60_000,
          expiresAt: Date.now() - 1_000,
        }),
        "utf8",
      );

      const handle = await acquireProcessLock(lockFile, { acquireTimeoutMs: 500 });
      const raw = await readFile(lockFile, "utf8");
      expect(raw).toContain(String(process.pid));
      handle.release();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
