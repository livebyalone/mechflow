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

## 2026-12-06 audited toolchain candidate

A fresh Windows x64 checkout used Node 22.23.2 and pnpm 9.15.0, a frozen
install without lifecycle scripts, and isolated npm configuration for the
registry audit. Neither the frozen install nor the audit changed the lockfile.
These are pnpm severity totals, not distinct advisory IDs or evidence of
exploitability in this application. The scopes overlap; do not add their counts.

| Scope                           | Critical | High | Moderate | Low |
| ------------------------------- | -------: | ---: | -------: | --: |
| Production                      |        0 |    0 |        0 |   0 |
| Development                     |        0 |    0 |        2 |   0 |
| Full (production + development) |        0 |    0 |        2 |   0 |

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

The two remaining moderate findings are
[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) and
[GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4), both
through `typescript-eslint@8.72.0 → @typescript-eslint/typescript-estree@8.72.0
→ minimatch@10.2.6`. The lint toolchain was not updated. Evaluate that path
separately; do not assume changing the coverage provider clears it. Do not
expose dev servers or run these checks with credentials or real model roots.

**Release gate:** no exception has been approved. A clean production audit and
green tests do not close the development findings. Remediate them or obtain an
explicitly owner-approved, time-limited disposition before release approval.
Any exception must name the affected versions, justification, restricted scope,
accountable owner and expiration. Recheck the exact candidate lock before
release or immediately if the scope changes. This review does not authorize
an upgrade, release, or access to real models.
