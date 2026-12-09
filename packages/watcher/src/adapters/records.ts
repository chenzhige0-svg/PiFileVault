import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  clampString,
  MAX_SIDECAR_BYTES,
  normalizeCompanionPath,
  readOneSidecar,
  type SidecarResult,
} from "./sidecar-values.js";

const MAX_DIRECTORY_RECORDS = 3;

const DIRECTORY_RECORD_NAMES = new Set([
  "draft_meta_info.json",
  "draft_content.json",
  "manifest.json",
  "export.json",
  "export_manifest.json",
  "project.json",
  "project_meta.json",
  "metadata.json",
  "media.json",
  "info.json",
  "zotero-export.json",
  "zotero_export.json",
]);

const DIRECTORY_RECORD_EXTENSIONS = new Set([".bib", ".ris"]);
const DIRECTORY_RECORD_JSON =
  /^(?:zotero[-_ ]?export|export[-_ ]?manifest|manifest|export|project[-_ ]?meta|project|draft_meta_info|draft_content|metadata|media|info)(?:[._-][^/\\]*)?\.json$/i;

/**
 * Reads bounded project/export records that describe a whole directory, such
 * as Jianying's `draft_meta_info.json`, a generic `manifest.json`/`export.json`,
 * or a Zotero `.bib`/`.ris` export. Name-adjacent sidecars still win on key
 * collisions, and every value goes through the same sanitizer.
 */
export async function readDirectoryRecords(filePath: string): Promise<SidecarResult> {
  const directory = path.dirname(filePath);
  let names: string[] = [];
  try {
    names = await readdir(directory);
  } catch {
    return { metadata: {}, files: [] };
  }
  names.sort((left, right) => left.localeCompare(right));
  const metadata: Record<string, unknown> = {};
  const files: string[] = [];
  for (const name of names) {
    if (files.length >= MAX_DIRECTORY_RECORDS) break;
    const lower = name.toLowerCase();
    if (lower.startsWith(".")) continue;
    const extension = path.extname(name).toLowerCase();
    const isRecord =
      DIRECTORY_RECORD_NAMES.has(lower) ||
      DIRECTORY_RECORD_EXTENSIONS.has(extension) ||
      DIRECTORY_RECORD_JSON.test(name);
    if (!isRecord) continue;
    const candidate = path.join(directory, name);
    if (normalizeCompanionPath(candidate) === normalizeCompanionPath(filePath)) continue;
    if (DIRECTORY_RECORD_EXTENSIONS.has(extension)) {
      // Bibliographic exports are plain text, not JSON/key-value records; keep
      // a bounded citation excerpt as evidence and let pi read the full file.
      try {
        const info = await stat(candidate);
        if (info.isFile() && info.size > 0 && info.size <= MAX_SIDECAR_BYTES) {
          const text = await readFile(candidate, "utf8");
          metadata.citationText = clampString(text.replace(/\s+/g, " ").trim(), 500);
          files.push(candidate);
        }
      } catch {
        continue;
      }
      continue;
    }
    const parsed = await readOneSidecar(candidate, filePath);
    if (!parsed) continue;
    files.push(candidate);
    for (const [key, value] of Object.entries(parsed)) {
      if (metadata[key] === undefined) metadata[key] = value;
    }
  }
  return { metadata, files };
}
