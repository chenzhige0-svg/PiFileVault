import { z } from "zod";

import { ApiErrorDetailSchema } from "./errors.js";

export const PaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export const PaginationSchema = z.object({
  total: z.number().int().min(0),
  limit: z.number().int().min(1).max(200),
  offset: z.number().int().min(0),
  hasMore: z.boolean(),
});

export type Pagination = z.infer<typeof PaginationSchema>;

export function ApiSuccessSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
    requestId: z.string().min(1),
    timestamp: z.number().int().min(0),
  });
}

export const ApiFailureSchema = z.object({
  ok: z.literal(false),
  error: ApiErrorDetailSchema,
  requestId: z.string().min(1),
  timestamp: z.number().int().min(0),
});

export type ApiFailure = z.infer<typeof ApiFailureSchema>;

export function PagedDataSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    items: z.array(itemSchema),
    pagination: PaginationSchema,
  });
}
