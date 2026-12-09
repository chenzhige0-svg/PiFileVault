import { z } from "zod";

/**
 * L4 is a versioned contract between the PiFileVault daemon and an
 * independently started local retrieval plugin. Bump the major version for any
 * breaking field or semantic change; additive optional fields keep version 1.
 */
export const L4_PROTOCOL_VERSION = 1 as const;

export const L4ProtocolVersionSchema = z
  .literal(L4_PROTOCOL_VERSION)
  .describe("L4 protocol major version; a mismatch is rejected before any query");

// ---------------------------------------------------------------------------
// Host -> plugin? No: plugin-facing host resources
// ---------------------------------------------------------------------------

export const L4FileKindSchema = z
  .enum(["markdown", "text", "pdf", "docx"])
  .describe("Supported document family for the first L4 release");

export const L4FileEntrySchema = z
  .object({
    ref: z
      .string()
      .min(1)
      .max(8192)
      .describe("Opaque, signed file reference; plugins must not parse or construct it"),
    relativePath: z
      .string()
      .min(1)
      .max(4096)
      .describe("POSIX-style path relative to the Workspace root, never absolute"),
    version: z
      .string()
      .min(1)
      .max(160)
      .describe("Content version; pass it back unchanged when searching or reading"),
    size: z.number().int().min(0).describe("File size in bytes"),
    modifiedAt: z.number().int().min(0).describe("File modification time in Unix milliseconds"),
    kind: L4FileKindSchema,
    mime: z.string().min(1).max(200).describe("MIME type derived from the allowlisted extension"),
    title: z.string().min(1).max(500).describe("Display title from the ledger or the file name"),
    project: z.string().min(1).max(300).optional().describe("Ledger project when a row matches"),
    category: z.string().min(1).max(300).optional().describe("Ledger category when a row matches"),
    tags: z.array(z.string().min(1).max(120)).max(20).describe("Ledger tags, at most twenty"),
    ledgerId: z.number().int().positive().optional().describe("Matched ledger file id, when available"),
  })
  .describe("One regular, authorized, supported file in the current scan");

export const L4ManifestQuerySchema = z
  .object({
    cursor: z
      .string()
      .min(1)
      .max(8192)
      .optional()
      .describe("Opaque cursor returned by the previous page; omit for the first page"),
    limit: z.coerce.number().int().min(1).max(200).default(100).describe("Maximum entries per page, 1-200"),
  })
  .describe("Paged manifest query");

export const L4ManifestPageSchema = z
  .object({
    protocolVersion: L4ProtocolVersionSchema,
    scanId: z
      .string()
      .min(1)
      .max(120)
      .describe("Identifies one complete filesystem scan; every page of a snapshot shares it"),
    complete: z
      .boolean()
      .describe(
        "True only on the last page of a complete scan. A plugin must not delete missing entries until it has seen this flag for the scan",
      ),
    items: z.array(L4FileEntrySchema).describe("Entries for this page"),
    total: z.number().int().min(0).describe("Total entries in the scan snapshot"),
    generatedAt: z.number().int().min(0).describe("Time the snapshot completed, Unix milliseconds"),
    nextCursor: z
      .string()
      .min(1)
      .max(8192)
      .optional()
      .describe("Cursor for the next page; absent when complete is true"),
  })
  .describe("One page of a complete L4 manifest snapshot");

export const L4ContentRequestSchema = z
  .object({
    ref: z.string().min(1).max(8192).describe("Opaque file reference from the manifest"),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(8 * 1024 * 1024)
      .default(1024 * 1024)
      .describe("Maximum bytes returned, up to 8 MiB"),
  })
  .describe("Read a file through its opaque reference");

export const L4ContentResponseSchema = z
  .object({
    ref: z.string().min(1).max(8192).describe("The reference that was resolved"),
    version: z.string().min(1).max(160).describe("Current version at read time"),
    relativePath: z.string().min(1).max(4096).describe("Current Workspace-relative path"),
    kind: L4FileKindSchema,
    mime: z.string().min(1).max(200),
    size: z.number().int().min(0).describe("Full file size in bytes"),
    encoding: z
      .enum(["utf8", "base64"])
      .describe("utf8 for Markdown/TXT, base64 for binary PDF/DOCX payloads"),
    content: z.string().describe("File payload in the declared encoding"),
    truncated: z.boolean().describe("True when size exceeds maxBytes"),
  })
  .describe("Bounded content for one authorized file reference");

// ---------------------------------------------------------------------------
// Host management API
// ---------------------------------------------------------------------------

export const L4PluginRegistrationSchema = z
  .object({
    url: z.string().url().max(2048).describe("Plugin base URL; only http(s) loopback hosts are accepted"),
    token: z
      .string()
      .min(8)
      .max(4096)
      .optional()
      .describe("Optional bearer token the daemon presents to the plugin"),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(60_000)
      .default(5_000)
      .describe("Per-request timeout for health, index, search and read calls"),
  })
  .describe("Independently started local plugin registration");

export const L4AuthorizationInputSchema = z
  .object({
    workspaceSubdirs: z
      .array(z.string().min(1).max(4096))
      .max(32)
      .describe("Explicitly authorized Workspace-relative directories; empty revokes access"),
  })
  .describe("Explicit user authorization for L4 file access");

export const L4EnableRequestSchema = z
  .object({
    plugin: L4PluginRegistrationSchema,
    authorization: L4AuthorizationInputSchema.optional().describe(
      "Replaces stored authorization when present; otherwise the stored list is used",
    ),
    ingestToken: z
      .string()
      .min(8)
      .max(4096)
      .optional()
      .describe(
        "Optional operator-supplied plugin credential. When omitted the daemon generates one and returns it once",
      ),
  })
  .describe("Enable L4 for a loopback plugin and authorize Workspace subdirectories");

export const L4ReplaceRequestSchema = L4EnableRequestSchema.describe(
  "Replace the active plugin after the candidate reports a ready index; failure keeps the old instance",
);

export const L4CredentialSchema = z
  .object({
    token: z
      .string()
      .min(1)
      .describe("Scoped bearer credential for /api/v1/l4/files* only; returned only at issuance"),
    scope: z.literal("l4:read").describe("Credential scope"),
    issuedAt: z.number().int().min(0),
    expiresAt: z.number().int().min(0),
  })
  .describe("Plugin credential issued for manifest and content reads");

export const L4IndexStatusSchema = z
  .object({
    state: z
      .enum(["empty", "indexing", "ready", "stale", "error"])
      .describe("Plugin index readiness; only ready permits search"),
    documents: z.number().int().min(0).optional().describe("Documents known to the plugin"),
    indexedDocuments: z.number().int().min(0).optional().describe("Documents fully indexed"),
    updatedAt: z.number().int().min(0).optional().describe("Last successful index update"),
    progress: z.number().min(0).max(1).optional().describe("Index progress fraction, 0-1"),
    lastError: z.string().max(2000).optional(),
  })
  .describe("Plugin-reported index progress");

export const L4PluginHealthSchema = z
  .object({
    protocolVersion: z
      .number()
      .int()
      .min(1)
      .describe("Plugin protocol major version; must equal the daemon's supported version"),
    state: z.enum(["ready", "indexing"]).describe("Live plugin availability"),
    name: z.string().min(1).max(200),
    version: z.string().min(1).max(200),
    libraryId: z.string().min(1).max(200).optional(),
    index: L4IndexStatusSchema,
    capabilities: z.array(z.string().min(1).max(100)).max(20).describe("Advertised capabilities"),
  })
  .describe("Plugin health response");

export const L4PluginInfoSchema = z
  .object({
    name: z.string().min(1).max(200),
    version: z.string().min(1).max(200),
    url: z.string().min(1).max(2048).describe("Registered loopback base URL"),
    protocolVersion: z.number().int().min(1),
    lastCheckedAt: z.number().int().min(0),
    libraryId: z.string().min(1).max(200).optional(),
  })
  .describe("Active plugin identity, without credentials");

export const L4ConnectionStateSchema = z
  .enum(["disabled", "connecting", "ready", "indexing", "offline"])
  .describe("Host-side L4 connection state");

export const L4ScanStatusSchema = z
  .object({
    status: z.enum(["idle", "scanning", "complete", "failed"]).describe("Current scan state"),
    scanId: z.string().min(1).max(120).optional(),
    startedAt: z.number().int().min(0).optional(),
    completedAt: z.number().int().min(0).optional(),
    files: z.number().int().min(0).describe("Files in the latest committed snapshot"),
    error: z.string().max(4000).optional().describe("Failure detail; never a stack trace"),
  })
  .describe("Host filesystem scan status");

export const L4AuthorizationStatusSchema = z
  .object({
    workspaceSubdirs: z.array(z.string().min(1).max(4096)).max(32),
    generation: z.number().int().min(0).describe("Increments on every authorization change"),
    updatedAt: z.number().int().min(0),
  })
  .describe("Current persisted authorization");

export const L4StatusResponseSchema = z
  .object({
    enabled: z.boolean(),
    state: L4ConnectionStateSchema,
    protocolVersion: L4ProtocolVersionSchema,
    authorization: L4AuthorizationStatusSchema,
    scan: L4ScanStatusSchema,
    plugin: L4PluginInfoSchema.optional(),
    index: L4IndexStatusSchema.optional(),
    credential: z
      .object({
        scope: z.literal("l4:read"),
        issuedAt: z.number().int().min(0),
        expiresAt: z.number().int().min(0),
        revokedAt: z.number().int().min(0).optional(),
      })
      .optional()
      .describe("Credential metadata; the secret is never returned here"),
    lastError: z.string().max(4000).optional(),
  })
  .describe("L4 connection, authorization, scan and credential status");

export const L4EnableResponseSchema = z
  .object({
    status: L4StatusResponseSchema,
    credential: L4CredentialSchema,
  })
  .describe("Enable/replace result plus the one-time plugin credential");

export const L4DisableResponseSchema = z
  .object({
    status: L4StatusResponseSchema,
    revokedAt: z.number().int().min(0).describe("Time the active credential was revoked"),
  })
  .describe("Disable result");

export const L4AuthorizationResponseSchema = z
  .object({
    authorization: L4AuthorizationStatusSchema,
    scan: L4ScanStatusSchema,
  })
  .describe("Authorization update result");

export const L4ScanTriggerResponseSchema = z
  .object({
    scan: L4ScanStatusSchema,
  })
  .describe("Manual reconcile result");

// ---------------------------------------------------------------------------
// Search / read through the host (used by Web Copilot and the terminal)
// ---------------------------------------------------------------------------

export const L4SearchRequestSchema = z
  .object({
    query: z.string().trim().min(1).max(500).describe("Natural-language or keyword query"),
    limit: z.number().int().min(1).max(20).default(10).describe("Maximum hits after host revalidation"),
    maxExcerptChars: z
      .number()
      .int()
      .min(40)
      .max(600)
      .default(240)
      .describe("Maximum excerpt length returned to the model"),
    filters: z
      .object({
        kinds: z.array(L4FileKindSchema).min(1).max(4).optional(),
        project: z.string().max(300).optional(),
        category: z.string().max(300).optional(),
      })
      .optional()
      .describe("Optional metadata filters applied by the plugin"),
  })
  .describe("Search the authorized L4 library");

export const L4SearchHitSchema = z
  .object({
    ref: z.string().min(1).max(8192),
    version: z.string().min(1).max(160),
    relativePath: z.string().min(1).max(4096),
    title: z.string().min(1).max(500),
    page: z.number().int().min(1).optional().describe("One-based PDF page"),
    section: z.string().min(1).max(300).optional().describe("DOCX/Markdown heading or section"),
    excerpt: z.string().min(1).max(600).describe("Short excerpt, already length-limited"),
    score: z.number().optional().describe("Plugin ranking score when available"),
  })
  .describe("One host-revalidated search hit");

export const L4SearchResponseSchema = z
  .object({
    hits: z.array(L4SearchHitSchema).max(20),
    filtered: z
      .number()
      .int()
      .min(0)
      .describe("Hits removed because authorization or the file version changed"),
    index: L4IndexStatusSchema.optional(),
    plugin: L4PluginInfoSchema,
  })
  .describe("Search result after host authorization and version revalidation");

export const L4ReadRequestSchema = z
  .object({
    ref: z.string().min(1).max(8192).describe("Reference from a manifest or search hit"),
    version: z
      .string()
      .min(1)
      .max(160)
      .optional()
      .describe("Expected version; a mismatch returns L4_FILE_CHANGED"),
    maxChars: z.number().int().min(100).max(8000).default(4000),
    page: z.number().int().min(1).optional(),
    section: z.string().min(1).max(300).optional(),
  })
  .describe("Read extracted text back through the plugin");

export const L4ReadResponseSchema = z
  .object({
    ref: z.string().min(1).max(8192),
    version: z.string().min(1).max(160),
    relativePath: z.string().min(1).max(4096),
    title: z.string().min(1).max(500),
    page: z.number().int().min(1).optional(),
    section: z.string().min(1).max(300).optional(),
    text: z.string().describe("Extracted text, already limited to maxChars"),
    truncated: z.boolean(),
    plugin: L4PluginInfoSchema,
  })
  .describe("Extracted text returned by the plugin after host revalidation");

export type L4FileKind = z.infer<typeof L4FileKindSchema>;
export type L4FileEntry = z.infer<typeof L4FileEntrySchema>;
export type L4ManifestQuery = z.infer<typeof L4ManifestQuerySchema>;
export type L4ManifestPage = z.infer<typeof L4ManifestPageSchema>;
export type L4ContentRequest = z.infer<typeof L4ContentRequestSchema>;
export type L4ContentResponse = z.infer<typeof L4ContentResponseSchema>;
export type L4PluginRegistration = z.infer<typeof L4PluginRegistrationSchema>;
export type L4AuthorizationInput = z.infer<typeof L4AuthorizationInputSchema>;
export type L4EnableRequest = z.infer<typeof L4EnableRequestSchema>;
export type L4ReplaceRequest = z.infer<typeof L4ReplaceRequestSchema>;
export type L4Credential = z.infer<typeof L4CredentialSchema>;
export type L4IndexStatus = z.infer<typeof L4IndexStatusSchema>;
export type L4PluginHealth = z.infer<typeof L4PluginHealthSchema>;
export type L4PluginInfo = z.infer<typeof L4PluginInfoSchema>;
export type L4ConnectionState = z.infer<typeof L4ConnectionStateSchema>;
export type L4ScanStatus = z.infer<typeof L4ScanStatusSchema>;
export type L4AuthorizationStatus = z.infer<typeof L4AuthorizationStatusSchema>;
export type L4StatusResponse = z.infer<typeof L4StatusResponseSchema>;
export type L4EnableResponse = z.infer<typeof L4EnableResponseSchema>;
export type L4DisableResponse = z.infer<typeof L4DisableResponseSchema>;
export type L4AuthorizationResponse = z.infer<typeof L4AuthorizationResponseSchema>;
export type L4ScanTriggerResponse = z.infer<typeof L4ScanTriggerResponseSchema>;
export type L4SearchRequest = z.infer<typeof L4SearchRequestSchema>;
export type L4SearchHit = z.infer<typeof L4SearchHitSchema>;
export type L4SearchResponse = z.infer<typeof L4SearchResponseSchema>;
export type L4ReadRequest = z.infer<typeof L4ReadRequestSchema>;
export type L4ReadResponse = z.infer<typeof L4ReadResponseSchema>;
