import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildOpenApiDocument } from "./openapi.js";

async function main(): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../../..");
  const outArg = process.argv[2];
  const outPath = outArg
    ? path.resolve(process.cwd(), outArg)
    : path.join(repoRoot, "openapi", "openapi.json");

  await mkdir(path.dirname(outPath), { recursive: true });
  const doc = buildOpenApiDocument();
  const content = `${JSON.stringify(doc, null, 2)}\n`;
  const tmpPath = `${outPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, outPath);
  console.log(`Exported OpenAPI ${doc.openapi} spec (${Object.keys(doc.paths).length} paths) -> ${outPath}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
