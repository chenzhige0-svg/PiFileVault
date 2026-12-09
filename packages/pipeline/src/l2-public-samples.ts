import type { L2BatchFixtureSpec, L2BatchProfile } from "./l2-batch-profiles.js";

export interface PublicTextSample {
  sourceUrl: string;
  text: string;
}

const PUBLIC_TEXT_SOURCES = [
  "https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore",
  "https://raw.githubusercontent.com/github/gitignore/main/Python.gitignore",
  "https://www.w3.org/TR/PNG/iso_8859-1.txt",
  "https://raw.githubusercontent.com/mdn/content/main/README.md",
];

const MAX_SAMPLE_BYTES = 200_000;
const FETCH_TIMEOUT_MS = 8_000;

function hashKey(index: number): string {
  return (index + 7000).toString(16).padStart(32, "0").slice(-32);
}

function samplePath(profile: L2BatchProfile, index: number): string {
  switch (profile) {
    case "wechat":
      return `wxid_fixture/msg/file/2025-08/public-sample-${index}.txt`;
    case "wps":
      return `KingsoftData/文档/public-sample-${index}.txt`;
    case "readest":
      return `Readest/Books/${hashKey(index)}/public-sample-${index}.txt`;
    case "screenshots":
      return `Screenshots/public-sample-${index}.txt`;
    case "media-downloader":
      return `youtube/Tech Channel/public-sample-${index}.txt`;
    case "cache-store":
      return `Google/Chrome/User Data/Default/Cache/Cache_Data/public-sample-${index}.txt`;
    case "cloud-drive":
      return `OneDrive/文档/public-sample-${index}.txt`;
  }
}

/**
 * Optional network enrichment: fetch a handful of small, stable public text
 * files. Failure is non-fatal; the caller records a warning and keeps the
 * deterministic local fixture content.
 */
export async function fetchPublicTextSamples(warnings: string[]): Promise<PublicTextSample[]> {
  const results = await Promise.allSettled(
    PUBLIC_TEXT_SOURCES.map(async (sourceUrl) => {
      const response = await fetch(sourceUrl, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { "user-agent": "pifv-l2-eval/1.0" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (!text || text.length > MAX_SAMPLE_BYTES) {
        throw new Error(`unexpected sample size ${text.length}`);
      }
      return { sourceUrl, text };
    }),
  );
  const samples: PublicTextSample[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      samples.push(result.value);
    } else {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      warnings.push(`public fetch failed for ${PUBLIC_TEXT_SOURCES[index]}: ${reason}`);
    }
  }
  return samples;
}

export function publicSampleSpecs(
  profile: L2BatchProfile,
  samples: readonly PublicTextSample[],
): L2BatchFixtureSpec[] {
  return samples.map((sample, index) => ({
    relativePath: samplePath(profile, index),
    content: `<!-- fetched from ${sample.sourceUrl} -->\n${sample.text}`,
    ageDays: 0.5,
    expected: profile === "cache-store" ? "cache" : "asset",
  }));
}
