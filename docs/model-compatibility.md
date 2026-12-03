# Model versions and migration review

## What v1 preserves

- The supported model schema is YAML `version: 1`. Valid v1 models retain their
  typed meaning when parsed, serialized, and parsed again. A graph save or
  structural MCP patch writes that typed model, **not** the original YAML AST.
  Comments, formatting and unrecognized keys in schema-defined objects are not
  retained by that path. Keep extensions and experiment data in separate files
  outside the models root. If raw text must be kept, retain the original file;
  an explicit valid YAML write preserves the submitted text.
- Legacy v1 files that fail validation, and files with an unsupported schema
  version, can be read as UTF-8 YAML with diagnostics but are not editable or
  runnable in the Web app. They are not parsed as a newer or approximate v1
  model. No IDs, inventory units, or version fields are repaired on read.
- `schemaValid` means the loader accepted the model. It does not mean that any
  set of parameters, strategy, seed, or runtime budget will produce a valid
  run. Check those by actually initializing and running the selected simulation.

## Review a separate copy (dry run)

1. Keep a verified [backup](model-backup.md). In an isolated, trusted models
   root with writers stopped, make two copies: one unchanged and one to edit.
   Fix the candidate explicitly (e.g. review whether an over-capacity stock
   needs a different initial stock or a different cap). Do not lower an unknown
   version number to `1` to suppress diagnostics.
2. After `pnpm -r build`, preview the two existing relative model IDs. Inspect
   the raw diff separately so dropped custom fields and formatting changes are
   visible. Use this only locally; a diff or diagnostic can contain model data.

   ```sh
   node Tools/preview-model.mjs --models ./review Economy/original.yaml Economy/candidate.yaml
   git --no-pager diff --no-index --no-ext-diff --no-textconv -- ./review/Economy/original.yaml ./review/Economy/candidate.yaml
   ```

   The tool uses the [model path policy](model-files.md), accepts UTF-8 inputs
   up to 8 MiB each, and performs no writes or stale-swap recovery. Its JSON
   receipt includes `supportedSchemaVersion`, `byteIdentical`, and for each
   file: relative `path`, byte count (`bytes`), `inputDigest`, `schemaValid`,
   and field `errors`. Exit `0` means the candidate passes validation, `1`
   means it fails validation, and `2` means usage, path, read, encoding or size
   failure. `git diff --no-index` exits `1` when it finds a difference.
3. Run any model-specific comparisons on the reviewed **copy**. There is no
   automatic converter or Apply operation. Any later publication requires a
   separate decision: create a new model at a vacant name, or update only
   against a reviewed [current hash](model-files.md#conditional-writes).

`inputDigest` is `sha256:` followed by 64 lowercase hex digits over the exact
input YAML **bytes**. A BOM, CRLF versus LF, or a comment change can change the
digest without changing the model's meaning. This identifies an input snapshot,
not an experiment or a write precondition. HTTP/MCP conditional writes still
use the SHA-1 `hash` of the reviewed model text (`baseHash` in a write-review
record). Schema version, simulation semantics, and any future experiment
manifest format version are independent.
