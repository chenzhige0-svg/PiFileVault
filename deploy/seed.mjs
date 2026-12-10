#!/usr/bin/env node
/**
 * Deterministic demo seed for the review deployment.
 *
 * The script is idempotent: when /data/.seeded exists it exits 0 immediately.
 * `--reset` removes the demo tree first, then rebuilds the baseline. It imports
 * the already-built workspace packages, so `pnpm build` must run before it.
 *
 * PIFV_SEED_CONFIG_DIR and PIFV_SEED_DATA_DIR exist only for local smoke tests;
 * the container uses /app/deploy/config and /data.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEPLOY_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(DEPLOY_DIR, "..");
const CONFIG_DIR = path.resolve(process.env.PIFV_SEED_CONFIG_DIR ?? path.join(DEPLOY_DIR, "config"));
const DATA_DIR = path.resolve(process.env.PIFV_SEED_DATA_DIR ?? "/data");
const MARKER = path.join(DATA_DIR, ".seeded");

const SHARED_ENTRY = path.join(REPO_ROOT, "packages", "shared", "dist", "index.js");
const FS_GUARD_ENTRY = path.join(REPO_ROOT, "packages", "fs-guard", "dist", "index.js");
const PIPELINE_ENTRY = path.join(REPO_ROOT, "packages", "pipeline", "dist", "index.js");

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function pdf(text) {
  return Buffer.from(
    [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj",
      `4 0 obj << /Title (${text}) >> endobj`,
      "trailer << /Root 1 0 R /Info 4 0 R >>",
      "%%EOF",
      "",
    ].join("\n"),
    "utf8",
  );
}

const SAMPLES = [
  {
    name: "2026年一季度办公用品发票.pdf",
    body: pdf("Office supplies invoice Q1 2026"),
    demo: false,
    note: "发票 PDF -> Finance，0.94，自动归档",
  },
  {
    name: "项目验收报告-智慧园区一期.md",
    body: [
      "# 项目验收报告：智慧园区一期",
      "",
      "- 验收范围：门禁、访客、能耗三个子系统",
      "- 验收结论：通过，遗留 3 项低风险问题",
      "- 交付物：部署手册、巡检脚本、培训记录",
      "",
      "本文档留作现场演示：扫描、预览与归档。",
      "",
    ].join("\n"),
    demo: true,
    note: "Markdown 0.82，低于阈值，现场归档会进入 _Review",
  },
  {
    name: "采购合同-服务器维保-2026.md",
    body: [
      "# 采购合同：服务器维保",
      "",
      "甲方：示例科技有限公司",
      "乙方：示例运维服务有限公司",
      "合同金额：人民币 86,000 元",
      "服务周期：2026-01-01 至 2026-12-31",
      "",
      "乙方按季度提供巡检报告与故障响应。",
      "",
    ].join("\n"),
    demo: false,
    note: "命中“合同/甲方/乙方” -> Documents/Contracts，0.88",
  },
  {
    name: "产品界面截图-2026-03.png",
    body: ONE_PIXEL_PNG,
    demo: true,
    note: "截图 PNG -> Media/Screenshots，0.88，现场可自动归档",
  },
  {
    name: "会议纪要-产品评审-2026-02.md",
    body: [
      "# 会议纪要：产品评审",
      "",
      "时间：2026-02-18 14:00",
      "参会：产品、设计、后端、运维",
      "",
      "结论：",
      "1. 先交付文件治理闭环，再补检索页面。",
      "2. 所有写操作必须可撤销。",
      "",
    ].join("\n"),
    demo: false,
    note: "纯 Markdown 0.82 -> _Review，留下 pending review",
  },
  {
    name: "设备验收单-重复样本A.pdf",
    body: pdf("Equipment acceptance sheet duplicate sample A"),
    demo: false,
    note: "重复文件 A：先归档到 Documents/PDF",
  },
  {
    name: "设备验收单-重复样本B.pdf",
    body: pdf("Equipment acceptance sheet duplicate sample A"),
    demo: false,
    note: "重复文件 B：内容与 A 相同，Tier-0 去重后进 _Trash",
  },
  {
    name: "未知格式样本-2026.dat",
    body: Buffer.from("50494656 0001 7f45 4c46 0000 demo blob\n", "utf8"),
    demo: true,
    note: "未知扩展名 0.30，现场处理会进入 _Review",
  },
  {
    name: "部门预算-2026.csv",
    body: [
      "科目,一季度,二季度,三季度,四季度",
      "差旅,12000,15000,11000,18000",
      "云资源,36000,36000,42000,42000",
      "",
    ].join("\n"),
    demo: false,
    note: "CSV 0.84 -> _Review，留下 pending review",
  },
];

const PROJECT_DOCS = [
  {
    name: "银河计划-研发路线图-2026.md",
    body: [
      "# 银河计划：研发路线图 2026",
      "",
      "银河计划聚焦文件治理与可逆归档：",
      "",
      "- Q1：稳定态检测、去重、账本与撤销。",
      "- Q2：规则进化、复核队列、批量审批。",
      "- Q3：本地资料库接入与检索回读。",
      "",
      "检索关键词：银河计划、路线图、可逆归档。",
      "",
    ].join("\n"),
  },
  {
    name: "湖畔项目-客户访谈纪要.md",
    body: [
      "# 湖畔项目：客户访谈纪要",
      "",
      "受访团队最关心三件事：",
      "",
      "1. 归档之后还能不能一键撤回。",
      "2. 复核队列能否按建议目录批量处理。",
      "3. 本地资料检索是否支持中文关键词。",
      "",
      "检索关键词：湖畔项目、客户访谈、中文检索。",
      "",
    ].join("\n"),
  },
];

const RESET_TARGETS = [
  path.join(DATA_DIR, "sandbox"),
  path.join(DATA_DIR, "source"),
  path.join(DATA_DIR, "copilot"),
  path.join(DATA_DIR, "plans.json"),
  path.join(DATA_DIR, "ledger.db"),
  path.join(DATA_DIR, "ledger.db-wal"),
  path.join(DATA_DIR, "ledger.db-shm"),
  MARKER,
];

function log(message) {
  console.log(`[seed] ${message}`);
}

function parseArgs(argv) {
  const options = { reset: false };
  for (const arg of argv) {
    if (arg === "--reset") {
      options.reset = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: node deploy/seed.mjs [--reset]");
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

async function assertBuilt() {
  for (const entry of [SHARED_ENTRY, FS_GUARD_ENTRY, PIPELINE_ENTRY]) {
    try {
      await readFile(entry);
    } catch {
      throw new Error(`Missing ${entry}. Run "pnpm build" before seeding.`);
    }
  }
}

async function removePrevious() {
  for (const target of RESET_TARGETS) {
    await rm(target, { recursive: true, force: true });
  }
}

async function writeSamples(sourceRoot) {
  await mkdir(sourceRoot, { recursive: true });
  for (const sample of SAMPLES) {
    await writeFile(path.join(sourceRoot, sample.name), sample.body);
  }
}

async function writeProjectDocs(workspaceRoot) {
  const projects = path.join(workspaceRoot, "Projects");
  await mkdir(projects, { recursive: true });
  for (const doc of PROJECT_DOCS) {
    await writeFile(path.join(projects, doc.name), doc.body, "utf8");
  }
}

async function markerExists() {
  try {
    await readFile(MARKER, "utf8");
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!options.reset && (await markerExists())) {
    log(`${MARKER} exists; nothing to do`);
    return;
  }

  await assertBuilt();
  await mkdir(DATA_DIR, { recursive: true });
  await removePrevious();

  const shared = await import(pathToFileURL(SHARED_ENTRY).href);
  const fsGuard = await import(pathToFileURL(FS_GUARD_ENTRY).href);
  const pipeline = await import(pathToFileURL(PIPELINE_ENTRY).href);

  const config = await shared.loadProjectConfig({ configDir: CONFIG_DIR });
  const sandboxRoot = config.agent.sandbox.root;
  const sourceRoot = config.sources.sources[0].root;
  const workspaceRoot = path.join(sandboxRoot, config.agent.sandbox.workspaceDir);

  await fsGuard.initSandbox(sandboxRoot, {
    reviewDir: config.agent.sandbox.reviewDir,
    trashDir: config.agent.sandbox.trashDir,
    workspaceDir: config.agent.sandbox.workspaceDir,
  });
  await writeSamples(sourceRoot);
  await writeProjectDocs(workspaceRoot);
  log(`samples written to ${sourceRoot}`);

  const runtime = await pipeline.createRuntime(config, { routerMode: "mock" });
  const processed = [];
  try {
    for (const sample of SAMPLES) {
      if (sample.demo) continue;
      const filePath = path.join(sourceRoot, sample.name);
      const result = await runtime.pipeline.process(filePath, { sourceId: "demo-inbox" });
      const target = result.status === "skipped" ? result.reason : (result.plan.targetDir ?? "");
      processed.push({ name: sample.name, status: result.status, target });
      log(`${sample.name}: ${result.status} -> ${target}`);
    }

    const pendingReviews = runtime.ledger.countReviewTransactions();
    if (pendingReviews < 1) {
      throw new Error("Seed produced no pending _Review transaction");
    }
    log(`pending reviews: ${pendingReviews}`);
  } finally {
    await runtime.close();
  }

  const marker = {
    seededAt: new Date().toISOString(),
    sandboxRoot,
    sourceRoot,
    workspaceRoot,
    samples: SAMPLES.map((sample) => ({
      name: sample.name,
      note: sample.note,
      leftForDemo: sample.demo,
    })),
    processed,
    projectDocs: PROJECT_DOCS.map((doc) => doc.name),
  };
  await writeFile(MARKER, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
  log(`marker written to ${MARKER}`);
  log(
    `left for live demo: ${SAMPLES.filter((sample) => sample.demo)
      .map((sample) => sample.name)
      .join(", ")}`,
  );
}

main().catch((error) => {
  console.error(`[seed] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
