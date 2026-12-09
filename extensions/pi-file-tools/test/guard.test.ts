import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadProjectConfig } from "@pifv/shared";
import { describe, expect, it } from "vitest";

import {
  createGuardPolicy,
  createGuardPolicyFromPaths,
  evaluateToolCall,
  evaluateUserBash,
} from "../src/guard.js";

function policy(strict = false, sourceRoots: string[] = []) {
  const repoRoot = path.join(os.tmpdir(), "pifv-guard-repo");
  return createGuardPolicyFromPaths({
    repoRoot,
    sandboxRoot: path.join(os.tmpdir(), "PiFileVault"),
    ledgerPath: path.join(repoRoot, "data", "ledger.db"),
    configDir: path.join(repoRoot, "config"),
    sourceRoots,
    userProtectedRoots: [],
    strict,
  });
}

function decide(toolName: string, input: Record<string, unknown>, cwd: string, guard = policy()) {
  return evaluateToolCall(toolName, input, { cwd }, guard);
}

describe("pifv-guard", () => {
  it("blocks native writes inside the data sandbox", () => {
    const guard = policy();
    const target = path.join(guard.sandboxRoot, "Workspace", "Documents", "invoice.pdf");
    const decision = decide("write", { path: target, content: "x" }, guard.repoRoot, guard);
    expect(decision.block).toBe(true);
    expect(decision.reason).toMatch(/sandbox/i);
  });

  it("blocks the ledger, active config and env files", () => {
    const guard = policy();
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
    const guard = policy();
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
    const guard = policy();
    const outside = path.join(os.tmpdir(), "somewhere-else", "notes.txt");
    expect(decide("write", { path: outside }, guard.repoRoot, guard).block).toBe(true);
  });

  it("allows ordinary repository edits by default and narrows them in strict mode", () => {
    const repoFile = path.join(policy().repoRoot, "packages", "shared", "src", "x.ts");
    expect(decide("write", { path: repoFile }, policy().repoRoot, policy()).block).toBe(false);
    expect(decide("write", { path: repoFile }, policy(true).repoRoot, policy(true)).block).toBe(true);
  });

  it("resolves relative write paths against the current working directory", () => {
    const guard = policy();
    const decision = decide("write", { path: "escaped.pdf" }, guard.sandboxRoot, guard);
    expect(decision.block).toBe(true);
  });

  it("blocks mutating shell commands aimed at the sandbox", () => {
    const guard = policy();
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
    const guard = policy();
    expect(evaluateUserBash("rm invoice.pdf", path.join(guard.sandboxRoot, "Workspace"), guard).block).toBe(
      true,
    );
    expect(evaluateUserBash("del invoice.pdf", path.join(guard.sandboxRoot, "Workspace"), guard).block).toBe(
      true,
    );
  });

  it("leaves read-only and ordinary repository commands alone", () => {
    const guard = policy();
    expect(evaluateUserBash(`Get-ChildItem "${guard.sandboxRoot}"`, guard.repoRoot, guard).block).toBe(false);
    expect(evaluateUserBash(`rg invoice "${guard.sandboxRoot}"`, guard.repoRoot, guard).block).toBe(false);
    expect(evaluateUserBash("pnpm test", guard.repoRoot, guard).block).toBe(false);
    expect(evaluateUserBash("git status", guard.repoRoot, guard).block).toBe(false);
  });

  it("blocks destructive commands aimed at system locations", () => {
    const guard = policy();
    expect(evaluateUserBash("Remove-Item -Recurse C:\\Windows\\System32", guard.repoRoot, guard).block).toBe(
      true,
    );
    expect(evaluateUserBash("del C:\\", guard.repoRoot, guard).block).toBe(true);
  });

  it("protects the sandbox and ledger from the shipped config", async () => {
    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const config = await loadProjectConfig({ configDir: path.join(repoRoot, "config") });
    const guard = createGuardPolicy(config);

    const sandboxFile = path.join(config.agent.sandbox.root, "Workspace", "x.pdf");
    expect(decide("write", { path: sandboxFile }, guard.repoRoot, guard).block).toBe(true);
    expect(decide("write", { path: config.paths.database }, guard.repoRoot, guard).block).toBe(true);
    expect(decide("write", { path: config.paths.rules }, guard.repoRoot, guard).block).toBe(true);
    expect(guard.strict).toBe(true);
  });

  it("blocks relative path, env var, and encoded bypasses against protected files and roots", () => {
    const extDownloads = path.join(os.tmpdir(), "pifv-external-downloads");
    const guard = policy(true, [extDownloads]);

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

  it("protects core source and gates non-allowlisted shell commands in strict safe mode", () => {
    const guard = policy(true);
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
});
