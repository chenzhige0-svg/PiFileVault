import type { FeedbackEvent, PreferenceRecord } from "@pifv/shared";

export function oneLine(value: string, max = 180): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 3)}...` : cleaned;
}

export function formatCorrection(entry: FeedbackEvent): string {
  const proposed = entry.predictedDir ?? entry.predictedPath ?? "(unknown)";
  const final = entry.correctedDir ?? entry.correctedPath;
  const reason = entry.reason ? ` Reason: ${oneLine(entry.reason, 200)}` : "";
  if (entry.kind === "undo") {
    return `- [undo] ${oneLine(entry.fileName, 120)} (${entry.mime}): proposed "${oneLine(proposed, 120)}" was undone. Treat this proposal as a negative signal.${reason}`;
  }
  return `- [${entry.kind}] ${oneLine(entry.fileName, 120)} (${entry.mime}): proposed "${oneLine(proposed, 120)}" -> final "${oneLine(final ?? "(unknown)", 120)}".${reason}`;
}

export function formatPreferences(preferences: readonly PreferenceRecord[]): string {
  return preferences
    .map((preference) => {
      const extension = preference.fileExt || "(no ext)";
      return `- ${extension} / ${preference.mime} -> ${preference.correctedDir} (${preference.sampleCount} sample${preference.sampleCount === 1 ? "" : "s"})`;
    })
    .join("\n");
}
