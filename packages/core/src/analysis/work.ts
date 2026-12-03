/** Default ceiling for charged analysis operations, not milliseconds. */
export const MAX_ANALYSIS_WORK = 8_000_000;

export interface AnalysisWork {
  take(units?: number): boolean;
  truncate(): void;
}

/** Share a work ceiling across stages; each refusal marks the affected stage. */
export function analysisMeter(limit = MAX_ANALYSIS_WORK) {
  let used = 0;
  return {
    get used() { return used; },
    scope(truncate: () => void = () => undefined): AnalysisWork {
      return {
        truncate,
        take(units = 1) {
          if (!Number.isSafeInteger(units) || units < 0 || units > limit - used) {
            truncate();
            return false;
          }
          used += units;
          return true;
        },
      };
    },
  };
}
