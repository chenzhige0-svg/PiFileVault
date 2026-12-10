import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ProjectProposalInput } from "@pifv/pipeline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

describe("project-scoped learning proposals", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-project-learning-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("lets the injected project sink replace rules.proposed.yaml", async () => {
    env = await createTestEnvironment(tempDir);
    for (const name of ["video-2025.mp4", "video-2026.mp4"]) {
      env.ledger.recordFeedback({
        kind: "manual_move",
        sourceId: "test-source",
        fileName: name,
        fileExt: ".mp4",
        mime: "video/mp4",
        predictedDir: "Workspace/Media/video",
        correctedDir: "Workspace/Media/批量视频下载/成品",
        category: "成品",
      });
    }
    const seen: ProjectProposalInput[] = [];
    env.learning.setProjectProposalSink({
      propose(input) {
        seen.push(input);
        return Promise.resolve({
          handled: true,
          file: "project-library:lib_aaaaaaaaaaaa/prv_1",
          ruleId: "learned-video",
        });
      },
    });

    const promoted = await env.learning.promote();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.samples.map((sample) => sample.fileName)).toEqual(["video-2026.mp4", "video-2025.mp4"]);
    expect(promoted).toHaveLength(1);
    expect(promoted[0]?.file).toBe("project-library:lib_aaaaaaaaaaaa/prv_1");
    expect(promoted[0]?.ruleId).toBe("learned-video");

    await expect(access(path.join(env.config.configDir, "rules.proposed.yaml"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await env.learning.promote()).toEqual([]);
  });

  it("falls back to the global proposal when no project handles the preference", async () => {
    env = await createTestEnvironment(tempDir);
    for (const name of ["invoice-2025.pdf", "invoice-2026.pdf"]) {
      env.ledger.recordFeedback({
        kind: "manual_move",
        fileName: name,
        fileExt: ".pdf",
        mime: "application/pdf",
        predictedDir: "Workspace/Documents/PDF",
        correctedDir: "Workspace/Finance",
        category: "Finance",
      });
    }
    env.learning.setProjectProposalSink({
      propose() {
        return Promise.resolve({ handled: false });
      },
    });
    const promoted = await env.learning.promote();
    expect(promoted).toHaveLength(1);
    expect(promoted[0]?.file).toContain("rules.proposed.yaml");
  });
});
