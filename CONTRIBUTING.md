# Contributing to mechflow

Thanks for your interest. Bug reports, example models and pull requests are
all welcome.

## Setup

Use the Node version in [`.nvmrc`](.nvmrc) and the pnpm version in
[`package.json`](package.json) to reproduce CI.

```bash
pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
pnpm -r build
```

See the [README](README.md) for running the app and the MCP server.

## Before you open a pull request

The [CI matrix](.github/workflows/ci.yml) defines separate native Windows and
Ubuntu jobs. To reproduce the quality gate locally, run these commands from
the repository root after the frozen install:

```bash
pnpm -r build
pnpm -r typecheck
pnpm -r lint
pnpm -r --workspace-concurrency=1 run test --minWorkers=1 --maxWorkers=2
node Tools/ci-mcp-smoke.mjs
pnpm exec vitest run Tools/test/preview-model.test.mjs Tools/test/run-experiment.test.mjs --minWorkers=1 --maxWorkers=2
```

The full suite includes the B13/B18/B19 simulation cases, C01–C04 analysis and
search cases, plus path, encoding, and recovery regressions. Check the actual
result and skips on each platform for the revision under review. These jobs
are not evidence for macOS, container builds, or real-browser behaviour.
For release and dependency checks, see [locked dependency review](docs/dependency-review.md).

Add or update tests for any behaviour you change. Package tests use Vitest and
live in each package's `test/` folder. The separate built-tool checks run after
build. Tests use `fixtures/examples/` or synthetic inputs, never `models/`,
which users edit through the app.

Format code with Prettier (`pnpm exec prettier --write <files>`). Commit messages
follow [Conventional Commits](https://www.conventionalcommits.org/)
(`feat:`, `fix:`, `docs:`, `chore:` and so on).

## Coverage baseline

With the lockfile installed, run per-package V8 coverage from the repository
root. The coverage dev dependency matches the locked Vitest version. This is a
baseline, not a coverage threshold or a substitute for the test assertions.

```bash
pnpm -r --workspace-concurrency=1 run test --minWorkers=1 --maxWorkers=2 --coverage.enabled --coverage.provider=v8 --coverage.all --coverage.include="src/**/*.{ts,tsx}" --coverage.reporter=text-summary --coverage.reporter=json-summary
```

Each package writes `coverage/coverage-summary.json` (ignored by Git).
The denominator includes unexecuted TS/TSX in that package's `src/`, not
fixtures, test files or other packages reached by workspace aliases. A skipped
test does not count as execution; use the matching test log to see what ran.

## Code rules

The rules that keep the codebase coherent are in [AGENTS.md](AGENTS.md). The
short version:

- `packages/core` has no DOM, filesystem or network code. Its only IO is YAML
  parse and serialize.
- Formulas are never evaluated with `eval` or `Function`. Use the evaluator in
  `packages/core/src/formula/evaluate.ts`.
- Every simulation run takes an explicit seed. Never use `Math.random()` for a
  reproducible run.
- Simulation behaviour follows `docs/simulation-semantics.md`. Change the spec
  in the same pull request as the engine.
- Every analysis check returns findings in the shared `Finding` shape.

## Reporting bugs

Open an issue with the model YAML that shows the problem (cut it down to the
smallest model you can), what you expected, and what happened.

## Security

The local server has no authentication and is meant for your own machine. If
you find a way to reach model files or the host from outside that, please
report it privately to the maintainer rather than in a public issue.
