import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { withRouterContext } from "../src/router-roots.js";
import registerRouterTools, {
  listDirectory,
  listZipEntryNames,
  normalizeSubmittedPlan,
  readTextFile,
  readZipEntry,
  searchLedgerRecords,
} from "../src/router-tools.js";

function storedZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuffer = Buffer.from(name, "utf8");
    const data = Buffer.from(content, "utf8");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    const localRecord = Buffer.concat([local, nameBuffer, data]);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    const centralRecord = Buffer.concat([central, nameBuffer]);

    locals.push(localRecord);
    centrals.push(centralRecord);
    offset += localRecord.length;
  }

  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const entryCount = locals.length;
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entryCount, 8);
  end.writeUInt16LE(entryCount, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

describe("router read-only tools", () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pifv-tools-"));
    outside = await mkdtemp(path.join(os.tmpdir(), "pifv-tools-outside-"));
    process.env.PIFV_ROUTER_ROOTS = JSON.stringify([root]);
  });

  afterEach(async () => {
    delete process.env.PIFV_ROUTER_ROOTS;
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("lists a sandbox directory", async () => {
    await mkdir(path.join(root, "Workspace", "Documents"), { recursive: true });
    await writeFile(path.join(root, "Workspace", "Documents", "sample.txt"), "hello", "utf8");

    const listing = await listDirectory(path.join(root, "Workspace"), 2);
    expect(listing).toContain("Documents/");
    expect(listing).toContain("sample.txt");
  });

  it("reads a text file but refuses paths outside the roots", async () => {
    const inside = path.join(root, "notes.md");
    const outsideFile = path.join(outside, "secret.txt");
    await writeFile(inside, "line one\nline two\n", "utf8");
    await writeFile(outsideFile, "nope", "utf8");

    await expect(readTextFile(inside, 2, 1)).resolves.toContain("line two");
    await expect(readTextFile(outsideFile)).rejects.toThrow(/outside/);
  });

  it("reads one text entry from a ZIP without extracting it", async () => {
    const archive = path.join(root, "project.zip");
    await writeFile(archive, storedZip({ "package.json": '{"name":"demo"}', "README.md": "# Demo project" }));

    await expect(readZipEntry(archive, "package.json")).resolves.toContain('"name":"demo"');
    await expect(readZipEntry(archive, "README.md", 5)).resolves.toContain("# Dem");
    await expect(listZipEntryNames(archive)).resolves.toContain("README.md");
    await expect(readZipEntry(archive, "missing.txt")).rejects.toThrow(/Entry not found/);
  });

  it("registers a structured submit tool", () => {
    const names: string[] = [];
    const api: Parameters<typeof registerRouterTools>[0] = {
      registerTool: (definition) => {
        names.push(definition.name);
      },
    };
    registerRouterTools(api);
    expect(names).toContain("pifv_submit_plan");
    expect(names).toContain("pifv_list_dir");
    expect(names).toContain("pifv_search_ledger");
    expect(names).toContain("pifv_probe_file");
  });

  it("enforces per-file narrowed read roots and blocks sibling/foreign-source reads", async () => {
    const workspace = path.join(root, "Workspace");
    const inbox = path.join(root, "_Inbox_Test");
    const foreignSource = path.join(root, "_WeChat");
    await mkdir(workspace, { recursive: true });
    await mkdir(inbox, { recursive: true });
    await mkdir(foreignSource, { recursive: true });

    const currentFile = path.join(inbox, "current.txt");
    const siblingFile = path.join(inbox, "private-sibling.txt");
    const foreignFile = path.join(foreignSource, "chat-secret.txt");
    await writeFile(currentFile, "current file content", "utf8");
    await writeFile(siblingFile, "sibling secret", "utf8");
    await writeFile(foreignFile, "wechat secret", "utf8");

    await withRouterContext(
      {
        roots: [workspace],
        readableFiles: [currentFile],
        listOnlyDirs: [inbox],
        excludedRoots: [foreignSource],
        searchLedger: () =>
          Promise.resolve([
            {
              path: path.join(workspace, "Finance", "old.pdf"),
              originalName: "old.pdf",
              ext: ".pdf",
              mime: "application/pdf",
              category: "Finance",
              tags: ["invoice"],
              targetDir: "Workspace/Finance",
            },
          ]),
      },
      async () => {
        await expect(readTextFile(currentFile)).resolves.toContain("current file content");
        await expect(listDirectory(inbox, 2)).resolves.toContain("current.txt");
        await expect(readTextFile(siblingFile)).rejects.toThrow(/outside/);
        await expect(readTextFile(foreignFile)).rejects.toThrow(/another source/);
        await expect(listDirectory(foreignSource)).rejects.toThrow(/another source/);
        await expect(searchLedgerRecords({ query: "old" })).resolves.toContain("Workspace/Finance");
      },
    );
  });

  it("normalizes a submitted plan and rejects path escapes", () => {
    const plan = normalizeSubmittedPlan({
      targetDir: "Workspace\\Documents\\PDF",
      targetName: "manual.pdf",
      category: "Documents/PDF",
      confidence: 0.9,
      reasons: ["manual"],
    });
    expect(plan.targetDir).toBe("Workspace/Documents/PDF");
    expect(plan.strategy).toBe("move");

    expect(() =>
      normalizeSubmittedPlan({
        targetDir: "C:\\Windows",
        category: "Bad",
        confidence: 0.5,
      }),
    ).toThrow(/relative/);
    expect(() =>
      normalizeSubmittedPlan({
        targetDir: "Workspace/../Outside",
        category: "Bad",
        confidence: 0.5,
      }),
    ).toThrow(/'\.\.'/);
    expect(() =>
      normalizeSubmittedPlan({
        targetDir: "Workspace/Documents",
        targetName: "../escape.pdf",
        category: "Bad",
        confidence: 0.5,
      }),
    ).toThrow(/bare file name/);
  });

  it("rejects _Review, absolute and traversal targets against the runtime workspace", () => {
    const policy = { workspaceDir: "Workspace" };
    expect(() =>
      normalizeSubmittedPlan(
        { targetDir: "Workspace/Documents/PDF", category: "Documents/PDF", confidence: 0.6 },
        policy,
      ),
    ).not.toThrow();
    expect(() =>
      normalizeSubmittedPlan({ targetDir: "_Review", category: "Review", confidence: 0.4 }, policy),
    ).toThrow(/outside the configured workspace/);
    expect(() =>
      normalizeSubmittedPlan({ targetDir: "C:\\Windows", category: "Bad", confidence: 0.5 }, policy),
    ).toThrow(/relative/);
    expect(() =>
      normalizeSubmittedPlan({ targetDir: "Workspace/../_Review", category: "Bad", confidence: 0.5 }, policy),
    ).toThrow(/'\.\.'/);
    expect(() =>
      normalizeSubmittedPlan(
        { targetDir: "Workspace/Documents/PDF", category: "Documents/PDF", confidence: 0.6 },
        { workspaceDir: "Vault" },
      ),
    ).toThrow(/outside the configured workspace "Vault"/);
  });

  it("returns a corrective error and accepts a corrected resubmission in the same run", () => {
    const policy = { workspaceDir: "Workspace" };
    const submitted: string[] = [];
    expect(() =>
      normalizeSubmittedPlan(
        { targetDir: "_Review", category: "Review", confidence: 0.35, reasons: ["unsure"] },
        policy,
      ),
    ).toThrow(/Call pifv_submit_plan again/);
    const corrected = normalizeSubmittedPlan(
      {
        targetDir: "Workspace/Documents/PDF",
        category: "Documents/PDF",
        confidence: 0.55,
        reasons: ["best candidate", "low confidence"],
      },
      policy,
    );
    submitted.push(corrected.targetDir);
    expect(submitted).toEqual(["Workspace/Documents/PDF"]);
  });
});
