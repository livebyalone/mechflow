# Offline Unity parameter pilot (T27, draft v1)

This is a **synthetic file-format pilot** for the public [Boundary model](../fixtures/examples/boundary.yaml).
It tests a repeatable handoff from Mechflow to a C# reader, not a Unity
Editor importer, a balance decision, or an approval to change gameplay assets.
`parameters.json` stays outside model roots. There is no server or network protocol.

## Exact JSON contract

```json
{
  "formatVersion": 1,
  "profile": "mechflow.boundary-training",
  "timeUnit": "tick",
  "source": {
    "modelId": "boundary.yaml",
    "semanticsVersion": 1,
    "engineCommit": "75e93e32e857592c744a408a03b5737d20e353d4",
    "inputDigest": "sha256:e077a2c6626a8900dab595431f6e8e3d94d56712e168cc1a8d6ebfb1a3c138bd"
  },
  "parameters": {
    "recruitsPerRound": 4,
    "trainingRoundsPerTick": 4
  }
}
```

All shown fields are required, case-sensitive, and no others are allowed. The
reader rejects duplicate fields. JSON member order and insignificant whitespace
are not meaningful. Use one UTF-8 JSON object without BOM, at most **4096 bytes**
for the DTO. Counts and version fields use JSON integer literals, not strings,
fractions, or exponents.

| Field | Meaning |
| --- | --- |
| `formatVersion`, `profile` | Layout version `1` and the only supported profile, `mechflow.boundary-training`. Unknown versions are refused, not downgraded. |
| `timeUnit` | `tick` means one logical Mechflow step; no conversion to seconds, frames, or Unity `FixedUpdate` is implied. |
| `parameters.recruitsPerRound` | Units recruited per training round; integer **1–5**, maps to `recruits`. |
| `parameters.trainingRoundsPerTick` | Training rounds per logical tick; integer **1–5**, maps to `training`. |
| `source.modelId`, `source.semanticsVersion` | Fixed public ID `boundary.yaml` and rule version `1`. The ID is a label, never a path to open. Rules and DTO versions are independent. |
| `source.engineCommit`, `source.inputDigest` | Full lowercase 40-hex engine revision and `sha256:` plus 64 lowercase hex digits from the reviewed YAML bytes. No CAS token, raw YAML, directories, or trace. |

The Node producer accepts a completed [T22 v1 JSON run](run-experiments.md)
for the Boundary fixture on stdin (T22's 2 MiB output cap plus 2 bytes for a
line ending). It checks that the raw YAML digest and size still match the valid
fixture in its own checkout. Re-run T22 if line endings or model bytes differ.
The two counts come from explicit command arguments; the producer neither
selects a winner nor treats a baseline run as a simulation of those counts.
The SHA fields provide provenance, not signatures or write approval. The
reader checks their shape without opening the source file or replaying a run.

## Verify the round trip

From the Mechflow checkout in Bash, after the usual frozen install. Keep the
output directory separate from any model or Unity asset directory:

```sh
pnpm -r build
out=$(mktemp -d ../boundary-preview.XXXXXX)
node Tools/run-experiment.mjs --models fixtures/examples --path boundary.yaml \
  --seed=42 --steps 12 --runs 1 --engine-commit "$(git rev-parse HEAD)" \
  > "$out/t22.json"
node Tools/export-unity-parameters.mjs --recruits-per-round 4 --training-rounds-per-tick 4 \
  < "$out/t22.json" > "$out/parameters.json"
```

The explicit `(4,4)` is a choice from the [T26 synthetic comparison](boundary-pilot.md),
not the T22 model defaults. With the existing .NET 8 SDK and its target packs
installed, the standalone reference reader builds offline (no NuGet sources):

```sh
dotnet build Tools/UnityParameterCheck/UnityParameterCheck.csproj \
  -c Release --artifacts-path "$out/dotnet"
checker="$out/dotnet/bin/UnityParameterCheck/release/UnityParameterCheck.dll"
dotnet "$checker" < "$out/parameters.json"
MECHFLOW_UNITY_CHECK_DLL="$checker" pnpm exec vitest run Tools/test/unity-parameters.test.mjs
```

Both tools write one JSON value to stdout on success (exit `0`). The reader
outputs the validated typed values in the same DTO shape. Failed validation
returns `1`, empty stdout, and `{ "code", "path", "message" }` on stderr.
Examples: `UNSUPPORTED_VERSION`, `INVALID_FIELD`, `SOURCE_NOT_COMPLETED`,
`SOURCE_MISMATCH`, `INPUT_LIMIT`, `INVALID_UTF8`, `INVALID_JSON`. `$` means the
whole document. Incorrect command arguments return `2` with usage. Run the
reader only on a successful export, even when stdout is redirected to a file.
The normal Node test gate exercises export; the C# suite runs only when the
reader path is set. Neither tool writes files itself or calls Unity APIs.

The [disposable Unity preview](unity-boundary-preview.md) validates this
contract against a synthetic asset and is read-only by default. Its optional
T29 Apply/Undo trial is only for an explicitly opted-in fixture. For a real
project, confirm the Unity version, authorized asset, tick mapping and field
mapping separately. This .NET reader alone is protocol evidence, not proof
that a specific Unity runtime or import UI works.
