import { z } from "zod";

export type OpenApiSchemaObject = Record<string, unknown>;

export function sanitizeJsonSchema(
  node: unknown,
  definitions: Record<string, OpenApiSchemaObject>,
  selfName?: string,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeJsonSchema(item, definitions, selfName));
  }
  if (!node || typeof node !== "object") {
    return node;
  }

  const record = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if (key === "$schema") continue;
    if (key === "$defs" || key === "definitions") {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [defName, defSchema] of Object.entries(value as Record<string, unknown>)) {
          definitions[defName] = sanitizeJsonSchema(defSchema, definitions, defName) as OpenApiSchemaObject;
        }
      }
      continue;
    }
    if (key === "$ref" && typeof value === "string") {
      if (value === "#" && selfName) {
        out[key] = `#/components/schemas/${selfName}`;
      } else if (value.startsWith("#/$defs/")) {
        out[key] = `#/components/schemas/${value.slice("#/$defs/".length)}`;
      } else if (value.startsWith("#/definitions/")) {
        out[key] = `#/components/schemas/${value.slice("#/definitions/".length)}`;
      } else {
        out[key] = value;
      }
      continue;
    }
    out[key] = sanitizeJsonSchema(value, definitions, selfName);
  }

  return out;
}

export function convertZodSchema(
  schema: z.ZodTypeAny,
  io: "input" | "output",
  definitions: Record<string, OpenApiSchemaObject>,
  selfName?: string,
): OpenApiSchemaObject {
  const raw = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    unrepresentable: "any",
    io,
  });
  return sanitizeJsonSchema(raw, definitions, selfName) as OpenApiSchemaObject;
}
