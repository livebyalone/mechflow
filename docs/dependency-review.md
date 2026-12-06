# Locked dependency review

Run this review in a fresh, isolated checkout with the Node version from
`.nvmrc` and pnpm from `package.json`. Keep runtime and development audit
outputs separate; the full audit includes production dependencies. It sends
public dependency metadata to the npm registry, not model files.

```sh
pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
pnpm audit --prod --json
pnpm audit --dev --json
pnpm audit --json
```

Keep the lockfile unchanged and record its digest, platform, toolchain, date and
JSON outputs. Exit `1` plus valid audit metadata means the registry reported
findings; a missing report or a transport error is not a clean audit. Do not use
`audit --fix` as part of verification. For a separately approved dependency
change, review the exact lockfile diff and rerun the audits, the two-platform
quality gate, the fixed-seed golden, and coverage when the test stack changes.

## 2026-12-06 audited toolchain and lint candidate

A fresh Windows x64 checkout used Node 22.23.2 and pnpm 9.15.0, a frozen
install without lifecycle scripts, and isolated npm configuration for the
registry audit. Neither the frozen install nor the audit changed the lockfile.
These are pnpm severity totals, not distinct advisory IDs or evidence of
exploitability in this application. The scopes overlap; do not add their counts.

| Scope                           | Critical | High | Moderate | Low |
| ------------------------------- | -------: | ---: | -------: | --: |
| Production                      |        0 |    0 |        0 |   0 |
| Development                     |        0 |    0 |        0 |   0 |
| Full (production + development) |        0 |    0 |        0 |   0 |

### Production locks already refreshed

Before the December 3 lock refresh, production reported one critical and one
high finding. The refresh retained the declared dependency ranges and upgraded
only their resolutions. Neither advisory matched the December 6 audit.

| Advisory                                                                   | Verified locked resolution                             |
| -------------------------------------------------------------------------- | ------------------------------------------------------ |
| [`GHSA-37g9-w4hg-h9qr`](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) | Server WebSocket dependency `ws`: `8.22.0` → `8.23.1`. |
| [`GHSA-ghv9-86vm-4v8m`](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) | MCP SDK `1.32.1` → `cross-spawn`: `7.0.6` → `7.1.2`.   |

### Development toolchain refresh

The preceding `d51c2eb` lock had three critical and one high development
findings in Vitest `2.1.9`, tinypool `1.1.1`, and Vite `5.4.21`. The new lock
aligns Vitest, coverage-v8, and mocker at `4.1.12`, no longer resolves tinypool,
and uses Vite `6.4.5`. This avoids the advisory specific to Vite `6.4.4`
([GHSA-8g5g-mxqh-grgj](https://github.com/advisories/GHSA-8g5g-mxqh-grgj)).
The React plugin and resolved production dependency tree are unchanged.

### Lint dependency refresh

The first toolchain refresh left two moderate findings in `minimatch@10.2.6`,
which came from `@typescript-eslint/typescript-estree@8.72.0` and its `^10.2.2`
range. The root `typescript-eslint` range is now `^8.73.0`. Its locked
`typescript-estree@8.73.0` accepts `^11.0.1`, and the lock resolves
`minimatch@11.0.10` without overrides.

- [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249):
  first patched in `minimatch@11.0.1`.
- [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4):
  first patched in `minimatch@11.0.8`.

Neither advisory matched the new lock. The production dependency graph, ESLint
and TypeScript versions are unchanged. The optional native TypeScript peer is
not installed. Do not expose dev servers or run the checks with credentials or
real model roots.

**Release gate:** this audit is a point-in-time result, not release approval.
Recheck the exact candidate lock and verify the two-platform quality gate before
release. No exception has been approved. Any future exception must be approved
by the owner and name the affected versions, justification, restricted scope,
accountable owner and expiration. This review does not authorize release or
access to real models.
