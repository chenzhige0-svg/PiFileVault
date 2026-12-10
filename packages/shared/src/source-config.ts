import { existsSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { writeFileAtomic } from "./atomic-write.js";
import {
  ConfigError,
  isPlainRecord,
  mergePartialRecord,
  parseWithSchema,
  readRawSourcesArray,
  validateSources,
} from "./config.js";
import { SourcePolicySchema, SourcesFileSchema, type SourcePolicy } from "./schemas.js";

/**
 * Validates and atomically inserts or replaces one source entry in `sources.yaml`.
 */
export async function upsertSourceConfig(
  configDir: string,
  sourceInput: unknown,
): Promise<{ file: string; source: SourcePolicy; sources: SourcePolicy[]; created: boolean }> {
  const file = path.join(configDir, "sources.yaml");
  if (!isPlainRecord(sourceInput)) {
    throw new ConfigError("Source config must be an object", file, { code: "INVALID_CONFIG" });
  }
  const parsedSource = parseWithSchema(SourcePolicySchema, sourceInput, file);
  const { rawEntries, header } = readRawSourcesArray(file);

  const existingIndex = rawEntries.findIndex((entry) => entry.id === parsedSource.id);
  const created = existingIndex < 0;
  const nextRawEntries = [...rawEntries];
  if (created) {
    nextRawEntries.push(sourceInput);
  } else {
    nextRawEntries[existingIndex] = sourceInput;
  }

  const nextCandidate = parseWithSchema(SourcesFileSchema, { sources: nextRawEntries }, file);
  validateSources(nextCandidate.sources);

  const yamlText = `${header}${stringifyYaml({ sources: nextRawEntries })}`;
  const verify = (text: string): void => {
    const reparsed = parseWithSchema(SourcesFileSchema, parseYaml(text), file);
    validateSources(reparsed.sources);
  };
  verify(yamlText);
  await writeFileAtomic(file, yamlText, verify);

  return {
    file,
    source: nextCandidate.sources.find((entry) => entry.id === parsedSource.id) ?? parsedSource,
    sources: nextCandidate.sources,
    created,
  };
}

/**
 * Validates and atomically updates an existing source entry in `sources.yaml`.
 */
export async function updateSourceConfig(
  configDir: string,
  sourceId: string,
  patch: unknown,
): Promise<{ file: string; source: SourcePolicy; sources: SourcePolicy[] }> {
  const file = path.join(configDir, "sources.yaml");
  if (!existsSync(file)) {
    throw new ConfigError("sources.yaml does not exist", file, { code: "NOT_FOUND" });
  }
  if (!isPlainRecord(patch)) {
    throw new ConfigError("Source update patch must be an object", file, {
      code: "INVALID_CONFIG",
    });
  }
  if ("id" in patch && patch.id !== undefined && patch.id !== sourceId) {
    throw new ConfigError(`Cannot rename source id ${sourceId} to ${JSON.stringify(patch.id)}`, file, {
      code: "INVALID_CONFIG",
    });
  }

  const { rawEntries, header } = readRawSourcesArray(file);
  const existingIndex = rawEntries.findIndex((entry) => entry.id === sourceId);
  const existingEntry = existingIndex >= 0 ? rawEntries[existingIndex] : undefined;
  if (!existingEntry) {
    throw new ConfigError(`Source not found: ${sourceId}`, file, { code: "NOT_FOUND" });
  }

  const mergedEntry = mergePartialRecord(existingEntry, patch);
  mergedEntry.id = sourceId;
  const nextRawEntries = [...rawEntries];
  nextRawEntries[existingIndex] = mergedEntry;

  const nextCandidate = parseWithSchema(SourcesFileSchema, { sources: nextRawEntries }, file);
  validateSources(nextCandidate.sources);

  const yamlText = `${header}${stringifyYaml({ sources: nextRawEntries })}`;
  const verify = (text: string): void => {
    const reparsed = parseWithSchema(SourcesFileSchema, parseYaml(text), file);
    validateSources(reparsed.sources);
  };
  verify(yamlText);
  await writeFileAtomic(file, yamlText, verify);

  const updated = nextCandidate.sources[existingIndex];
  if (!updated) {
    throw new ConfigError(`Updated source missing at index ${existingIndex}`, file, {
      code: "INVALID_CONFIG",
    });
  }
  return { file, source: updated, sources: nextCandidate.sources };
}
