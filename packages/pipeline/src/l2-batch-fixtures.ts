import path from "node:path";

import { writeSandboxFixtureTree } from "@pifv/fs-guard";
import { isInsideRoot } from "@pifv/shared";

import {
  buildL2BatchFixtureSpecs,
  L2_BATCH_PROFILES,
  type L2BatchEntryClass,
  type L2BatchFixtureSpec,
  type L2BatchProfile,
} from "./l2-batch-profiles.js";

const DAY_MS = 86_400_000;

export interface CreateL2BatchFixturesOptions {
  sandboxRoot: string;
  /** One profile or all first-batch profiles. Defaults to all. */
  profile?: L2BatchProfile | "all";
  /** Target files per software profile (structural base files may exceed it). */
  scale?: number;
  now?: number;
  /** Remove and recreate each profile directory. */
  force?: boolean;
  /** Optional public samples appended to the deterministic profile tree. */
  extraSpecs?: Partial<Record<L2BatchProfile, L2BatchFixtureSpec[]>>;
}

export interface L2BatchProfileFixture {
  profile: L2BatchProfile;
  root: string;
  specs: L2BatchFixtureSpec[];
  files: string[];
  counts: Record<L2BatchEntryClass, number>;
}

export interface L2BatchFixtureResult {
  createdAt: number;
  fixturesRoot: string;
  profiles: L2BatchProfileFixture[];
  totalFiles: number;
}

export function resolveL2BatchProfiles(profile: L2BatchProfile | "all" | undefined): L2BatchProfile[] {
  if (!profile || profile === "all") return [...L2_BATCH_PROFILES];
  if (!L2_BATCH_PROFILES.includes(profile)) {
    throw new Error(`Unknown L2 batch profile: ${String(profile)}`);
  }
  return [profile];
}

/**
 * High-volume, zero-risk L2 rehearsal tree. Every profile mixes real layout
 * shapes (month buckets, office backups, ebook hashes, platform folders,
 * OneDrive markers) with asset/cache/protected entries, low-information names,
 * sidecars and hot/cold mtimes. Nothing is written outside `<sandbox>/_Fixtures`.
 */
export async function createL2BatchFixtures(
  options: CreateL2BatchFixturesOptions,
): Promise<L2BatchFixtureResult> {
  const sandboxRoot = path.resolve(options.sandboxRoot);
  const now = options.now ?? Date.now();
  const scale = Math.max(1, Math.min(2000, Math.trunc(options.scale ?? 150)));
  const fixturesRoot = path.join(sandboxRoot, "_Fixtures");
  const profiles: L2BatchProfileFixture[] = [];

  for (const profile of resolveL2BatchProfiles(options.profile)) {
    const root = path.join(fixturesRoot, profile);
    if (!isInsideRoot(sandboxRoot, root) || !isInsideRoot(fixturesRoot, root)) {
      throw new Error(`Fixture profile escaped the sandbox _Fixtures directory: ${root}`);
    }
    const specs = [...buildL2BatchFixtureSpecs(profile, scale), ...(options.extraSpecs?.[profile] ?? [])];
    const files = await writeSandboxFixtureTree({
      sandboxRoot,
      fixturesRoot,
      root,
      ...(options.force ? { force: true } : {}),
      files: specs.map((spec) => ({
        relativePath: spec.relativePath,
        content: spec.content,
        mtimeMs: now - spec.ageDays * DAY_MS,
      })),
    });
    const counts: Record<L2BatchEntryClass, number> = { asset: 0, cache: 0, protected: 0 };
    for (const spec of specs) counts[spec.expected] += 1;
    profiles.push({ profile, root, specs, files, counts });
  }

  return {
    createdAt: now,
    fixturesRoot,
    profiles,
    totalFiles: profiles.reduce((sum, entry) => sum + entry.files.length, 0),
  };
}
