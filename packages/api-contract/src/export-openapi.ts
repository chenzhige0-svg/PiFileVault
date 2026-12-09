import path from "node:path";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "@pifv/shared";

import { buildOpenApiDocument } from "./openapi.js";

async function main(): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../../..");
  const outArg = process.argv[2];
  const outPath = outArg
    ? path.resolve(process.cwd(), outArg)
    : path.join(repoRoot, "openapi", "openapi.json");

  const doc = buildOpenApiDocument();
  const content = `${JSON.stringify(doc, null, 2)}\n`;
  await writeFileAtomic(outPath, content);
  process.stdout.write(
    `Exported OpenAPI ${doc.openapi} spec (${Object.keys(doc.paths).length} paths) -> ${outPath}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
