import { z } from 'zod';

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

export interface JsonObject {
  [key: string]: JsonValue;
}

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export const jsonObjectSchema = z.record(z.string(), jsonValueSchema);

export function parseJsonObject(text: string, label = 'Config'): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} contains invalid JSON: ${detail}`, { cause: error });
  }

  const result = jsonObjectSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`${label} must contain a JSON object`);
  }
  return result.data;
}
