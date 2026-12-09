import { wrapUntrustedText } from "@pifv/shared";
import { Type, type Static } from "typebox";

import {
  L4ToolError,
  type AnyL3ToolDefinition,
  type L3ToolDeps,
  type L3ToolResult,
} from "./l3-tools-contract.js";

const SearchParams = Type.Object({
  query: Type.String({
    minLength: 1,
    maxLength: 500,
    description: "Keyword or natural-language query for the authorized local library",
  }),
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 20, description: "Maximum hits after host revalidation" }),
  ),
  maxExcerptChars: Type.Optional(
    Type.Integer({ minimum: 40, maximum: 600, description: "Maximum excerpt length per hit" }),
  ),
});

const ReadParams = Type.Object({
  ref: Type.String({
    minLength: 1,
    maxLength: 8192,
    description: "Opaque file reference returned by search_library or the L4 manifest",
  }),
  version: Type.Optional(
    Type.String({ minLength: 1, maxLength: 160, description: "Version returned with the reference" }),
  ),
  maxChars: Type.Optional(
    Type.Integer({ minimum: 100, maximum: 8000, description: "Maximum characters of extracted text" }),
  ),
  page: Type.Optional(Type.Integer({ minimum: 1, description: "One-based PDF page to read" })),
  section: Type.Optional(Type.String({ maxLength: 300, description: "Heading or section to read" })),
});

function hintFor(code: string): string | undefined {
  switch (code) {
    case "L4_DISABLED":
    case "L4_NOT_ENABLED":
    case "L4_NOT_AUTHORIZED":
      return "L4 is off. The operator must enable it with POST /api/v1/l4/enable and authorize a Workspace subdirectory.";
    case "L4_INDEX_NOT_READY":
    case "L4_SCAN_IN_PROGRESS":
      return "The host scan or plugin index is still running; retry after it reports ready.";
    case "L4_PLUGIN_OFFLINE":
    case "L4_TIMEOUT":
      return "The local retrieval plugin is not reachable; check its process and the registered loopback URL.";
    case "L4_FILE_MOVED":
      return "The file moved. Use details.currentRef from the error, or search again.";
    case "L4_FILE_DELETED":
      return "The file is gone; do not cite this reference.";
    case "L4_FILE_CHANGED":
      return "The file changed. Search again and use the new reference/version.";
    case "L4_AUTHORIZATION_REVOKED":
      return "The user revoked access to this directory; do not read or quote it.";
    case "L4_SCAN_FAILED":
      return "The host scan failed. Keep the previous index and retry after the directory is readable.";
    case "L4_REF_NOT_INDEXED":
      return "The plugin has not indexed this reference yet; resync the manifest and retry.";
    default:
      return undefined;
  }
}

function failureText(deps: L3ToolDeps, error: unknown): L3ToolResult {
  if (error instanceof L4ToolError) {
    const hint = hintFor(error.code);
    return deps.text(
      wrapUntrustedText(
        JSON.stringify(
          {
            status: error.state,
            code: error.code,
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
            ...(hint ? { hint } : {}),
          },
          null,
          2,
        ),
        "L4 LIBRARY STATUS",
      ),
    );
  }
  return deps.text(
    wrapUntrustedText(
      JSON.stringify(
        {
          status: "error",
          code: "L4_UNKNOWN",
          message: deps.errorText(error),
        },
        null,
        2,
      ),
      "L4 LIBRARY STATUS",
    ),
  );
}

/**
 * Two fixed read-only tools shared by the Web Copilot and the terminal pi
 * session. The bridge is injected by the host (direct) or by the extension
 * (daemon.json lookup); both use the same definitions and output shape.
 */
export function l4Tools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  return [
    {
      name: "search_library",
      label: "Search authorized L4 local library",
      description:
        "Search Markdown, TXT, PDF and DOCX files in the user-authorized Workspace subdirectories. Returns opaque refs, versions, titles, page/section and short excerpts. The host removes hits whose file moved, changed, disappeared or lost authorization. Use read_library_reference for the full text.",
      parameters: SearchParams,
      async execute(_id, params: Static<typeof SearchParams>, signal, _onUpdate, ctx) {
        const bridge = deps.l4;
        if (!bridge) {
          return deps.text(
            wrapUntrustedText(
              JSON.stringify(
                {
                  status: "disabled",
                  code: "L4_DISABLED",
                  message: "L4 local library is not configured for this session.",
                },
                null,
                2,
              ),
              "L4 LIBRARY STATUS",
            ),
          );
        }
        try {
          const result = await bridge.search(
            {
              query: params.query,
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
              ...(params.maxExcerptChars !== undefined ? { maxExcerptChars: params.maxExcerptChars } : {}),
            },
            signal ?? ctx.signal,
          );
          return deps.text(
            wrapUntrustedText(
              JSON.stringify(
                {
                  status: "ok",
                  hits: result.hits,
                  filtered: result.filtered,
                  ...(result.index ? { index: result.index } : {}),
                },
                null,
                2,
              ),
              "L4 LIBRARY RESULTS",
            ),
          );
        } catch (error) {
          return failureText(deps, error);
        }
      },
    },
    {
      name: "read_library_reference",
      label: "Read an authorized L4 reference",
      description:
        "Read extracted text by an opaque reference returned from search_library. The host rechecks authorization and the file version before calling the plugin, so moved, changed, deleted or revoked files return a distinct error instead of stale text.",
      parameters: ReadParams,
      async execute(_id, params: Static<typeof ReadParams>, signal, _onUpdate, ctx) {
        const bridge = deps.l4;
        if (!bridge) {
          return deps.text(
            wrapUntrustedText(
              JSON.stringify(
                {
                  status: "disabled",
                  code: "L4_DISABLED",
                  message: "L4 local library is not configured for this session.",
                },
                null,
                2,
              ),
              "L4 LIBRARY STATUS",
            ),
          );
        }
        try {
          const result = await bridge.read(
            {
              ref: params.ref,
              ...(params.version !== undefined ? { version: params.version } : {}),
              ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
              ...(params.page !== undefined ? { page: params.page } : {}),
              ...(params.section !== undefined ? { section: params.section } : {}),
            },
            signal ?? ctx.signal,
          );
          return deps.text(
            wrapUntrustedText(JSON.stringify({ status: "ok", ...result }, null, 2), "L4 LIBRARY CONTENT"),
          );
        } catch (error) {
          return failureText(deps, error);
        }
      },
    },
  ];
}
