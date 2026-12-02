/** Integer resource arithmetic; fractional rates and formulas stay numbers. */
export class ResourceOverflowError extends RangeError {
  readonly path: string;

  constructor(field: string, id?: string) {
    const path = id === undefined ? `simulation.${field}` : `simulation.${field}.${id}`;
    super(`resource ${field}${id === undefined ? "" : ` for "${id}"`} exceeds the safe integer range`);
    this.path = path;
  }
}

export function checkedInteger(value: number, field: string, id?: string): number {
  if (!Number.isSafeInteger(value)) throw new ResourceOverflowError(field, id);
  return value;
}

/** Label shifts can be fractional but must not overflow the resource domain. */
export function checkedShift(value: number, id: string): number {
  if (!(Math.abs(value) <= Number.MAX_SAFE_INTEGER)) {
    throw new ResourceOverflowError("labelShift", id);
  }
  return value;
}

export function addQuantity(
  ledger: Map<string, number>,
  id: string,
  delta: number,
  field: string,
): void {
  ledger.set(id, checkedInteger((ledger.get(id) ?? 0) + delta, field, id));
}
