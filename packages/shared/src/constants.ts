/** Ordered cache subtypes used by the L2 audit (first matching heuristic wins). */
export const CACHE_SUBTYPES = [
  "temporary",
  "databases",
  "update-leftovers",
  "thumbnails",
  "avatars",
  "media-cache",
  "render-cache",
  "app-cache",
  "offline-cache",
  "logs",
  "documents",
  "other",
] as const;

export type CacheSubtypeName = (typeof CACHE_SUBTYPES)[number];

/** Subtypes permitted in staged cache cleanup; unknown/documents stay report-only. */
export const DEFAULT_CACHE_STAGING_SUBTYPES: CacheSubtypeName[] = [
  "thumbnails",
  "avatars",
  "media-cache",
  "render-cache",
  "app-cache",
  "offline-cache",
  "update-leftovers",
  "logs",
];

export const DEFAULT_CACHE_PROTECTED_EXTENSIONS = [
  ".db",
  ".db-shm",
  ".db-wal",
  ".sqlite",
  ".sqlite3",
  ".ldb",
  ".sst",
  ".ini",
  ".lock",
  ".dll",
  ".sys",
  ".drv",
  ".plist",
  ".reg",
];

export const DEFAULT_CACHE_PROTECTED_NAME_PATTERNS = [
  "^(?:config|settings|account|accounts|session|credential|secret|token|cookies?|login data|web data|preferences|local state)(?:[. _-]|$)",
];

export const DEFAULT_CACHE_PROTECTED_PATH_PATTERNS = [
  "(?:^|[\\\\/])(?:config|settings|accounts?|credentials?|secrets?)(?:[\\\\/]|$)",
  "(?:^|[\\\\/])(?:\\.git|\\.svn)(?:[\\\\/]|$)",
];

/**
 * Canonical Workspace skeleton created on a cold start. Mirrors section 2 of
 * config/taxonomy.md: standard second-level containers exist before the first
 * file arrives, so the semantic router can reuse them instead of treating every
 * first PDF or image as a new-directory proposal.
 */
export const DEFAULT_WORKSPACE_SKELETON = [
  "Documents/Text",
  "Documents/PDF",
  "Documents/Office",
  "Documents/Manuals",
  "Media/Images",
  "Media/Video",
  "Media/Audio",
  "Media/Subtitles",
  "Archives",
  "Software/Installers",
  "Software/Portable",
  "Design/Fonts",
  "Code",
  "Finance",
  "Career",
  "Personal",
] as const;

/** Top-level domains under which new workspace subdirectories may be created. */
export const DEFAULT_DIRECTORY_TOP_LEVELS = [
  "Documents",
  "Media",
  "Archives",
  "Software",
  "Design",
  "Code",
  "Finance",
  "Career",
  "Personal",
] as const;
