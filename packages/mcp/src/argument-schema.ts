import { z } from "zod";

// Keep the advertised JSON Schema closed without changing how runtime parsing strips extra keys.
export function argumentObject<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object(shape).meta({ additionalProperties: false });
}

export function argumentRecord<Value extends z.ZodType>(value: Value) {
  // JSON object keys are already strings; keep the previous wire schema for these maps.
  return z.record(z.string(), value).meta({ propertyNames: undefined });
}

// Preserve the original integer contract; Zod 4's .int() adds a safe-integer bound.
export const argumentInteger = z.number()
  .refine(Number.isInteger, { error: "Expected integer, received float" })
  .meta({ type: "integer" });
