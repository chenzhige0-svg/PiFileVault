import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { apiTokenPath, resolveApiToken } from "../src/auth-token.js";

describe("API token persistence", () => {
  let rootDir: string;
  let databasePath: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), "pifv-token-"));
    databasePath = path.join(rootDir, "data", "ledger.db");
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("keeps an explicit token without touching the token file", async () => {
    const resolved = await resolveApiToken({
      databasePath,
      token: "explicit-token",
      envToken: "env-token",
    });
    expect(resolved).toMatchObject({ token: "explicit-token", source: "explicit" });
    await expect(readFile(apiTokenPath(databasePath), "utf8")).rejects.toThrow();
  });

  it("prefers PIFV_API_TOKEN over a persisted token", async () => {
    const file = apiTokenPath(databasePath);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "stored-token\n", "utf8");
    const resolved = await resolveApiToken({ databasePath, envToken: "env-token" });
    expect(resolved).toMatchObject({ token: "env-token", source: "env" });
  });

  it("reuses the persisted token instead of rotating it", async () => {
    const first = await resolveApiToken({ databasePath, generate: () => "generated-one" });
    const second = await resolveApiToken({ databasePath, generate: () => "generated-two" });
    expect(first).toMatchObject({ token: "generated-one", source: "generated" });
    expect(second).toMatchObject({ token: "generated-one", source: "file" });
    expect(await readFile(apiTokenPath(databasePath), "utf8")).toBe("generated-one\n");
  });

  it("writes the token file with mode 0600", async () => {
    await resolveApiToken({ databasePath, generate: () => "mode-check" });
    if (process.platform === "win32") return;
    const info = await stat(apiTokenPath(databasePath));
    expect(info.mode & 0o777).toBe(0o600);
  });
});
