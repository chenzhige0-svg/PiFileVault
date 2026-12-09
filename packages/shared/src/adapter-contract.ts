import { z } from "zod";

export const ManagedIdSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const segment = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N} ._-]+$/u)
  .refine((value) => value !== "." && value !== "..");
const segments = z.array(segment).max(32).default([]);
const extensions = z
  .array(z.string().regex(/^\.[a-z0-9][a-z0-9.-]{0,23}$/i))
  .max(32)
  .default([]);

export const CustomAdapterSchema = z.strictObject({
  version: z.literal(1).describe("Adapter contract version"),
  id: ManagedIdSchema.describe("Id of the adapter in extensions/adapters"),
  assetDirs: segments.describe("Relative directory names that identify assets"),
  cacheDirs: segments.describe("Relative directory names that identify caches"),
  protectedDirs: segments.describe("Directory names that must never be read or indexed"),
  cacheExtensions: extensions.describe("File suffixes that identify caches"),
  protectedExtensions: extensions.describe("File suffixes that must never be read or indexed"),
  projectParent: segment.optional().describe("Directory whose first child is the project name"),
  dateFolders: z.boolean().default(false).describe("Recognize YYYY-MM and YYYY-MM-DD path segments"),
});

export type CustomAdapter = z.infer<typeof CustomAdapterSchema>;

export function customAdapterId(id: string): string {
  return `user:${ManagedIdSchema.parse(id)}`;
}
