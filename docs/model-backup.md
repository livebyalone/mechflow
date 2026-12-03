# Backup and recovery of model files

A conditional write prevents an unintended replacement, and a stale-aside
recovery can repair an interrupted swap. Neither retains historical versions.
Use project-approved private Git and/or a separately stored, versioned backup.
Git protects committed files, not untracked files or empty folders; checkout
filters can change text bytes. Retain immutable snapshots for exact restoration.

## Capture a recoverable version

1. Get the project owner's approval for the root, backup destination, retention
   window and maintenance window. Pause all writers (including MCP clients and
   draft saves). Resolve any pending file swaps before capturing an inventory.
2. Record the version label/date, code and toolchain versions, relative IDs,
   file byte counts, SHA-256 checksums and empty directories. Use raw bytes for
   checksums (`Get-FileHash -Algorithm SHA256` or `sha256sum`, for example).
   Keep the inventory in approved storage, not in a public issue or repo.
3. For a game or folder of ordinary model files, the Web app's ZIP export is a
   portable snapshot. Store the ZIP outside the source root and record its byte
   count and SHA-256 separately. Versioned backups should include at least the
   pre-change snapshot and a second verified snapshot; follow the project policy
   for retention and protected copies. Do not ship credentials or unrelated
   private data in an archive.

The ZIP is a single game/folder, not a consistent snapshot of an active project.
It preserves original YAML bytes (including invalid models) and empty folders.
It does not back up sidecars, non-model files, links, Git history, ACLs, or editor
state. See the [path and size rules](model-files.md#http-request-budgets); an
unsupported tree or oversized archive is not a partial successful backup. Keep
other project assets in separately approved backups.

## Restore without replacing a live root

1. Verify the selected ZIP against the stored size and SHA-256. Make a new
   isolated models root, separate from the original and from the other restores.
2. Run a separate local instance with that explicit `--models` root, then use
   ZIP import. The API equivalent is `POST /api/archive` with the ZIP body;
   for a folder archive choose an existing game via `?game=<encoded-name>`.
   The target game/folder name must be vacant. Never point the restore at the
   live instance. Do not work around a name conflict by deleting the live copy.
3. Compare the full restored inventory (IDs, sizes, SHA-256, empty directories)
   with the capture record. Open representative v1 models and confirm expected
   diagnostics on any legacy sources. Record the version actually restored, the
   evidence, and anything missing. A version/byte/checksum mismatch stops the
   procedure. A later switch to the recovered data is a separate owner action;
   keep the current tree intact until the switch is accepted.

### Synthetic rehearsal

From the checkout, after install and build:

```sh
pnpm --filter @mechflow/server test test/backup-restore.test.ts
```

The test exports two snapshots with different inventories and stock balances,
checks their stored receipts, restores each into its own disposable root and
compares the full inventories. It also checks that importing into the occupied
live test tree is refused and leaves that tree unchanged. It does not exercise a
real backup medium, loss of a disk or power, or any production data.
