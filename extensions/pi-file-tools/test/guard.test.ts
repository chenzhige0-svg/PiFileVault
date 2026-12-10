import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadProjectConfig, type GuardMode } from "@pifv/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { evaluateToolCall, evaluateUserBash } from "../src/guard.js";
import { createGuardPolicy, createGuardPolicyFromPaths } from "../src/guard-policy.js";

function policy(
  mode: GuardMode = "dev",
  options: { sourceRoots?: string[]; userProtectedRoots?: string[] } = {},
) {
  const repoRoot = path.join(os.tmpdir(), "pifv-guard-repo");
  return createGuardPolicyFromPaths({
    repoRoot,
    sandboxRoot: path.join(os.tmpdir(), "PiFileVault"),
    ledgerPath: path.join(repoRoot, "data", "ledger.db"),
    configDir: path.join(repoRoot, "config"),
    sourceRoots: options.sourceRoots ?? [],
    userProtectedRoots: options.userProtectedRoots ?? [],
    mode,
  });
}

function decide(toolName: string, input: Record<string, unknown>, cwd: string, guard = policy("dev")) {
  return evaluateToolCall(toolName, input, { cwd }, guard);
}

describe("pifv-guard", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("blocks native writes inside the data sandbox", () => {
    const guard = policy("dev");
    const target = path.join(guard.sandboxRoot, "Workspace", "Documents", "invoice.pdf");
    const decision = decide("write", { path: target, content: "x" }, guard.repoRoot, guard);
    expect(decision.block).toBe(true);
    expect(decision.reason).toMatch(/sandbox/i);
  });

  it("blocks the ledger, active config and env files", () => {
    const guard = policy("dev");
    expect(decide("write", { path: guard.ledgerPath }, guard.repoRoot, guard).block).toBe(true);
    expect(decide("write", { path: `${guard.ledgerPath}-wal` }, guard.repoRoot, guard).block).toBe(true);
    expect(
      decide("edit", { path: path.join(guard.configDir, "rules.yaml") }, guard.repoRoot, guard).block,
    ).toBe(true);
    expect(
      decide("edit", { path: path.join(guard.configDir, "agent.yaml") }, guard.repoRoot, guard).block,
    ).toBe(true);
    expect(decide("write", { path: path.join(guard.repoRoot, ".env") }, guard.repoRoot, guard).block).toBe(
      true,
    );
  });

  it("allows the explicitly controlled edit zones", () => {
    const guard = policy("safe");
    expect(
      decide("write", { path: path.join(guard.configDir, "rules.proposed.yaml") }, guard.repoRoot, guard)
        .block,
    ).toBe(false);
    expect(
      decide("edit", { path: path.join(guard.configDir, "taxonomy.md") }, guard.repoRoot, guard).block,
    ).toBe(false);
    expect(
      decide(
        "write",
        { path: path.join(guard.repoRoot, "extensions", "skills", "x", "SKILL.md") },
        guard.repoRoot,
        guard,
      ).block,
    ).toBe(false);
  });

  it("blocks writes outside the repository", () => {
    const guard = policy("dev");
    const outside = path.join(os.tmpdir(), "somewhere-else", "notes.txt");
    expect(decide("write", { path: outside }, guard.repoRoot, guard).block).toBe(true);
  });

  it("allows ordinary repository edits by default and narrows them in safe mode", () => {
    const dev = policy("dev");
    const safe = policy("safe");
    const repoFile = path.join(dev.repoRoot, "packages", "shared", "src", "x.ts");
    expect(decide("write", { path: repoFile }, dev.repoRoot, dev).block).toBe(false);
    expect(decide("write", { path: repoFile }, safe.repoRoot, safe).block).toBe(true);
  });

  it("resolves relative write paths against the current working directory", () => {
    const guard = policy("dev");
    const decision = decide("write", { path: "escaped.pdf" }, guard.sandboxRoot, guard);
    expect(decision.block).toBe(true);
  });

  it("blocks mutating shell commands aimed at the sandbox", () => {
    const guard = policy("dev");
    const workspace = path.join(guard.sandboxRoot, "Workspace");
    expect(evaluateUserBash(`Remove-Item -Recurse "${workspace}"`, guard.repoRoot, guard).block).toBe(true);
    expect(evaluateUserBash(`rm -rf "${workspace}/a.pdf"`, guard.repoRoot, guard).block).toBe(true);
    expect(evaluateUserBash(`echo hi > "${workspace}/a.txt"`, guard.repoRoot, guard).block).toBe(true);
    expect(
      evaluateUserBash(`move "${workspace}/a.pdf" "${workspace}/b.pdf"`, guard.repoRoot, guard).block,
    ).toBe(true);
    expect(
      evaluateUserBash(
        `node -e "require('fs').rmSync('${workspace}', { recursive: true })"`,
        guard.repoRoot,
        guard,
      ).block,
    ).toBe(true);
    expect(
      evaluateUserBash(`tar -xf archive.zip -C "${guard.sandboxRoot}"`, guard.repoRoot, guard).block,
    ).toBe(true);
  });

  it("blocks relative mutations while the cwd is inside the sandbox", () => {
    const guard = policy("dev");
    expect(evaluateUserBash("rm invoice.pdf", path.join(guard.sandboxRoot, "Workspace"), guard).block).toBe(
      true,
    );
    expect(evaluateUserBash("del invoice.pdf", path.join(guard.sandboxRoot, "Workspace"), guard).block).toBe(
      true,
    );
  });

  it("leaves read-only and ordinary repository commands alone", () => {
    const guard = policy("dev");
    expect(evaluateUserBash(`Get-ChildItem "${guard.sandboxRoot}"`, guard.repoRoot, guard).block).toBe(false);
    expect(evaluateUserBash(`rg invoice "${guard.sandboxRoot}"`, guard.repoRoot, guard).block).toBe(false);
    expect(evaluateUserBash("pnpm test", guard.repoRoot, guard).block).toBe(false);
    expect(evaluateUserBash("git status", guard.repoRoot, guard).block).toBe(false);
  });

  it("blocks destructive commands aimed at system locations", () => {
    const guard = policy("dev");
    expect(evaluateUserBash("Remove-Item -Recurse C:\\Windows\\System32", guard.repoRoot, guard).block).toBe(
      true,
    );
    expect(evaluateUserBash("del C:\\", guard.repoRoot, guard).block).toBe(true);
  });

  it("protects the sandbox and ledger from the shipped config", async () => {
    vi.stubEnv("PIFV_GUARD_MODE", "safe");
    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const config = await loadProjectConfig({ configDir: path.join(repoRoot, "config") });
    const guard = createGuardPolicy(config);

    const sandboxFile = path.join(config.agent.sandbox.root, "Workspace", "x.pdf");
    expect(decide("write", { path: sandboxFile }, guard.repoRoot, guard).block).toBe(true);
    expect(decide("write", { path: config.paths.database }, guard.repoRoot, guard).block).toBe(true);
    expect(decide("write", { path: config.paths.rules }, guard.repoRoot, guard).block).toBe(true);
    expect(guard.mode).toBe("safe");
  });

  it("blocks relative path, env var, and encoded bypasses against protected files and roots", () => {
    const extDownloads = path.join(os.tmpdir(), "pifv-external-downloads");
    const guard = policy("safe", { sourceRoots: [extDownloads] });

    expect(decide("bash", { command: "rm data/ledger.db" }, guard.repoRoot, guard).block).toBe(true);
    expect(decide("powershell", { command: "del config\\rules.yaml" }, guard.repoRoot, guard).block).toBe(
      true,
    );
    expect(
      decide("bash", { command: `node -e "fs.rmSync('config/sources.yaml')"` }, guard.repoRoot, guard).block,
    ).toBe(true);
    expect(
      decide(
        "powershell",
        { command: 'Remove-Item "$env:PIFV_SANDBOX_ROOT\\Workspace\\a.pdf"' },
        guard.repoRoot,
        guard,
      ).block,
    ).toBe(true);
    expect(decide("bash", { command: "del %PIFV_DB_PATH%" }, guard.repoRoot, guard).block).toBe(true);
    expect(decide("bash", { command: `rm "${extDownloads}/setup.exe"` }, guard.repoRoot, guard).block).toBe(
      true,
    );
    expect(
      decide("powershell", { command: "powershell -EncodedCommand ZQBjAGgAbwAgADEA" }, guard.repoRoot, guard)
        .block,
    ).toBe(true);
  });

  it("protects core source and gates non-allowlisted shell commands in safe mode", () => {
    const guard = policy("safe");
    expect(
      decide("bash", { command: "rm extensions/pi-file-tools/src/guard.ts" }, guard.repoRoot, guard).block,
    ).toBe(true);
    expect(
      decide("bash", { command: "echo pwn > packages/shared/src/index.ts" }, guard.repoRoot, guard).block,
    ).toBe(true);

    // Safe read-only and allowlisted CLI commands bypass confirmation.
    expect(decide("bash", { command: "git status" }, guard.repoRoot, guard)).toEqual({ block: false });
    expect(decide("bash", { command: "pnpm cli status" }, guard.repoRoot, guard)).toEqual({
      block: false,
    });
    expect(decide("bash", { command: "pnpm cli rules analyze" }, guard.repoRoot, guard)).toEqual({
      block: false,
    });
    expect(decide("bash", { command: "git status && pnpm cli review list" }, guard.repoRoot, guard)).toEqual({
      block: false,
    });

    // Non-allowlisted shell commands require interactive confirmation rather than silent pass-through.
    const confirmDecision = decide(
      "bash",
      { command: "echo draft > extensions/skills/notes.txt" },
      guard.repoRoot,
      guard,
    );
    expect(confirmDecision.block).toBe(false);
    expect(confirmDecision.confirm).toBe(true);
  });

  it("opens the whole repository in dev mode but keeps vault, sources and personal roots blocked", () => {
    const extDownloads = path.join(os.tmpdir(), "pifv-external-downloads");
    const personal = path.join(os.tmpdir(), "pifv-personal-docs");
    const guard = policy("dev", { sourceRoots: [extDownloads], userProtectedRoots: [personal] });

    const repoFile = path.join(guard.repoRoot, "packages", "shared", "src", "index.ts");
    expect(decide("write", { path: repoFile }, guard.repoRoot, guard).block).toBe(false);
    expect(
      decide("write", { path: path.join(guard.sandboxRoot, "x.pdf") }, guard.repoRoot, guard).block,
    ).toBe(true);
    expect(decide("write", { path: path.join(extDownloads, "x.exe") }, guard.repoRoot, guard).block).toBe(
      true,
    );
    expect(decide("write", { path: path.join(personal, "x.docx") }, guard.repoRoot, guard).block).toBe(true);

    // Non-allowlisted shell commands no longer ask for confirmation in dev mode.
    expect(
      decide("bash", { command: "echo draft > extensions/skills/notes.txt" }, guard.repoRoot, guard),
    ).toEqual({ block: false });
  });

  it("makes unrestricted mode skip every native tool decision", () => {
    const personal = path.join(os.tmpdir(), "pifv-personal-docs");
    const guard = policy("unrestricted", { userProtectedRoots: [personal] });
    const targets = [
      path.join(guard.sandboxRoot, "Workspace", "x.pdf"),
      path.join(os.tmpdir(), "somewhere-else", "notes.txt"),
      path.join(personal, "x.docx"),
      path.join(guard.repoRoot, ".env"),
      path.join(guard.repoRoot, "config", "rules.yaml"),
      guard.ledgerPath,
    ];

    for (const target of targets) {
      expect(decide("write", { path: target }, guard.repoRoot, guard)).toEqual({ block: false });
      expect(decide("edit", { path: target }, guard.repoRoot, guard)).toEqual({ block: false });
    }

    expect(decide("bash", { command: `rm -rf "${guard.sandboxRoot}"` }, guard.repoRoot, guard)).toEqual({
      block: false,
    });
    expect(decide("powershell", { command: `del "${guard.ledgerPath}"` }, guard.repoRoot, guard)).toEqual({
      block: false,
    });
    expect(evaluateUserBash(`rm -rf "${guard.sandboxRoot}"`, guard.repoRoot, guard)).toEqual({
      block: false,
    });
    expect(evaluateUserBash("Remove-Item -Recurse C:\\Windows\\System32", guard.repoRoot, guard)).toEqual({
      block: false,
    });
    expect(evaluateUserBash("powershell -EncodedCommand ZQBjAGgAbwAgADEA", guard.repoRoot, guard)).toEqual({
      block: false,
    });
    expect(evaluateUserBash("echo hi > .env", guard.repoRoot, guard)).toEqual({ block: false });
  });
});
