import { createHash } from "node:crypto";

/** Content version shared by HTTP, MCP and the watcher: SHA-1 of the UTF-8 YAML text. */
export function hashYaml(yaml: string): string {
  return createHash("sha1").update(yaml, "utf8").digest("hex");
}

/** Accept one concrete content version, optionally quoted as in If-Match. */
export function normalizeModelHash(value: string): string | null {
  const hash = value.trim().toLowerCase();
  const unquoted = hash.startsWith('"') && hash.endsWith('"') ? hash.slice(1, -1) : hash;
  return unquoted.length === 40 && !/[^0-9a-f]/.test(unquoted) ? unquoted : null;
}

export function hashesMatch(current: string, expected: string): boolean {
  return normalizeModelHash(expected) === current.toLowerCase();
}
