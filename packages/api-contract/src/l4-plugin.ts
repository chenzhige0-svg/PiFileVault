import { z } from "zod";

import { L4FileKindSchema, L4IndexStatusSchema } from "./l4.js";

/**
 * Wire contract implemented by the independently started retrieval plugin.
 * The daemon calls these endpoints; the plugin never receives management
 * credentials and must treat refs and versions as opaque values copied from
 * the manifest.
 */

export const L4PluginIndexResponseSchema = z
  .object({
    protocolVersion: z.number().int().min(1),
    index: L4IndexStatusSchema,
  })
  .describe("Plugin index progress response");

export const L4PluginSearchRequestSchema = z
  .object({
    query: z.string().min(1).max(500),
    limit: z.number().int().min(1).max(20),
    maxExcerptChars: z.number().int().min(40).max(600),
    filters: z
      .object({
        kinds: z.array(L4FileKindSchema).max(4).optional(),
        project: z.string().max(300).optional(),
        category: z.string().max(300).optional(),
      })
      .optional(),
  })
  .describe("Plugin-facing search request");

export const L4PluginSearchResponseSchema = z
  .object({
    hits: z
      .array(
        z.object({
          ref: z.string().min(1).max(8192),
          version: z.string().min(1).max(160),
          title: z.string().min(1).max(500),
          page: z.number().int().min(1).optional(),
          section: z.string().min(1).max(300).optional(),
          excerpt: z.string().min(1).max(1200),
          score: z.number().optional(),
        }),
      )
      .max(100),
  })
  .describe("Plugin-facing search response; the daemon revalidates every hit");

export const L4PluginReadRequestSchema = z
  .object({
    ref: z.string().min(1).max(8192),
    version: z.string().min(1).max(160),
    maxChars: z.number().int().min(100).max(8000),
    page: z.number().int().min(1).optional(),
    section: z.string().min(1).max(300).optional(),
  })
  .describe("Plugin-facing read-back request");

export const L4PluginReadResponseSchema = z
  .object({
    ref: z.string().min(1).max(8192),
    version: z.string().min(1).max(160),
    title: z.string().min(1).max(500).optional(),
    page: z.number().int().min(1).optional(),
    section: z.string().min(1).max(300).optional(),
    text: z.string(),
    truncated: z.boolean().optional(),
  })
  .describe("Plugin-facing extracted text response");

export const L4PluginErrorResponseSchema = z
  .object({
    error: z.object({
      code: z.string().min(1).max(120),
      message: z.string().min(1).max(4000),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .describe("Plugin error envelope");

export type L4PluginIndexResponse = z.infer<typeof L4PluginIndexResponseSchema>;
export type L4PluginSearchRequest = z.infer<typeof L4PluginSearchRequestSchema>;
export type L4PluginSearchResponse = z.infer<typeof L4PluginSearchResponseSchema>;
export type L4PluginReadRequest = z.infer<typeof L4PluginReadRequestSchema>;
export type L4PluginReadResponse = z.infer<typeof L4PluginReadResponseSchema>;
export type L4PluginErrorResponse = z.infer<typeof L4PluginErrorResponseSchema>;
