import path from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";

import { writeFileAtomic } from "./atomic-write.js";
import { validateSources } from "./config.js";
import { assertManagedPath, isMissingFile, readManagedText } from "./managed-files.js";
import { SourcePolicySchema, type SourcePolicy } from "./schemas.js";

const ProposalSchema = SourcePolicySchema.refine(
  (source) =>
    source.kind === "l2" &&
    path.isAbsolute(source.root) &&
    (source.strategy === "copy" || source.strategy === "index-only"),
  "Source proposals require an absolute L2 root and copy or index-only strategy",
);
const ProposalsSchema = z.strictObject({ sources: z.array(ProposalSchema).max(100) });
const PROPOSALS_FILE = "sources.proposed.yaml";

async function loadProposals(configDir: string): Promise<SourcePolicy[]> {
  const file = path.join(configDir, PROPOSALS_FILE);
  try {
    const { sources } = ProposalsSchema.parse(
      parse(await readManagedText(configDir, file, 256 * 1024), { maxAliasCount: 0 }),
    );
    validateSources(sources);
    return sources;
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}

export async function loadSourceProposal(configDir: string, id: string): Promise<SourcePolicy> {
  const source = (await loadProposals(configDir)).find((entry) => entry.id === id);
  if (!source) throw new Error(`Source proposal ${id} is missing from ${PROPOSALS_FILE}`);
  return source;
}

export async function saveSourceProposal(configDir: string, input: unknown): Promise<SourcePolicy> {
  const candidate = ProposalSchema.parse(input);
  const original = await loadProposals(configDir);
  const sources = [...original.filter((entry) => entry.id !== candidate.id), candidate];
  ProposalsSchema.parse({ sources });
  validateSources(sources);
  const file = path.join(configDir, PROPOSALS_FILE);
  await assertManagedPath(configDir, file);
  const content = stringify({ sources });
  if (Buffer.byteLength(content) > 256 * 1024) throw new Error("Source proposals exceed 256 KiB");
  await writeFileAtomic(file, content);
  return candidate;
}
