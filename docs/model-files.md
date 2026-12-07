# Model file access policy

The HTTP API and stdio MCP use the same project directory policy from
`@mechflow/files`. Select an existing, ordinary directory with `--models <dir>`.
The web server still defaults to `./models`. The configured directory itself
must not be a symbolic link or junction. A missing or unavailable directory
lists no models and is not created by a model write.

- Use root-relative IDs, such as `Economy/库存.yml`. HTTP/MCP listings and
  WebSocket `model-changed` and `model-removed` events use `/` on every host.
  Model path inputs also accept `\` as a separator for existing clients.
  Names can include Unicode and internal spaces. Absolute paths, empty or dot
  segments, nonportable filesystem names, and private staging names are not
  model IDs.
- Only ordinary `.yaml` / `.yml` files (case-insensitive suffix) are models.
  The same check applies to listings, reads, reports, simulation, search, and
  writes. A YAML file that fails model validation is still readable in its
  original text; writes still require a valid model. See [version compatibility
  and migration review](model-compatibility.md).
- Every existing component below the root is checked before use. Links,
  including Windows junctions, are not accepted even if their target is inside
  the project. Ordinary hard links are excluded too. During atomic publication
  only a verified model/scratch pair (or two scratch names for the same model)
  in the same directory is allowed. Inspection may retry if a swap name
  disappears during the check or the model briefly has a third verified name.
  It still requires a valid snapshot, and scratch names are never model IDs.
- Moving a folder or exporting a ZIP requires a tree of ordinary directories
  and model files; unsupported members reject the operation rather than
  producing a partial backup. ZIP import likewise accepts model files, folder
  entries and the existing manifest. It does not rewrite an archive or its
  source files. Empty folders and original YAML bytes are preserved. See the
  [backup and recovery runbook](model-backup.md) for limits and verification.

HTTP hides disallowed read paths behind “model not found” and refuses invalid
write paths. MCP returns a tool error without exposing the filesystem path.

This policy is for a local project, not a filesystem sandbox. Keep the root and
its ancestors under trusted OS permissions and do not put unexpected mounts
under it. The checks are not a guarantee against other OS users concurrently
replacing directories, nor do they replace authentication or restrict the
server process's OS privileges. Do not expose the unauthenticated service to
untrusted clients.

## HTTP request budgets

These body limits are per request, inclusive, and measured in the body bytes
received by the handler (excluding HTTP framing and headers). The server does
not use `Content-Length` or decoded character count as the budget measurement.

- `PUT /api/models/<path>`, `POST /api/models/<path>/rename`, and each of
  `POST /api/folders`, `POST /api/folders/rename`, `POST /api/folders/delete`:
  **8 MiB**. A larger body returns `413 REQUEST_BODY_TOO_LARGE`. The complete
  body is decoded as UTF-8 before parsing; invalid encoding returns
  `400 INVALID_UTF8`, with no replacement characters or write.
- `POST /api/archive`: **50 MiB** compressed body, **100 MiB** total expanded
  bytes, **5,000** ZIP entries. The manifest and explicitly stored directory
  entries count towards both totals (empty directories contribute zero bytes).
  Implicit parent directories do not count as extra entries. The central
  directory is checked before inflation; actual output is independently
  bounded during inflation and lengths and CRCs are checked before publication.
  The respective `413` codes are `ARCHIVE_UPLOAD_TOO_LARGE`,
  `ARCHIVE_CONTENT_TOO_LARGE`, and `ARCHIVE_TOO_MANY_ENTRIES`.

A budget rejection never publishes partial files or replaces an existing file.
Budget and encoding errors return fixed messages and codes, not the rejected
input or filesystem paths. The version responses below are unchanged. No body
budget applies to the existing GET or model DELETE routes. There are no HTTP
simulation, batch, or search routes.

## Conditional writes

`GET /api/models/<path>` and MCP `read_model` return the same `hash`: SHA-1 of
the returned UTF-8 `yaml` text, even if the model fails validation. Successful
model writes return the new `hash`. It is a version token, not a validation
result or a backup checksum. For migration review's separate SHA-256 of the
raw input bytes, see [`inputDigest`](model-compatibility.md#review-a-separate-copy-dry-run).
Use the hash of the version you reviewed, not a hash fetched silently after a
conflict.

| HTTP write | Preconditions | Refusal |
| --- | --- | --- |
| `PUT /api/models/<path>` without `If-Match` | Create only. The target must not exist. `If-None-Match: *` is optional and makes the intent explicit. | `409 TARGET_EXISTS` if occupied, including during an in-flight swap. |
| `PUT /api/models/<path>` with `If-Match` | Update only if the current file matches that hash. | `409 VERSION_CONFLICT` if stale or missing; does not recreate a deleted model. |
| `POST /api/models/<path>/rename` with `{ path: destination }` | Current source hash in `If-Match`; an existing destination parent; a vacant destination. | `428 VERSION_REQUIRED`, `409 VERSION_CONFLICT`, or `409 TARGET_EXISTS`. Missing source: `404`. |
| `DELETE /api/models/<path>` | Current hash in `If-Match`. | `428 VERSION_REQUIRED` or `409 VERSION_CONFLICT`. Missing source: `404`. |
| `POST /api/folders`, `/api/folders/rename`, `/api/folders/delete` | No directory version. Create or move only to a new folder name. Move an allowed tree; delete only a tree with no files. | `409` for an occupied destination, unsupported move entries, or a nonempty delete. Missing move/delete source: `404`. |
| `POST /api/archive` | No version. Import into a new directory only; no merge or overwrite. | `409` for an occupied destination. |

`If-Match` accepts one 40-digit hexadecimal hash (optionally quoted,
case-insensitive). An empty value, wildcard, weak tag or list is not a hash.
On model write routes, sending both conditional headers or using
`If-None-Match` other than `*` on PUT creation returns `400 INVALID_VERSION`.
The rename and delete routes accept only `If-Match`.
Model PUT still validates YAML or `application/json` with `{ model }` before
writing. Invalid model input returns `422`; malformed JSON returns `400`.
A version conflict returns `{ code: "VERSION_CONFLICT", conflict: true, loaded,
hash, yaml }`; `hash` and `yaml` may be `null` if the current file is absent.
Other write errors include `error` and may include a `code`. HTTP has no
model PATCH endpoint.

MCP `write_model` is create-only without `expectedHash`; passing it requires
a matching existing file. `patch_model`, `mark_no_interaction` and
`add_interaction` require `expectedHash`. A patch is computed on that version
only and is not replayed on a newer file. See [MCP editing tools](mcp.md#editing-models).
There are no MCP move, delete, folder, or archive tools.

There is no legacy compatibility or force-overwrite mode. Older callers can
still read and create new files, but must pass a version to edit existing
ones. Do not use an older server or MCP process with unconditional writes
on the same root. The Web editor keeps the old base on conflict; copy any
needed local edits, reload the file, and review and reapply changes before
saving.

## Live updates and report snapshots

The Web client retries a lost WebSocket connection (250 ms, doubling up to
4 s). On connection it re-reads the list and the selected model; notifications
are hints, not file contents. Reconciliation does not rebase or discard a
local draft. If the open file disappears, the last snapshot and draft stay
open for copying; save is unavailable until the file can be read again.
Closing a missing model with unsaved edits requires confirmation.

`GET /api/models/<path>/report` still returns a report without requiring a
condition. To pair it with an opened model, send that model's content hash in
`If-Match` (the same concrete-hash syntax as writes). If the bytes have changed,
the server returns `412 REPORT_VERSION_CHANGED` instead of the wrong report.
The Web client retries the paired read once and never attaches a mismatched
report. The file hash is not the report's `generatedFrom` model token.

A Web save acknowledges the submitted snapshot, not edits made after clicking
Save. Later edits in the same draft stay unsaved, and an acknowledgement
cannot replace a reopened model or the reviewed base of a new YAML draft.
Reload discards only the YAML draft present when Reload was clicked. Switching
models with unsaved YAML asks before discarding it; switching does not cancel
an already submitted write. Saving the graph's exact snapshot in YAML keeps
its undo history.

Model writes use compare-and-swap and no-replace publication. Exclusive
creation and moves share a short per-name guard with swap staging, including
when creating a directory at a model-shaped name. Stale-aside recovery
still restores committed bytes. On Windows the guard is removed on process
exit; on POSIX an abrupt process exit during the guard may leave a private
`.tmp-0-0` entry and block further writes to that name. Investigate such an
entry offline with all project writers stopped. Directory management assumes
one local HTTP server and the same trusted roots described above.
