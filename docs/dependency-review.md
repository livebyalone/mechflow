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

## 2026-12-03 baseline (Windows x64, Node 22.23.2, pnpm 9.15.0)

A previously empty workspace installed from the existing lock using the
isolated cache, with no lifecycle scripts or lockfile edits. The registry
reported the following counts (pnpm's severity totals, not independent exploit
or reachability tests):

| Scope | Critical | High | Moderate | Low |
| --- | ---: | ---: | ---: | ---: |
| Production | 1 | 1 | 0 | 0 |
| Development | 4 | 2 | 15 | 1 |
| Full (production + development) | 4 | 2 | 15 | 1 |

`ws` and `cross-spawn` are present on both production and development paths.
Do not add the two rows or subtract one from the full audit.

| Production finding | Locked path and assessment | Proposed change (not applied) |
| --- | --- | --- |
| [`GHSA-37g9-w4hg-h9qr`](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) | `server → ws@8.22.0`. This is an actual WebSocket server dependency. Loopback is a scope limit, not a fix. | Resolve to at least `8.23.0` in the 8.x line and rerun watcher lifecycle, HTTP/WS and stdio checks. |
| [`GHSA-ghv9-86vm-4v8m`](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) | `mcp → @modelcontextprotocol/sdk@1.32.1 → cross-spawn@7.0.6`. Used by the SDK's stdio client (including smoke checks); the shipping CLI is the server. The lock still matches the advisory. | Prefer a compatible SDK resolution with `cross-spawn` at least `7.1.0` in the 7.x line; verify the resolved tree and Windows stdio. Review any override separately. |

The development findings are a separate approval: verify a compatible
Vitest/coverage-v8/mocker upgrade together, then check its resolved worker pool
(tinypool) and Vite/esbuild, plus the glob/minimatch paths in coverage tooling.
The local audit still includes Vitest `2.1.9`, tinypool `1.1.1`, Vite `5.4.21` and
esbuild `0.21.5`; one package-version change is not evidence that all advisory
ranges are cleared. Do not expose Vite/Vitest dev servers or run these checks
with credentials or real model roots.

**Release gate:** no exception has been approved. Remediation or an explicitly
owner-approved, time-limited disposition is required before release-candidate
approval; production findings do not pass by running smoke tests. The proposed
review owner is the project owner, with recheck before the next release candidate
or immediately if scope changes. Any exception must name the affected versions,
justification, restricted scope, accountable owner and expiration date. The
current review applies only to the isolated, loopback/stdio development setup;
it does not authorize release, dependency upgrades or operation on real models.
